import { createHash } from 'node:crypto'
import { check, Problem } from './flow.mjs'

const ttl = 45_000
const roles = new Set(['professor', 'staff', 'student', 'other'])
const uuid = (id) =>
  typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
const unavailable = () => new Problem(503, 'identity_service_unavailable')

export function wandsUrl(value) {
  check(typeof value === 'string' && URL.canParse(value), 'invalid_wands_url')
  const url = new URL(value)
  check(
    (url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
    'invalid_wands_url',
  )
  return url
}

export async function readWands(url, fetchImpl, token) {
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: token ? { Authorization: 'Bearer ' + token } : {},
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    })
    if (token && [401, 403].includes(response.status)) throw new Problem(401, 'unauthorized')
    if (!response.ok) throw unavailable()
    return await response.json()
  } catch (e) {
    if (e instanceof Problem) throw e
    throw unavailable()
  }
}

// Only /auth/verify authenticates the caller. The token payload can shorten
// a cache lifetime, never authorize a request or extend a verified identity.
function expiry(token) {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return
    const { exp } = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    if (Number.isSafeInteger(exp)) return exp * 1000
  } catch {
    // Opaque credentials need a fresh check on every request.
  }
}

function collectMembers(profiles, exclude) {
  if (!Array.isArray(profiles)) throw unavailable()
  const next = new Map()
  const seen = new Set()
  for (const p of profiles) {
    if (!uuid(p?.id)) continue
    const id = p.id.toLowerCase()
    if (seen.has(id)) throw unavailable()
    seen.add(id)
    if (exclude.has(id) || p.status !== 'active' || !roles.has(p.role)) continue
    if (typeof p.name !== 'string' || !p.name.trim()) continue
    next.set(id, { id, name: p.name.trim(), role: p.role, groups: ['wands'], aliases: [] })
  }
  return next
}

export function wandsIdentities(options) {
  const { wandsExcludeIds = [], now = Date.now, fetchImpl = fetch } = options
  check(
    !['members', 'token', 'tokenHash'].some((k) => options[k] !== undefined),
    'conflicting_identity_sources',
  )
  const verifyUrl = wandsUrl(options.wandsVerifyUrl)
  const directoryUrl = wandsUrl(options.wandsDirectoryUrl)
  check(
    directoryUrl.origin === verifyUrl.origin && directoryUrl.pathname !== verifyUrl.pathname,
    'invalid_wands_url',
  )
  check(Array.isArray(wandsExcludeIds) && wandsExcludeIds.every(uuid), 'invalid_wands_exclusions')
  const exclude = new Set(wandsExcludeIds.map((id) => id.toLowerCase()))
  // Store holds this Map by reference. Replace its contents in one synchronous
  // step after validating the entire snapshot. A failed refresh cannot fall
  // back to the previous roster, even inside the normal polling interval.
  const directory = new Map()
  let nextRead = 0
  let refreshing
  async function refresh(fresh) {
    if (refreshing) return refreshing
    if (!fresh && now() < nextRead) return
    nextRead = 0
    refreshing = readWands(directoryUrl, fetchImpl)
      .then((profiles) => {
        const next = collectMembers(profiles, exclude)
        directory.clear()
        for (const [id, member] of next) directory.set(id, member)
        nextRead = now() + ttl
      })
      .finally(() => {
        refreshing = undefined
      })
    return refreshing
  }

  const verified = new Map()
  const pending = new Map()
  async function verify(token) {
    const key = createHash('sha256').update(token).digest('hex')
    const cached = verified.get(key)
    if (cached?.until > now()) return cached
    verified.delete(key)
    if (pending.has(key)) return pending.get(key)
    const deadline = expiry(token)
    const reading = readWands(verifyUrl, fetchImpl, token)
      .then((profile) => {
        check(
          uuid(profile?.id) && profile.status === 'active' && roles.has(profile.role),
          'not_invited',
          403,
        )
        const id = profile.id.toLowerCase()
        check(!exclude.has(id), 'not_invited', 403)
        const until = deadline === undefined ? undefined : Math.min(deadline, now() + ttl)
        const identity = { id, role: profile.role, until }
        if (until > now()) {
          if (verified.size >= 512) verified.delete(verified.keys().next().value)
          verified.set(key, identity)
        }
        return identity
      })
      .finally(() => pending.delete(key))
    pending.set(key, reading)
    return reading
  }

  async function directoryMember(user, fresh = false) {
    await refresh(fresh)
    const member = directory.get(user.id ?? user.member)
    check(member && member.role === user.role, 'not_invited', 403)
    return member
  }
  async function authenticate(header, fresh = false) {
    const token = /^Bearer ([^\s,]+)$/i.exec(header ?? '')?.[1]
    check(token, 'unauthorized', 401)
    const user = await verify(token)
    const member = await directoryMember(user, fresh)
    check(user.until === undefined || user.until > now(), 'unauthorized', 401)
    return member
  }
  return { directory, authenticate, directoryMember }
}
