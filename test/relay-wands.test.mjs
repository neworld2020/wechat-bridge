import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { identities } from '../relay/auth.mjs'
import { createRelay } from '../relay/server.mjs'

const urls = {
  wandsVerifyUrl: 'https://wands.invalid/api/auth/verify',
  wandsDirectoryUrl: 'https://wands.invalid/api/users',
}
const id = (i) => 'dea335db-c0f7-40e5-9788-' + String(i).padStart(12, '0')
const person = (n, role = 'student', status = 'active') => ({
  id: id(n),
  name: 'User ' + n,
  email: 'private' + n + '@test.invalid',
  role,
  status,
})
const start = 1_800_000_000_000
const jwt = (n, seconds = 600) =>
  'test.' +
  Buffer.from(JSON.stringify({ exp: start / 1000 + seconds, sub: id(999) })).toString('base64url') +
  '.' +
  n

test('WANDS directory is exclusive, requires separate same-origin trusted endpoints and UUID exclusions', () => {
  for (const override of [
    { members: [] },
    { members: [{ id: 'admin', token: 'admin-device' }] },
    { tokenHash: 'a'.repeat(64) },
    { wandsVerifyUrl: undefined },
    { wandsVerifyUrl: '' },
    { wandsDirectoryUrl: 'https://elsewhere.invalid/users' },
    { wandsDirectoryUrl: urls.wandsVerifyUrl },
    { wandsDirectoryUrl: 'https://name:password@wands.invalid/users' },
    { wandsDirectoryUrl: 'https://wands.invalid/users?token=example' },
    {
      wandsVerifyUrl: 'http://wands.invalid/auth/verify',
      wandsDirectoryUrl: 'http://wands.invalid/users',
    },
    { wandsExcludeIds: ['unknown'] },
    { wandsExcludeIds: null },
  ])
    assert.throws(() => identities({ ...urls, ...override }))
  assert.doesNotThrow(() => identities({ ...urls, wandsExcludeIds: [id(3)] }))
})

// Local HTTP endpoints exercise the same bearer/redirect rules as a loopback
// WANDS API. Only /auth/verify receives the caller's synthetic access token.
async function fixture(t) {
  let time = start
  const calls = []
  const lab = {
    calls,
    advance: (ms) => {
      time += ms
    },
    profiles: [
      person(1),
      person(2, 'professor'),
      person(3, 'staff'),
      person(4, 'other'),
      person(5, 'staff', 'inactive'),
      person(6, 'student', 'alumni'),
      person(7, 'staff'),
      { ...person(8), name: '   ' },
      person(9, 'unknown'),
      { ...person(10), id: 'bad-id' },
      null,
    ],
    tokens: new Map(),
    failUsers: false,
    failVerify: false,
  }
  for (let i = 1; i < 10; i++) lab.tokens.set(jwt(i), lab.profiles[i - 1])
  const app = createServer((req, res) => {
    calls.push({ url: req.url, auth: req.headers.authorization })
    res.setHeader('content-type', 'application/json')
    if (req.url === '/auth/verify') {
      const info = lab.tokens.get(req.headers.authorization?.slice(7))
      if (lab.failVerify) return res.writeHead(302, { location: '/elsewhere' }).end()
      if (!info) return res.writeHead(401).end('{"detail":"private-error"}')
      return res.end(JSON.stringify(info))
    }
    if (req.url === '/users') {
      if (lab.failUsers) return res.writeHead(500).end('private-error')
      return res.end(JSON.stringify(lab.profiles))
    }
    res.writeHead(404).end()
  })
  const listen = async (srv) => {
    srv.listen(0, '127.0.0.1')
    await once(srv, 'listening')
    t.after(async () => {
      srv.closeAllConnections()
      await new Promise((resolve) => srv.close(resolve))
    })
    return 'http://127.0.0.1:' + srv.address().port
  }
  const authority = await listen(app)
  const base = await listen(
    createRelay({
      now: () => time,
      wandsVerifyUrl: authority + '/auth/verify',
      wandsDirectoryUrl: authority + '/users',
      wandsExcludeIds: [id(7)],
    }),
  )
  let seq = 0
  lab.rpc = async (token, path = 'me', expected = 200, body, method = 'POST') => {
    const response = await fetch(base + '/v1/' + path, {
      method: body ? method : 'GET',
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        'Idempotency-Key': 'test-' + ++seq,
      },
      body: JSON.stringify(body),
    })
    const result = await response.json()
    assert.equal(response.status, expected, JSON.stringify(result))
    assert.doesNotMatch(JSON.stringify(result), /private|email|@test|token|avatar/i)
    return result
  }
  return lab
}

