import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRelay } from '../relay/server.mjs'

const id = (i) => 'ec7d92bd-3ddf-44e8-9ec6-' + String(i).padStart(12, '0')
const alice = 'private-auth-alice'
const bob = 'private-auth-bob'
const ttl = 180_000
const lifetime = 30 * 86400000
const origin = 'https://app.wands.hk'

// Use a real ephemeral relay and a separate on-disk database per test. No
// real WANDS API is contacted, even while the relay is being restarted.
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wb-device-'))
  const profiles = [1, 2, 3].map((i) => ({
    id: id(i),
    name: 'Member ' + i,
    role: 'student',
    status: 'active',
    email: 'private-' + i + '@test.invalid',
  }))
  const verified = new Map([
    [alice, { ...profiles[0] }],
    [bob, { ...profiles[1] }],
    ['private-shared', { ...profiles[2] }],
  ])
  let clock = 1_800_000_000_000,
    server,
    url,
    delay
  const calls = []
  const now = () => clock
  const advance = (ms) => {
    clock += ms
  }

  // Deterministic ordering for cancellation/revocation while verification or
  // membership checks are in flight. No sleep or dependence on wall time.
  function pause(path) {
    const entered = Promise.withResolvers()
    const done = Promise.withResolvers()
    delay = { path, entered, done }
    return { entered: entered.promise, release: done.resolve }
  }
  async function authority(url, options) {
    const bearer = options.headers.Authorization
    calls.push({ path: url.pathname, bearer })
    if (delay?.path === url.pathname) {
      const gate = delay
      delay = undefined
      gate.entered.resolve()
      await gate.done.promise
    }
    if (url.pathname === '/users') return Response.json(profiles)
    const member = verified.get(bearer?.slice(7))
    if (url.pathname === '/auth/verify' && member) return Response.json(member)
    return Response.json({ detail: 'private-upstream-error' }, { status: 401 })
  }
  async function stop() {
    if (!server?.listening) return
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
  async function restart() {
    await stop()
    server = createRelay({
      now,
      dbPath: join(dir, 'relay.sqlite'),
      wandsVerifyUrl: 'https://wands.invalid/auth/verify',
      wandsDirectoryUrl: 'https://wands.invalid/users',
      wandsExcludeIds: [id(3)],
      fetchImpl: authority,
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    url = 'http://127.0.0.1:' + server.address().port + '/v1/'
  }
  t.after(async () => {
    await stop()
    rmSync(dir, { force: true, recursive: true })
  })
  await restart()

  async function request(path, { method = 'POST', body, token, headers, status = 200 }) {
    const response = await fetch(url + path, {
      method,
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        ...(token && { Authorization: 'Bearer ' + token }),
        ...headers,
      },
      body: JSON.stringify(body),
    })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('set-cookie'), null)
    const text = await response.text()
    assert.doesNotMatch(text, /private-|@test\.invalid|refresh_token|access_token/)
    assert.equal(response.status, status, path + ' ' + text)
    const data = JSON.parse(text)
    if (status >= 400) assert.deepEqual(Object.keys(data), ['error'])
    return data
  }
  const post = (op, body, options = {}) => request('device/' + op, { ...options, body })
  const start = (action = 'login', member) => post('start', { action, member })
  const inspect = ({ phone }, status) => post('inspect', { phone }, { status })
  const approve = ({ phone }, token = alice, status) =>
    post('approve', { phone }, { token, status, headers: { Origin: origin } })
  const poll = ({ device }, status) => post('poll', { device }, { status })
  const finish = ({ device }, ok, status) => post('finish', { device, ok }, { status })
  const me = (token, status) => request('me', { method: 'GET', token, status })
  const publish = (token, status) =>
    request('capabilities', { method: 'PUT', token, body: { skills: [] }, status })
  async function claim() {
    const session = await start()
    await approve(session)
    return { ...session, ...(await poll(session)) }
  }
  function checkStorage(...secrets) {
    for (const file of readdirSync(dir)) {
      const bytes = readFileSync(join(dir, file))
      for (const secret of secrets) assert.equal(bytes.includes(secret), false, file)
    }
  }
  return {
    request,
    post,
    start,
    inspect,
    approve,
    poll,
    finish,
    claim,
    me,
    publish,
    checkStorage,
    profiles,
    calls,
    restart,
    now,
    advance,
    pause,
  }
}

