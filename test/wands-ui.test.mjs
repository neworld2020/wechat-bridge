import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Preload this fixture only in the child. Use an ephemeral listener but keep
// the real Host and Origin checks. No credentials or external services needed.
async function isolatedYunGuo() {
  const { Server } = await import('node:http')
  // No pairing or notification may reach a real device.
  const { default: https } = await import('node:https')
  const { EventEmitter } = await import('node:events')
  const { Readable } = await import('node:stream')
  https.request = (url, options, callback) => {
    if (url.href === 'https://fixture.weixin.qq.com/ilink/bot/getupdates') {
      const req = new EventEmitter()
      req.end = () =>
        callback(Object.assign(Readable.from([Buffer.from('{}')]), { statusCode: 200 }))
      return req
    }
    if (url.href !== 'https://bark.fixture.invalid/push' || options.method !== 'POST') {
      console.error('Unexpected HTTPS request')
      throw Error('Unexpected HTTPS request')
    }
    const req = new EventEmitter()
    req.end = (body) => {
      const { device_key } = JSON.parse(body)
      if (device_key !== 'private-device-key') throw Error('Wrong Bark destination')
      callback(Object.assign(Readable.from([Buffer.from('{"code":200}')]), { statusCode: 200 }))
    }
    return req
  }
  const listen = Server.prototype.listen
  Server.prototype.listen = function (port, ...args) {
    if (typeof port !== 'number') return listen.call(this, port, ...args)
    this.once('listening', () =>
      process.send({ port: this.address().port, host: '127.0.0.1:' + port }),
    )
    return listen.call(this, 0, ...args)
  }
  const user = { id: '8f282c99-f835-4235-843b-9ea5ecfe455c', name: 'Test', groups: ['wands'] }
  const other = { ...user, id: '89544ebc-4ed8-430e-ab3d-36d00abb98d1', name: 'Other' }
  globalThis.fetch = async (url, options) => {
    const { origin, pathname } = new URL(url)
    if (origin !== 'https://app.wands.hk') throw Error('Unexpected destination')
    const headers = new Headers(options.headers)
    if (pathname === '/api/auth/forgot-password') {
      const body = JSON.parse(options.body)
      process.send({ recovery: body })
      if (options.method !== 'POST' || headers.has('authorization') || headers.has('cookie'))
        throw Error('Unexpected recovery credentials')
      const status = body.email.startsWith('unavailable@') ? 503 : 202
      return Response.json({ detail: 'private-provider-detail' }, { status })
    }
    if (pathname === '/api/auth/login') {
      const { email, password } = JSON.parse(options.body)
      if (password === 'private-test-input') {
        const suffix = email === 'other@fixture.invalid' ? '-other' : ''
        return Response.json({
          access_token: 'private-access' + suffix,
          refresh_token: 'private-refresh' + suffix,
        })
      }
    }
    const bearer = headers.get('authorization')
    if (bearer === 'Bearer private-access' || bearer === 'Bearer private-access-other') {
      if (pathname === '/api/bridge/v1/me')
        return Response.json(bearer.endsWith('-other') ? other : user)
      if (pathname === '/api/bridge/v1/members') return Response.json({ members: [user, other] })
      if (pathname === '/api/bridge/v1/capabilities') return Response.json({ skills: [] })
      if (pathname === '/api/bridge/v1/device/events') return Response.json({ events: [] })
    }
    return Response.json({ detail: 'private-provider-detail' }, { status: 401 })
  }
}

