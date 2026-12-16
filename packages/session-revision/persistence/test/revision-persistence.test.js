import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import {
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
    const { ctx, fiber, store } = await mount(root)
    try {
      const writer = await store.create(header('sync'))
      assert.deepEqual(store.checkpoint('sync'), { revision: 1, end: 0 })
      await writer.append(turn(0))
      assert.deepEqual(store.checkpoint('sync'), { revision: 1, end: 2 })
      const reader = await store.open('sync', 'read')
      assert.deepEqual((await reader.read(0, 1)).events.map(event => event.seq), [0])
      assert.deepEqual((await reader.read()).events.map(event => event.seq), [0, 1])
      await reader.close()
      await writer.close()

      const snapshot = await store.stat('sync')
      assert.equal(snapshot.eventCount, 2)
      assert.equal(snapshot.header.id, 'sync')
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
      assert.deepEqual((await writer.read()).events.map(event => event.seq), [0, 1])
      await writer.close()
    } finally {
      await third.fiber.dispose()
    }
  })

  it('keeps a flushed empty session and rejects a second live writer or read-handle writes', async () => {
    const root = await freshRoot()
    const { ctx, fiber, store } = await mount(root)
    try {
      const writer = await store.create(header('owner'))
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
      assert.deepEqual((await reader.read()).events.map(event => event.seq), [0, 1, 2, 3])
      await reader.close()

      const writer2 = await store.open('revisions', 'write')
      await writer2.append(turn(4))
      assert.deepEqual((await writer2.read()).events.map(event => event.seq), [0, 1, 2, 3, 4, 5])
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
      assert.deepEqual((await pinned.read()).events.map(event => event.seq), [0, 1, 2, 3, 4, 5, 6, 7])
      const reader = await store.open('chain', 'read')
      assert.deepEqual((await reader.read()).events.map(event => event.seq), [0, 1, 2, 3, 4, 5])
      await reader.close()
      await pinned.close()
    } finally {
      await fiber.dispose()
    }
  })

  it('resolves a fork prefix through parent revisions and bounds lineage by the inherited cut', async () => {
    const root = await freshRoot()
    const { fiber, store } = await mount(root)
    try {
      const parent = await store.create(header('parent'))
      const parentEvents = [...turn(0), ...turn(2), ...turn(4)]
      await parent.append(parentEvents)
      await parent.close()

      const child = await store.create(header('child', true), {
        inheritedEventCount: 4,
        parentSource: { sessionId: 'parent', endSeq: 4, events: parentEvents },
      })
      assert.equal(child.inheritedEventCount, 4)
      assert.deepEqual((await child.read()).events.map(event => event.seq), [0, 1, 2, 3, 4, 5])
      assert.equal(store.checkpoint('child').end, 6)
      const lineage = store.lineage('child')
      assert.deepEqual(lineage.map(point => point.end), [6, 4])
      await child.close()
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
      assert.deepEqual((await writer.read()).events.map(event => event.seq), [0, 1])
      ctx.emit('session/flush', { id: 'live' })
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
})
