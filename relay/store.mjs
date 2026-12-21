import { argumentError } from './skill-contract.mjs'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import { check, checkSkills, expire, scopeAllowed, submit, transitions, update } from './flow.mjs'

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  )
}

export class RelayStore {
  constructor(dbPath, members, now, retentionDays) {
    check(
      retentionDays == null ||
        (Number.isSafeInteger(retentionDays) &&
          retentionDays > 0 &&
          Number.isSafeInteger(retentionDays * 86400000)),
      'invalid_retention',
    )
    this.retention = retentionDays == null ? null : retentionDays * 86400000
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(dbPath)
    if (dbPath !== ':memory:') chmodSync(dbPath, 0o600)
    this.members = members
    this.now = now
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS capabilities(owner TEXT PRIMARY KEY,skills TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS requests(
        id TEXT PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL,
        expires INTEGER NOT NULL, closed INTEGER NOT NULL, body TEXT NOT NULL,
        closed_at INTEGER);
      CREATE INDEX IF NOT EXISTS due ON requests(expires) WHERE closed=0;
      CREATE INDEX IF NOT EXISTS sent ON requests(sender);
      CREATE INDEX IF NOT EXISTS received ON requests(recipient);
      CREATE TABLE IF NOT EXISTS events(
        seq INTEGER PRIMARY KEY AUTOINCREMENT,request TEXT NOT NULL REFERENCES requests(id),
        version INTEGER NOT NULL, UNIQUE(request,version));
      CREATE TABLE IF NOT EXISTS mutations(
        actor TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL,
        request TEXT NOT NULL REFERENCES requests(id),PRIMARY KEY(actor,key));
    `)
    if (
      !this.db
        .prepare('PRAGMA table_info(requests)')
        .all()
        .some((r) => r.name === 'closed_at')
    ) {
      this.db.exec('ALTER TABLE requests ADD COLUMN closed_at INTEGER')
      this.db.prepare('UPDATE requests SET closed_at=? WHERE closed=1').run(now())
    }
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS retention ON requests(closed_at) WHERE closed_at IS NOT NULL',
    )
  }

  transact(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  publish(member, body) {
    const skills = checkSkills(member, body)
    this.db
      .prepare('INSERT OR REPLACE INTO capabilities VALUES (?,?)')
      .run(member.id, JSON.stringify(skills))
    return { skills: skills.map((s) => ({ ...s, owner: member.id })) }
  }

  // Both parties must still be included in the scope at the point of use.
  visible(skill, sender, receiver) {
    return Boolean(
      skill &&
        sender &&
        receiver &&
        (skill.until == null || skill.until > this.now()) &&
        scopeAllowed(skill, sender.groups) &&
        scopeAllowed(skill, receiver.groups),
    )
  }

  discover(member) {
    const skills = []
    for (const row of this.db
      .prepare('SELECT owner,skills FROM capabilities ORDER BY owner')
      .iterate()) {
      if (!this.members.has(row.owner)) continue
      for (const skill of JSON.parse(row.skills)) {
        if (this.visible(skill, member, this.members.get(row.owner)))
          skills.push({ ...skill, owner: row.owner })
      }
    }
    return { skills }
  }

  publication(request) {
    const record = this.db.prepare('SELECT skills FROM capabilities WHERE owner=?').get(request.to)
    const skill = record && JSON.parse(record.skills).find((s) => s.id === request.skill)
    return {
      skill,
      visible: this.visible(skill, this.members.get(request.from), this.members.get(request.to)),
    }
  }

  bind(request, requestedRevision) {
    const { skill, visible } = this.publication(request)
    // No later grant can activate an old or previously unauthorized request.
    // Eligibility and the type of an undisclosed skill stay on the relay.
    request.autoEligible =
      visible && (requestedRevision === undefined || requestedRevision === skill.revision)
    request.requiresClaim = requestedRevision !== undefined || skill?.revision !== undefined
    if (request.autoEligible && skill.revision) request.revision = skill.revision
    else if (requestedRevision !== undefined) request.revision = null
  }

  access(request) {
    const { skill, visible } = this.publication(request)
    return {
      authorized:
        request.autoEligible === true &&
        !request.redacted &&
        visible &&
        request.revision === skill.revision,
      requiresClaim: request.requiresClaim || skill?.revision !== undefined,
    }
  }

  project(actor, row) {
    check(row, 'not_found', 404)
    const request = JSON.parse(row.body)
    if (actor === request.to) {
      request.authorized = this.access(request).authorized
      request.fromGroups = this.members.get(request.from)?.groups ?? []
    }
    delete request.autoEligible
    delete request.requiresClaim
    return request
  }

  read(actor, id) {
    const row = this.db
      .prepare('SELECT body FROM requests WHERE id=? AND (sender=? OR recipient=?)')
      .get(id, actor, actor)
    return this.project(actor, row)
  }

  list(actor) {
    const rows = this.db
      .prepare('SELECT body FROM requests WHERE sender=? OR recipient=? ORDER BY rowid DESC')
      .all(actor, actor)
    return { requests: rows.map((row) => this.project(actor, row)) }
  }

  events(actor, after) {
    check(Number.isSafeInteger(after) && after >= 0, 'invalid_cursor')
    if (after > this.db.prepare('SELECT coalesce(max(seq),0) AS highest FROM events').get().highest)
      return { events: [], reset: true }
    const events = this.db
      .prepare(
        `SELECT e.seq, e.request AS requestId,e.version
      FROM events e JOIN requests r ON r.id=e.request
      WHERE e.seq>? AND (sender=? OR recipient=?) ORDER BY e.seq LIMIT 100`,
      )
      .all(after, actor, actor)
    return { events }
  }

  save(request, now) {
    const { id, from, to, expiresAt, status, version } = request
    const closed = !Object.hasOwn(transitions, status)
    this.db
      .prepare(
        `INSERT INTO requests VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET closed=excluded.closed, body=excluded.body, closed_at=excluded.closed_at`,
      )
      .run(id, from, to, expiresAt, Number(closed), JSON.stringify(request), closed ? now : null)
    this.db.prepare('INSERT INTO events(request,version) VALUES(?,?)').run(id, version)
  }

  // Expiry commits independently, even if the operation that noticed it is
  // rejected. No timer or online client is needed to enforce deadlines.
  sweep(now) {
    const due = this.db.prepare('SELECT body FROM requests WHERE closed=0 AND expires<=?')
    const redact = this.retention && this.db.prepare('SELECT body FROM requests WHERE closed_at<=?')
    const cutoff = now - this.retention
    if (!due.get(now) && !redact?.get(cutoff)) return
    this.transact(() => {
      for (const row of due.all(now)) {
        const request = expire(JSON.parse(row.body), now)
        this.save(request, request.expiresAt)
      }
      // Keep the identifier, revision, event cursor and deduplication records.
      // A late device can still observe the final state and will never replay
      // an expired body, even if it retries a previously accepted POST.
      if (redact)
        for (const row of redact.all(cutoff)) {
          const old = JSON.parse(row.body)
          const history = old.history.map(({ version, actor, action }) => ({
            version,
            actor,
            action,
            text: '',
          }))
          const stub = { ...old, text: '', args: {}, history, redacted: true }
          this.db
            .prepare('UPDATE requests SET closed_at=NULL, body=? WHERE id=?')
            .run(JSON.stringify(stub), old.id)
        }
    })
  }

  // Idempotency precedes the revision check: a lost response is retryable
  // even if other events have since advanced the request.
  mutate(actor, key, route, body, now) {
    check(typeof key === 'string' && /^[\x21-\x7e]{1,180}$/.test(key), 'invalid_idempotency_key')
    const digest = createHash('sha256')
      .update(JSON.stringify([route, canonical(body)]))
      .digest('hex')
    return this.transact(() => {
      const claiming = route.id && body?.action === 'start'
      const previous = this.db
        .prepare('SELECT digest,request FROM mutations WHERE actor=? AND key=?')
        .get(actor, key)
      if (previous) {
        check(previous.digest === digest, 'idempotency_conflict', 409)
        const receipt = this.read(actor, previous.request)
        if (claiming) receipt.claimed = false
        return receipt
      }
      let request
      if (route.to) {
        check(this.members.has(route.to), 'not_found', 404)
        request = submit(randomUUID(), actor, route.to, body, now)
        this.bind(request, body.revision)
      } else {
        const row = this.db
          .prepare('SELECT body FROM requests WHERE id=? AND (sender=? OR recipient=?)')
          .get(route.id, actor, actor)
        check(row, 'not_found', 404)
        const current = JSON.parse(row.body)
        check(current.expiresAt > this.now(), 'closed', 409)
        request = update(current, actor, body, this.access(current))
      }
      // Check the merged args before saving. Never reveal a private or superseded
      // schema through a validation error, or invalidate a replayed receipt.
      if ((route.to || body.action === 'reply') && request.autoEligible) {
        const { skill, visible } = this.publication(request)
        if (visible && skill.revision === request.revision)
          check(!argumentError(skill.input_schema, request.args), 'invalid_skill_args', 422)
      }
      this.save(request, now)
      this.db.prepare('INSERT INTO mutations VALUES(?,?,?,?)').run(actor, key, digest, request.id)
      const receipt = this.read(actor, request.id)
      if (claiming) receipt.claimed = true
      return receipt
    })
  }
}
