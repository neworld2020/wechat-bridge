import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  existsSync,
  chmodSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loginWands, yunGuoRelay, wandsSession } from '../lib/wands-session.mjs'
import { ClientError, relayClient } from '../lib/relay-client.mjs'

const api = 'https://app.wands.hk/api'
const login = api + '/auth/login',
  refresh = api + '/auth/refresh',
  relay = api + '/bridge/v1/',
  me = relay + 'me'
const user = { id: '12345678-1234-1234-1234-123456789abc', name: '测试成员' }
const credentials = { email: 'member@example.invalid', password: 'private-input' }
const config = {
  url: yunGuoRelay,
  member: user.id,
  name: user.name,
  wands: { refreshToken: 'private-original' },
  skillRoots: [],
}
const ok = (data) => Response.json(data)
const reject = (status = 401, error = 'private-response') => Response.json({ error }, { status })
const pair = (n = 1, access = 'private-access-' + n) =>
  ok({ access_token: access, refresh_token: 'private-refresh-' + n })
const status = (code) => (e) => {
  assert.ok(e instanceof ClientError)
  assert.equal(e.status, code)
  assert.doesNotMatch(String(e.stack), /private-|example\.invalid|Bearer/)
  return true
}
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-session-'))
  const path = join(dir, 'collaboration.json')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const save = (data) => writeFileSync(path, JSON.stringify(data), { mode: 0o600 })
  const load = () => JSON.parse(readFileSync(path, 'utf8'))
  save(config)
  let clock = 1_800_000_000_000
  const events = []
  const opts = (respond) => ({
    now: () => clock,
    fetchImpl: async (url, init) => {
      events.push({ url, ...init })
      if (respond) {
        const value = await respond(url, init)
        if (value) return value
      }
      if (url === me) return ok(user)
      if (url === refresh) return pair(events.filter((e) => e.url === refresh).length)
      if (url === login) return pair('initial')
      return ok({ accepted: true })
    },
  })
  function open(respond) {
    return relayClient(load(), new AbortController().signal, dir, opts(respond))
  }
  return { dir, path, save, load, events, open, opts, advance: (ms) => (clock += ms) }
}

test('WANDS password goes only to the fixed login URL and the worker receives a verified in-memory token', async (t) => {
  const h = fixture(t)
  const verified = await loginWands(credentials, h.opts())
  assert.deepEqual(verified, {
    url: api + '/bridge',
    member: user.id,
    name: user.name,
    wands: { refreshToken: 'private-refresh-initial' },
  })
  h.save(verified)
  const client = h.open()
  await client('members')
  assert.deepEqual(
    h.events.map((e) => e.url),
    [login, me, relay + 'members'],
  )
  assert.deepEqual(JSON.parse(h.events[0].body), credentials)
  for (const event of h.events) {
    assert.equal(event.redirect, 'error')
    assert.ok(event.signal instanceof AbortSignal)
  }
  for (const e of h.events.slice(1)) {
    assert.equal(e.headers.Authorization, 'Bearer private-access-initial')
    assert.doesNotMatch(JSON.stringify(e), /private-input|private-refresh|example\.invalid/)
  }
  assert.doesNotMatch(readFileSync(h.path, 'utf8'), /private-input|private-access|example\.invalid/)
})

test('login rejects unusable profiles and sanitized provider errors before issuing a configuration', async (t) => {
  const h = fixture(t)
  await assert.rejects(loginWands({ email: '', password: 'private-input' }, h.opts()), status(400))
  assert.equal(h.events.length, 0)
  for (const [respond, expected] of [
    [() => reject(), 401],
    [() => reject(503), 503],
    [
      () => {
        throw Error('private-input')
      },
      503,
    ],
    [() => new Response('private-response'), 503],
    [() => ok({ access_token: 'private-only' }), 401],
    [(url) => url === me && reject(403), 403],
    [(url) => url === me && ok({ id: 'not-a-uuid', name: user.name }), 403],
    [(url) => url === me && ok({ id: user.id }), 403],
    [(url) => url === me && reject(401), 401],
  ])
    await assert.rejects(loginWands(credentials, h.opts(respond)), status(expected))
  assert.deepEqual(h.load(), config)
})

test('no transmission to alternate authorities, through redirects, or on ambiguous credentials', async (t) => {
  const h = fixture(t)
  for (const overrides of [
    { url: 'https://example.invalid' },
    { url: 'http://app.wands.hk/api/bridge' },
    { url: yunGuoRelay + '/' },
    { token: 'private-old' },
    { member: 'x' },
    { wands: {} },
  ])
    assert.throws(
      () => relayClient({ ...config, ...overrides }, new AbortController().signal, h.dir, h.opts()),
      status(400),
    )
  chmodSync(h.path, 0o644)
  await assert.rejects(h.open()('members'), status(401))
  assert.equal(h.events.length, 0)
})

