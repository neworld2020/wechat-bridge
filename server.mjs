import { createWandsAuthClient } from '@wands/auth'
import { serveLocal } from './lib/agent-service.mjs'
import { agentLogin } from './lib/agent-login.mjs'
import { wandsSettings } from './lib/wands-settings.mjs'
import { ClientError } from './lib/relay-client.mjs'
import { createFocus } from './lib/focus.mjs'
import { barkConfig, barkView, pushBark, fallbackWorker } from './lib/bark.mjs'
import { catchupWorker } from './lib/catchup.mjs'
import { nativeApprovals } from './lib/approvals.mjs'
import { managedChat } from './lib/sessions.mjs'
import { chat, dispatcher } from './lib/codex.mjs'
import http from 'node:http'
import { existsSync, readFileSync, statSync, createReadStream } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { load, save, Inbox, root } from './lib/store.mjs'
import { Login, receive, deliveryWorker } from './lib/weixin.mjs'
import { worker } from './lib/media.mjs'

process.umask(0o077)
const www = fileURLToPath(new URL('web/', import.meta.url))
const host = '127.0.0.1',
  port = 17326,
  origin = 'http://' + host + ':' + port
const session = 'wandsSession=' + randomBytes(32).toString('hex')
const clients = new Set()
let account,
  db,
  controller,
  runner,
  fallback,
  catchup,
  settingsRevision = randomBytes(12).toString('hex'),
  state = { phase: 'unpaired' },
  version = 0
