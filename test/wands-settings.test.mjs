import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { wandsSettings } from '../lib/wands-settings.mjs'
import { sessionKey } from '../lib/store.mjs'
import { loginWands, wandsRelay } from '../lib/wands-session.mjs'
import { createRelay } from '../relay/server.mjs'
import { invoke } from '../skills/wands-collaboration/scripts/client.mjs'

const account = { userID: 'test-local', botID: 'bot-test', token: 'wechat-setting-fixture' }
const members = ['Alice', 'Bob'].map((name, i) => ({
  name,
  id: 'cc319685-0aff-44df-8c7a-50ef65c1503' + i,
  status: 'active',
  role: 'student',
}))
const credentials = (n, bindWeChat = true) => ({
  email: members[n].name + '@fixture.invalid',
  password: 'test-input',
  bindWeChat,
})
const opts = {
  wandsVerifyUrl: 'https://auth.invalid/auth/verify',
  wandsDirectoryUrl: 'https://auth.invalid/users',
}
const read = (dir) => readFileSync(join(dir, 'collaboration.json'), 'utf8')
function root(t) {
  const dir = mkdtempSync('/tmp/bwa-')
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  return dir
}

// Real local worker sockets, identity directory and relay. Only the WANDS
// login authority and transport address are replaced with test endpoints.
test('WANDS login, pairing, directory, request, refresh on restart, reply and local sign-out', async (t) => {
  const dirA = root(t),
    dirB = root(t)
  const clients = new Set()
  const counts = { login: 0, refresh: 0 }
  const fetchOriginal = globalThis.fetch
  const relay = createRelay({
    ...opts,
    fetchImpl: async (url, init) => {
      if (url.pathname === '/users') return Response.json(members)
      const identity = members.find((m) => init.headers.Authorization === 'Bearer access-' + m.name)
      return identity ? Response.json(identity) : new Response(null, { status: 401 })
    },
  })
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const local = 'http://127.0.0.1:' + relay.address().port
  const tokens = new Map()
  globalThis.fetch = async (url, init) => {
    if (url.startsWith(wandsRelay + '/v1/'))
      return fetchOriginal(url.replace(wandsRelay, local), init)
    const isLogin = url === 'https://app.wands.hk/api/auth/login'
    assert.ok(isLogin || url === 'https://app.wands.hk/api/auth/refresh')
    const body = JSON.parse(init.body)
    const identity = isLogin
      ? members.find(
          (m) => body.email === m.name + '@fixture.invalid' && body.password === 'test-input',
        )
      : tokens.get(body.refresh_token)
    if (!identity) return new Response(null, { status: 401 })
    if (isLogin) counts.login++
    else {
      tokens.delete(body.refresh_token)
      counts.refresh++
    }
    const refresh = 'fixture-rotate-' + identity.name + counts.refresh
    tokens.set(refresh, identity)
    return Response.json({ access_token: 'access-' + identity.name, refresh_token: refresh })
  }
  t.after(async () => {
    for (const c of clients) await c.close()
    globalThis.fetch = fetchOriginal
    relay.closeAllConnections()
    await new Promise((resolve) => relay.close(resolve))
  })
  async function boot(dir) {
    const instance = wandsSettings({
      dir,
      account: () => account,
      changed: () => {},
      signIn: async (input) => ({ ...(await loginWands(input)), skillRoots: [] }),
    })
    await instance.initialize()
    clients.add(instance)
    return instance
  }
  async function wait(c) {
    for (let i = 0; i < 100 && c.view().phase !== 'online'; i++) await delay(15)
    assert.equal(c.view().phase, 'online')
  }
  const a = await boot(dirA),
    b = await boot(dirB)
  assert.equal(a.view().phase, 'disconnected')
  await assert.rejects(a.update('login', { ...credentials(0), password: 'bad' }), /邮箱或密码/)
  assert(!existsSync(join(dirA, 'collaboration.json')))
  await a.update('login', credentials(0))
  await b.update('login', credentials(1, false))
  await Promise.all([wait(a), wait(b)])
  assert.equal(counts.refresh, 0)
  assert.equal(statSync(join(dirA, 'collaboration.json')).mode & 0o777, 0o600)
  assert.equal(JSON.parse(read(dirA)).wechatBinding, sessionKey(account))
  assert.doesNotMatch(read(dirA), /test-input|access-Alice|@fixture|wechat-setting-fixture/)
  assert.deepEqual(a.view(), { phase: 'online', name: 'Alice' })
  assert(a.service.forWeChat(account))
  assert(!a.service.forWeChat({ ...account, userID: 'different' }))
  assert(!b.service.forWeChat(account))
  await b.update('bind', {})
  await wait(b)
  assert(b.service.forWeChat(account))
  assert.equal(counts.refresh, 1)
  await assert.rejects(a.update('login', credentials(1)), /先退出/)
  const cmd = (dir, op, parameters = {}) => invoke({ op, ...parameters }, dir)
  assert.deepEqual(
    (await cmd(dirA, 'members')).map((u) => u.name),
    ['Alice', 'Bob'],
  )
  const job = await cmd(dirA, 'request', {
    to: members[1].id,
    skill: 'message',
    key: 'fixture-message-id',
    text: '测试消息',
    allowContact: true,
  })
  await cmd(dirB, 'sync')
  const [notice] = await cmd(dirB, 'notices')
  assert.equal(notice.id, job.id)
  await cmd(dirB, 'respond', {
    id: job.id,
    version: notice.version,
    action: 'complete',
    text: '收到',
  })
  await a.close()
  clients.delete(a)
  const resumed = await boot(dirA)
  await wait(resumed)
  assert.equal(counts.refresh, 2)
  assert.equal(JSON.parse(read(dirA)).wands.refreshToken, 'fixture-rotate-Alice2')
  assert.equal((await cmd(dirA, 'inspect', { id: job.id })).history.at(-1).text, '收到')
  await resumed.update('logout', {})
  assert.equal(resumed.view().phase, 'disconnected')
  assert(!existsSync(join(dirA, 'collaboration.json')))
  assert(!existsSync(join(dirA, 'agent.sock')))
  assert.equal(b.view().phase, 'online')
})

