import { createHash, randomBytes, randomInt } from 'node:crypto'
import { check, checkFields, Problem } from './flow.mjs'

const lifetime = 30 * 86400000
const fresh = () => randomBytes(32).toString('base64url')
const digest = (s) => createHash('sha256').update(s).digest('hex')
const ticket = (s) => typeof s === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(s)
const uuid = (s) => typeof s === 'string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s)
const delegated = (header) => /^Bearer (wb1_[A-Za-z0-9_-]{43})$/i.exec(header || '')?.[1]

// Phone tickets and polling keys are independent capabilities. No URL, password,
// WANDS refresh token, or pending authorization is persisted by the relay.
export function deviceGrants({ db, now }, { authenticate, directoryMember }) {
  db.exec(`CREATE TABLE IF NOT EXISTS bridge_devices(
    digest TEXT PRIMARY KEY, member TEXT NOT NULL, role TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS bridge_device_expiry ON bridge_devices(expires)`)
  const sessions = new Map(),
    phones = new Map(),
    leases = new Map()
  const find = db.prepare('SELECT * FROM bridge_devices WHERE digest=? AND expires>?')
  const remove = db.prepare('DELETE FROM bridge_devices WHERE digest=?')
  const cleanup = db.prepare('DELETE FROM bridge_devices WHERE expires<=?')
  function sweep() {
    for (const [key, p] of sessions) {
      if (p.expiresAt > now()) continue
      sessions.delete(key)
      phones.delete(p.phone)
      if (p.grant) leases.delete(p.grant)
    }
    cleanup.run(now())
  }
  function credential(key) {
    const p = leases.get(key)
    if (p && p.expiresAt > now()) return p
    return find.get(key, now())
  }
  async function actor(header, mutating) {
    const token = delegated(header)
    if (!token) return authenticate(header, mutating)
    const key = digest(token)
    const row = credential(key)
    check(row, 'unauthorized', 401)
    const member = await directoryMember(row, mutating)
    check(credential(key), 'unauthorized', 401)
    return member
  }
  function active(p) {
    check(p && p.expiresAt > now(), 'expired', 410)
    return p
  }
  async function call(op, body, header) {
    if (op === 'start') {
      checkFields(body, ['action', 'member'])
      check(body.action === 'login' || body.action === 'approve')
      if (body.member !== undefined || body.action === 'approve') check(uuid(body.member))
      sweep()
      check(sessions.size < 512, 'busy', 429)
      const device = fresh(),
        phone = fresh()
      const p = {
        action: body.action,
        expected: body.member,
        phone: digest(phone),
        phase: 'waiting',
        code: String(randomInt(100000, 1000000)),
        expiresAt: now() + 180000,
      }
      sessions.set(digest(device), p)
      phones.set(p.phone, p)
      return { device, phone, code: p.code, expiresAt: p.expiresAt }
    }
    if (op === 'revoke') {
      checkFields(body, [])
      const token = delegated(header)
      check(token, 'unauthorized', 401)
      const key = digest(token)
      const p = leases.get(key)
      if (p) {
        p.phase = 'failed'
        leases.delete(key)
      }
      remove.run(key)
      return { revoked: true }
    }
    if (['inspect', 'decline', 'approve'].includes(op)) {
      checkFields(body, ['phone'])
      check(ticket(body.phone))
      const p = active(phones.get(digest(body.phone)))
      if (op === 'inspect')
        return { phase: p.phase, action: p.action, expiresAt: p.expiresAt, code: p.code }
      check(p.phase === 'waiting', 'already_decided', 409)
      if (op === 'decline') {
        p.phase = 'cancelled'
        return { phase: p.phase }
      }
      // Only a fresh WANDS login can authorize a phone request. A delegated
      // session can never mint another one, even for the same member.
      check(header && !delegated(header), 'unauthorized', 401)
      const member = await authenticate(header, true)
      check(active(p).phase === 'waiting', 'already_decided', 409)
      check(!p.expected || p.expected === member.id, 'account_mismatch', 403)
      p.member = member.id
      p.role = member.role
      p.phase = 'approved'
      return { phase: p.phase }
    }
    if (op === 'poll' || op === 'finish') {
      checkFields(body, op === 'poll' ? ['device'] : ['device', 'ok'])
      check(ticket(body.device))
      const p = active(sessions.get(digest(body.device)))
      if (op === 'finish') {
        check(typeof body.ok === 'boolean')
        if (['completed', 'cancelled', 'failed'].includes(p.phase)) return { phase: p.phase }
        if (body.ok) {
          check(p.phase === 'claimed', 'not_claimed', 409)
          await directoryMember(p, true)
          if (active(p).phase !== 'claimed') return { phase: p.phase }
          if (p.grant) {
            check(leases.get(p.grant) === p, 'expired', 410)
            db.prepare('INSERT INTO bridge_devices VALUES(?,?,?,?)').run(
              p.grant,
              p.member,
              p.role,
              p.until,
            )
            leases.delete(p.grant)
          }
          p.phase = 'completed'
        } else {
          if (p.grant) leases.delete(p.grant)
          p.phase = 'failed'
        }
        return { phase: p.phase }
      }
      if (p.phase !== 'approved') return { phase: p.phase }
      const receipt = { phase: 'claimed', member: p.member }
      if (p.action === 'login') {
        const token = 'wb1_' + fresh()
        p.grant = digest(token)
        p.until = now() + lifetime
        // Initial sync runs on an in-memory lease. A restart or a lost
        // claim cannot leave a durable session without local confirmation.
        leases.set(p.grant, p)
        receipt.token = token
        receipt.until = p.until
      }
      p.phase = 'claimed'
      return receipt
    }
    throw new Problem(404, 'not_found')
  }
  return { actor, call }
}
