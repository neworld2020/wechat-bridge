import crypto from 'node:crypto'
import https from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import qr from 'qrcode-generator'

export const origin = 'https://ilinkai.weixin.qq.com'
const baseInfo = { channel_version: '2.4.10', bot_agent: 'WANDS-Bridge-Codex/0.13.1' }
export function trustedURL(raw, baseOnly = false) {
  const url = new URL(raw)
  if (
    url.protocol !== 'https:' ||
    !url.hostname.endsWith('.weixin.qq.com') ||
    url.port ||
    url.username ||
    url.password ||
    (baseOnly && (url.pathname !== '/' || url.search || url.hash))
  )
    throw Error('地址异常')
  return url
}
export function getBytes(
  url,
  { body, headers, signal, timeout = 35000, limit = 8 * 1024 * 1024, cdn = false } = {},
) {
  return new Promise((resolve, reject) => {
    const options = {
      method: body ? 'POST' : 'GET',
      headers,
      signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
    }
    if (cdn && url.hostname === 'novac2c.cdn.weixin.qq.com')
      Object.assign(options, { ciphers: 'DEFAULT', minVersion: 'TLSv1.2' })
    const req = https.request(url, options, (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        reject(Error('HTTP ' + res.statusCode))
        return
      }
      let size = 0
      const chunks = []
      res.on('error', reject)
      res.on('data', (buf) => {
        size += buf.length
        if (size > limit) return res.destroy(Error('文件过大'))
        chunks.push(buf)
      })
      res.on('end', () => resolve(Buffer.concat(chunks)))
    })
    req.on('error', reject)
    req.end(body)
  })
}
export async function api(base, action, { params = {}, payload, token, signal, timeout } = {}) {
  const url = new URL('/ilink/bot/' + action, trustedURL(base, true))
  url.search = new URLSearchParams(params)
  const headers = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(0x02040a) }
  if (payload)
    Object.assign(headers, {
      'Content-Type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': Buffer.from(String(crypto.randomBytes(4).readUInt32BE())).toString('base64'),
    })
  if (token) headers.Authorization = 'Bearer ' + token
  const data = await getBytes(url, {
    headers,
    signal,
    timeout,
    body: payload ? JSON.stringify(payload) : undefined,
  })
  const result = JSON.parse(data.toString(), (k, v, ctx) =>
    typeof v === 'number' && !Number.isSafeInteger(v) && ctx?.source ? ctx.source : v,
  )
  const code = Number(result.errcode) || Number(result.ret) || 0
  if (code) throw Object.assign(Error('微信返回 ' + code), { wx: code })
  return result
}
export function validate(a) {
  if (!a?.botID?.trim() || !a?.token?.trim() || !a?.baseURL) throw Error('账号记录不完整')
  trustedURL(a.baseURL, true)
  return a
}
export async function receive(account, db, state, changed, signal, request = api) {
  validate(account)
  let timeout = 45000,
    failures = 0
  while (!signal.aborted) {
    const then = Date.now()
    try {
      const data = await request(account.baseURL, 'getupdates', {
        token: account.token,
        signal,
        timeout,
        payload: {
          get_updates_buf: db.cursor(),
          base_info: baseInfo,
        },
      })
      if (signal.aborted) return
      const inserted = db.commit(data, account)
      if (data.longpolling_timeout_ms > 0)
        timeout = Math.min(100000, Math.max(35000, Number(data.longpolling_timeout_ms) + 10000))
      failures = 0
      const notify = state.phase !== 'online' || inserted
      Object.assign(state, { phase: 'online', lastOK: Date.now(), error: '' })
      if (notify) changed()
      if (Date.now() - then < 700) await delay(800, null, { signal })
    } catch (err) {
      if (signal.aborted) return
      if (err.wx === -14 || err.message === 'HTTP 401') {
        Object.assign(state, { phase: 'expired', error: '微信登录已失效，请重新配对。' })
        changed()
        return
      }
      failures++
      const wait = Math.min(30, 2 ** Math.min(failures, 5))
      const reason = err.wx
        ? '微信错误 ' + err.wx
        : err.code?.startsWith('ERR_SQLITE')
          ? '本地存储异常'
          : '网络暂时不可用'
      Object.assign(state, { phase: 'retry', error: reason + '，' + wait + ' 秒后重试。' })
      changed()
      await delay(wait * 1000, null, { signal }).catch(() => {})
    }
  }
}