test('restart serializes renewals and keeps updated settings while dropping retired WeChat fields', async (t) => {
  const h = fixture(t)
  h.save({ ...config, wechatBinding: 'fixture-session', notifyBark: true })
  const client = h.open((url) => {
    if (url === me) {
      const checkpoint = h.load()
      assert.equal(checkpoint.wechatBinding, undefined)
      assert.equal(checkpoint.notifyBark, undefined)
      h.save({ ...checkpoint, skillRoots: ['custom'], wechatBinding: 'stale', notifyBark: true })
    }
  })
  await Promise.all([client('members'), client('requests'), client('capabilities')])
  assert.deepEqual(
    h.events.map((e) => e.url),
    [refresh, me, relay + 'members', relay + 'requests', relay + 'capabilities'],
  )
  assert.deepEqual(JSON.parse(h.events[0].body), { refresh_token: 'private-original' })
  assert.equal(h.events[0].headers.Authorization, undefined)
  for (const event of h.events.slice(1)) {
    assert.equal(event.headers.Authorization, 'Bearer private-access-1')
    assert.doesNotMatch(JSON.stringify(event), /private-original|private-refresh/)
  }
  assert.deepEqual(h.load(), {
    ...config,
    skillRoots: ['custom'],
    wands: { refreshToken: 'private-refresh-1' },
  })
  assert.equal(statSync(h.path).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(h.dir), ['collaboration.json'])
  await h.open()('members')
  assert.deepEqual(JSON.parse(h.events.at(-3).body), { refresh_token: 'private-refresh-1' })
  assert.equal(h.load().wands.refreshToken, 'private-refresh-2')
})

test('JWT expiry prompts early renewal. JWT claims cannot supply identity', async (t) => {
  const h = fixture(t)
  const payload = Buffer.from(JSON.stringify({ exp: 1_800_000_100, sub: user.id })).toString(
    'base64url',
  )
  let first = true
  const client = h.open((url) => {
    if (url === refresh && first) {
      first = false
      return pair(1, 'header.' + payload + '.signature')
    }
  })
  await client('members')
  h.advance(70_000)
  await client('members')
  assert.equal(h.events.filter((e) => e.url === refresh).length, 1)
  h.advance(15_000)
  await client('members')
  assert.equal(h.events.filter((e) => e.url === refresh).length, 2)
  assert.equal(h.events.filter((e) => e.url === me).length, 2)
})

test('a changed UUID or rejected renewal blocks all attempts and cannot replace the bound identity', async (t) => {
  for (const [respond, expected, length] of [
    [(url) => url === me && ok({ ...user, id: '22222222-3333-4444-aaaa-bbbbbbbbbbbb' }), 403, 2],
    [(url) => url === me && reject(403), 403, 2],
    [(url) => url === refresh && reject(401), 401, 1],
  ]) {
    const h = fixture(t)
    const client = h.open(respond)
    for (let n = 0; n < 3; n++)
      await assert.rejects(
        client('inboxes/demo/requests', 'POST', { text: 'fixture' }, 'key'),
        status(expected),
      )
    assert.equal(h.events.length, length)
    assert.deepEqual(h.load(), config)
  }
})

test('refresh never restores a logged-out account or overwrites a changed session while it waits', async (t) => {
  for (const update of [
    null,
    { ...config, member: '22222222-3333-4444-aaaa-bbbbbbbbbbbb' },
    { ...config, wands: { refreshToken: 'private-new' } },
    { ...config, token: 'other' },
  ]) {
    const h = fixture(t)
    const client = h.open((url) => {
      if (url === me) update ? h.save(update) : rmSync(h.path)
    })
    await assert.rejects(client('members'), status(401))
    assert.deepEqual(
      h.events.map((e) => e.url),
      [refresh, me],
    )
    if (update) assert.deepEqual(h.load(), update)
    else assert.equal(existsSync(h.path), false)
  }
  const h = fixture(t)
  const client = h.open()
  await client('members')
  rmSync(h.path)
  await assert.rejects(client('members'), status(401))
  assert.equal(h.events.length, 3)
})

