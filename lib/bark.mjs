import { getBytes } from './weixin.mjs'
import { sessionKey } from './store.mjs'

// Accept a device key or the example URL copied from Bark. Never reuse its title,
// body, query string or redirects. The device key travels in the POST body.
export function barkConfig(input, current) {
  if (typeof input?.address !== 'string' || typeof input.includeBody !== 'boolean')
    throw Error('config')
  const address = input.address.trim()
  if (!address && current) return { ...current, includeBody: input.includeBody }
  if (!address || address.length > 1024 || /[\s\\]/.test(address)) throw Error('address')
  const url = new URL(/^[\w-]+$/.test(address) ? 'https://api.day.app/' + address : address)
  const key = url.pathname.split('/')[1]
  if (url.protocol !== 'https:' || url.username || url.password || !/^[\w-]{6,256}$/.test(key))
    throw Error('key')
  return { origin: url.origin, key, includeBody: input.includeBody }
}

export function barkView(config) {
  return config
    ? { enabled: true, host: new URL(config.origin).host, includeBody: config.includeBody }
    : { enabled: false }
}

export async function pushBark(config, title, body, signal, request = getBytes) {
  const url = new URL('/push', config.origin)
  if (url.protocol !== 'https:' || url.username || url.password) throw Error('origin')
  const bytes = await request(url, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_key: config.key, title, body, group: 'WANDS Bridge' }),
    signal,
    timeout: 6000,
    limit: 16384,
  })
  return JSON.parse(bytes.toString())?.code === 200 ? 'accepted' : 'rejected'
}

export function preview(answer, suffix = '完整回复请查看本机收件箱。') {
  if (Buffer.byteLength(answer) <= 2600) return answer
  let text = '',
    size = 0
  for (const c of answer) {
    size += Buffer.byteLength(c)
    if (size > 2500) break
    text += c
  }
  return text + '…\n' + suffix
}

export const needsFallback = (delivery) => ['rejected', 'unknown', 'missing'].includes(delivery)

// One attempt per job, even if an approval and the final reply both fail.
// Only live send outcomes can start a push. Never scan or resend earlier answers.
export function fallbackWorker(db, account, signal, changed, push = pushBark) {
  const sql = db.sql,
    session = sessionKey(account)
  const interrupt = () =>
    sql.exec("UPDATE bark_deliveries SET result='unknown' WHERE result='sending'")
  interrupt()
  signal.addEventListener('abort', interrupt, { once: true })
  const reserve = sql.prepare(`INSERT OR IGNORE INTO bark_deliveries(id,kind,result)
    SELECT id,?,'sending' FROM replies WHERE id=? AND session=?`)
  const finish = sql.prepare("UPDATE bark_deliveries SET result=? WHERE id=? AND result='sending'")
  let pending = new AbortController()
  function reset() {
    pending.abort()
    pending = new AbortController()
  }
  async function notify(id, delivery, answer) {
    if (signal.aborted || !needsFallback(delivery)) return
    const config = db.barkFor(id)
    if (!config) return
    const approval = answer === undefined
    if (!reserve.run(approval ? 'approval' : 'reply', id, session).changes) return
    changed()
    const scope = AbortSignal.any([signal, pending.signal])
    const title =
      'WANDS · ' +
      (approval
        ? '微信审批消息发送异常'
        : delivery === 'unknown'
          ? '微信回复状态未知'
          : '微信回复未发出')
    let result = 'unknown'
    try {
      const body = approval
        ? '请回微信发一条消息唤醒 Codex，审批进度可在本机查看。Bark 不能用于确认操作。'
        : config.includeBody
          ? preview(answer)
          : 'Codex 已回答。回微信给我发任意一条消息就能唤醒我。我会先回复你，再问你要不要看之前的回复。'
      result = await push(config, title, body, scope)
    } catch {
      // A timeout does not prove the push was rejected.
    }
    if (!signal.aborted) {
      finish.run(scope.aborted ? 'unknown' : result, id)
      changed()
    }
  }
  return { reset, settled: (...args) => notify(...args).catch(() => {}) }
}
