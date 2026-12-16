import { isAbsolute, resolve } from 'node:path'
import {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionHandleClosedError,
  SessionPersistence,
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  assertContiguous,
  assertStoredId,
  assertVersion,
  materializeAppendBatch,
  materializeCreateHeader,
  validateStoredEvents,
} from '@deepseek-ai/dsh-session-persistence'
import { RevisionHandle } from './handle.js'
import { RevisionStorage } from './storage.js'

function forkPrefixError(sessionId, endSeq) {
  const error = new Error(`parent session "${sessionId}" is not persisted through ${endSeq} events`)
  error.code = 'SESSION_FORK_PREFIX_NOT_PERSISTED'
  return error
}

function decodeHeader(id, row) {
  try {
    return Object.freeze(JSON.parse(row.header))
  } catch (error) {
    throw new SessionPersistenceCorruptionError(`session "${id}" has an undecodable header`, { cause: error })
  }
}

function snapshot(row) {
  return {
    header: decodeHeader(row.id, row),
    formatStatus: 'current',
    revision: SessionPersistenceRevision(`${row.active}:${row.n}`),
    eventCount: Number(row.n),
  }
}

/**
 * Session persistence with immutable, versioned log prefixes and an active
 * revision selection, plus one synchronous extension API for host-side markers.
 */
export class RevisionStore extends SessionPersistence {
  _disposed = false

  constructor(ctx, config = {}) {
    super(ctx)
    const configured = config.root
    if (typeof configured !== 'string' || !isAbsolute(configured)) {
      throw new TypeError('revision persistence root must be an absolute path')
    }
    this.root = resolve(configured)
    this.storage = new RevisionStorage(this.root)
    this.db = this.storage.db
    this.writers = new Map()
    ctx.on('session/event', (session, event) => this._liveEvent(session, event))
    ctx.on('session/flush', session => this._liveFlush(session))
    ctx.on('session/disposed', session => this._liveDispose(session))
    ctx.effect(() => () => this._dispose())
  }

  _check() {
    if (this._disposed) throw new Error('revision persistence is disposed')
  }

  _liveEvent(session, event) {
    const writer = this.writers.get(session.id)
    if (writer === undefined) return
    try {
      writer.receive(event)
    } catch (error) {
      this.ctx.logger.error(`revision persistence failed for ${session.id}: ${String(error)}`)
    }
  }

  _liveFlush(session) {
    const writer = this.writers.get(session.id)
    if (writer === undefined) return
    void writer.flush().catch((error) => {
      this.ctx.logger.error(`revision persistence flush failed for ${session.id}: ${String(error)}`)
    })
  }

  _liveDispose(session) {
    const writer = this.writers.get(session.id)
    if (writer === undefined) return
    void writer.close().catch((error) => {
      this.ctx.logger.error(`revision persistence close failed for ${session.id}: ${String(error)}`)
    })
  }

  _dispose() {
    if (this._disposed) return
    this._disposed = true
    for (const writer of this.writers.values()) writer.dispose()
    this.writers.clear()
    this.storage.close()
  }

  async create(header, options = {}) {
    this._check()
    options.signal?.throwIfAborted()
    const meta = materializeCreateHeader(header)
    const id = meta.id
    if (this.storage.session(id) !== undefined || this.writers.has(id)) throw new SessionAlreadyExistsError(id)
    const inherited = options.inheritedEventCount ?? 0
    if (!Number.isSafeInteger(inherited) || inherited < 0) {
      throw new TypeError('inherited event count must be a non-negative safe integer')
    }

    let parent = null
    let start = 0
    let end = 0
    let materialized = false
    let events = []
    if (options.parentSource !== undefined) {
      const source = options.parentSource
      const parentWriter = this.writers.get(source.sessionId)
      if (parentWriter !== undefined) await parentWriter.flush()
      this._check()
      options.signal?.throwIfAborted()
      const parentRow = this.storage.session(source.sessionId)
      if (parentRow === undefined) throw new SessionPersistenceNotFoundError(source.sessionId)
      if (!Number.isSafeInteger(source.endSeq) || source.endSeq < 0) {
        throw new TypeError('parent source endSeq must be a non-negative safe integer')
      }
      const parentRevision = this.storage.revision(parentRow.active)
      if (parentRevision === undefined || source.endSeq > parentRevision.n) {
        throw forkPrefixError(source.sessionId, source.endSeq)
      }
      if (inherited > source.endSeq) {
        throw new RangeError(`inherited event count ${inherited} exceeds parent source prefix ${source.endSeq}`)
      }
      assertContiguous(id, source.events, 0)
      if (source.endSeq > source.events.length) {
        throw new RangeError(`parent source prefix ${source.endSeq} exceeds ${source.events.length} provided events`)
      }
      events = materializeAppendBatch(source.events.slice(source.endSeq))
      assertContiguous(id, events, source.endSeq)
      start = source.endSeq
      end = start + events.length
      materialized = true
      if (start > 0) parent = parentRevision.id
    }

    const revision = this.storage.create({ id, header: meta, inherited, parent, start, end, materialized, events })
    if (revision === undefined) throw new SessionAlreadyExistsError(id)
    try {
      return await this.open(id, 'write')
    } catch (error) {
      if (!this.writers.has(id)) this.storage.erase(id)
      throw error
    }
  }