test('temporary verification failure retries the same access token after backoff, not another rotation', async (t) => {
  const h = fixture(t)
  let offline = true
  const client = h.open((url) => url === me && offline && reject(503))
  await assert.rejects(client('members'), status(503))
  offline = false
  await assert.rejects(client('members'), status(503))
  h.advance(5000)
  await client('members')
  assert.deepEqual(
    h.events.map((e) => e.url),
    [refresh, me, me, relay + 'members'],
  )
  assert.deepEqual(h.load().wands, { refreshToken: 'private-refresh-1' })
})

test('a long interruption exchanges the pending credential again after its access token expires', async (t) => {
  const h = fixture(t)
  let offline = true
  const client = h.open((url) => url === me && offline && reject(503))
  await assert.rejects(client('members'), status(503))
  offline = false
  h.advance(60 * 60 * 1000)
  await client('members')
  assert.deepEqual(
    h.events.map((e) => e.url),
    [refresh, me, refresh, me, relay + 'members'],
  )
  assert.equal(JSON.parse(h.events[2].body).refresh_token, 'private-refresh-1')
  assert.equal(h.events.at(-1).headers.Authorization, 'Bearer private-access-2')
  assert.deepEqual(h.load().wands, { refreshToken: 'private-refresh-2' })
})

test('interrupted verification survives restart without sending any request with an unverified identity', async (t) => {
  const h = fixture(t)
  await assert.rejects(h.open((url) => url === me && reject(503))('members'), status(503))
  assert.deepEqual(h.load().wands, {
    refreshToken: 'private-original',
    pendingRefreshToken: 'private-refresh-1',
  })
  assert.doesNotMatch(readFileSync(h.path, 'utf8'), /access/)
  await h.open()('capabilities', 'PUT', { skills: [] })
  assert.deepEqual(
    h.events.map((e) => e.url),
    [refresh, me, refresh, me, relay + 'capabilities'],
  )
  assert.equal(JSON.parse(h.events[2].body).refresh_token, 'private-refresh-1')
  assert.equal(h.events.at(-1).headers.Authorization, 'Bearer private-access-2')
  assert.deepEqual(h.load().wands, { refreshToken: 'private-refresh-2' })
})

test('a 401 read can renew once, repeated rejection or membership removal does not cause a retry loop', async (t) => {
  for (const mode of ['once', 'repeat', 'removed']) {
    const h = fixture(t)
    let n = 0
    const client = h.open((url) => {
      if (url !== relay + 'members') return
      if (mode === 'removed') return reject(403, 'not_invited')
      if (++n === 1 || mode === 'repeat') return reject()
    })
    if (mode === 'once') assert.equal((await client('members')).accepted, true)
    else
      for (let i = 0; i < 2; i++)
        await assert.rejects(client('members'), status(mode === 'removed' ? 403 : 401))
    assert.equal(h.events.filter((e) => e.url === refresh).length, mode === 'removed' ? 1 : 2)
  }
})

test('no failed or uncertain mutation gets automatically replayed, even when a read would refresh', async (t) => {
  for (const [failure, expected] of [
    [() => reject(401), 401],
    [() => reject(503), 503],
    [
      () => {
        throw Error('private-access')
      },
      503,
    ],
    [() => new Response('private-body'), 503],
  ]) {
    const h = fixture(t)
    const client = h.open((url) => url === relay + 'requests/x/updates' && failure())
    await assert.rejects(
      client('requests/x/updates', 'POST', { action: 'start' }, 'stable-key'),
      status(expected),
    )
    assert.deepEqual(
      h.events.map((e) => e.url),
      [refresh, me, relay + 'requests/x/updates'],
    )
    assert.equal(h.events.at(-1).headers['Idempotency-Key'], 'stable-key')
  }
})

test('an interrupted renewal timeout is sanitized and uses bounded retry backoff', async (t) => {
  const h = fixture(t)
  const session = wandsSession(config, h.dir, {
    ...h.opts(async (url, opts) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 1000)
        opts.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            reject(Error('private-timeout'))
          },
          { once: true },
        )
      })
    }),
    timeout: 5,
  })
  await assert.rejects(session.token(), status(503))
  await assert.rejects(session.token(), status(503))
  assert.equal(h.events.length, 1)
  assert.deepEqual(h.load(), config)
})

test('standalone device credentials keep their original HTTP contract', async (t) => {
  const h = fixture(t)
  const client = relayClient(
    { url: 'http://127.0.0.1:17327', token: 'private-device' },
    new AbortController().signal,
    undefined,
    h.opts(),
  )
  await client('members')
  assert.equal(h.events.length, 1)
  assert.equal(h.events[0].url, 'http://127.0.0.1:17327/v1/members')
  assert.equal(h.events[0].headers.Authorization, 'Bearer private-device')
})
