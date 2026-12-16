import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { SessionOwnershipLostError, SessionPersistenceCorruptionError } from '@deepseek-ai/dsh-session-persistence'

const SCHEMA_VERSION = 1

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    header TEXT NOT NULL,
    inherited INTEGER NOT NULL,
    active INTEGER NOT NULL,
    materialized INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session TEXT NOT NULL,
    parent INTEGER,
    start INTEGER NOT NULL,
    n INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS events (
    rev INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (rev, seq)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS revisions_session ON revisions (session);
`

function corruption(message, cause) {
  return new SessionPersistenceCorruptionError(message, cause === undefined ? {} : { cause })
}

function integerRow(row) {
  return {
    id: Number(row.id),
    parent: row.parent === null ? null : Number(row.parent),
    start: Number(row.start),
    n: Number(row.n),
  }
}

/**
 * SQLite-backed revision storage. One instance owns one root directory through
 * an exclusive lifetime guard transaction; the main database is safe for a
 * caller's own auxiliary tables because the service exposes it.
 */
export class RevisionStorage {
  constructor(root) {
    this.root = root
    this.path = join(root, 'sessions.sqlite')
    this.location = { kind: 'sqlite', path: this.path }
    mkdirSync(root, { recursive: true, mode: 0o700 })
    this.guard = new DatabaseSync(join(root, 'guard.sqlite'))
    try {
      this.guard.exec('PRAGMA busy_timeout = 0')
      this.guard.exec('BEGIN EXCLUSIVE')
    } catch (error) {
      this.guard.close()
      throw new Error(`revision store root "${root}" is already in use by another process`, { cause: error })
    }
    try {
      this.db = new DatabaseSync(this.path)
      this.#configure()
      this.#migrate()
      this.#prepare()
      this.#discardPending()
    } catch (error) {
      this.db?.close()
      this.#releaseGuard()
      throw error
    }
  }

  #configure() {
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = FULL')
    this.db.exec('PRAGMA busy_timeout = 0')
  }

  #migrate() {
    const version = Number(this.db.prepare('PRAGMA user_version').get().user_version)
    if (version > SCHEMA_VERSION) {
      throw new Error(`revision store schema v${version} is newer than supported v${SCHEMA_VERSION}`)
    }
    if (version === SCHEMA_VERSION) return
    this.transaction(() => {
      this.db.exec(SCHEMA)
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    })
  }

  /** A crash may leave only never-materialized creates; they never existed to others. */
  #discardPending() {
    const pending = this.db.prepare('SELECT id FROM sessions WHERE materialized = 0').all()
    if (pending.length === 0) return
    this.transaction(() => {
      for (const { id } of pending) this.#erase(id)
    })
  }

  #prepare() {
    this.q = {
      session: this.db.prepare('SELECT s.id, s.header, s.inherited, s.active, s.materialized, r.n FROM sessions s JOIN revisions r ON r.id = s.active WHERE s.id = ?'),
      sessions: this.db.prepare('SELECT s.id, s.header, s.inherited, s.active, s.materialized, r.n FROM sessions s JOIN revisions r ON r.id = s.active ORDER BY s.id'),
      revision: this.db.prepare('SELECT id, parent, start, n FROM revisions WHERE id = ?'),
      revisionOf: this.db.prepare('SELECT id, parent, start, n FROM revisions WHERE id = ? AND session = ?'),
      insertRevision: this.db.prepare('INSERT INTO revisions (session, parent, start, n) VALUES (?, ?, ?, ?)'),
      insertSession: this.db.prepare('INSERT INTO sessions (id, header, inherited, active, materialized) VALUES (?, ?, ?, ?, ?)'),
      insertEvent: this.db.prepare('INSERT INTO events (rev, seq, data) VALUES (?, ?, ?)'),
      events: this.db.prepare('SELECT data FROM events WHERE rev = ? AND seq >= ? AND seq < ? ORDER BY seq'),
      bump: this.db.prepare('UPDATE revisions SET n = ? WHERE id = ? AND n = ?'),
      active: this.db.prepare('SELECT s.active, r.n FROM sessions s JOIN revisions r ON r.id = s.active WHERE s.id = ?'),
      setActive: this.db.prepare('UPDATE sessions SET active = ? WHERE id = ?'),
      materialize: this.db.prepare('UPDATE sessions SET materialized = 1 WHERE id = ?'),
      eraseEvents: this.db.prepare('DELETE FROM events WHERE rev IN (SELECT id FROM revisions WHERE session = ?)'),
      eraseRevisions: this.db.prepare('DELETE FROM revisions WHERE session = ?'),
      eraseSession: this.db.prepare('DELETE FROM sessions WHERE id = ?'),
    }
  }

  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw error
    }
  }

  session(id) {
    return this.q.session.get(id)
  }

  sessions() {
    return this.q.sessions.all()
  }

  revision(id) {
    const row = this.q.revision.get(id)
    return row === undefined ? undefined : integerRow(row)
  }

  revisionOf(id, session) {
    const row = this.q.revisionOf.get(id, session)
    return row === undefined ? undefined : integerRow(row)
  }

  active(id) {
    return this.q.active.get(id)
  }

  /** Walk a revision's immutable ancestry, newest first. */
  chain(id) {
    const chain = []
    const seen = new Set()
    let current = this.revision(id)
    while (current !== undefined) {
      if (seen.has(current.id)) throw corruption(`revision ${current.id} has a cyclic ancestry`)
      if (!Number.isSafeInteger(current.id) || current.id <= 0 || !Number.isSafeInteger(current.start) ||
          !Number.isSafeInteger(current.n) || current.start < 0 || current.n < current.start) {
        throw corruption(`revision ${id} has invalid bounds`)
      }
      seen.add(current.id)
      chain.push(current)
      if (current.parent === null) break
      current = this.revision(current.parent)
      if (current === undefined) throw corruption(`revision ${chain.at(-1).id} references a missing parent`)
    }
    return chain
  }

  /** Read the committed event slice [offset, stop) through an immutable revision chain. */
  read(id, offset, stop) {
    const chain = this.chain(id)
    const ranges = []
    let high = stop
    for (const revision of chain) {
      if (high <= offset) break
      const lo = Math.max(revision.start, offset)
      const hi = Math.min(revision.n, high)
      if (hi > lo) ranges.push([revision.id, lo, hi])
      high = Math.min(high, revision.start)
    }
    const rows = []
    for (const [revision, lo, hi] of ranges.reverse()) {
      for (const row of this.q.events.all(revision, lo, hi)) {
        try {
          rows.push(JSON.parse(row.data))
        } catch (error) {
          throw corruption(`session revision ${revision} contains undecodable event data`, error)
        }
      }
    }
    return rows
  }

  create({ id, header, inherited, parent, start, end, materialized, events }) {
    return this.transaction(() => {
      if (this.q.session.get(id) !== undefined) return undefined
      const revision = Number(this.q.insertRevision.run(id, parent, start, end).lastInsertRowid)
      this.q.insertSession.run(id, JSON.stringify(header), inherited, revision, materialized ? 1 : 0)
      this.#insertEvents(revision, events)
      return revision
    })
  }

  #insertEvents(revision, events) {
    for (const event of events) this.q.insertEvent.run(revision, event.seq, JSON.stringify(event))
  }

  append(id, revision, cursor, events) {
    return this.transaction(() => {
      const row = this.q.active.get(id)
      if (row === undefined) throw corruption(`session "${id}" has no active revision`)
      if (Number(row.active) !== revision) throw new SessionOwnershipLostError(id)
      if (Number(row.n) !== cursor) {
        throw new Error(`noncontiguous revision write for "${id}": expected ${row.n} at revision ${revision}, got ${cursor}`)
      }
      const next = cursor + events.length
      if (this.q.bump.run(next, revision, cursor).changes !== 1) {
        throw new SessionOwnershipLostError(id)
      }
      this.#insertEvents(revision, events)
      this.q.materialize.run(id)
      return next
    })
  }

  materialize(id) {
    this.q.materialize.run(id)
  }

  select(id, parent, end) {
    return this.transaction(() => {
      const session = this.q.session.get(id)
      if (session === undefined) return undefined
      const revision = Number(this.q.insertRevision.run(id, parent, end, end).lastInsertRowid)
      this.q.setActive.run(revision, id)
      return revision
    })
  }

  #erase(id) {
    this.q.eraseEvents.run(id)
    this.q.eraseRevisions.run(id)
    this.q.eraseSession.run(id)
  }

  erase(id) {
    this.transaction(() => this.#erase(id))
  }

  close() {
    this.db?.close()
    this.db = undefined
    this.#releaseGuard()
  }

  #releaseGuard() {
    if (this.guard === undefined) return
    try { this.guard.exec('ROLLBACK') } catch {}
    try { this.guard.close() } catch {}
    this.guard = undefined
  }
}
