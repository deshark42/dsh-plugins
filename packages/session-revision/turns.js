import { capture, release } from './participants.js'

// Human messages are always replayable. Other plugins may opt in with
// registerPromptSource so their own injected messages become turns too.
export class PromptSources {
  entries = new Set()

  register(ctx, kind) {
    if (typeof kind !== 'string' || kind.length === 0) throw new Error('提示来源必须是非空字符串。')
    const entry = { kind }
    return ctx.effect(() => {
      this.entries.add(entry)
      return () => { this.entries.delete(entry) }
    }, `sessionRevision.registerPromptSource(${kind})`)
  }

  human(kind) {
    return kind === 'user' || kind === 'retry'
  }

  includes(kind) {
    if (this.human(kind)) return true
    for (const entry of this.entries) {
      if (entry.kind === kind) return true
    }
    return false
  }
}

export function observeTurns(ctx, journal, participants, sources) {
  const turns = new WeakMap()
  const previous = new WeakMap()
  const settling = new Map()

  ctx.on('session/event', (session, event) => {
    if (session.header.origin === 'subagent') return
    const last = previous.get(session)
    previous.set(session, event)
    if (event.type === 'turn/start') {
      // A prompt queued during an earlier turn is part of that turn's durable
      // prefix. The restored Agent cancels any such remaining Inbox entries.
      const start = last?.type === 'agent/inbox/spliced' && last.data.inserted.length ? last.seq : event.seq
      turns.set(session, { start, prompts: [] })
      return
    }
    const turn = turns.get(session)
    if (!turn) return
    if (event.type === 'step/start' && turn.after) {
      turn.superseded = turn.after
      turn.after = undefined
    } else if (event.type === 'user/message' && event.surfaceOp === 'append') {
      const kind = event.data.source?.kind
      if (sources.includes(kind)) {
        turn.prompts.push({ id: event.data.id, seq: event.seq, kind, human: sources.human(kind) })
      }
    } else if (event.type === 'assistant/message' && event.surfaceOp === 'append' && !event.data.interrupted) {
      turn.reply = event.data.message.id
    } else if (event.type === 'turn/end') {
      turns.delete(session)
      if (!turn.lease) return
      if (!turn.before) return turn.lease.release()
      if (turn.after) {
        try {
          journal.record(session.id, turn, event)
        } finally {
          turn.lease.release()
        }
      } else {
        // Aborted and failed requests skip turn-stopping. Keep their changes
        // guarded and wait for this capture before another turn or a restore.
        const task = capture(turn.lease.bindings).then(async states => {
          turn.after = states
          journal.record(session.id, turn, event)
          if (turn.superseded) await release(turn.lease.bindings, turn.superseded)
        }).finally(() => {
          turn.lease.release()
          settling.delete(session.id)
        })
        settling.set(session.id, task)
        return task
      }
    }
  })

  ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    const turn = turns.get(agent.session)
    if (turn && step === 1) {
      await settling.get(agent.id)
      signal.throwIfAborted()
      turn.lease = participants.acquire(agent)
      turn.before = await capture(turn.lease.bindings)
    }
    return next()
  })

  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    const turn = turns.get(agent.session)
    if (!turn?.lease || signal.aborted) return
    const { bindings } = turn.lease
    turn.after = await capture(bindings)
    if (turn.superseded) {
      await release(bindings, turn.superseded)
      turn.superseded = undefined
    }
  })

  ctx.effect(() => async () => { await Promise.all(settling.values()) }, 'sessionRevision.settle')
  return settling
}