  async open(id, access, options = {}) {
    this._check()
    options.signal?.throwIfAborted()
    if (access !== 'read' && access !== 'write') throw new TypeError(`invalid session access "${access}"`)
    const row = this.storage.session(id)
    if (row === undefined) throw new SessionPersistenceNotFoundError(id)
    if (access === 'write' && this.writers.has(id)) throw new SessionAlreadyOwnedError(id)
    const header = decodeHeader(id, row)
    assertStoredId(id, header)
    assertVersion(header, this.storage.location)
    const revision = this.storage.revision(row.active)
    if (revision === undefined) {
      throw new SessionPersistenceCorruptionError(`session "${id}" has no active revision`, {})
    }
    if (access === 'write') {
      const events = this.storage.read(revision.id, 0, revision.n)
      if (events.length !== revision.n) {
        throw new SessionPersistenceCorruptionError(`session "${id}" is missing committed events`, {})
      }
      assertContiguous(id, events, 0)
      // The shared validator adopts and freezes; a write open refuses an unknown required vocabulary.
      validateStoredEvents(header, events, this.storage.location)
    }
    const handle = new RevisionHandle({
      id,
      header,
      inheritedEventCount: Number(row.inherited),
      access,
      storage: this.storage,
      revision: revision.id,
      cursor: revision.n,
      materialized: Number(row.materialized) === 1,
      onClose: (closed) => {
        if (this.writers.get(id) === closed) this.writers.delete(id)
      },
    })
    if (access === 'write') this.writers.set(id, handle)
    return handle
  }

  async flush() {
    this._check()
    const errors = []
    await Promise.all([...this.writers.values()].map(async (writer) => {
      try {
        await writer.flush()
      } catch (error) {
        if (!(error instanceof SessionHandleClosedError)) errors.push(error)
      }
    }))
    if (errors.length !== 0) throw new AggregateError(errors, 'session persistence flush failed')
  }

  async stat(id, options = {}) {
    this._check()
    options.signal?.throwIfAborted()
    const row = this.storage.session(id)
    return row === undefined ? undefined : snapshot(row)
  }

  async list(options = {}) {
    this._check()
    options.signal?.throwIfAborted()
    return this.storage.sessions().map(row => snapshot(row))
  }

  /** Active revision and its exclusive end, safe for host marker bookkeeping. */
  checkpoint(id) {
    this._check()
    const row = this.storage.session(id)
    if (row === undefined) throw new SessionPersistenceNotFoundError(id)
    const revision = this.storage.revision(row.active)
    if (revision === undefined) throw new SessionPersistenceCorruptionError(`session "${id}" has no active revision`, {})
    return { revision: revision.id, end: revision.n }
  }

  /** Refuse a point that cannot identify a prefix of this session. */
  validatePoint(id, point) {
    this._check()
    if (point === null || typeof point !== 'object') throw new TypeError('checkpoint point must be an object')
    const { revision, end } = point
    if (!Number.isSafeInteger(revision) || revision <= 0) {
      throw new TypeError('checkpoint revision must be a positive safe integer')
    }
    if (!Number.isSafeInteger(end) || end < 0) {
      throw new TypeError('checkpoint end must be a non-negative safe integer')
    }
    if (this.storage.session(id) === undefined) throw new SessionPersistenceNotFoundError(id)
    const stored = this.storage.revisionOf(revision, id)
    if (stored === undefined) {
      throw new RangeError(`checkpoint revision ${revision} does not belong to session "${id}"`)
    }
    if (end > stored.n) {
      throw new RangeError(`checkpoint end ${end} exceeds revision ${revision} length ${stored.n}`)
    }
  }

  /** Select a point as a fresh active revision, inheriting the immutable prefix. */
  select(id, point) {
    this._check()
    if (this.writers.has(id)) throw new SessionAlreadyOwnedError(id)
    this.validatePoint(id, point)
    const revision = this.storage.select(id, point.revision, point.end)
    if (revision === undefined) throw new SessionPersistenceNotFoundError(id)
    return { revision, end: point.end }
  }

  /** Active and ancestor revisions, newest first, bounded by the inherited cut. */
  lineage(id) {
    this._check()
    const row = this.storage.session(id)
    if (row === undefined) throw new SessionPersistenceNotFoundError(id)
    const inherited = Number(row.inherited)
    const chain = this.storage.chain(row.active)
    const result = []
    let bound = Number.POSITIVE_INFINITY
    let childStart = Number.POSITIVE_INFINITY
    for (const [index, revision] of chain.entries()) {
      const end = index === 0 ? revision.n : Math.min(bound, childStart, revision.n)
      if (end === 0 || end < inherited) break
      result.push({ revision: revision.id, end })
      bound = end
      childStart = revision.start
    }
    return result
  }
}

export default RevisionStore
