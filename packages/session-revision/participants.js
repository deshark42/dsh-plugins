import { scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope'

export class Participants {
  entries = new Set()
  owners = new Map()

  constructor(journal) {
    this.journal = journal
  }

  register(ctx, name, participant) {
    const entry = { name, participant, scope: scopeOf(ctx) }
    return ctx.effect(() => {
      this.entries.add(entry)
      return () => { this.entries.delete(entry) }
    }, `sessionRevision.register(${name})`)
  }

  forAgent(agent) {
    const scopes = scopeChainOf(scopeOf(agent.ctx))
    const bindings = new Map()
    for (const { name, participant, scope } of this.entries) {
      if (scope !== undefined && !scopes.includes(scope)) continue
      const key = participant.key(agent.session)
      if (key === undefined) continue
      if (bindings.has(name)) throw new Error(`重复的会话恢复服务 ${name}。`)
      bindings.set(name, { name, key, participant })
    }
    return bindings
  }

  acquire(agent) {
    const bindings = this.forAgent(agent)
    const keys = new Set(Array.from(bindings.values(), binding => binding.key))
    for (const key of keys) {
      if (this.owners.has(key)) throw new Error(`另一个会话正在使用 ${key}，请稍后再试。`)
      const pending = this.journal.reservation.get(agent.id, key)
      if (pending) throw new Error(`请先打开会话 ${pending.session}，完成 ${key} 的恢复。`)
    }
    for (const key of keys) this.owners.set(key, agent.id)
    return {
      bindings,
      release: () => {
        for (const key of keys) this.owners.delete(key)
        keys.clear()
      },
    }
  }
}

export async function capture(bindings) {
  const states = []
  try {
    for (const { name, key, participant } of bindings.values()) {
      states.push({ name, key, value: await participant.capture(key) })
    }
    return states
  } catch (error) {
    await release(bindings, states)
    throw error
  }
}

// A participant that only snapshots a plain value has nothing to release.
export async function release(bindings, states) {
  for (const { name, key, value } of states) await bindings.get(name).participant.release?.(key, value)
}

export function transitions(bindings, from, to) {
  if (from.length !== bindings.size || to.length !== bindings.size) throw new Error('工作区恢复服务已改变，无法切换这段历史。')
  return from.map(({ name, key, value }) => {
    const target = to.find(item => item.name === name && item.key === key)
    if (!target || bindings.get(name)?.key !== key) throw new Error(`恢复点与当前工作区不匹配。请检查 ${name}。`)
    return { name, key, from: value, to: target.value }
  })
}

// The active SQLite revision is the commit decision. Before it changes, undo
// completed participants in reverse order, including a possibly interrupted one.
export async function undo(journal, id, bindings, plan) {
  while (plan.applied > 0) {
    const { name, key, from, to } = plan.transitions[plan.applied - 1]
    const binding = bindings.get(name)
    if (binding?.key !== key) throw new Error(`恢复中断，需要原来的 ${name} 工作区。`)
    const { participant } = binding
    const restore = participant.recover ?? participant.restore
    await restore.call(participant, key, to, from)
    plan.applied--
    journal.write(id, plan)
  }
  journal.clear.run(id)
}
