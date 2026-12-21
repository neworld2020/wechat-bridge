import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const authority = 'https://app.wands.hk/api'
export const yunGuoRelay = authority + '/bridge'
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const secret = (s) => typeof s === 'string' && /^[\x21-\x7e]{1,16384}$/.test(s)
const digest = (s) => createHash('sha256').update(s).digest('hex')

// Drop retired WeChat settings when reading old configurations. The next
// normal login, import or token rotation writes only current settings.
export function parseCollaborationConfig(text) {
  const config = JSON.parse(text)
  delete config.wechatBinding
  delete config.bindWeChat
  delete config.notifyBark
  return config
}

export class ClientError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}
const loginRequired = () => new ClientError('WANDS 登录已失效，请在本机重新登录。', 401)
const noProfile = () => new ClientError('请使用在组的 WANDS 个人账号登录。', 403)
const changed = () => new ClientError('WANDS 登录配置已更改，请重新连接。', 401)
const unavailable = () => new ClientError('暂时无法核实 WANDS 登录，请稍后重试。', 503)

// Only the fixed WANDS auth endpoints ever see passwords or refresh tokens.
// Never pass through a provider response body, thrown message or redirect.
async function request(url, init, { fetchImpl = fetch, signal, timeout = 12000 }, unauthorized) {
  let res
  try {
    res = await fetchImpl(url, {
      ...init,
      redirect: 'error',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeout)])
        : AbortSignal.timeout(timeout),
    })
  } catch {
    throw unavailable()
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    if (res.status === 401) throw unauthorized()
    if (res.status === 403) throw noProfile()
    throw unavailable()
  }
  try {
    return await res.json()
  } catch {
    throw unavailable()
  }
}

// exp is only a hint for when to renew. Identity always comes from /me.
function renewAt(access, now) {
  try {
    const { exp } = JSON.parse(Buffer.from(access.split('.')[1], 'base64url').toString())
    if (Number.isSafeInteger(exp) && exp > 0) {
      const remaining = exp * 1000 - now
      return now + remaining - Math.min(60000, remaining / 5)
    }
  } catch {
    /* An opaque token may have no expiry hint. */
  }
  return now + 45 * 60000
}
async function exchange(endpoint, body, options) {
  const reply = await request(
    authority + '/auth/' + endpoint,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    options,
    endpoint === 'login' ? () => new ClientError('WANDS 邮箱或密码不正确。', 401) : loginRequired,
  )
  const access = reply?.access_token,
    refresh = reply?.refresh_token
  if (!secret(access) || !secret(refresh)) throw loginRequired()
  const now = (options.now ?? Date.now)()
  const until = renewAt(access, now)
  if (until <= now) throw loginRequired()
  return { access, refresh, until }
}

async function verify(access, options) {
  const me = await request(
    yunGuoRelay + '/v1/me',
    {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + access },
    },
    options,
    loginRequired,
  )
  if (
    typeof me?.id !== 'string' ||
    !uuid.test(me.id) ||
    typeof me.name !== 'string' ||
    !me.name.trim()
  )
    throw noProfile()
  return me
}

// Hand off the already verified access token when the same process starts its
// worker from the newly saved JSON. Nothing from the cache is serialized.
let handoff
export async function loginWands({ email, password } = {}, options = {}) {
  if (
    typeof email !== 'string' ||
    !/^\S+@\S+$/.test(email.trim()) ||
    typeof password !== 'string' ||
    !password
  )
    throw new ClientError('请填写 WANDS 邮箱和密码。')
  const { access, refresh, until } = await exchange(
    'login',
    { email: email.trim(), password },
    options,
  )
  const { id, name } = await verify(access, options)
  handoff = { access, until, id, key: digest(refresh) }
  return { url: yunGuoRelay, member: id, wands: { refreshToken: refresh }, name }
}

export function wandsSession(config, dir, options = {}) {
  const { url, member } = config
  let refresh = config.wands?.refreshToken,
    candidate = config.wands?.pendingRefreshToken
  if (
    url !== yunGuoRelay ||
    config.token !== undefined ||
    typeof member !== 'string' ||
    !uuid.test(member) ||
    !secret(refresh) ||
    (candidate !== undefined && !secret(candidate)) ||
    !dir
  )
    throw new ClientError('WANDS 登录配置无效，请在本机重新登录。')
  const path = join(dir, 'collaboration.json')
  const { now = Date.now, signal } = options
  let current,
    pending,
    inFlight,
    blocked,
    retryAt = 0,
    backoff = 0
  if (!candidate && handoff?.id === member && handoff.key === digest(refresh)) {
    current = handoff
    handoff = undefined
  }
  function saved() {
    try {
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077) throw changed()
      const data = parseCollaborationConfig(readFileSync(path, 'utf8'))
      if (
        data.url !== url ||
        data.member !== member ||
        data.token !== undefined ||
        data.wands?.refreshToken !== refresh ||
        data.wands?.pendingRefreshToken !== candidate
      )
        throw changed()
      return data
    } catch {
      throw changed()
    }
  }
  function persist(next, unverified) {
    const data = saved()
    if (next === refresh && unverified === candidate) return
    const tmp = path + '.' + randomUUID()
    data.wands.refreshToken = next
    data.wands.pendingRefreshToken = unverified
    try {
      writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx', flush: true })
      // No await between checking the current session and replacing the file.
      saved()
      renameSync(tmp, path)
      refresh = next
      candidate = unverified
    } catch (e) {
      try {
        rmSync(tmp, { force: true })
      } catch {}
      if (e instanceof ClientError) throw e
      throw new ClientError('无法保存 WANDS 登录，请检查本机存储。', 503)
    }
  }
  async function renew() {
    try {
      // A refresh exchange may invalidate its input immediately. Checkpoint
      // only the rotating credential. It cannot replace the verified one or
      // authorize an API call until /me confirms the original WANDS UUID.
      // A restarted process can exchange the candidate, never a stale token.
      if (!pending || pending.until <= now()) {
        pending = await exchange(
          'refresh',
          { refresh_token: pending?.refresh ?? candidate ?? refresh },
          options,
        )
      }
      persist(refresh, pending.refresh)
      const me = await verify(pending.access, options)
      if (me.id !== member) throw new ClientError('WANDS 身份不匹配，请重新登录。', 403)
      persist(pending.refresh)
      current = pending
      pending = undefined
      retryAt = backoff = 0
      return current.access
    } catch (e) {
      const err = e instanceof ClientError ? e : unavailable()
      if (err.status === 401 || err.status === 403) {
        blocked = err
        pending = undefined
        if (candidate) {
          try {
            persist(refresh)
          } catch {
            /* Never overwrite a newer session. */
          }
        }
      } else {
        backoff = Math.min(60000, backoff * 2 || 5000)
        retryAt = now() + backoff
      }
      throw err
    }
  }
  return {
    async token() {
      signal?.throwIfAborted()
      if (blocked) throw blocked
      if (inFlight) return inFlight
      saved()
      if (current && current.until > now()) return current.access
      if (now() < retryAt) throw unavailable()
      inFlight = renew().finally(() => {
        inFlight = undefined
      })
      return inFlight
    },
    denied(access) {
      if (current?.access === access) blocked = noProfile()
    },
    invalidate(access, repeated) {
      if (current?.access !== access) return
      current = undefined
      if (repeated) blocked = loginRequired()
    },
  }
}
