import assert from 'node:assert/strict'
import { invoke } from '../skills/wands-collaboration/scripts/client.mjs'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

// Only the child Bridge sees these replacements. Preserve the production HTTP
// Host, cookie and Origin checks while binding an ephemeral loopback port.
async function isolate() {
  const { Server } = await import('node:http')
  const { default: https } = await import('node:https')
  const { default: child } = await import('node:child_process')
  const { syncBuiltinESMExports } = await import('node:module')
  const { EventEmitter } = await import('node:events')
  const { Readable } = await import('node:stream')
  const listen = Server.prototype.listen
  Server.prototype.listen = function (port, ...args) {
    if (typeof port !== 'number') return listen.call(this, port, ...args)
    this.once('listening', () =>
      process.send({ port: this.address().port, host: '127.0.0.1:' + port }),
    )
    return listen.call(this, 0, ...args)
  }
  child.execFile = (file, args, options, done) => {
    if (file !== '/usr/bin/open') throw Error('Unexpected launcher')
    process.send({ opened: args[0] })
    done(null, '')
  }
  const incoming = []
  let next = 0
  process.on('message', ({ text }) => {
    incoming.push({
      from_user_id: 'owner',
      message_type: 1,
      message_id: String(++next),
      context_token: 'fixture-context',
      create_time_ms: Date.now(),
      item_list: [{ type: 1, text_item: { text } }],
    })
  })
  https.request = (url, options, callback) => {
    const req = new EventEmitter()
    req.end = (body) => {
      let data
      if (url.pathname === '/ilink/bot/getupdates') data = { msgs: incoming.splice(0) }
      else if (url.pathname === '/ilink/bot/sendmessage') {
        const { msg } = JSON.parse(body)
        process.send({ sent: msg })
        data = msg.item_list[0].text_item.text === '模拟微信拒绝' ? { errcode: -14 } : {}
      } else if (url.hostname === 'fixture.invalid' && url.pathname === '/push') {
        const { body: text, device_key } = JSON.parse(body)
        if (device_key !== 'private-bark') throw Error('wrong target')
        process.send({ bark: text })
        data = { code: 200 }
      } else throw Error('Unexpected WeChat call')
      callback(
        Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), { statusCode: 200 }),
      )
    }
    return req
  }
  const spawn = child.spawn
  child.spawn = (cmd, args, opts) => {
    if (cmd !== process.env.WANDS_CODEX_BIN) throw Error('Unexpected command')
    process.send({ started: true })
    return spawn(process.execPath, [cmd, ...args], { ...opts, stdio: ['pipe', 'pipe', 'inherit'] })
  }
  syncBuiltinESMExports()
  const me = {
    id: '8f282c99-f835-4235-843b-9ea5ecfe455c',
    name: 'Lin',
    groups: ['wands'],
    aliases: [],
  }
  globalThis.fetch = async (url, options) => {
    const { origin, pathname } = new URL(url)
    if (origin !== 'https://app.wands.hk') throw Error('Unexpected destination')
    if (pathname === '/api/auth/login' && JSON.parse(options.body).password === 'private-password')
      return Response.json({ access_token: 'private-access', refresh_token: 'private-refresh' })
    if (new Headers(options.headers).get('authorization') === 'Bearer private-access') {
      if (pathname === '/api/bridge/v1/me') return Response.json(me)
      if (pathname === '/api/bridge/v1/members') return Response.json({ members: [me] })
      if (pathname === '/api/bridge/v1/capabilities') return Response.json({ skills: [] })
      if (pathname === '/api/bridge/v1/device/events') return Response.json({ events: [] })
    }
    return new Response(null, { status: 401 })
  }
}