export class Login {
  constructor(save, changed, request = api) {
    this.save = save
    this.changed = changed
    this.request = request
    this.view = { phase: 'idle' }
  }
  set(phase, extra = {}) {
    this.view = { phase, ...extra }
    this.changed()
  }
  cancel() {
    this.ctrl?.abort()
    clearTimeout(this.timer)
    this.ticket = null
    this.pendingBark = null
    this.old = null
    this.set('idle')
  }
  async start(old, pendingBark = null) {
    this.cancel()
    this.pendingBark = pendingBark
    const ctrl = (this.ctrl = new AbortController())
    this.base = origin
    this.old = old
    this.set('loading')
    try {
      const r = await this.request(origin, 'get_bot_qrcode', {
        params: { bot_type: '3' },
        payload: { local_token_list: old ? [old.token] : [] },
        signal: ctrl.signal,
        timeout: 16000,
      })
      if (ctrl.signal.aborted) return
      if (!r.qrcode || !r.qrcode_img_content) throw Error('QR')
      const q = qr(0, 'M')
      q.addData(r.qrcode_img_content)
      q.make()
      this.ticket = r.qrcode
      this.qr = { image: q.createDataURL(7, 28), expires: Date.now() + 300000 }
      this.timer = setTimeout(() => {
        ctrl.abort()
        this.ticket = null
        this.set('expired')
      }, 300000)
      this.set('qr', this.qr)
      await this.poll(ctrl)
    } catch (e) {
      this.failure(ctrl, e)
    }
  }
  failure(ctrl, e) {
    if (ctrl.signal.aborted) return
    clearTimeout(this.timer)
    this.ticket = null
    this.set('error', {
      message: e.wx ? '微信返回错误 ' + e.wx : '暂时无法完成配对，请检查网络或手机提示。',
    })
  }
  async submit(pin) {
    if (this.view.phase !== 'pin' || !/^\d{1,12}$/.test(pin)) return
    const ctrl = this.ctrl
    this.set('checking')
    try {
      await this.poll(ctrl, pin)
    } catch (e) {
      this.failure(ctrl, e)
    }
  }
  async poll(ctrl, pin) {
    const { signal } = ctrl
    while (!signal.aborted) {
      const params = { qrcode: this.ticket }
      if (pin) params.verify_code = pin
      let r
      try {
        r = await this.request(this.base, 'get_qrcode_status', { params, signal })
      } catch (e) {
        if (e.name === 'AbortError' && !signal.aborted && !pin) continue
        throw e
      }
      if (signal.aborted) return
      if (r.status?.includes('need_verifycode')) return this.set('pin', { wrong: !!pin })
      pin = undefined
      if (r.status === 'confirmed') {
        const account = validate({
          token: r.bot_token,
          botID: r.ilink_bot_id,
          userID: r.ilink_user_id,
          baseURL: trustedURL(r.baseurl || this.base, true).origin,
          pairedAt: Date.now() / 1000 - 978307200,
        })
        const same =
          account.userID && this.old?.userID === account.userID && this.old.botID === account.botID
        const bark = this.pendingBark || (same && this.old.bark)
        if (bark) account.bark = bark
        this.save(account)
        this.cancel()
        return
      }
      if (r.status === 'scaned_but_redirect' || r.status === 'scanned_but_redirect')
        this.base = trustedURL('https://' + r.redirect_host, true).origin
      if (['scaned', 'scanned', 'scaned_but_redirect', 'scanned_but_redirect'].includes(r.status))
        this.set('scanned')
      else if (r.status !== 'wait') {
        clearTimeout(this.timer)
        this.ticket = null
        if (r.status === 'expired') return this.set('expired')
        const messages = {
          verify_code_blocked: '验证码尝试次数过多，请稍后再试。',
          binded_redirect: '微信提示已绑定，未签发新凭据。请检查原连接。',
        }
        return this.set('error', {
          message: messages[r.status] || '微信未确认本次连接，请重新扫码。',
        })
      }
      await delay(1000, null, { signal })
    }
  }
}

// Bound each request by UTF-8 size without splitting a Unicode code point.
function* chunks(text) {
  let part = '',
    size = 0
  for (const ch of text) {
    const bytes = Buffer.byteLength(ch)
    if (size + bytes > 4000) {
      yield part
      part = ''
      size = 0
    }
    part += ch
    size += bytes
  }
  if (part) yield part
}

export async function replyText(account, reply, signal, request = api) {
  if (!account.userID || !reply.context || !reply.answer?.trim()) throw Error('缺少回复信息')
  const receipts = []
  for (const text of chunks(reply.answer)) {
    signal.throwIfAborted()
    const result = await request(account.baseURL, 'sendmessage', {
      token: account.token,
      signal,
      timeout: 15000,
      payload: {
        base_info: baseInfo,
        msg: {
          from_user_id: '',
          to_user_id: account.userID,
          client_id: 'wands:' + reply.client + '-' + receipts.length,
          message_type: 2,
          message_state: 2,
          context_token: reply.context,
          item_list: [{ type: 1, text_item: { text } }],
        },
      },
    })
    if (!result || typeof result !== 'object' || Array.isArray(result))
      throw Error('Invalid response')
    const code = Number(result.errcode) || Number(result.ret)
    if (code) throw Object.assign(Error('微信拒绝回复'), { wx: code })
    // iLink can omit zero-valued fields and return an empty JSON object.
    if (result.errmsg && !result.message_id && result.ret == null) throw Error('Unknown response')
    receipts.push(result.message_id == null ? null : String(result.message_id))
  }
  return receipts
}

export function deliveryWorker(
  db,
  account,
  signal,
  changed,
  request = api,
  settled = () => {},
  afterAccepted,
) {
  const replies = db.replies(account)
  signal.addEventListener('abort', replies.cleanup, { once: true })
  return async () => {
    if (signal.aborted) return
    replies.cleanup()
    while (!signal.aborted) {
      const reply = replies.take()
      if (!reply) break
      changed()
      let receipts = null,
        delivery = 'accepted',
        code = null
      try {
        if (reply.context) receipts = await replyText(account, reply, signal, request)
        else delivery = 'missing'
      } catch (e) {
        code = Number.isSafeInteger(e.wx) ? e.wx : null
        delivery = code ? 'rejected' : 'unknown'
      }
      if (signal.aborted) return
      replies.finish(reply.id, delivery, receipts, code)
      settled(reply.id, delivery, reply.answer)
      changed()
      // Send the offer only after every chunk of the current answer was accepted.
      if (delivery === 'accepted' && afterAccepted) await afterAccepted(reply, request)
    }
  }
}
