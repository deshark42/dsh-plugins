import {
  SessionHandleClosedError,
  SessionPersistenceCorruptionError,
  SessionReadOnlyError,
  assertContiguous,
  materializeAppendBatch,
  validateStoredEvents,
} from '@deepseek-ai/dsh-session-persistence'

function corruption(message, cause) {
  return new SessionPersistenceCorruptionError(message, cause === undefined ? {} : { cause })
}

function safeCount(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`session ${name} must be a non-negative safe integer`)
  }
}

/**
 * One pinned view of a stored session. Read handles never own the session;
 * write handles are the process-local single mutator and append synchronously.
 */
export class RevisionHandle {
  #closed = false
  #fault
  #cursor
  #materialized

  constructor({ id, header, inheritedEventCount, access, storage, revision, cursor, materialized, onClose }) {
    this.id = id
    this.header = header
    this.inheritedEventCount = inheritedEventCount
    this.access = access
    this.revision = revision
    this.#cursor = cursor
    this.#materialized = materialized
    this.storage = storage
    this.onClose = onClose
  }

  #check(operation) {
    if (this.#closed) throw new SessionHandleClosedError(this.id, operation)
    if (operation !== 'read' && this.access !== 'write') throw new SessionReadOnlyError(this.id, operation)
    if (this.#fault !== undefined) throw this.#fault
  }

  /** Persist one live event synchronously so later listeners already observe it. */
  receive(event) {
    this.#append([event])
  }

  #append(events) {
    this.#check('append')
    const batch = materializeAppendBatch(events)
    if (batch.length === 0) return
    assertContiguous(this.id, batch, this.#cursor)
    try {
      this.#cursor = this.storage.append(this.id, this.revision, this.#cursor, batch)
      this.#materialized = true
    } catch (error) {
      this.#fault ??= error
      throw error
    }
  }

  async read(offset = 0, length, options = {}) {
    options.signal?.throwIfAborted()
    this.#check('read')
    safeCount(offset, 'read offset')
    if (length !== undefined) safeCount(length, 'read length')
    const revision = this.storage.revision(this.revision)
    if (revision === undefined) throw corruption(`session "${this.id}" active revision ${this.revision} is missing`)
    const offsetValue = offset
    const stop = length === undefined ? revision.n : Math.min(revision.n, offsetValue + length)
    let events = []
    if (offsetValue < revision.n) {
      events = this.storage.read(this.revision, offsetValue, stop)
      const expected = stop - offsetValue
      if (events.length !== expected) {
        throw corruption(`session "${this.id}" revision ${this.revision} is missing events in [${offsetValue}, ${stop})`)
      }
      assertContiguous(this.id, events, offsetValue)
    }
    return { events: validateStoredEvents(this.header, events, this.storage.location), eventState: 'shared-frozen' }
  }

  async append(events, options = {}) {
    options.signal?.throwIfAborted()
    this.#append(events)
  }

  async flush(options = {}) {
    options.signal?.throwIfAborted()
    this.#check('flush')
    this.storage.materialize(this.id)
    this.#materialized = true
  }

  async close() {
    if (this.#closed) return
    this.#closed = true
    this.onClose(this)
    let failure = this.#fault
    if (this.access === 'write' && !this.#materialized) {
      try { this.storage.erase(this.id) } catch (error) { failure ??= error }
    }
    if (failure !== undefined) throw failure
  }

  /** Backend teardown cannot await per-handle close; committed data is already synchronous. */
  dispose() {
    if (this.#closed) return
    this.#closed = true
    this.onClose(this)
    if (this.access === 'write' && !this.#materialized) {
      try { this.storage.erase(this.id) } catch {}
    }
  }

  async [Symbol.asyncDispose]() {
    await this.close()
  }
}
