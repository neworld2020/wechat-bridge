import { createHash } from 'node:crypto'
export const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export class ClientError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}
export function validate(ok, message) {
  if (!ok) throw new ClientError(message)
}
export function relayClient({ url, token }, signal) {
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
  validate(typeof token === 'string' && token.length > 0, '缺少设备凭据。')
  const base = u.href.replace(/\/$/, '')
  return async (path, method = 'GET', body, key) => {
    const headers = { Authorization: 'Bearer ' + token }
    if (body) headers['Content-Type'] = 'application/json'
    if (key) headers['Idempotency-Key'] = key
    const response = await fetch(base + '/v1/' + path, {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      body: JSON.stringify(body),
    })
    if (!response.ok)
      throw new ClientError(
        {
          401: '中转登录失效。',
          403: '当前身份没有此权限。',
          404: '找不到请求或成员。',
          409: '请求状态已变更，请重新查看。',
          413: '提交内容过长。',
        }[response.status] || '中转服务未接受请求，请核对参数与服务状态。',
        response.status,
      )
    return response.json()
  }
}
