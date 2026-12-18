import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createRelay } from '../relay/server.mjs'

const members = [
  {
    id: 'lin',
    name: '小林',
    token: 'lin-device',
    aliases: ['Xiao Lin'],
    groups: ['location', 'writing'],
  },
  {
    id: 'song',
    name: '小宋',
    tokenHash: createHash('sha256').update('song-device').digest('hex'),
    groups: ['location'],
  },
  { id: 'chen', name: '小陈', token: 'chen-device' },
]
const sample = {
  skill: 'experiment.p90',
  text: '请给我误差统计',
  args: { runId: '632' },
  allowContact: true,
}
const inbox = 'inboxes/song/requests'
const update = (id) => 'requests/' + id + '/updates'

async function fixture(t, options = {}) {
  let clock = 1_800_000_000_000
  const folder = mkdtempSync(join(tmpdir(), 'wands-relay-'))
  const dbPath = join(folder, 'relay.sqlite')
  let server, base
  async function stop() {
    if (server?.listening) {
      const closing = once(server, 'close')
      server.close()
      await closing
    }
  }
  async function start(extra = {}) {
    await stop()
    server = createRelay({ dbPath, now: () => clock, members, ...options, ...extra })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    base = 'http://127.0.0.1:' + server.address().port + '/v1/'
  }
  t.after(async () => {
    await stop()
    rmSync(folder, { recursive: true, force: true })
  })
  await start()
  let seq = 0
  async function request(actor, path, method = 'GET', body, status = 200, key) {
    const headers = { 'Content-Type': 'application/json' }
    if (actor) headers.Authorization = 'Bearer ' + actor + '-device'
    if (key) headers['Idempotency-Key'] = key
    const response = await fetch(base + path, {
      method,
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
    const result = await response.json()
    assert.ok(
      [status].flat().includes(response.status),
      path + ' ' + response.status + ' ' + JSON.stringify(result).slice(0, 200),
    )
    return result
  }
  return {
    start,
    dbPath,
    get: (actor, path, status) => request(actor, path, 'GET', undefined, status),
    publish: (actor, skills, status) => request(actor, 'capabilities', 'PUT', { skills }, status),
    post: (actor, path, body, status = 200, key = 'operation-' + ++seq) =>
      request(actor, path, 'POST', body, status, key),
    create: (key, body = sample) => request('lin', inbox, 'POST', body, 201, key),
    advance: (ms) => (clock += ms),
  }
}

test('Relay identifies invited members, hides secrets and filters publication by caller group', async (t) => {
  const h = await fixture(t)
  await h.get('', 'members', 401)
  await h.get('guest', 'requests', 401)
  const list = await h.get('lin', 'members')
  assert.equal(list.members.length, 3)
  assert.deepEqual(list.members[0], { id: 'lin', name: '小林', aliases: ['Xiao Lin'] })
  assert.doesNotMatch(JSON.stringify(list), /token|groups|device/i)
  assert.deepEqual(await h.get('song', 'me'), { id: 'song', name: '小宋', groups: ['location'] })
  const open = { id: 'paper', description: '论文', scope: 'all' }
  const team = { id: sample.skill, description: '实验', scope: 'group:location' }
  const hidden = { id: 'private', description: '隐藏', scope: 'off' }
  await h.publish('song', [open, team, hidden])
  await h.publish('song', [open, open], 400)
  await h.publish('song', [{ ...team, scope: 'group:writing' }], 400)
  await h.publish('song', [{ ...team, path: '/private' }], 400)
  assert.deepEqual(
    (await h.get('lin', 'capabilities')).skills.map((s) => s.id),
    ['paper', sample.skill],
  )
  assert.deepEqual((await h.get('chen', 'capabilities')).skills, [{ ...open, owner: 'song' }])
  const job = await h.create('group')
  assert.equal(job.authorized, undefined)
  assert.equal(job.fromGroups, undefined)
  const incoming = await h.get('song', 'requests/' + job.id)
  assert.equal(incoming.authorized, true)
  assert.deepEqual(incoming.fromGroups, ['location', 'writing'])
  await h.publish('song', [])
  assert.equal((await h.get('song', 'requests/' + job.id)).authorized, false)
  await h.publish('song', [team])
  await h.start({ members: members.map((m) => ({ ...m, groups: m.id === 'lin' ? [] : m.groups })) })
  assert.equal((await h.get('song', 'requests/' + job.id)).authorized, false)
  assert.equal(statSync(h.dbPath).mode & 0o777, 0o600)
})

test('Relay previews a publication audience without exposing other groups or changing grants', async (t) => {
  const h = await fixture(t)
  assert.deepEqual(await h.get('song', 'audience?scope=all'), { members: ['lin', 'chen'] })
  assert.deepEqual(await h.get('song', 'audience?scope=off'), { members: [] })
  assert.deepEqual(await h.get('song', 'audience?scope=group%3Alocation'), { members: ['lin'] })
  assert.deepEqual(await h.get('lin', 'audience?scope=group%3Awriting'), { members: [] })
  await h.get('song', 'audience?scope=group%3Awriting', 403)
  await h.get('chen', 'audience?scope=group%3Alocation', 403)
  await h.get('song', 'audience', 400)
  await h.get('song', 'audience?scope=all&scope=off', 400)
  await h.get('', 'audience?scope=all', 401)
  assert.deepEqual(await h.get('lin', 'capabilities'), { skills: [] })
})

test('Relay keeps WANDS identity validation bound to an invited active profile', async (t) => {
  const options = {
    members: [{ id: 'lin', name: '小林', wandsId: 'profile-lin' }],
    wandsVerifyUrl: 'https://wands.invalid/auth/verify',
  }
  assert.throws(() =>
    createRelay({ ...options, wandsVerifyUrl: 'http://untrusted.example/auth/verify' }),
  )
  const h = await fixture(t, {
    ...options,
    fetchImpl: async (url, opts) => {
      assert.equal(url.href, options.wandsVerifyUrl)
      assert.equal(opts.redirect, 'error')
      const who = opts.headers.Authorization.split(' ')[1].split('-')[0]
      if (who === 'offline') throw Error('untrusted error')
      if (who === 'expired') return new Response('{}', { status: 401 })
      return Response.json(
        who === 'shared'
          ? { id: 'profile-lin' }
          : {
              id: who === 'unknown' ? 'another' : 'profile-lin',
              name: 'unverified',
              role: 'student',
              status: who === 'inactive' ? 'inactive' : 'active',
            },
      )
    },
  })
  assert.deepEqual(await h.get('lin', 'me'), { id: 'lin', name: '小林', groups: [] })
  for (const other of ['unknown', 'shared', 'inactive']) await h.get(other, 'me', 403)
  await h.get('expired', 'me', 401)
  assert.equal((await h.get('offline', 'me', 503)).error, 'identity_service_unavailable')
})

test('Relay rejects identity spoofing, nested prototype keys, oversized and invalid mutations', async (t) => {
  const h = await fixture(t)
  await h.post('lin', inbox, sample, 400, null)
  await h.post('song', inbox, sample, 400)
  await h.post('lin', 'inboxes/unknown/requests', sample, 404)
  for (const bad of [
    { ...sample, from: 'song' },
    { ...sample, actor: 'song' },
    { ...sample, allowContact: 1 },
    { ...sample, args: [] },
    { ...sample, expiresAt: 1 },
    { ...sample, text: 12 },
    { ...sample, authorized: true },
    null,
    '{',
    '{"skill":"job","text":"","args":{"__proto__":{}}}',
    '['.repeat(1000) + ']'.repeat(1000),
  ])
    await h.post('lin', inbox, bad, 400)
  await h.post('lin', inbox, { ...sample, text: 'x'.repeat(66000) }, 413)
  assert.deepEqual((await h.get('song', 'requests')).requests, [])
})

test('Relay commits private request, event and idempotency key together across restart', async (t) => {
  const h = await fixture(t)
  const a = await h.create('repeat')
  assert.equal(a.status, 'submitted')
  assert.equal((await h.get('song', 'requests/' + a.id)).authorized, false)
  await h.start()
  const again = await h.create('repeat', {
    text: sample.text,
    args: sample.args,
    allowContact: true,
    skill: sample.skill,
  })
  assert.deepEqual(a, again)
  await h.post('lin', inbox, { ...sample, text: 'new' }, 409, 'repeat')
  assert.equal((await h.get('song', 'requests')).requests.length, 1)
  assert.deepEqual((await h.get('chen', 'requests')).requests, [])
  await h.get('chen', 'requests/' + a.id, 404)
  await h.post('chen', update(a.id), { version: 1, action: 'cancel' }, 404)
  await h.post('chen', update(a.id), { bogus: 1 }, 404)
  assert.deepEqual((await h.get('chen', 'device/events?after=0')).events, [])
  const hold = { version: 1, action: 'hold', text: '待确认' }
  const waiting = await h.post('song', update(a.id), hold, 200, 'repeat')
  assert.equal(waiting.status, 'waiting_owner')
  await h.start()
  assert.deepEqual(await h.post('song', update(a.id), hold, 200, 'repeat'), waiting)
  await h.post('song', update(a.id), { ...hold, text: 'altered' }, 409, 'repeat')
  for (const who of ['song', 'lin']) {
    const all = (await h.get(who, 'device/events?after=0')).events
    assert.deepEqual(
      all.map((e) => e.version),
      [1, 2],
    )
    assert.deepEqual((await h.get(who, 'device/events?after=' + all[0].seq)).events, all.slice(1))
    assert.deepEqual((await h.get(who, 'device/events?after=' + all[1].seq)).events, [])
  }
  await h.get('song', 'device/events?after=-1', 400)
})

test('Relay checks both actors and exact version on questions, corrections and final reply', async (t) => {
  const h = await fixture(t)
  const { id } = await h.create('flow')
  const post = (who, action, version, extra = {}, status) =>
    h.post(who, update(id), { action, version, text: '内容', ...extra }, status)
  await post('lin', 'complete', 1, {}, 403)
  await post('song', 'cancel', 1, {}, 403)
  await post('song', 'hold', 1, { args: { runId: 'unrequested' } }, 400)
  await post('song', 'hold', 1)
  await post('song', 'hold', 2, {}, 409)
  assert.equal((await post('song', 'ask', 2)).status, 'waiting_sender')
  await post('song', 'complete', 3, {}, 409)
  await post('lin', 'reply', 2, {}, 409)
  const reply = await post('lin', 'reply', 3, { args: { runId: 'xyz', version: 'v1' } })
  assert.equal(reply.status, 'submitted')
  assert.deepEqual(reply.args, { runId: 'xyz', version: 'v1' })
  await post('song', 'hold', 4)
  const result = await post('song', 'complete', 5, { data: { p90: 1.76, unit: 'm' } })
  assert.equal(result.status, 'completed')
  assert.deepEqual(
    result.history.map((h) => h.action),
    ['submit', 'hold', 'ask', 'reply', 'hold', 'complete'],
  )
  assert.equal((await h.get('lin', 'requests/' + id)).history.at(-1).data.p90, 1.76)
  await post('lin', 'cancel', 6, {}, 409)
  await post('song', 'complete', 6, {}, 409)
})

test('Relay blocks manual escalation for a quiet request, allows requester clarification and withdrawal', async (t) => {
  const h = await fixture(t)
  const { id } = await h.create('quiet', { ...sample, allowContact: false })
  await h.post('song', update(id), { action: 'hold', version: 1 }, 403)
  await h.post('song', update(id), { action: 'ask', version: 1, text: '哪次？' })
  const cancelled = await h.post('lin', update(id), { action: 'cancel', version: 2 })
  assert.equal(cancelled.status, 'cancelled')
  await h.post('song', update(id), { action: 'complete', version: 3, text: 'late' }, 409)
  await h.post('lin', update(id), { action: 'reply', version: 3, text: 'late' }, 409)
  assert.equal((await h.get('song', 'requests/' + id)).history.length, 3)
})

test('Relay expiry takes precedence over stale completion, survives restart and happens once', async (t) => {
  const h = await fixture(t)
  const { id } = await h.create('ttl', { ...sample, expiresAt: h.advance(0) + 100 })
  await h.post('song', update(id), { action: 'hold', version: 1 })
  h.advance(100)
  await h.post('song', update(id), { action: 'complete', version: 2, text: 'late' }, 409)
  await h.start()
  const expired = await h.get('lin', 'requests/' + id)
  assert.equal(expired.status, 'expired')
  assert.equal(expired.version, 3)
  assert.equal(expired.history.at(-1).actor, 'relay')
  assert.equal((await h.get('song', 'device/events?after=0')).events.length, 3)
})

test('Relay rechecks concurrent revocation before publishing an automatic answer', async (t) => {
  const h = await fixture(t)
  const skill = { id: sample.skill, description: '实验', scope: 'all' }
  await h.publish('song', [skill])
  const { id } = await h.create('revoked')
  assert.equal((await h.get('song', 'requests/' + id)).authorized, true)
  await h.publish('song', [{ ...skill, scope: 'off' }])
  const denied = await h.post(
    'song',
    update(id),
    { version: 1, action: 'complete', text: 'secret' },
    409,
  )
  assert.equal(denied.error, 'scope_changed')
  assert.equal((await h.get('lin', 'requests/' + id)).version, 1)
  await h.post('song', update(id), { version: 1, action: 'hold' })
  const manual = await h.post('song', update(id), {
    version: 2,
    action: 'complete',
    text: 'sanitized',
  })
  assert.equal(manual.status, 'completed')
  assert.doesNotMatch(JSON.stringify(manual), /secret/)
})

test('Relay lets only one concurrent update win and supports 100-event pages and cursor recovery', async (t) => {
  const h = await fixture(t)
  const { id } = await h.create('concurrent')
  const results = await Promise.all([
    h.post('lin', update(id), { version: 1, action: 'cancel' }, [200, 409]),
    h.post('song', update(id), { version: 1, action: 'decline' }, [200, 409]),
  ])
  assert.equal(results.filter((r) => r.version === 2).length, 1)
  assert.equal(results.filter((r) => r.error === 'version_conflict').length, 1)
  for (let n = 0; n < 100; n++) await h.create('batch' + n)
  const first = (await h.get('song', 'device/events')).events
  const rest = (await h.get('song', 'device/events?after=' + first.at(-1).seq)).events
  assert.equal(first.length, 100)
  assert.equal(rest.length, 2)
  assert.equal(new Set([...first, ...rest].map((x) => x.seq)).size, 102)
  assert.deepEqual(await h.get('song', 'device/events?after=104'), { events: [], reset: true })
})

test('Relay optional retention expires bodies only, preserving deduplication and cursor continuity', async (t) => {
  const h = await fixture(t, { retentionDays: 1 })
  const closed = await h.create('close')
  const active = await h.create('pending')
  await h.post('song', update(closed.id), { version: 1, action: 'hold' })
  const reply = { version: 2, action: 'complete', text: 'answer', data: { p90: 1.25 } }
  await h.post('song', update(closed.id), reply, 200, 'receipt')
  h.advance(86400000 - 1)
  assert.equal((await h.get('lin', 'requests/' + closed.id)).history.at(-1).data.p90, 1.25)
  h.advance(1)
  await h.start()
  assert.equal((await h.get('lin', 'requests/' + active.id)).text, sample.text)
  const after = await h.create('close')
  assert.equal(after.redacted, true)
  assert.equal(after.status, 'completed')
  assert.equal(after.version, 3)
  assert.equal(after.id, closed.id)
  assert.equal(after.text, '')
  assert.deepEqual(after.args, {})
  assert.doesNotMatch(JSON.stringify(after), /误差统计|answer|runId|1\.25/)
  assert.equal((await h.post('song', update(closed.id), reply, 200, 'receipt')).redacted, true)
  assert.equal((await h.get('song', 'device/events')).events.length, 4)
  assert.equal((await h.get('song', 'requests')).requests.length, 2)
})
