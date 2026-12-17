// An event offset only identifies a cut together with its originating revision.
export class Journal {
  constructor(store) {
    this.store = store
    const db = store.db
    db.exec(`
      CREATE TABLE IF NOT EXISTS revision_turns (
        id INTEGER PRIMARY KEY, session TEXT NOT NULL, revision INTEGER NOT NULL,
        start INTEGER NOT NULL, finish INTEGER NOT NULL, prompts TEXT NOT NULL,
        reply TEXT, family TEXT, before_state TEXT NOT NULL, after_state TEXT NOT NULL,
        UNIQUE(session, revision, finish)
      );
      CREATE INDEX IF NOT EXISTS revision_family ON revision_turns(session, family);
      CREATE TABLE IF NOT EXISTS revision_switches (session TEXT PRIMARY KEY, plan TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS revision_replays (
        session TEXT NOT NULL, prompt TEXT NOT NULL, family TEXT NOT NULL, PRIMARY KEY(session, prompt)
      );`)
    this.save = db.prepare(`INSERT INTO revision_turns
      (session, revision, start, finish, prompts, reply, family, before_state, after_state)
      VALUES (?, ?, ?, ?, ?, ?, coalesce((SELECT family FROM revision_replays WHERE session=? AND prompt=?), ?), ?, ?)`)
    const active = `SELECT t.* FROM json_each(?) AS h
      JOIN revision_turns AS t ON t.session=? AND t.revision=json_extract(h.value,'$.revision')
      AND t.finish<=json_extract(h.value,'$.end')`
    this.latest = db.prepare(`${active} ORDER BY t.finish DESC LIMIT 1`)
    this.byPrompt = db.prepare(`${active} WHERE EXISTS
      (SELECT 1 FROM json_each(t.prompts) WHERE json_extract(value,'$.id')=?) ORDER BY t.finish DESC LIMIT 1`)
    // A turn answers a human when any of its recorded prompts is human. Rows
    // written before prompt sources existed carry no flag; those were all
    // human. Only a turn made purely of registered background prompts may be
    // looked past, so an unrecorded turn or a later human one never moves the
    // fallback beyond the latest human message.
    this.latestHuman = db.prepare(`${active} AND t.reply IS NOT NULL
      AND EXISTS (SELECT 1 FROM json_each(t.prompts) WHERE json_extract(value,'$.human') IS NOT 0)
      AND NOT EXISTS (SELECT 1 FROM json_each(?) AS n
        JOIN revision_turns AS u ON u.session=? AND u.revision=json_extract(n.value,'$.revision')
        AND u.finish<=json_extract(n.value,'$.end')
        WHERE u.finish>t.finish AND (json_array_length(u.prompts)=0
          OR EXISTS (SELECT 1 FROM json_each(u.prompts) WHERE json_extract(value,'$.human') IS NOT 0)))
      ORDER BY t.finish DESC LIMIT 1`)
    this.siblings = db.prepare(`SELECT id, revision, finish, reply FROM revision_turns
      WHERE session=? AND family=? AND reply IS NOT NULL ORDER BY id`)
    this.entry = db.prepare('SELECT * FROM revision_turns WHERE session=? AND id=?')
    this.switch = db.prepare('INSERT INTO revision_switches VALUES (?, ?) ON CONFLICT(session) DO UPDATE SET plan=excluded.plan')
    this.lookup = db.prepare('SELECT plan FROM revision_switches WHERE session=?')
    this.reservation = db.prepare(`SELECT session FROM revision_switches, json_each(plan, '$.transitions') AS t
      WHERE session<>? AND json_extract(t.value, '$.key')=? LIMIT 1`)
    this.clear = db.prepare('DELETE FROM revision_switches WHERE session=?')
    this.link = db.prepare('INSERT OR IGNORE INTO revision_replays VALUES (?, ?, ?)')
  }

  record(id, turn, end) {
    const { revision, end: offset } = this.store.checkpoint(id)
    // A failed turn can settle after the next turn has already opened.
    if (offset <= end.seq) throw new Error('会话尚未完整写入，无法保存恢复点。')
    const user = turn.prompts[0]?.id ?? null
    const reply = ['completed', 'max-tokens'].includes(end.data.reason.kind) ? turn.reply : null
    this.save.run(id, revision, turn.start, end.seq + 1, JSON.stringify(turn.prompts), reply ?? null,
      id, user, user, JSON.stringify(turn.before), JSON.stringify(turn.after))
  }

  current(id, prompt) {
    const lineage = JSON.stringify(this.store.lineage(id))
    const row = prompt === undefined ? this.latest.get(lineage, id) : this.byPrompt.get(lineage, id, prompt)
    if (row) return { ...row, prompts: JSON.parse(row.prompts) }
  }

  human(id) {
    const lineage = JSON.stringify(this.store.lineage(id))
    const row = this.latestHuman.get(lineage, id, lineage, id)
    if (row) return { ...row, prompts: JSON.parse(row.prompts) }
  }

  candidates(id, turn) {
    return turn?.family ? this.siblings.all(id, turn.family) : []
  }

  point(id, turnId, side) {
    const row = this.entry.get(id, turnId)
    if (!row || (side !== 'before' && side !== 'after')) throw new Error('找不到这个会话的恢复点。')
    const before = side === 'before'
    return {
      point: { revision: row.revision, end: before ? row.start : row.finish },
      state: JSON.parse(before ? row.before_state : row.after_state),
    }
  }

  pending(id) {
    const row = this.lookup.get(id)
    return row && JSON.parse(row.plan)
  }

  write(id, plan) {
    this.switch.run(id, JSON.stringify(plan))
  }
}