async function fixture(t, home = mkdtempSync('/tmp/yunguo-ui-')) {
  const preload = join(home, 'fixture.mjs')
  writeFileSync(preload, 'await (' + isolatedYunGuo.toString() + ')()')
  const child = fork(new URL('../server.mjs', import.meta.url), [], {
    env: { HOME: home },
    execArgv: ['--import', preload],
    silent: true,
    timeout: 10000,
  })
  const ended = once(child, 'exit')
  let logs = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (s) => (logs += s))
  let restarted = false
  const close = async () => {
    child.kill()
    await ended
  }
  t.after(async () => {
    if (!restarted) {
      await close()
      rmSync(home, { recursive: true, force: true })
    }
    assert.doesNotMatch(logs, /private-|@fixture\.invalid|Unexpected HTTPS request/)
  })
  const [{ port, host }] = await Promise.race([
    once(child, 'message'),
    ended.then(() => assert.fail('Isolated app exited')),
  ])
  const origin = 'http://' + host
  const call = (path, headers = {}, body) =>
    new Promise((resolve, reject) => {
      const url = new URL(path, origin + '/wands/login')
      assert.equal(url.origin, origin)
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          path: url.pathname + url.search,
          headers: { host, ...headers },
          method: body ? 'POST' : 'GET',
        },
        (res) => {
          const parts = []
          res.on('data', (chunk) => parts.push(chunk))
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(parts),
              url,
            }),
          )
          res.on('error', reject)
        },
      )
      req.on('error', reject)
      req.end(body && JSON.stringify(body))
    })
  const page = await call('/wands/login')
  assert.equal(page.status, 200)
  const [cookie] = page.headers['set-cookie']
  assert.match(cookie, /HttpOnly/i)
  assert.match(cookie, /SameSite=Strict/i)
  return {
    call,
    page,
    child,
    dir: join(home, 'Library/Application Support/YunGuo'),
    async restart() {
      await close()
      restarted = true
      return fixture(t, home)
    },
    headers: {
      cookie: cookie.split(';')[0],
      origin,
      'x-yunguo': '1',
      'content-type': 'application/json',
    },
  }
}

test('login serves the packaged Vue UI and its assets under a strict local policy', async (t) => {
  const { call, page, headers } = await fixture(t)
  const csp = page.headers['content-security-policy']
  assert.match(csp, /default-src 'self'/)
  assert.match(csp, /frame-ancestors 'none'/)
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/)
  const html = page.body.toString()
  assert.ok(html.includes('<title>登录 YunGuo（云果）</title>'))
  const inbox = await call('/')
  assert.ok(inbox.body.toString().includes('<title>YunGuo（云果）</title>'))
  const [, nonce, map] = html.match(/<script type="importmap" nonce="([^"]+)">([\s\S]*?)<\/script>/)
  assert.ok(csp.includes(`'nonce-${nonce}'`))
  assert.notEqual((await call('/wands/login')).headers['content-security-policy'], csp)
  const { imports } = JSON.parse(map)
  const ui = new URL(imports['@wands/auth/ui'], page.url)
  const files = [
    [ui, import.meta.resolve('@wands/auth/ui')],
    [imports.vue, import.meta.resolve('vue/dist/vue.runtime.esm-browser.prod.js')],
    ...['messages.js', '../client.js', 'assets/wands-logo.png', 'assets/illustration.svg'].map(
      (p) => [new URL(p, ui), new URL(p, import.meta.resolve('@wands/auth/ui'))],
    ),
  ]
  for (const [uri, src] of files) {
    const r = await call(uri, headers)
    assert.equal(r.status, 200)
    assert.ok(r.body.equals(readFileSync(new URL(src))), String(uri))
  }
  for (const module of ['/wands-login.js', '/api.js']) {
    const r = await call(module, headers)
    assert.equal(r.status, 200)
    assert.match(r.headers['content-type'], /javascript/)
  }
  const css = await Promise.all(
    [...html.matchAll(/href="([^"]+\.css)"/g)].map((m) => call(m[1], headers)),
  )
  assert(
    css.some((r) =>
      r.body.equals(readFileSync(new URL(import.meta.resolve('@wands/auth/ui/style.css')))),
    ),
  )
  for (const path of [
    '/node_modules/vue/package.json',
    new URL('../session.js', ui),
    '/api/state',
  ]) {
    assert.ok([403, 404].includes((await call(path, path === '/api/state' ? {} : headers)).status))
  }
})

