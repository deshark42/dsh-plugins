import { AgentRegistry, installModelSelection } from '@deepseek-ai/dsh-agent'
import { Journal } from './journal.js'
import { Participants, transitions, undo } from './participants.js'
import { PromptSources, observeTurns } from './turns.js'

function busy(agent) {
  return agent.status !== 'idle' || agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0
}

class SessionRevision {
  switching = new Set()

  constructor(ctx, registry) {
    this.registry = registry
    this.store = ctx.sessionPersistence
    this.journal = new Journal(this.store)
    this.participants = new Participants(this.journal)
    this.sources = new PromptSources()
    this.settling = observeTurns(ctx, this.journal, this.participants, this.sources)
  }

  register(ctx, name, participant) {
    return this.participants.register(ctx, name, participant)
  }

  // Opt in to replaying a message source. Registered messages are recorded as
  // prompts of their turn, so the turn can be restored and rerolled without
  // rewriting the original source. The registration ends with its owner.
  registerPromptSource(ctx, kind) {
    return this.sources.register(ctx, kind)
  }

  async inspect(agent, prompt) {
    const id = agent.id
    await this.settling.get(id)
    const turn = this.journal.current(id)
    // The latest turn is already the latest human reply unless a later
    // registered prompt source took it over.
    const human = turn?.reply && turn.prompts.some(prompt => prompt.human)
      ? turn : this.journal.human(id)
    return {
      ...this.store.checkpoint(id), turn,
      candidates: this.journal.candidates(id, turn),
      human,
      humanCandidates: this.journal.candidates(id, human),
      promptTurn: prompt === undefined ? undefined : this.journal.current(id, prompt),
      busy: this.switching.has(id) || busy(agent),
    }
  }

  // On cold startup a partially applied workspace switch belongs to the old
  // revision. A selected revision instead needs its deferred input delivered.
  async prepareRecovery(agent) {
    const id = agent.id
    const plan = this.journal.pending(id)
    if (!plan) return
    if (this.store.checkpoint(id).revision === plan.source) {
      const lease = this.participants.acquire(agent)
      try {
        await undo(this.journal, id, lease.bindings, plan)
      } finally {
        lease.release()
      }
      return
    }
    if (!this.switching.has(id) && plan.transitions.length) {
      const lease = this.participants.acquire(agent)
      try {
        for (const { name, key, to } of plan.transitions) {
          const binding = lease.bindings.get(name)
          if (binding?.key !== key) throw new Error(`恢复中断，需要原来的 ${name} 工作区。`)
          await binding.participant.restore(key, to, to)
        }
      } finally {
        lease.release()
      }
    }
    // Only discard input inherited from the cut. Publication listeners can add new work.
    const { nextStep, nextTurn } = agent.inbox
    return () => agent.runMaintenance(async signal => {
      for (const message of nextStep) agent.inbox.remove(message.id)
      for (const message of nextTurn) agent.inbox.remove(message.id)
      const { messages, family } = plan
      if (messages.length) {
        if (family) this.journal.link.run(id, messages[0].id, family)
        for (let i = 0; i < messages.length - 1; i++) agent.inject(messages[i])
        agent.inbox.prepend('next-turn', messages.at(-1))
      }
      await agent.ctx.sessions.flush(agent.session)
      signal.throwIfAborted()
      this.journal.clear.run(id)
      if (messages.length) agent.wake()
    })
  }

  async refreshSearch(id) {
    const search = this.registry.ctx.get('sessionSearch')
    if (!search?.capabilities().enabled) return
    // A session-scoped read reconciles the stored revision before live events
    // can reuse this ID's previous indexing cursor. Only the title needs scanning.
    try {
      await search.searchSession({ sessionId: id, query: id, fields: ['title'], limit: 1 })
    } catch (error) {
      this.registry.ctx.logger.warn(`无法刷新会话 ${id} 的搜索索引：${error}`)
    }
  }

