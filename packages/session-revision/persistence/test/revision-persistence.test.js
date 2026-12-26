import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionReadOnlyError,
} from '@deepseek-ai/dsh-session-persistence'
import RevisionStore from '../index.js'

const roots = []

after(async () => {
  await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })))
})

function header(id, seeded = false) {
  return { version: SESSION_FORMAT_VERSION, id, createdAt: 1000, isSeeded: seeded, cwd: '/work' }
}

function turnStart(seq, turn = 1) {
  return { type: 'turn/start', seq, time: seq + 1, data: { turn } }
}

function turnEnd(seq, turn = 1) {
  return { type: 'turn/end', seq, time: seq + 1, data: { turn, reason: { kind: 'completed' } } }
}

function turn(seq, count = 2) {
  return [turnStart(seq), turnEnd(seq + 1)].slice(0, count)
}

function sequences(result) {
  return result.events.map(event => event.seq)
}

async function mount(root) {
  const ctx = new Context()
  const fiber = await ctx.plugin(RevisionStore, { root })
  return { ctx, fiber, store: ctx.sessionPersistence }
}

async function freshRoot() {
  const root = await mkdtemp(join(tmpdir(), 'revision-persistence-'))
  roots.push(root)
  return root
}

describe('revision persistence', () => {
  it('persists append-only events synchronously and materializes on first write', async () => {
    const root = await freshRoot()
    const { fiber, store } = await mount(root)
    try {
      const writer = await store.create(header('sync'))
      assert.deepEqual(store.checkpoint('sync'), { revision: 1, end: 0 })
      await writer.append(turn(0))
      assert.deepEqual(store.checkpoint('sync'), { revision: 1, end: 2 })
      const reader = await store.open('sync', 'read')
      assert.deepEqual((await reader.read(0, 1)).events.map(event => event.seq), [0])
      assert.deepEqual(sequences(await reader.read()), [0, 1])
      await reader.close()
      await writer.close()

      const snapshot = await store.stat('sync')
      assert.equal(snapshot.eventCount, 2)
      assert.equal(snapshot.header.id, 'sync')
      assert.equal(snapshot.formatStatus, 'current')
      assert.equal((await store.list()).length, 1)
    } finally {
      await fiber.dispose()
    }
  })

  it('erases a never-written create and keeps the next sequence after restart', async () => {
    const root = await freshRoot()
    const first = await mount(root)
    const pending = await first.store.create(header('pending'))
    assert.equal((await first.store.stat('pending')).eventCount, 0)
    await pending.close()
    assert.equal(await first.store.stat('pending'), undefined)
    await first.fiber.dispose()

    const second = await mount(root)
    try {
      assert.equal(await second.store.stat('pending'), undefined)
      const writer = await second.store.create(header('continued'))
      await writer.append([turnStart(0)])
      await writer.close()
    } finally {
      await second.fiber.dispose()
    }

    const third = await mount(root)
    try {
      const writer = await third.store.open('continued', 'write')
      await writer.append([turnEnd(1)])
      assert.deepEqual(sequences(await writer.read()), [0, 1])
      await writer.close()
    } finally {
      await third.fiber.dispose()
    }
  })

  it('keeps a flushed empty session and rejects a second live writer or read-handle writes', async () => {
    const root = await freshRoot()
    const { fiber, store } = await mount(root)
    try {
      const writer = await store.create(header('owner'))
      await assert.rejects(() => store.create(header('owner')), SessionAlreadyExistsError)
      await writer.flush()
      await assert.rejects(() => store.open('owner', 'write'), SessionAlreadyOwnedError)
      const reader = await store.open('owner', 'read')
      await assert.rejects(() => reader.append([]), SessionReadOnlyError)
      await writer.close()
      await reader.close()
      assert.equal((await store.stat('owner')).eventCount, 0)
    } finally {
      await fiber.dispose()
    }
  })

  it('creates immutable revisions by selecting a validated point', async () => {
    const root = await freshRoot()
    const { fiber, store } = await mount(root)
    try {
      const writer = await store.create(header('revisions'))
      await writer.append([...turn(0), ...turn(2)])
      const first = store.checkpoint('revisions')
      const firstRevision = first.revision
      assert.equal(first.end, 4)
      await writer.append(turn(4))
      assert.equal(store.checkpoint('revisions').end, 6)
      await writer.close()

      store.validatePoint('revisions', { revision: firstRevision, end: 4 })
      assert.throws(() => store.validatePoint('other', { revision: firstRevision, end: 4 }), /not found/)
      assert.throws(() => store.validatePoint('revisions', { revision: firstRevision, end: 7 }), /exceeds/)
      assert.throws(() => store.validatePoint('revisions', { revision: 99, end: 1 }), /does not belong/)

      const selected = store.select('revisions', { revision: firstRevision, end: 4 })
      assert.equal(selected.end, 4)
      assert.ok(selected.revision > firstRevision)
      const reader = await store.open('revisions', 'read')
      assert.deepEqual(sequences(await reader.read()), [0, 1, 2, 3])
      await reader.close()

      const writer2 = await store.open('revisions', 'write')
      await writer2.append(turn(4))
      assert.deepEqual(sequences(await writer2.read()), [0, 1, 2, 3, 4, 5])
      assert.deepEqual(store.lineage('revisions').map(point => point.end), [6, 4])
      assert.throws(() => store.select('revisions', { revision: selected.revision, end: 4 }), SessionAlreadyOwnedError)
      await writer2.close()
    } finally {
      await fiber.dispose()
    }
  })

  it('bounds every ancestor end through the full revision chain', async () => {
    const root = await freshRoot()
    const { fiber, store } = await mount(root)
    try {
      const writer = await store.create(header('chain'))
      await writer.append([...turn(0), ...turn(2), ...turn(4), ...turn(6)])
      const full = store.checkpoint('chain')
      await writer.close()

      const short = store.select('chain', { revision: full.revision, end: 2 })
      const writer2 = await store.open('chain', 'write')
      await writer2.append([...turn(2), ...turn(4), ...turn(6)])
      await writer2.close()

      const pinned = await store.open('chain', 'read')
      const branch = store.select('chain', { revision: short.revision, end: 6 })
      assert.equal(branch.end, 6)
      assert.deepEqual(store.lineage('chain').map(point => point.end), [6, 6, 2])
      assert.deepEqual(sequences(await pinned.read()), [0, 1, 2, 3, 4, 5, 6, 7])
      const reader = await store.open('chain', 'read')
      assert.deepEqual(sequences(await reader.read()), [0, 1, 2, 3, 4, 5])
      await reader.close()
      await pinned.close()
    } finally {
      await fiber.dispose()
    }
  })

  it('shares the parent prefix instead of copying its events', async () => {
    const root = await freshRoot()
    const { fiber, store } = await mount(root)
    try {
      const parent = await store.create(header('shared-parent'))
      await parent.append([...turn(0), ...turn(2)])
      await parent.close()

      const child = await store.create(header('shared-child', true), {
        inheritedEventCount: 2,
        parentSource: { sessionId: 'shared-parent', endSeq: 2, continuation: [...turn(2), ...turn(4)] },
      })
      assert.equal(child.inheritedEventCount, 2)
      assert.deepEqual(sequences(await child.read()), [0, 1, 2, 3, 4, 5])

      const revision = store.db.prepare(`SELECT r.parent, r.start, r.n,
        (SELECT count(*) FROM events WHERE rev = r.id) AS stored FROM revisions r
        JOIN sessions s ON s.active = r.id WHERE s.id = ?`).get('shared-child')
      const parentRevision = store.db.prepare('SELECT active FROM sessions WHERE id = ?').get('shared-parent').active
      assert.equal(revision.parent, parentRevision)
      assert.equal(revision.start, 2)
      assert.equal(revision.stored, 4)

      // Later parent writes stay behind the child's cut.
      const later = await store.open('shared-parent', 'write')
      await later.append(turn(4))
      await later.close()
      assert.deepEqual(sequences(await child.read()), [0, 1, 2, 3, 4, 5])
      assert.deepEqual(store.lineage('shared-child').map(point => point.end), [6, 2])
      await child.close()
    } finally {
      await fiber.dispose()
    }
  })

  it('reads a fork of a fork through the shared ancestor chain', async () => {
    const root = await freshRoot()
    const { fiber, store } = await mount(root)
    try {
      const root0 = await store.create(header('chain-root'))
      await root0.append(turn(0))
      await root0.close()

      const middle = await store.create(header('chain-mid', true), {
        inheritedEventCount: 2,
        parentSource: { sessionId: 'chain-root', endSeq: 2, continuation: turn(2) },
      })
      await middle.close()

      const leaf = await store.create(header('chain-leaf', true), {
        inheritedEventCount: 4,
        parentSource: { sessionId: 'chain-mid', endSeq: 4, continuation: turn(4) },
      })
      assert.deepEqual(sequences(await leaf.read()), [0, 1, 2, 3, 4, 5])
      assert.deepEqual(store.lineage('chain-leaf').map(point => point.end), [6, 4])
      const stored = store.db.prepare('SELECT count(*) AS stored FROM events WHERE rev = ?').get(leaf.revision)
      assert.equal(stored.stored, 2)
      await leaf.close()
    } finally {
      await fiber.dispose()
    }
  })

  it('stores a fork with an empty continuation as its shared prefix', async () => {
    const root = await freshRoot()
    const { fiber, store } = await mount(root)
    try {
      const parent = await store.create(header('cut-source'))
      await parent.append(turn(0))
      await parent.close()

      const child = await store.create(header('cut-child', true), {
        inheritedEventCount: 2,
        parentSource: { sessionId: 'cut-source', endSeq: 2, continuation: [] },
      })
      assert.deepEqual(sequences(await child.read()), [0, 1])
      await child.close()

      const reader = await store.open('cut-child', 'read')
      assert.deepEqual(sequences(await reader.read()), [0, 1])
      await reader.close()
      assert.equal((await store.stat('cut-child')).eventCount, 2)
    } finally {
      await fiber.dispose()
    }
  })

  it('drains a live parent writer before sharing its prefix', async () => {
    const root = await freshRoot()
    const { fiber, store } = await mount(root)
    try {
      const parent = await store.create(header('live-parent'))
      await parent.append(turn(0))
      const child = await store.create(header('live-child', true), {
        inheritedEventCount: 2,
        parentSource: { sessionId: 'live-parent', endSeq: 2, continuation: turn(2) },
      })
      assert.deepEqual(sequences(await child.read()), [0, 1, 2, 3])
      await child.close()
      await parent.close()
    } finally {
      await fiber.dispose()
    }
  })

  it('refuses a fork that overruns its parent, mismatches its cut, or breaks contiguity', async () => {
    const root = await freshRoot()
    const { fiber, store } = await mount(root)
    try {
      const parent = await store.create(header('source'))
      await parent.append(turn(0))
      await parent.close()

      await assert.rejects(store.create(header('overrun', true), {
        inheritedEventCount: 4,
        parentSource: { sessionId: 'source', endSeq: 4, continuation: [] },
      }), error => error.name === 'HarnessError' && error.code === 'SESSION_FORK_PREFIX_NOT_PERSISTED')

      // The seeded cut is checked before the parent is read, so a missing parent reports the mismatch.
      await assert.rejects(store.create(header('mismatch', true), {
        inheritedEventCount: 2,
        parentSource: { sessionId: 'missing', endSeq: 1, continuation: [] },
      }), error => error.name === 'HarnessError' && error.code === 'SESSION_FORK_INHERITED_COUNT_MISMATCH')

      await assert.rejects(store.create(header('gap', true), {
        inheritedEventCount: 2,
        parentSource: { sessionId: 'source', endSeq: 2, continuation: [turnStart(4)] },
      }), /expected 2 at index 0/)

      await assert.rejects(store.create(header('orphan', true), {
        inheritedEventCount: 0,
        parentSource: { sessionId: 'missing', endSeq: 0, continuation: [] },
      }), /not found/)

      await assert.rejects(store.create(header('bad-cut', true), {
        inheritedEventCount: 1,
        parentSource: { sessionId: 'source', endSeq: -1, continuation: [] },
      }), /non-negative safe integer/)

      for (const id of ['overrun', 'mismatch', 'gap', 'orphan', 'bad-cut']) {
        assert.equal(await store.stat(id), undefined)
      }
    } finally {
      await fiber.dispose()
    }
  })

  it('refuses an inherited cut that does not belong to the header', async () => {
    const root = await freshRoot()
    const { fiber, store } = await mount(root)
    try {
      await assert.rejects(store.create(header('unseeded'), { inheritedEventCount: 2 }), /must be 0/)
      await assert.rejects(store.create(header('seedless', true)), /requires an inherited event count/)
      assert.equal(await store.stat('unseeded'), undefined)
      assert.equal(await store.stat('seedless'), undefined)
    } finally {
      await fiber.dispose()
    }
  })

  it('refuses an already-cancelled create or fork before storing anything', async () => {
    const root = await freshRoot()
    const { fiber, store } = await mount(root)
    try {
      const signal = AbortSignal.abort()
      await assert.rejects(store.create(header('cancelled'), { signal }), { name: 'AbortError' })
      await assert.rejects(store.create(header('cancelled-fork', true), {
        inheritedEventCount: 2,
        signal,
        parentSource: { sessionId: 'source', endSeq: 2, continuation: [] },
      }), { name: 'AbortError' })
      assert.equal(await store.stat('cancelled'), undefined)
      assert.equal(await store.stat('cancelled-fork'), undefined)
      await assert.rejects(store.open('cancelled', 'read'), /not found/)
    } finally {
      await fiber.dispose()
    }
  })

  it('routes live events into the active writer before later listeners run', async () => {
    const root = await freshRoot()
    const { ctx, fiber, store } = await mount(root)
    try {
      store.db.exec('CREATE TABLE journal (session TEXT NOT NULL, end INTEGER NOT NULL)')
      const writer = await store.create(header('live'))
      const observed = []
      ctx.on('session/event', (session) => {
        const end = store.checkpoint(session.id).end
        store.db.prepare('INSERT INTO journal (session, end) VALUES (?, ?)').run(session.id, end)
        observed.push(end)
      })
      ctx.emit('session/event', { id: 'live' }, turnStart(0))
      ctx.emit('session/event', { id: 'live' }, turnEnd(1))
      assert.deepEqual(observed, [1, 2])
      assert.deepEqual(sequences(await writer.read()), [0, 1])
      await ctx.parallel('session/flush', { id: 'live' })
      ctx.emit('session/disposed', { id: 'live' })
      await assert.rejects(() => writer.append(turn(2)), /closed handle/i)
    } finally {
      await fiber.dispose()
    }
  })

  it('refuses unknown vocabulary without claiming write ownership', async () => {
    const root = await freshRoot()
    const { fiber, store } = await mount(root)
    try {
      const writer = await store.create(header('unknown'))
      await writer.append([{ type: 'mystery/event', seq: 0, time: 1, data: {} }])
      await writer.close()
      await assert.rejects(() => store.open('unknown', 'write'), SessionFormatUnsupportedError)
      await assert.rejects(() => store.open('unknown', 'write'), SessionFormatUnsupportedError)
      const reader = await store.open('unknown', 'read')
      await assert.rejects(() => reader.read(), SessionFormatUnsupportedError)
      await reader.close()
    } finally {
      await fiber.dispose()
    }
  })

  it('rejects noncontiguous and non-JSON batches without advancing the cursor', async () => {
    const root = await freshRoot()
    const { fiber, store } = await mount(root)
    try {
      const writer = await store.create(header('bad-batches'))
      await assert.rejects(() => writer.append([turnStart(4)]), /expected 0 at index 0/)
      await assert.rejects(() => writer.append([{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1n } }]), /losslessly JSON-serializable/)
      assert.equal(store.checkpoint('bad-batches').end, 0)
      await writer.append(turn(0))
      assert.equal(store.checkpoint('bad-batches').end, 2)
      await writer.close()
    } finally {
      await fiber.dispose()
    }
  })

  it('holds an exclusive root claim for the lifetime of the backend', async () => {
    const root = await freshRoot()
    const first = await mount(root)
    try {
      await assert.rejects(() => mount(root), /already in use/)
    } finally {
      await first.fiber.dispose()
    }
    const second = await mount(root)
    try {
      assert.equal((await second.store.list()).length, 0)
    } finally {
      await second.fiber.dispose()
    }
  })

  it('reports and refuses deletion of stored sessions', async () => {
    const root = await freshRoot()
    const { fiber, store } = await mount(root)
    try {
      assert.deepEqual(store.capabilities(), { delete: false })
      await assert.rejects(store.reserveDeletion('anything'), error =>
        error.name === 'HarnessError' && error.code === 'SESSION_DELETE_UNSUPPORTED' && /cannot be deleted/.test(error.message))
    } finally {
      await fiber.dispose()
    }
  })

  it('publishes one stable store identity across restarts', async () => {
    const root = await freshRoot()
    const first = await mount(root)
    const identity = first.store.persistenceId
    await first.fiber.dispose()
    assert.equal(typeof identity, 'string')
    assert.match(identity, /revision-sqlite/)
    const second = await mount(root)
    try {
      assert.equal(second.store.persistenceId, identity)
    } finally {
      await second.fiber.dispose()
    }
    const other = await mount(await freshRoot())
    try {
      assert.notEqual(other.store.persistenceId, identity)
    } finally {
      await other.fiber.dispose()
    }
  })

  it('announces durable changes to derived indexes exactly once per change', async () => {
    const root = await freshRoot()
    const { ctx, fiber, store } = await mount(root)
    try {
      const batches = []
      ctx.on('session-persistence/flush', ids => { batches.push([...ids]) })
      const writer = await store.create(header('changes'))
      store.drainFlushed()
      assert.deepEqual(batches, [])

      await writer.flush()
      store.drainFlushed()
      assert.deepEqual(batches, [['changes']])

      batches.length = 0
      await writer.append(turn(0))
      store.drainFlushed()
      assert.deepEqual(batches, [['changes']])

      batches.length = 0
      const point = store.checkpoint('changes')
      await writer.close()
      store.select('changes', { revision: point.revision, end: 2 })
      store.drainFlushed()
      assert.deepEqual(batches, [['changes']])
    } finally {
      await fiber.dispose()
    }
  })

  it('announces a fork once its inherited history is stored', async () => {
    const root = await freshRoot()
    const { ctx, fiber, store } = await mount(root)
    try {
      const parent = await store.create(header('fork-parent'))
      await parent.append(turn(0))
      await parent.close()

      const batches = []
      ctx.on('session-persistence/flush', ids => { batches.push([...ids]) })
      const child = await store.create(header('fork-child', true), {
        inheritedEventCount: 2,
        parentSource: { sessionId: 'fork-parent', endSeq: 2, continuation: turn(2) },
      })
      store.drainFlushed()
      assert.deepEqual(batches, [['fork-child']])
      await child.close()
    } finally {
      await fiber.dispose()
    }
  })

  it('leaves live events to the live observer instead of the flush channel', async () => {
    const root = await freshRoot()
    const { ctx, fiber, store } = await mount(root)
    try {
      const batches = []
      ctx.on('session-persistence/flush', ids => { batches.push([...ids]) })
      const writer = await store.create(header('live-only'))
      store.drainFlushed()
      batches.length = 0

      ctx.emit('session/event', { id: 'live-only' }, turnStart(0))
      ctx.emit('session/event', { id: 'live-only' }, turnEnd(1))
      await ctx.parallel('session/flush', { id: 'live-only' })
      store.drainFlushed()
      assert.deepEqual(batches, [])
      assert.deepEqual(sequences(await writer.read()), [0, 1])
      await writer.close()
    } finally {
      await fiber.dispose()
    }
  })

  it('propagates a durability failure through the flush channel', async () => {
    const root = await freshRoot()
    const { ctx, fiber, store } = await mount(root)
    try {
      const writer = await store.create(header('unflushed'))
      await writer.append(turn(0))
      const materialize = store.storage.materialize
      store.storage.materialize = () => { throw new Error('disk full') }
      await assert.rejects(ctx.parallel('session/flush', { id: 'unflushed' }), error =>
        error instanceof AggregateError && error.errors.some(failure => String(failure).includes('disk full')))
      await assert.rejects(store.flush(), /session persistence flush failed/)
      store.storage.materialize = materialize
      await writer.flush()
      await writer.close()
    } finally {
      await fiber.dispose()
    }
  })

  it('surfaces a live append failure at the next durability barrier', async () => {
    const root = await freshRoot()
    const { ctx, fiber, store } = await mount(root)
    try {
      const writer = await store.create(header('faulted'))
      const append = store.storage.append
      store.storage.append = () => { throw new Error('disk full') }
      ctx.emit('session/event', { id: 'faulted' }, turnStart(0))
      store.storage.append = append
      await assert.rejects(ctx.parallel('session/flush', { id: 'faulted' }), error =>
        error instanceof AggregateError && error.errors.some(failure => failure.message === 'disk full'))
      await assert.rejects(writer.append(turn(1)), /disk full/)
    } finally {
      await fiber.dispose()
    }
  })
})
