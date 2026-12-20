import { setTimeout as delay } from 'node:timers/promises'
import { wandsRelay, ClientError } from './wands-session.mjs'

const ticket = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{43}$/.test(s)
export const deviceSession = (c) =>
  c?.url === wandsRelay &&
  !c.wands &&
  typeof c.token === 'string' &&
  /^wb1_[A-Za-z0-9_-]{43}$/.test(c.token) &&
  Number.isSafeInteger(c.deviceExpiresAt)

async function post(op, body, signal, fetchImpl, token) {
  const timeout = AbortSignal.timeout(6500)
  const res = await fetchImpl(wandsRelay + '/v1/device/' + op, {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    credentials: 'omit',
    headers: {
      'Content-Type': 'application/json',
      ...(token && { Authorization: 'Bearer ' + token }),
    },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new ClientError('手机授权请求不可用。', res.status)
  }
  return res.json()
}
export async function revokeDevice(config, fetchImpl = fetch) {
  if (deviceSession(config)) await post('revoke', {}, undefined, fetchImpl, config.token)
}

// The link is the phone half only. The independent polling secret stays here.
// A phone confirmation must be redeemed by the original live turn.
export async function phoneLogin(
  { action, member },
  signal,
  { fetchImpl = fetch, interval = 1250 } = {},
) {
  const { device, phone, code } = await post('start', { action, member }, signal, fetchImpl)
  if (
    !ticket(device) ||
    !ticket(phone) ||
    device === phone ||
    typeof code !== 'string' ||
    !/^\d{6}$/.test(code)
  )
    throw new ClientError('无效的手机授权请求。')
  return {
    code,
    link: wandsRelay + '/mobile/#' + phone,
    async wait() {
      let failures = 0
      while (!signal.aborted) {
        await delay(interval, null, { signal })
        let result
        try {
          result = await post('poll', { device }, signal, fetchImpl)
          failures = 0
        } catch (e) {
          if (e.status === 410) return { phase: 'expired' }
          if (signal.aborted || ++failures >= 3) throw e
          continue
        }
        if (result.phase === 'waiting') continue
        if (result.phase === 'cancelled') return { phase: 'cancelled' }
        if (result.phase !== 'claimed' || !result.member || (member && member !== result.member))
          throw new ClientError('授权请求已失效。')
        if (action === 'approve') {
          if (result.token || !member) throw new ClientError('无效的对话授权。')
          return { phase: 'approved', member }
        }
        const config = {
          url: wandsRelay,
          token: result.token,
          member: result.member,
          deviceExpiresAt: result.until,
        }
        if (!deviceSession(config)) throw new ClientError('未收到有效的 Bridge 凭据。')
        // Independently verify the actual delegated identity before writing it.
        const me = await fetchImpl(wandsRelay + '/v1/me', {
          headers: { Authorization: 'Bearer ' + config.token },
          cache: 'no-store',
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
        })
        if (!me.ok) throw new ClientError('暂时无法核实授权身份。')
        const profile = await me.json()
        if (
          profile.id !== config.member ||
          typeof profile.name !== 'string' ||
          !profile.name.trim()
        )
          throw new ClientError('会话与授权人不一致。')
        return { phase: 'approved', config: { ...config, name: profile.name } }
      }
      signal.throwIfAborted()
    },
    async finish(ok) {
      // Acknowledgement is idempotent. Never repeat login or issue a new key.
      const complete = () => post('finish', { device, ok }, ok ? signal : undefined, fetchImpl)
      const result = await complete().catch((e) => {
        if (!ok || signal.aborted || e.status) throw e
        return complete()
      })
      if (ok && result.phase !== 'completed') throw new ClientError('手机授权未完成。')
    },
  }
}