test('recovery and login require the local session, keep a fixed callback and never expose tokens', async (t) => {
  const { call, headers, child } = await fixture(t)
  const state = async () => JSON.parse((await call('/api/state', headers)).body)
  const revision = (await state()).settingsRevision
  const args = { email: 'alice@fixture.invalid', revision }
  for (const path of ['/api/wands/login', '/api/wands/forgot']) {
    for (const k of ['cookie', 'origin', 'x-yunguo']) {
      const invalid = { ...headers }
      delete invalid[k]
      assert.equal((await call(path, invalid, args)).status, 403)
    }
    assert.equal(
      JSON.parse((await call(path, headers, { ...args, revision: 'old' })).body).ok,
      false,
    )
  }
  const [[{ recovery: payload }], forgot] = await Promise.all([
    once(child, 'message', { signal: AbortSignal.timeout(3000) }),
    call('/api/wands/forgot', headers, { ...args, redirect_to: 'https://other.invalid/' }),
  ])
  assert.equal(JSON.parse(forgot.body).ok, true)
  assert.deepEqual(payload, {
    email: args.email,
    redirect_to: 'https://finance.wands.hk/reset-password',
  })
  const unavailable = await call('/api/wands/forgot', headers, {
    ...args,
    email: 'unavailable@fixture.invalid',
  })
  assert.equal(JSON.parse(unavailable.body).ok, false)
  assert.equal((await state()).wands.phase, 'disconnected')
  assert.equal((await call('/api/wands/bind', headers, { revision })).status, 400)
  for (const path of ['/', '/wands-login.js', '/app.js']) {
    assert.doesNotMatch(
      (await call(path, headers)).body.toString(),
      /bindWeChat|wandsBind|wandsWeChat|绑定当前微信|綁定目前的微信|Link this WeChat/,
    )
  }
  const login = (password) => call('/api/wands/login', headers, { ...args, password })
  const denied = await login('private-rejected')
  assert.equal(JSON.parse(denied.body).ok, false)
  assert.equal(JSON.parse(denied.body).status, 401)
  const signed = await login('private-test-input')
  assert.equal(JSON.parse(signed.body).ok, true)
  const current = await state()
  assert.equal(current.collaboration, 'standalone')
  assert.notEqual(current.settingsRevision, revision)
  const logout = await call('/api/wands/logout', headers, { revision: current.settingsRevision })
  assert.equal(JSON.parse(logout.body).ok, true)
  assert.equal((await state()).wands.phase, 'disconnected')
  for (const body of [
    forgot.body,
    unavailable.body,
    denied.body,
    signed.body,
    logout.body,
    JSON.stringify(current),
  ])
    assert.doesNotMatch(body.toString(), /private-|@fixture\.invalid/)
})