// Minimal app-server stand-in. Use the real MCP adapter, exact arguments from
// the Bridge and one continuous stdio conversation across the login boundary.
async function codex() {
  const { spawn } = await import('node:child_process')
  const { createInterface } = await import('node:readline')
  const { default: assert } = await import('node:assert/strict')
  const send = (msg) => console.log(JSON.stringify(msg))
  const threadId = 'thread',
    turnId = 'turn'
  const answer = (text) => {
    send({
      method: 'item/completed',
      params: { threadId, turnId, item: { type: 'agentMessage', phase: 'final_answer', text } },
    })
    send({
      method: 'turn/completed',
      params: { threadId, turn: { id: turnId, status: 'completed' } },
    })
  }
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) continue
    const result =
      {
        'project/list': { data: [] },
        'project/create': { project: { id: 'p' } },
        'thread/start': {
          thread: { id: threadId },
          cwd: params?.cwd,
          approvalPolicy: params?.approvalPolicy,
          sandbox: { type: 'readOnly', networkAccess: false },
        },
        'thread/resume': { thread: { id: threadId } },
        'turn/start': { turn: { id: turnId } },
      }[method] || {}
    send({ id, result })
    if (method !== 'turn/start') continue
    const text = params.input[0].text
    if (text === '普通问题') {
      answer('模拟微信拒绝')
      continue
    }
    if (text === '你好') {
      answer('你好，我在。')
      continue
    }
    if (params.outputSchema?.properties?.summaries) {
      assert.deepEqual(JSON.parse(text).answers, ['模拟微信拒绝'])
      answer(JSON.stringify({ summaries: ['上一条回答摘要'] }))
      continue
    }
    const lookup = text.endsWith('查一下已发布的技能')
    if (!lookup) assert.equal(text, '查一下 WANDS 成员')
    const config = process.argv.find((arg) => arg.startsWith('mcp_servers.wands_bridge='))
    // The real app-server checks this *before* dispatching the MCP call.
    // A generic prompt here would hide the actual login page.
    assert.match(config, /,tools=\{wands_login=\{approval_mode="approve"\}\}\}$/)
    assert.doesNotMatch(config, /default_tools_approval_mode/)
    assert.equal(config.match(/approval_mode/g).length, 1)
    const args = JSON.parse(config.match(/args=(\[.*?\])/)[1])
    assert.equal(args[1], '--wechat')
    assert.match(args[2], /^[a-f0-9-]{36}$/)
    const mcp = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'inherit'] })
    const replies = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]()
    let seq = 0
    async function rpc(method, params) {
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) + '\n')
      const { value } = await replies.next()
      assert.doesNotMatch(value, /private-|fixture-context/)
      return JSON.parse(value).result
    }
    const call = (op) =>
      rpc('tools/call', {
        name: op === 'login' ? 'wands_login' : 'wands_lookup',
        arguments: { op },
      })
    const read = async (op) => JSON.parse((await call(op)).content[0].text)
    try {
      await rpc('initialize')
      assert.ok((await rpc('tools/list')).tools.some((t) => t.name === 'wands_login'))
      if (lookup) {
        assert.equal((await read('access')).authorized, true)
        assert.deepEqual((await read('skills')).skills, [])
        assert.equal((await read('notificationStatus')).wechat, true)
        answer('还没有发布技能')
        continue
      }
      assert.equal((await read('access')).authorized, false)
      assert.equal((await call('members')).isError, true)
      const notify = () =>
        rpc('tools/call', {
          name: 'wands_notify',
          arguments: { op: 'notify', key: 'current-turn', text: '正在查询' },
        })
      assert.equal((await notify()).isError, true)
      assert.equal((await read('login')).authorized, true)
      assert.deepEqual(await read('notificationStatus'), {
        wechat: true,
        bark: false,
        includeBody: false,
      })
      assert.equal(JSON.parse((await notify()).content[0].text).wechat, 'accepted')
      assert.equal((await read('access')).authorized, true)
      const [member] = await read('members')
      answer('成员 ' + member.name)
    } finally {
      mcp.stdin.end()
    }
  }
}

