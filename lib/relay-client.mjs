import { createHash } from 'node:crypto'
import { ClientError, wandsSession } from './wands-session.mjs'
export { ClientError }
export const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function validate(ok, message) {
  if (!ok) throw new ClientError(message)
}
export function relayClient(config, signal, dir, options = {}) {
  const { url, token } = config
  const session =
    config.wands !== undefined ? wandsSession(config, dir, { ...options, signal }) : null
  const u = new URL(url)
  validate(
    !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      (u.protocol === 'https:' ||
        (u.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname))),
    '中转服务须使用 HTTPS 或本机回环地址。',
  )
  if (!session) validate(typeof token === 'string' && token.length > 0, '缺少设备凭据。')
  const base = u.href.replace(/\/$/, '')
  const { fetchImpl = fetch, timeout = 12000 } = options
  async function send(path, method, body, key, retried = false) {
    const access = session ? await session.token() : token
    const headers = { Authorization: 'Bearer ' + access }
    if (body) headers['Content-Type'] = 'application/json'
    if (key) headers['Idempotency-Key'] = key
    let response
    try {
      response = await fetchImpl(base + '/v1/' + path, {
        method,
        headers,
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
        body: JSON.stringify(body),
      })
      if (response.ok) return await response.json()
      if (session && response.status === 403) {
        const info = await response.json().catch(() => null)
        if (path === 'me' || info?.error === 'not_invited') session.denied(access)
      } else await response.body?.cancel().catch(() => {})
    } catch {
      signal.throwIfAborted()
      throw new ClientError(
        method === 'GET'
          ? '无法连接中转服务，请稍后重试。'
          : '中转操作回执不明，请先核对最新状态。',
        503,
      )
    }
    if (session && response.status === 401) {
      session.invalidate(access, retried)
      // Only a definite rejection of a read is automatically retried.
      if (method === 'GET' && !retried) return send(path, method, body, key, true)
    }
    throw new ClientError(
      {
        401: '中转登录失效。',
        403: '当前身份没有此权限。',
        404: '找不到请求或成员。',
        409: '请求状态已变更，请重新查看。',
        413: '提交内容过长。',
        422: '参数不符合技能要求，请用 discover 核对该版本的 input_schema。',
      }[response.status] || '中转服务未接受请求，请核对参数与服务状态。',
      response.status,
    )
  }
  return (path, method = 'GET', body, key) => send(path, method, body, key)
}