  async restore(agent, expected, { turnId, side, messages = [], family }) {
    const { id, session } = agent
    const { registry, journal, store } = this
    const prior = registry.owned.get(id)
    if (prior?.handle.agent !== agent || this.switching.has(id) || busy(agent)) throw new Error('会话正在处理其他请求。')
    if (session.header.origin === 'subagent') throw new Error('请在主会话中切换回复。')
    const current = store.checkpoint(id)
    if (current.revision !== expected.revision || current.end !== expected.end || session.seq !== current.end) {
      throw new Error('会话已更新，请刷新后重试。')
    }
    const latest = journal.current(id)
    if (!latest) {
      throw new Error('最近一轮没有完整的恢复点，已保留当前会话。')
    }
    const target = journal.point(id, turnId, side)
    store.validatePoint(id, target.point)
    const lease = this.participants.acquire(agent)
    this.switching.add(id)
    try {
      const changes = transitions(lease.bindings, JSON.parse(latest.after_state), target.state)
      const preset = prior.presets?.presetForSession(session)
      const setup = preset ? async ctx => {
        installModelSelection(ctx)
        await prior.presets.mount(ctx, preset)
      } : prior.setup
      const restart = () => prior.restart({ resumeSessionId: id, agentOptions: prior.agentOptions, setup })
      for (const other of registry.list()) {
        if (other !== agent && busy(other) && (other.session.header.parentSession === id ||
            (changes.length && other.session.header.cwd === session.header.cwd))) {
          throw new Error('子任务或其他会话仍在运行，请等它结束再切换。')
        }
      }
      await agent.runMaintenance(async signal => {
        const tail = await session.readEvents(latest.finish)
        signal.throwIfAborted()
        if (tail.some(event => event.type === 'turn/start')) throw new Error('最近一轮没有完整的恢复点，已保留当前会话。')
      })
      if (busy(agent) || session.seq !== current.end) throw new Error('会话有新的输入，请重试。')
      await prior.handle.dispose()
      const plan = { source: current.revision, transitions: changes, applied: 0, messages, family }
      try {
        if (store.checkpoint(id).end !== current.end) throw new Error('会话关闭时收到新消息，已取消切换。')
        journal.write(id, plan)
        for (const change of changes) {
          plan.applied++
          journal.write(id, plan)
          try {
            await lease.bindings.get(change.name).participant.restore(change.key, change.from, change.to)
          } catch (error) {
            // A rejected restore leaves its input intact. Never overwrite an
            // unexpected external edit by treating it as a completed restore.
            if (!error.recoveryRequired) {
              plan.applied--
              journal.write(id, plan)
            }
            throw error
          }
        }
        store.select(id, target.point)
      } catch (error) {
        await undo(journal, id, lease.bindings, plan)
        await restart()
        throw error
      }
      await this.refreshSearch(id)
      lease.release()
      await restart()
      return store.checkpoint(id)
    } finally {
      lease.release()
      this.switching.delete(id)
    }
  }
}

export default class RevisableAgents extends AgentRegistry {
  static inject = [...AgentRegistry.inject, 'sessionPersistence']
  owned = new Map()

  constructor(ctx) {
    super(ctx)
    this.revisions = new SessionRevision(ctx, this)
    ctx.provide('sessionRevision', this.revisions)
    ctx.on('agent/disposed', ({ agent }) => { this.owned.delete(agent.id) })
  }

  remember(handle, { agentOptions, setup }) {
    // Capture the original Cordis owner. An RPC request's scope expires as
    // soon as it returns and must never own the replacement Agent.
    const restart = options => this.open(options)
    this.owned.set(handle.agent.id, { handle, agentOptions, setup, restart, presets: this.ctx.get('agentPresets') })
    return handle
  }

  async create(options = {}) {
    return this.remember(await super.create(options), options)
  }

  async resume(options) {
    if (this.revisions.switching.has(options.resumeSessionId)) throw new Error('会话正在恢复。')
    return this.open(options)
  }

  async open(options, data) {
    let deliver
    const setup = async (ctx, agent) => {
      const commit = await options.setup?.(ctx, agent)
      deliver = await this.revisions.prepareRecovery(agent)
      return commit
    }
    const handle = data === undefined
      ? await super.resume({ ...options, setup })
      : await super.createFromData(data, { ...options, setup })
    this.remember(handle, options)
    if (deliver) {
      try {
        await deliver()
      } catch (error) {
        await handle.dispose()
        throw error
      }
    }
    return handle
  }

  async createFromData(data, options = {}) {
    if (this.revisions.switching.has(data.header.id)) {
      await data.close()
      throw new Error('会话正在恢复。')
    }
    return this.open(options, data)
  }
}