const changed = () => {
  version++
  for (const c of clients) c.write('data: ' + version + '\n\n')
}
// This listener continues to receive work even when WeChat is stopped.
const collaboration = wandsSettings({ dir: root, account: () => account, changed })
await collaboration.initialize()
function stop() {
  controller?.abort()
  state.phase = 'paused'
  state.error = ''
  changed()
}
function start() {
  if (!account) return
  controller?.abort()
  controller = new AbortController()
  state = { phase: 'connecting', lastOK: state.lastOK || null }
  const sig = controller.signal
  const download = worker(db, sig, changed)
  fallback = fallbackWorker(db, account, sig, changed)
  // The login tool can bind a new collaboration service within this same
  // turn. Resolve the current focus lazily without interrupting any worker.
  let previous, currentFocus
  function activeFocus() {
    if (sig.aborted) return
    const bound = collaboration.service?.forWeChat(account)
    if (previous !== bound) {
      previous = bound
      currentFocus = createFocus(db, account, sig, bound)
    }
    return currentFocus
  }
  const focus = {
    route: (...args) => activeFocus()?.route(...args),
    settle: (...args) => activeFocus()?.settle(...args),
    afterAccepted: (...args) => activeFocus()?.afterAccepted(...args),
  }
  const approvals = nativeApprovals(db, account, sig, changed, { settled: fallback.settled, focus })
  catchup = catchupWorker(db, account, sig, changed, fallback.settled, undefined, focus)
  const dispatch = dispatcher(
    db,
    account.userID,
    sig,
    changed,
    catchup.wrap(
      managedChat(db, account.userID, {
        approvals,
        reply: (job, signal, started) =>
          authorization.withTurn(job, signal, () => chat(job, signal, started)),
      }),
    ),
    deliveryWorker(db, account, sig, changed, undefined, catchup.settled, catchup.afterAccepted),
  )
  runner = () => {
    approvals.poll()
    dispatch().catch(() => {
      if (!sig.aborted) {
        state.error = 'Codex 队列异常，请检查本机存储。'
        changed()
      }
    })
    download().catch(() => {
      if (!sig.aborted) {
        state.error = '附件存储失败，请检查磁盘。'
        changed()
      }
    })
  }
  receive(
    account,
    db,
    state,
    () => {
      changed()
      runner()
    },
    sig,
  ).catch(() => {
    if (!sig.aborted) {
      state.phase = 'error'
      state.error = '接收已中断，请重新连接。'
      changed()
    }
  })
  runner()
  changed()
}
const login = new Login((a) => {
  const next = new Inbox(a.botID)
  try {
    save(a)
  } catch (e) {
    next.sql.close()
    throw e
  }
  controller?.abort()
  db?.sql.close()
  account = a
  settingsRevision = randomBytes(12).toString('hex')
  db = next
  state = {}
  start()
}, changed)
const authorization = agentLogin({
  origin,
  collaboration,
  current: () => ({
    account,
    db,
    revision: settingsRevision,
    pairing: login.view.phase !== 'idle',
  }),
})
const closeLogin = await serveLocal(root, 'login.sock', authorization.call)
function status() {
  return {
    version,
    release: '0.16.0',
    wands: collaboration.view(),
    collaboration: collaboration.service
      ? collaboration.service.forWeChat(account)
        ? 'bound'
        : 'standalone'
      : 'inactive',
    phase: state.phase,
    error: state.error,
    lastOK: state.lastOK,
    bot: account ? account.botID.split('@')[0].slice(-4) : null,
    login: login.view,
    bark: barkView(account?.bark),
    settingsRevision,
  }
}
function media(res, url, m) {
  const [, id, n, which] = m
  const part = db?.parts(Number(id))[Number(n)]
  if (part?.status !== 'ready' || (which === 'wav' && !part.wav)) return res.writeHead(404).end()
  const path = join(db.dir, id + '-' + n + (which === 'wav' ? '.wav' : '.raw'))
  if (!existsSync(path)) return res.writeHead(404).end()
  const inline =
    which === 'wav' ||
    (which === 'view' && part.type !== 'file' && /^(image|video|audio)\//.test(part.mime))
  res.setHeader(
    'Content-Type',
    which === 'wav' ? 'audio/wav' : inline ? part.mime : 'application/octet-stream',
  )
  if (!inline)
    res.setHeader(
      'Content-Disposition',
      "attachment; filename*=UTF-8''" +
        encodeURIComponent(part.name.replace(/[\\/\x00-\x1f]/g, '_')).replace(/'/g, '%27'),
    )
  const size = statSync(path).size
  const range = /^bytes=(\d+)-(\d*)$/.exec(url.headers.range || '')
  const start = range ? +range[1] : 0,
    end = range?.[2] ? Math.min(+range[2], size - 1) : size - 1
  if (start > end) return res.writeHead(416).end()
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Content-Length', end - start + 1)
  if (range) {
    res.statusCode = 206
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
  }
  createReadStream(path, { start, end })
    .on('error', () => res.destroy())
    .pipe(res)
}
// Serve only the SDK's browser entry points and the files they import.
// Keep the package's relative ESM and image URLs intact. No CDN or runtime compiler.
const ui = import.meta.resolve('@wands/auth/ui')
const auth = createWandsAuthClient()
const assets = new Map([
  ['/wands/login', ['wands-login.html', 'text/html']],
  ['/wands-login.js', ['wands-login.js', 'text/javascript']],
  ['/wands-login.css', ['wands-login.css', 'text/css']],
  ['/api.js', ['api.js', 'text/javascript']],
  [
    '/sdk/vue.js',
    [new URL(import.meta.resolve('vue/dist/vue.runtime.esm-browser.prod.js')), 'text/javascript'],
  ],
  ['/sdk/ui/index.js', [new URL(ui), 'text/javascript']],
  ['/sdk/ui/messages.js', [new URL('messages.js', ui), 'text/javascript']],
  ['/sdk/client.js', [new URL('../client.js', ui), 'text/javascript']],
  ['/sdk/ui/style.css', [new URL(import.meta.resolve('@wands/auth/ui/style.css')), 'text/css']],
  ['/sdk/ui/assets/illustration.svg', [new URL('assets/illustration.svg', ui), 'image/svg+xml']],
  ['/sdk/ui/assets/wands-logo.png', [new URL('assets/wands-logo.png', ui), 'image/png']],
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
  ['/mark.svg', ['mark.svg', 'image/svg+xml']],
])
async function route(req, res) {
  const get = req.method === 'GET'
  const path = req.url.split('?')[0]
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  const nonce = get && path === '/wands/login' ? randomBytes(18).toString('base64') : null
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" +
      (nonce ? `; script-src 'self' 'nonce-${nonce}'` : ''),
  )
  if (
    req.headers.host !== host + ':' + port ||
    (req.headers.origin && req.headers.origin !== origin)
  )
    return res.writeHead(403).end()
  if (get && assets.has(path)) {
    const [file, mime] = assets.get(path)
    if (path === '/' || nonce)
      res.setHeader('Set-Cookie', session + '; Path=/; HttpOnly; SameSite=Strict')
    res.setHeader('Content-Type', mime === 'image/png' ? mime : mime + '; charset=utf-8')
    const bytes = readFileSync(file instanceof URL ? file : join(www, file))
    return res.end(nonce ? bytes.toString('utf8').replace('__IMPORT_NONCE__', nonce) : bytes)
  }
  if (
    req.headers['sec-fetch-site'] &&
    !['none', 'same-origin'].includes(req.headers['sec-fetch-site'])
  )
    return res.writeHead(403).end()
  if (!req.headers.cookie?.split(/; */).includes(session)) return res.writeHead(403).end()
  const json = (data) => {
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(data))
  }
  if (get && path === '/api/state') return json(status())
  if (get && path === '/api/messages') return json(db?.list() || [])
  if (get && path === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' })
    clients.add(res)
    res.write('data: ' + version + '\n\n')
    res.on('close', () => clients.delete(res))
    return
  }
  const m = /^\/media\/(\d+)\/(\d+)\/(view|raw|wav)$/.exec(path)
  if (get && m) return media(res, req, m)
  if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-bridge'] !== '1')
    return res.writeHead(403).end()
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 8192) return res.writeHead(413).end()
    chunks.push(chunk)
  }
  let args
  try {
    args = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  } catch {
    return res.writeHead(400).end()
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return res.writeHead(400).end()
  if (path === '/api/wands/authorization')
    return json(authorization.inspect(args.id, args.cancel === true))
  if (collaboration.busy) return json({ ok: false, error: '正在更新协作连接，请稍后再试。' })
  const wandsAction = /^\/api\/wands\/(login|bind|logout|forgot)$/.exec(path)?.[1]
  if (wandsAction) {
    const ready = () => args.revision === settingsRevision && login.view.phase === 'idle'
    if (!ready()) return json({ ok: false, error: '连接或设置已变更，请完成配对或重新打开窗口。' })
    if (wandsAction === 'forgot') {
      const email = typeof args.email === 'string' ? args.email.trim() : ''
      if (!/^\S+@\S+$/.test(email) || email.length > 254)
        return json({ ok: false, error: '请填写有效的 WANDS 邮箱。' })
      try {
        // WANDS already handles recovery on its registered HTTPS page. Never
        // accept a caller-supplied return URL or pass recovery tokens to Bridge.
        await auth.forgotPassword(email, 'https://finance.wands.hk/reset-password')
        return json({ ok: true })
      } catch {
        return json({ ok: false, error: '暂时无法提交重置请求，请稍后再试。' })
      }
    }
    let grant,
      swapped = false,
      resume = false
    try {
      if (Object.hasOwn(args, 'authorization')) grant = authorization.permit(wandsAction, args)
      await collaboration.update(wandsAction, args, () => {
        if (!ready()) throw new ClientError('配对或设置已变化，请重新打开窗口。')
        // Only the requesting turn may authorize itself in place. Ordinary
        // settings changes must never interrupt a different job or delivery.
        if (
          db?.sql
            .prepare(
              `SELECT 1 FROM codex_jobs LEFT JOIN replies USING(id)
        WHERE (status='running' AND id<>?) OR delivery='sending' LIMIT 1`,
            )
            .get(grant?.turn?.job ?? -1)
        )
          throw new ClientError('微信任务正在处理中，请等当前回复完成后再连接。')
        if (grant) authorization.committing(grant)
        swapped = true
        if (grant?.turn) return
        resume = Boolean(
          account && controller && !controller.signal.aborted && state.phase !== 'expired',
        )
        if (resume) controller.abort()
      })
      settingsRevision = randomBytes(12).toString('hex')
      if (grant) authorization.committed(grant)
      else authorization.check()
      return json({ ok: true, revision: settingsRevision })
    } catch (e) {
      authorization.failed(grant)
      return json({
        ok: false,
        error: e instanceof ClientError ? e.message : '无法更新 WANDS 登录。',
        status: e instanceof ClientError ? e.status : 503,
      })
    } finally {
      if (swapped) {
        if (resume) start()
        else changed()
      }
    }
  }
  if (['/api/bark', '/api/bark/test', '/api/pair'].includes(path)) {
    const pairing = path === '/api/pair'
    const testing = path === '/api/bark/test'
    if (args.revision !== settingsRevision)
      return json({ ok: false, error: '连接或设置已变更，请关闭窗口后重新打开。' })
    if (pairing && args.refresh === true) {
      if (!['qr', 'expired', 'error'].includes(login.view.phase)) return res.writeHead(409).end()
      void login.start(account, login.pendingBark)
      return json({ ok: true })
    }
    if (login.view.phase !== 'idle' || (!pairing && !testing && !account))
      return json({ ok: false, error: '请先完成或取消当前配对。' })
    let config = null
    if (!(pairing && args.skip === true) && !(!pairing && !testing && args.disable === true)) {
      try {
        config = barkConfig(args, pairing ? null : account?.bark)
      } catch {
        return json({ ok: false, error: '请填写 Bark 设备密钥，或粘贴包含密钥的 HTTPS 推送地址。' })
      }
    }
    if (testing) {
      try {
        const result = await pushBark(config, 'WANDS · 测试通知', 'Bark 备用通知已连接。')
        if (result !== 'accepted')
          return json({ ok: false, error: 'Bark 拒绝了测试通知，请核对设备密钥。' })
      } catch {
        return json({ ok: false, error: '没有收到 Bark 的有效回执，请检查地址和网络。' })
      }
    } else if (pairing) {
      void login.start(account, config)
    } else {
      save({ ...account, bark: config || undefined })
      account.bark = config || undefined
      fallback.reset()
      if (!config || config.includeBody) catchup.clear()
      settingsRevision = randomBytes(12).toString('hex')
      changed()
    }
  } else if (path === '/api/pin') void login.submit(args.pin)
  else if (path === '/api/cancel') login.cancel()
  else if (path === '/api/pause') stop()
  else if (path === '/api/resume') start()
  else if (
    path === '/api/retry' &&
    db &&
    !controller.signal.aborted &&
    Number.isSafeInteger(args.id) &&
    Number.isSafeInteger(args.n)
  ) {
    if (db.parts(args.id)[args.n]?.status === 'failed') {
      db.patch(args.id, args.n, { status: 'pending' })
      changed()
      runner()
    }
  } else return res.writeHead(400).end()
  json({ ok: true })
}
const server = http.createServer((req, res) =>
  route(req, res).catch(() => {
    if (!res.headersSent) res.writeHead(500)
    res.end()
  }),
)
server.on('error', (err) => {
  console.error('启动失败', err.code)
  process.exit(1)
})
server.listen(port, host, () => {
  try {
    account = load()
  } catch {
    state.error = '无法读取本机凭据，请重新配对。'
  }
  if (account) {
    db = new Inbox(account.botID)
    start()
  }
  console.log('WANDS Bridge v0.16.0', origin)
})
setInterval(() => {
  for (const c of clients) c.write(': keepalive\n\n')
}, 20000).unref()
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, async () => {
    authorization.close()
    controller?.abort()
    login.cancel()
    db?.sql.close()
    server.close()
    await Promise.all([closeLogin(), collaboration.close()])
    process.exit(0)
  })