test('setup cannot replace a custom config or bind an account that changed during login', async (t) => {
  const dir = root(t)
  const cfg = join(dir, 'collaboration.json')
  const old = JSON.stringify({ url: 'http://127.0.0.1:17327', token: 'fixture-old', member: 'old' })
  writeFileSync(cfg, old, { mode: 0o600 })
  let count = 0
  const opts = {
    dir,
    account: () => account,
    changed: () => {},
    start: async () => ({ close: async () => {} }),
    signIn: async () => {
      count++
      return { url: wandsRelay, member: members[0].id, wands: { refreshToken: 'fixture' } }
    },
  }
  const local = wandsSettings(opts)
  await local.initialize()
  assert.equal(local.view().phase, 'custom')
  for (const action of ['login', 'bind', 'logout'])
    await assert.rejects(local.update(action, credentials(0)), /配置文件/)
  assert.equal(count, 0)
  assert.equal(read(dir), old)
  await local.close()
  rmSync(cfg)
  const fresh = wandsSettings(opts)
  await fresh.initialize()
  await assert.rejects(
    fresh.update('login', credentials(0), () => {
      throw Error('stale')
    }),
  )
  assert.equal(count, 1)
  assert(!existsSync(cfg))
  assert.equal(fresh.view().phase, 'disconnected')
})

test('failed startup restores the previous settings and does not echo secrets', async (t) => {
  const dir = root(t)
  const cfg = join(dir, 'collaboration.json')
  const prior = {
    url: wandsRelay,
    member: members[0].id,
    wands: { refreshToken: 'first-fixture' },
    name: 'Alice',
  }
  writeFileSync(cfg, JSON.stringify(prior), { mode: 0o600 })
  let action = 0
  const local = wandsSettings({
    dir,
    account: () => account,
    changed: () => {},
    start: async (dir, account, { onConnection }) => {
      if (++action === 2) throw Error('sensitive-diagnostic')
      onConnection('online')
      return { close: async () => {} }
    },
  })
  await local.initialize()
  await assert.rejects(
    local.update('bind', {}),
    (e) => e.status === 503 && !e.message.includes('sensitive-diagnostic'),
  )
  assert.deepEqual(JSON.parse(read(dir)), prior)
  assert.equal(local.view().phase, 'online')
  await local.close()
})