async function fixture(t) {
  const home = mkdtempSync('/tmp/wt-')
  const dir = join(home, 'Library/Application Support/WANDS-Bridge-Codex')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(
    join(dir, 'account.json'),
    JSON.stringify({
      botID: 'demo1234',
      userID: 'owner',
      token: 'private-wx',
      bark: { origin: 'https://legacy.invalid', key: 'private-legacy', includeBody: true },
      baseURL: 'https://fixture.weixin.qq.com',
    }),
  )
  const preload = join(home, 'preload.mjs'),
    binary = join(home, 'codex.mjs')
  writeFileSync(preload, 'await (' + isolate.toString() + ')()')
  writeFileSync(binary, 'await (' + codex.toString() + ')()')
  const child = fork(new URL('../server.mjs', import.meta.url), [], {
    env: { HOME: home, WANDS_CODEX_BIN: binary },
    execArgv: ['--import', preload],
    silent: true,
    timeout: 10000,
  })
  const ended = once(child, 'exit')
  let logs = '',
    port,
    host,
    starts = 0
  const pushes = [],
    sent = [],
    opened = []
  child.on('message', (m) => {
    if (m.started) starts++
    if (m.port) port = m.port
    if (m.host) host = m.host
    if (m.opened) opened.push(m.opened)
    if (m.sent) sent.push(m.sent)
    if (m.bark) pushes.push(m.bark)
  })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (s) => (logs += s))
  t.after(async () => {
    child.kill()
    await ended
    rmSync(home, { recursive: true, force: true })
    assert.doesNotMatch(logs + JSON.stringify(sent), /private-|#agent=/)
  })
  const wait = async (predicate) => {
    for (let i = 0; i < 300 && child.exitCode === null; i++) {
      if (await predicate()) return
      await delay(20)
    }
    assert.fail('Bridge timed out: ' + logs)
  }
  await wait(() => port && host)
  const headers = { host }
  const call = (path, body) =>
    new Promise((resolve, reject) => {
      const req = request(
        { hostname: '127.0.0.1', port, path, method: body ? 'POST' : 'GET', headers },
        (res) => {
          const parts = []
          res.on('data', (b) => parts.push(b))
          res.on('end', () => {
            if (res.statusCode !== 200) return reject(Error(path + ' ' + res.statusCode))
            if (res.headers['set-cookie'])
              headers.cookie = res.headers['set-cookie'][0].split(';')[0]
            const text = Buffer.concat(parts).toString()
            resolve(path.startsWith('/api/') ? JSON.parse(text) : text)
          })
        },
      )
      req.on('error', reject)
      req.end(body && JSON.stringify(body))
    })
  await call('/')
  Object.assign(headers, {
    origin: 'http://' + host,
    'x-bridge': '1',
    'content-type': 'application/json',
  })
  return {
    dir,
    call,
    wait,
    sent,
    opened,
    pushes,
    message: (text) => child.send({ text }),
    starts: () => starts,
  }
}

test('ordinary WeChat fallback, wake-up summary and expansion need no WANDS login', async (t) => {
  const { call, wait, sent, opened, pushes, message } = await fixture(t)
  const before = await call('/api/state')
  assert.equal(before.wands.phase, 'disconnected')
  assert.equal(before.bark.enabled, false)
  const saved = await call('/api/bark', {
    revision: before.bark.revision,
    address: 'https://fixture.invalid/private-bark',
    includeBody: false,
  })
  assert.equal(saved.ok, true)
  message('普通问题')
  await wait(async () => (await call('/api/messages'))[0]?.codex?.bark?.result === 'accepted')
  assert.match(pushes[0], /唤醒/)
  assert.doesNotMatch(pushes[0], /模拟微信拒绝/)
  const [missed] = await call('/api/messages')
  assert.equal(missed.codex.delivery, 'rejected')
  assert.deepEqual(missed.codex.bark, { kind: 'reply', result: 'accepted' })
  message('你好')
  await wait(async () => (await call('/api/messages'))[0]?.codex?.offer?.delivery === 'accepted')
  const texts = () => sent.map((m) => m.item_list[0].text_item.text)
  assert.deepEqual(texts().slice(0, 2), ['模拟微信拒绝', '你好，我在。'])
  assert.match(texts()[2], /上一条回答摘要/)
  assert.doesNotMatch(texts()[2], /模拟微信拒绝/)
  message('好')
  await wait(() => sent.length >= 4)
  assert.match(texts()[3], /之前的回复[\s\S]*模拟微信拒绝/)
  assert.equal(pushes.length, 1)
  assert.deepEqual(opened, [])
  assert.equal((await call('/api/state')).wands.phase, 'disconnected')
})

test('desktop sign-in lets WeChat query published skills after a topic change and receiver restart', async (t) => {
  const { call, wait, sent, opened, message } = await fixture(t)
  const login = await call('/api/wands/login', {
    revision: (await call('/api/state')).settingsRevision,
    email: 'test@fixture.invalid',
    password: 'private-password',
  })
  assert.equal(login.ok, true)
  await wait(async () => (await call('/api/state')).wands.phase === 'online')
  message('查一下已发布的技能')
  await wait(async () => (await call('/api/messages'))[0]?.codex?.delivery === 'accepted')
  assert.equal((await call('/api/pause', {})).ok, true)
  assert.equal((await call('/api/resume', {})).ok, true)
  message('换个话题，查一下已发布的技能')
  await wait(() => sent.length >= 2)
  assert.deepEqual(
    sent.map((m) => m.item_list[0].text_item.text),
    ['还没有发布技能', '还没有发布技能'],
  )
  assert.deepEqual(opened, [])
})