test('WANDS API verifies the acting UUID and only returns active personal profiles to members', async (t) => {
  const { rpc, tokens, calls } = await fixture(t)
  await rpc(null, 'members', 401)
  assert.equal(calls.length, 0)
  await rpc('unverified', 'me', 401)
  assert.deepEqual(await rpc(jwt(1)), { id: id(1), name: 'User 1', groups: ['wands'] })
  assert.deepEqual(
    (await rpc(jwt(2), 'members')).members,
    [1, 2, 3, 4].map((n) => ({ id: id(n), name: 'User ' + n, aliases: [] })),
  )
  assert.deepEqual((await rpc(jwt(1), 'audience?scope=group:wands')).members, [id(2), id(3), id(4)])
  for (const n of [5, 6, 7, 8, 9]) await rpc(jwt(n), 'me', 403)
  tokens.set('shared', { id: id(1) })
  tokens.set('inactive', person(1, 'student', 'inactive'))
  tokens.set('mismatched-role', person(1, 'staff'))
  tokens.set('unknown', person(11))
  for (const token of ['shared', 'inactive', 'mismatched-role', 'unknown'])
    await rpc(token, 'me', 403)
  assert.ok(calls.some((c) => c.url === '/users'))
  assert.ok(calls.every((c) => c.url === '/auth/verify' || (c.url === '/users' && !c.auth)))
})

test('verified bearer cache is bounded by JWT expiry and a 45s polling window', async (t) => {
  const { rpc, tokens, advance, calls } = await fixture(t)
  const short = jwt(3, 3)
  tokens.set(short, person(3, 'staff'))
  await rpc(short)
  await rpc(jwt(2))
  for (let i = 0; i < 5; i++) await rpc(jwt(2), 'device/events?after=0')
  assert.equal(calls.filter((x) => x.url === '/auth/verify').length, 2)
  assert.equal(calls.filter((x) => x.url === '/users').length, 1)
  advance(3000)
  await rpc(short, 'me', 401)
  tokens.delete(jwt(2))
  advance(42000)
  await rpc(jwt(2), 'me', 401)
  tokens.set(jwt(2), person(2, 'professor'))
  await rpc(jwt(2))
  assert.equal(calls.filter((x) => x.url === '/users').length, 2)
  tokens.set('opaque', person(1))
  await rpc('opaque')
  tokens.delete('opaque')
  await rpc('opaque', 'me', 401)
})

test('concurrent polling shares pending checks, never trusts the JWT subject, and retries on timeout', async () => {
  let profiles = 0,
    verifications = 0
  const { authenticate } = identities({
    ...urls,
    now: () => start,
    fetchImpl: async (url, options) => {
      assert.equal(options.redirect, 'error')
      assert.ok(options.signal instanceof AbortSignal)
      await delay(5)
      if (url.href === urls.wandsVerifyUrl) {
        verifications++
        if (verifications === 1) throw new DOMException('do not echo', 'TimeoutError')
        return Response.json(person(1))
      }
      profiles++
      return Response.json([person(1)])
    },
  })
  const verify = () => authenticate('Bearer ' + jwt(1))
  await assert.rejects(verify(), { status: 503, message: 'identity_service_unavailable' })
  const results = await Promise.all(Array.from({ length: 10 }, verify))
  assert.equal(profiles, 1)
  assert.equal(verifications, 2)
  assert.ok(results.every((r) => r.id === id(1)))
})

test('membership is checked live on mutation, including both participants before a skill can run', async (t) => {
  const { profiles, rpc } = await fixture(t)
  const skill = {
    id: 'demo',
    description: 'demo skill',
    scope: 'group:wands',
    revision: 'a'.repeat(64),
  }
  await rpc(jwt(2), 'capabilities', 200, { skills: [skill] }, 'PUT')
  const task = await rpc(jwt(1), 'inboxes/' + id(2) + '/requests', 201, {
    skill: skill.id,
    text: 'request',
    revision: skill.revision,
  })
  assert.equal(task.from, id(1))
  profiles[0].status = 'alumni'
  await rpc(jwt(2), 'requests/' + task.id + '/updates', 409, { action: 'start', version: 1 })
  assert.equal((await rpc(jwt(2), 'requests/' + task.id)).authorized, false)
  await rpc(jwt(1), 'me', 403)
  profiles[1].status = 'inactive'
  await rpc(jwt(2), 'capabilities', 403, { skills: [] }, 'PUT')
  assert.deepEqual((await rpc(jwt(3), 'capabilities')).skills, [])
})

test('directory refresh fails closed, suppresses upstream errors and recovers automatically', async (t) => {
  const lab = await fixture(t)
  const { profiles, rpc, calls, advance } = lab
  await rpc(jwt(1))
  lab.failUsers = true
  await rpc(jwt(1), 'capabilities', 503, { skills: [] }, 'PUT')
  await rpc(jwt(1), 'members', 503)
  lab.failUsers = false
  profiles.push(person(1))
  await rpc(jwt(1), 'members', 503)
  profiles.pop()
  profiles[0].name = 'Renamed'
  assert.equal((await rpc(jwt(1))).name, 'Renamed')
  profiles[0].status = 'inactive'
  advance(45000)
  await rpc(jwt(1), 'me', 403)
  lab.failVerify = true
  await rpc(jwt(3), 'me', 503)
  assert.ok(calls.every((c) => c.url !== '/elsewhere'))
})