test('device endpoints reject wrong origins, methods, invalid fields and swapped ticket types', async (t) => {
  const { request, post, start, inspect, approve, poll, calls, now } = await fixture(t)
  const body = { action: 'login' }
  await request('device/start', { method: 'GET', status: 401 })
  await post('start', body, { status: 403, headers: { origin: 'https://unrelated.invalid' } })
  await post('start', body, { status: 415, headers: { 'Content-Type': 'text/plain' } })
  await post('unknown', body, { status: 404 })
  for (const invalid of [
    null,
    {},
    [],
    { action: 'logout' },
    { action: 'approve' },
    { ...body, member: 'Member 1' },
    { ...body, redirect: 'https://other.invalid' },
    { ...body, password: 'private-not-a-password' },
  ])
    await post('start', invalid, { status: 400 })
  const session = await start()
  const { phone, device, code, expiresAt } = session
  assert.match(phone, /^[\w-]{43}$/)
  assert.match(device, /^[\w-]{43}$/)
  assert.notEqual(phone, device)
  assert.match(code, /^\d{6}$/)
  assert.equal(expiresAt, now() + ttl)
  assert.deepEqual(await inspect(session), { action: 'login', phase: 'waiting', code, expiresAt })
  await inspect({ phone: device }, 410)
  await approve({ phone: device }, alice, 410)
  await poll({ device: phone }, 410)
  await post('finish', { device: phone, ok: false }, { status: 410 })
  await post('approve', { phone, member: id(1) }, { token: alice, status: 400 })
  await post('inspect', { phone: code }, { status: 400 })
  await post('poll', { phone, device }, { status: 400 })
  await post('approve', { phone }, { status: 401 })
  await post('finish', { device, ok: 'true' }, { status: 400 })
  assert.deepEqual(await poll(session), { phase: 'waiting' })
  assert.equal(calls.length, 0)
})

test('only the Mac claims credentials, once, even with concurrent polls or a relay restart', async (t) => {
  const f = await fixture(t)
  const session = await f.start()
  const other = await f.start()
  await f.finish(session, true, 409)
  assert.deepEqual(await f.approve(session), { phase: 'approved' })
  await f.approve(session, bob, 409)
  await f.finish(session, true, 409)
  assert.deepEqual(await f.poll(other), { phase: 'waiting' })
  const claims = await Promise.all([f.poll(session), f.poll(session)])
  const issued = claims.filter((x) => x.token)
  assert.equal(issued.length, 1)
  const { token, until } = issued[0]
  assert.match(token, /^wb1_[\w-]{43}$/)
  assert.equal(until, f.now() + lifetime)
  assert.deepEqual(issued[0], { phase: 'claimed', member: id(1), token, until })
  assert.deepEqual(
    claims.find((x) => !x.token),
    { phase: 'claimed' },
  )
  assert.deepEqual(await f.inspect(session), {
    phase: 'claimed',
    action: 'login',
    code: session.code,
    expiresAt: session.expiresAt,
  })
  assert.equal((await f.me(token)).id, id(1))
  assert.deepEqual(await f.finish(session, true), { phase: 'completed' })
  assert.deepEqual(await f.finish(session, true), { phase: 'completed' })
  assert.deepEqual(await f.poll(session), { phase: 'completed' })
  const secrets = [alice, token, session.device, session.phone, other.device, other.phone]
  f.checkStorage(...secrets)
  await f.restart()
  f.checkStorage(...secrets)
  await f.poll(session, 410)
  await f.inspect(other, 410)
  f.advance(ttl)
  assert.deepEqual(await f.me(token), { id: id(1), name: 'Member 1', groups: ['wands'] })
  await f.publish(token)
  await f.request('device/events?after=0', { method: 'GET', token })
  assert.ok(
    f.calls.every((c) => (c.path === '/users' ? !c.bearer : c.bearer === 'Bearer ' + alice)),
  )
  f.advance(until - f.now())
  await f.me(token, 401)
})

test('consent and re-login require the expected personal account, never another device grant', async (t) => {
  const f = await fixture(t)
  const signedIn = await f.claim()
  await f.finish(signedIn, true)
  const consent = await f.start('approve', id(1))
  await f.approve(consent, signedIn.token, 401)
  await f.approve(consent, 'private-invalid', 401)
  await f.approve(consent, 'private-shared', 403)
  assert.equal((await f.approve(consent, bob, 403)).error, 'account_mismatch')
  assert.deepEqual(await f.poll(consent), { phase: 'waiting' })
  await f.approve(consent)
  assert.deepEqual(await f.poll(consent), { phase: 'claimed', member: id(1) })
  assert.deepEqual(await f.finish(consent, true), { phase: 'completed' })
  assert.deepEqual(await f.poll(consent), { phase: 'completed' })
  const renewal = await f.start('login', id(1))
  await f.approve(renewal, bob, 403)
  await f.approve(renewal, signedIn.token, 401)
  await f.approve(renewal)
  assert.equal((await f.poll(renewal)).member, id(1))
  assert.equal((await f.me(signedIn.token)).id, id(1))
})