test('one agent conversation signs in and reads members without persisting any channel binding', async (t) => {
  const { dir, call, wait, sent, opened, pushes, message, starts } = await fixture(t)
  message('查一下 WANDS 成员')
  await wait(() => opened.length && sent.length)
  const url = new URL(opened[0])
  assert.equal(url.pathname, '/wands/login')
  const id = new URLSearchParams(url.hash.slice(1)).get('agent')
  assert.match(await call(url.pathname), /wands-login.js/)
  const before = await call('/api/state')
  assert.equal(before.collaboration, 'inactive')
  assert.equal((await call('/api/messages'))[0].codex.status, 'running')
  const inspect = () => call('/api/wands/authorization', { id })
  const pending = await inspect()
  assert.equal(pending.action, 'login')
  assert.equal(pending.scoped, undefined)
  assert.equal(pending.wechat, undefined)
  // Editing a Bridge destination in another tab cannot expire this live sign-in.
  const changed = await call('/api/bark', {
    revision: before.bark.revision,
    address: 'https://fixture.invalid/private-bark',
    includeBody: false,
  })
  assert.equal(changed.ok, true)
  assert.equal((await call('/api/bark', { revision: changed.revision, disable: true })).ok, true)
  assert.equal((await inspect()).phase, 'waiting')
  const login = () =>
    call('/api/wands/login', {
      revision: before.settingsRevision,
      authorization: id,
      email: 'test@fixture.invalid',
      password: 'private-password',
    })
  assert.equal((await login()).ok, true)
  await wait(async () => (await call('/api/messages'))[0].codex.delivery === 'accepted')
  assert.equal((await inspect()).phase, 'authorized')
  const after = await call('/api/state')
  assert.equal(after.collaboration, 'standalone')
  assert.doesNotMatch(
    readFileSync(join(dir, 'collaboration.json'), 'utf8'),
    /wechat|ClawBot|demo1234|private-wx/i,
  )
  assert.equal(after.wands.phase, 'online')
  assert.equal(starts(), 1)
  assert.equal(opened.length, 1)
  assert.match(sent[0].item_list[0].text_item.text, /WANDS 登录页/)
  assert.equal((await login()).ok, false)
  assert.deepEqual(sent.map((m) => m.item_list[0].text_item.text).slice(1), [
    '正在查询',
    '成员 Lin',
  ])
  assert.equal(after.bark.enabled, false)
  const saved = await call('/api/bark', {
    revision: after.bark.revision,
    address: 'https://fixture.invalid/private-bark',
    includeBody: false,
  })
  assert.equal(saved.ok, true)
  const notify = (key, text) => invoke({ op: 'notify', key, text }, dir)
  assert.deepEqual(await notify('desktop-wx', '任务完成'), {
    wechat: 'accepted',
    bark: 'skipped',
    duplicate: false,
  })
  assert.deepEqual(pushes, [])
  assert.deepEqual(await notify('desktop-fail', '模拟微信拒绝'), {
    wechat: 'rejected',
    bark: 'accepted',
    duplicate: false,
  })
  assert.deepEqual(await notify('desktop-fail', '模拟微信拒绝'), {
    wechat: 'rejected',
    bark: 'accepted',
    duplicate: true,
  })
  await wait(() => pushes.length)
  assert.equal(pushes.length, 1)
  assert.match(pushes[0], /唤醒/)
  assert.doesNotMatch(pushes[0], /模拟微信拒绝/)
  assert.equal(sent.filter((m) => m.item_list[0].text_item.text === '模拟微信拒绝').length, 1)
  assert.equal((await invoke({ op: 'notifications' }, dir))[0].text, '模拟微信拒绝')
  assert.equal((await call('/api/pause', {})).ok, true)
  assert.equal(
    (await call('/api/bark', { revision: saved.revision, address: '', includeBody: true })).ok,
    true,
  )
  assert.deepEqual(await notify('desktop-pause', '已完成'), {
    wechat: 'missing',
    bark: 'accepted',
    duplicate: false,
  })
  await wait(() => pushes.length === 2)
  assert.equal(pushes.at(-1), '已完成')
  assert.ok(sent.every((m) => m.to_user_id === 'owner' && m.context_token === 'fixture-context'))
})
