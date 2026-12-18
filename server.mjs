import { wandsSettings } from './lib/wands-settings.mjs'
import { ClientError } from './lib/relay-client.mjs'
import { createFocus } from './lib/focus.mjs'
import { barkConfig, barkView, pushBark, fallbackWorker } from './lib/bark.mjs'
import { catchupWorker } from './lib/catchup.mjs'
import { nativeApprovals } from './lib/approvals.mjs'
import { managedChat } from './lib/sessions.mjs'
import { dispatcher } from './lib/codex.mjs'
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
  const focus = createFocus(db, account, sig, collaboration.service?.forWeChat(account))
  const approvals = nativeApprovals(db, account, sig, changed, { settled: fallback.settled, focus })
  catchup = catchupWorker(db, account, sig, changed, fallback.settled, undefined, focus)
  const dispatch = dispatcher(
    db,
    account.userID,
    sig,
    changed,
    catchup.wrap(managedChat(db, account.userID, { approvals, collaboration: Boolean(focus) })),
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
function status() {
  return {
    version,
    release: '0.15.0',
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
const assets = new Map([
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
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  )
  if (
    req.headers.host !== host + ':' + port ||
    (req.headers.origin && req.headers.origin !== origin)
  )
    return res.writeHead(403).end()
  if (get && assets.has(path)) {
    const [file, mime] = assets.get(path)
    if (path === '/') res.setHeader('Set-Cookie', session + '; Path=/; HttpOnly; SameSite=Strict')
    res.setHeader('Content-Type', mime + '; charset=utf-8')
    return res.end(readFileSync(join(www, file)))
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
  if (collaboration.busy) return json({ ok: false, error: '正在更新协作连接，请稍后再试。' })
  const wandsAction = /^\/api\/wands\/(login|bind|logout)$/.exec(path)?.[1]
  if (wandsAction) {
    const ready = () => args.revision === settingsRevision && login.view.phase === 'idle'
    if (!ready()) return json({ ok: false, error: '连接或设置已变更，请完成配对或重新打开窗口。' })
    let swapped = false,
      resume = false
    try {
      await collaboration.update(wandsAction, args, () => {
        if (!ready()) throw new ClientError('配对或设置已变化，请重新打开窗口。')
        // Rewire the focus router only between WeChat jobs. A running native
        // approval or delivery must never be interrupted by a settings change.
        if (
          db?.sql
            .prepare(
              `SELECT 1 FROM codex_jobs LEFT JOIN replies USING(id)
        WHERE status='running' OR delivery='sending' LIMIT 1`,
            )
            .get()
        )
          throw new ClientError('微信任务正在处理中，请等当前回复完成后再连接。')
        swapped = true
        resume = Boolean(
          account && controller && !controller.signal.aborted && state.phase !== 'expired',
        )
        if (resume) controller.abort()
      })
      settingsRevision = randomBytes(12).toString('hex')
      return json({ ok: true, revision: settingsRevision })
    } catch (e) {
      return json({
        ok: false,
        error: e instanceof ClientError ? e.message : '无法更新 WANDS 登录。',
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
  console.log('WANDS Bridge v0.15.0', origin)
})
setInterval(() => {
  for (const c of clients) c.write(': keepalive\n\n')
}, 20000).unref()
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, async () => {
    controller?.abort()
    login.cancel()
    db?.sql.close()
    server.close()
    await collaboration.close()
    process.exit(0)
  })