test('YunGuo owns Bark independently of WeChat pairing, WANDS identity and process lifetime', async (t) => {
  let app = await fixture(t)
  const profile = join(app.dir, 'bark.json')
  const api = async (path, body) => {
    const res = await app.call('/api/' + path, app.headers, body)
    assert.doesNotMatch(res.body.toString(), /private-|@fixture\.invalid/)
    assert.equal(res.status, 200)
    return JSON.parse(res.body)
  }
  const state = async () => {
    const s = await api('state')
    assert.equal(s.phase, 'unpaired')
    assert.equal(s.login.phase, 'idle')
    return s
  }
  async function login(name) {
    const result = await api('wands/login', {
      revision: (await state()).settingsRevision,
      email: name + '@fixture.invalid',
      password: 'private-test-input',
    })
    assert.equal(result.ok, true)
    for (let i = 0; i < 100; i++) {
      const s = await state()
      if (s.wands.phase === 'online') return s
      await delay(20)
    }
    assert.fail('WANDS did not come online')
  }
  async function logout() {
    const result = await api('wands/logout', { revision: (await state()).settingsRevision })
    assert.equal(result.ok, true)
    const current = await state()
    assert.equal(current.wands.phase, 'disconnected')
    return current.bark
  }

  const initial = await state()
  assert.equal(initial.wands.phase, 'disconnected')
  const { revision } = initial.bark
  assert.ok(revision)
  assert.notEqual(revision, initial.settingsRevision)
  assert.deepEqual(initial.bark, { configurable: true, enabled: false, revision })
  const address = 'https://bark.fixture.invalid/private-device-key'
  const settings = { address, includeBody: true }
  for (const path of ['bark', 'bark/test']) {
    for (const k of ['cookie', 'origin', 'x-yunguo']) {
      const invalid = { ...app.headers }
      delete invalid[k]
      const res = await app.call('/api/' + path, invalid, { revision, ...settings })
      assert.equal(res.status, 403)
    }
    assert.equal((await api(path, { revision: initial.settingsRevision, ...settings })).ok, false)
  }

  assert.equal((await api('bark/test', { revision, ...settings })).ok, true)
  assert.deepEqual((await state()).bark, initial.bark)
  assert.equal(existsSync(profile), false)
  const saved = await api('bark', { revision, ...settings })
  assert.equal(saved.ok, true)
  assert.notEqual(saved.revision, revision)
  assert.equal(statSync(profile).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(readFileSync(profile, 'utf8')), {
    origin: 'https://bark.fixture.invalid',
    key: 'private-device-key',
    includeBody: true,
  })
  const configured = await state()
  assert.equal(configured.settingsRevision, initial.settingsRevision)
  assert.deepEqual(configured.bark, {
    revision: saved.revision,
    configurable: true,
    enabled: true,
    host: 'bark.fixture.invalid',
    includeBody: true,
  })
  assert.equal((await api('bark', { revision, disable: true })).ok, false)
  assert.equal((await api('bark/test', { revision, ...settings })).ok, false)
  assert.equal((await api('pair', { revision: initial.settingsRevision, ...settings })).ok, false)
  assert.deepEqual((await state()).bark, configured.bark)

  for (const name of ['alice', 'other']) {
    assert.deepEqual((await login(name)).bark, configured.bark)
    assert.doesNotMatch(
      readFileSync(join(app.dir, 'collaboration.json'), 'utf8'),
      /private-device-key|bark\.fixture/,
    )
    assert.deepEqual(await logout(), configured.bark)
  }
  app = await app.restart()
  const resumed = await state()
  assert.equal(resumed.wands.phase, 'disconnected')
  assert.ok(resumed.bark.revision)
  assert.deepEqual(resumed.bark, { ...configured.bark, revision: resumed.bark.revision })
  const retained = { revision: resumed.bark.revision, address: '', includeBody: false }
  assert.equal((await api('bark/test', retained)).ok, true)
  assert.deepEqual((await state()).bark, resumed.bark)
  const updated = await api('bark', retained)
  assert.equal(updated.ok, true)
  assert.equal((await state()).bark.includeBody, false)
  assert.equal((await api('bark', { revision: updated.revision, disable: true })).ok, true)
  assert.equal(existsSync(profile), false)
  assert.equal((await login('alice')).bark.enabled, false)
})

test('an explicit WeChat pause survives a service restart until resumed', async (t) => {
  let app = await fixture(t)
  writeFileSync(
    join(app.dir, 'account.json'),
    JSON.stringify({
      botID: 'demo',
      userID: 'owner',
      token: 'fixture',
      baseURL: 'https://fixture.weixin.qq.com',
    }),
  )
  const api = async (path, body) => {
    const res = await app.call('/api/' + path, app.headers, body)
    assert.equal(res.status, 200)
    return JSON.parse(res.body)
  }
  async function online() {
    for (let attempt = 0; attempt < 40; attempt++) {
      if ((await api('state')).phase === 'online') return
      await delay(25)
    }
    assert.fail('The test receiver did not resume')
  }
  app = await app.restart()
  await online()
  assert.ok((await api('pause', {})).ok)
  app = await app.restart()
  assert.equal((await api('state')).phase, 'paused')
  assert.ok((await api('resume', {})).ok)
  await online()
  app = await app.restart()
  await online()
})