test('decline, failed setup, timeout and restart invalidate unfinished grants', async (t) => {
  const f = await fixture(t)
  const denied = await f.start()
  assert.deepEqual(await f.post('decline', { phone: denied.phone }), { phase: 'cancelled' })
  await f.approve(denied, alice, 409)
  assert.deepEqual(await f.poll(denied), { phase: 'cancelled' })
  const failed = await f.claim()
  assert.deepEqual(await f.finish(failed, false), { phase: 'failed' })
  assert.deepEqual(await f.finish(failed, true), { phase: 'failed' })
  await f.me(failed.token, 401)
  const expired = await f.claim()
  f.advance(ttl)
  await f.inspect(expired, 410)
  await f.poll(expired, 410)
  await f.finish(expired, true, 410)
  await f.me(expired.token, 401)
  const lost = await f.claim()
  await f.me(lost.token)
  f.checkStorage(lost.token, lost.phone, lost.device)
  await f.restart()
  await f.me(lost.token, 401)
  await f.finish(lost, true, 410)
})

test('membership changes take effect before granting long-lived access and on subsequent writes', async (t) => {
  const f = await fixture(t)
  const initial = await f.claim()
  f.profiles[0].role = 'staff'
  await f.finish(initial, true, 403)
  await f.me(initial.token, 403)
  f.profiles[0].role = 'student'
  const active = await f.claim()
  await f.finish(active, true)
  f.profiles[0].role = 'professor'
  await f.publish(active.token, 403)
  await f.me(active.token, 403)
  f.profiles[0].role = 'student'
  f.profiles[0].status = 'inactive'
  f.advance(45_000)
  await f.me(active.token, 403)
  f.profiles.shift()
  await f.publish(active.token, 403)
})

test(
  'revocation is per device and survives restart, including a revoke during a delayed write',
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t)
    const a = await f.claim(),
      b = await f.claim()
    await f.finish(a, true)
    await f.finish(b, true)
    await f.post('revoke', {}, { token: alice, status: 401 })
    await f.post('revoke', { member: id(1) }, { token: a.token, status: 400 })
    const gate = f.pause('/users')
    const write = f.publish(a.token, 401)
    await gate.entered
    try {
      assert.deepEqual(await f.post('revoke', {}, { token: a.token }), { revoked: true })
    } finally {
      gate.release()
    }
    await write
    await f.post('revoke', {}, { token: a.token })
    await f.me(a.token, 401)
    await f.restart()
    await f.me(a.token, 401)
    assert.equal((await f.me(b.token)).id, id(1))
  },
)

test(
  'a delayed approval cannot overwrite a newer decline, timeout or another successful approval',
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t)
    for (const decision of ['cancel', 'expire', 'approve']) {
      const session = await f.start()
      const gate = f.pause('/auth/verify')
      const slow = f.approve(session, alice, decision === 'expire' ? 410 : 409)
      await gate.entered
      try {
        if (decision === 'cancel') await f.post('decline', { phone: session.phone })
        if (decision === 'expire') f.advance(ttl)
        if (decision === 'approve') await f.approve(session, bob)
      } finally {
        gate.release()
      }
      await slow
      if (decision === 'expire') await f.poll(session, 410)
      if (decision === 'cancel') assert.deepEqual(await f.poll(session), { phase: 'cancelled' })
      if (decision === 'approve') assert.equal((await f.poll(session)).member, id(2))
    }
  },
)

test(
  'finishing a grant checks again after the directory read and cannot revive a cancelled lease',
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t)
    for (const outcome of ['abort', 'revoke', 'expire']) {
      const lease = await f.claim()
      const gate = f.pause('/users')
      const finishing = f.finish(lease, true, outcome === 'expire' ? 410 : 200)
      await gate.entered
      try {
        if (outcome === 'abort') await f.finish(lease, false)
        if (outcome === 'revoke') await f.post('revoke', {}, { token: lease.token })
        if (outcome === 'expire') f.advance(ttl)
      } finally {
        gate.release()
      }
      const result = await finishing
      if (outcome !== 'expire') assert.deepEqual(result, { phase: 'failed' })
      await f.me(lease.token, 401)
    }
    const grant = await f.claim()
    const decisions = await Promise.all([f.finish(grant, true), f.finish(grant, true)])
    assert.deepEqual(decisions, [{ phase: 'completed' }, { phase: 'completed' }])
    await f.restart()
    await f.me(grant.token)
  },
)
