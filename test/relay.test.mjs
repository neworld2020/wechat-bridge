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
    groups: ['alpha', 'beta'],
  },
  {
    id: 'song',
    name: '小宋',
    tokenHash: createHash('sha256').update('song-device').digest('hex'),
    groups: ['alpha'],
  },
  { id: 'chen', name: '小陈', token: 'chen-device' },
]
const sample = {
  skill: 'test.echo',
  text: '请返回测试内容',
  args: { value: 'initial' },
  allowContact: true,
}
const inbox = 'inboxes/song/requests'
const update = (id) => 'requests/' + id + '/updates'

async function fixture(t, options = {}) {
  let clock = 1_800_000_000_000
  const folder = mkdtempSync(join(tmpdir(), 'yunguo-relay-'))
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

test('Relay identifies invited members, hides secrets and filters skills by caller group', async (t) => {
  const h = await fixture(t)
  await h.get('', 'members', 401)
  await h.get('guest', 'requests', 401)
  const list = await h.get('lin', 'members')
  assert.equal(list.members.length, 3)
  assert.deepEqual(list.members[0], { id: 'lin', name: '小林', aliases: ['Xiao Lin'] })
  assert.doesNotMatch(JSON.stringify(list), /token|groups|device/i)
  assert.deepEqual(await h.get('song', 'me'), { id: 'song', name: '小宋', groups: ['alpha'] })
  const open = { id: 'test.open', description: '公开测试', scope: 'all' }
  const team = { id: sample.skill, description: '测试', scope: 'group:alpha' }
  const hidden = { id: 'private', description: '隐藏', scope: 'off' }
  await h.publish('song', [open, team, hidden])
  await h.publish('song', [open, open], 400)
  await h.publish('song', [{ ...team, scope: 'group:beta' }], 400)
  await h.publish('song', [{ ...team, path: '/private' }], 400)
  assert.deepEqual(
    (await h.get('lin', 'capabilities')).skills.map((s) => s.id),
    ['test.open', sample.skill],
  )
  assert.deepEqual((await h.get('chen', 'capabilities')).skills, [{ ...open, owner: 'song' }])
  const job = await h.create('group')
  assert.equal(job.authorized, undefined)
  assert.equal(job.fromGroups, undefined)
  const incoming = await h.get('song', 'requests/' + job.id)
  assert.equal(incoming.authorized, true)
  assert.deepEqual(incoming.fromGroups, ['alpha', 'beta'])
  await h.publish('song', [])
  assert.equal((await h.get('song', 'requests/' + job.id)).authorized, false)
  await h.publish('song', [team])
  await h.start({ members: members.map((m) => ({ ...m, groups: m.id === 'lin' ? [] : m.groups })) })
  assert.equal((await h.get('song', 'requests/' + job.id)).authorized, false)
  assert.equal(statSync(h.dbPath).mode & 0o777, 0o600)
})

test('Relay previews a skill audience without exposing other groups or changing grants', async (t) => {
  const h = await fixture(t)
  assert.deepEqual(await h.get('song', 'audience?scope=all'), { members: ['lin', 'chen'] })
  assert.deepEqual(await h.get('song', 'audience?scope=off'), { members: [] })
  assert.deepEqual(await h.get('song', 'audience?scope=group%3Aalpha'), { members: ['lin'] })
  assert.deepEqual(await h.get('lin', 'audience?scope=group%3Abeta'), { members: [] })
  await h.get('song', 'audience?scope=group%3Abeta', 403)
  await h.get('chen', 'audience?scope=group%3Aalpha', 403)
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
  await post('song', 'hold', 1, { args: { value: 'unrequested' } }, 400)
  await post('song', 'hold', 1)
  await post('song', 'hold', 2, {}, 409)
  assert.equal((await post('song', 'ask', 2)).status, 'waiting_sender')
  await post('song', 'complete', 3, {}, 409)
  await post('lin', 'reply', 2, {}, 409)
  const reply = await post('lin', 'reply', 3, { args: { value: 'updated', tag: 'extra' } })
  assert.equal(reply.status, 'submitted')
  assert.deepEqual(reply.args, { value: 'updated', tag: 'extra' })
  await post('song', 'hold', 4)
  const result = await post('song', 'complete', 5, { data: { echo: 'updated' } })
  assert.equal(result.status, 'completed')
  assert.deepEqual(
    result.history.map((h) => h.action),
    ['submit', 'hold', 'ask', 'reply', 'hold', 'complete'],
  )
  assert.equal((await h.get('lin', 'requests/' + id)).history.at(-1).data.echo, 'updated')
  await post('lin', 'cancel', 6, {}, 409)
  await post('song', 'complete', 6, {}, 409)
})

test('Relay blocks manual escalation for a quiet request, allows requester clarification and withdrawal', async (t) => {
  const h = await fixture(t)
  const { id } = await h.create('quiet', { ...sample, allowContact: false })
  await h.post('song', update(id), { action: 'hold', version: 1 }, 403)
  await h.post('song', update(id), { action: 'ask', version: 1, text: '要查看哪条？' })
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
  const skill = { id: sample.skill, description: '测试', scope: 'all' }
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
  const reply = { version: 2, action: 'complete', text: 'answer', data: { echo: 'sensitive' } }
  await h.post('song', update(closed.id), reply, 200, 'receipt')
  h.advance(86400000 - 1)
  assert.equal((await h.get('lin', 'requests/' + closed.id)).history.at(-1).data.echo, 'sensitive')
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
  assert.doesNotMatch(JSON.stringify(after), /测试内容|answer|initial|sensitive/)
  assert.equal((await h.post('song', update(closed.id), reply, 200, 'receipt')).redacted, true)
  assert.equal((await h.get('song', 'device/events')).events.length, 4)
  assert.equal((await h.get('song', 'requests')).requests.length, 2)
})

const published = {
  id: sample.skill,
  scope: 'group:alpha',
  description: '测试共享能力',
  revision: 'a'.repeat(64),
}
const nextRevision = 'b'.repeat(64)
const claim = { action: 'start', version: 1 }
const result = { action: 'complete', version: 2, text: 'ok', data: { value: 4 } }

test('Relay binds publishing metadata, filters deadlines and rejects spoofed claims', async (t) => {
  const h = await fixture(t)
  for (const extra of [
    { id: 'message' },
    { revision: 'a'.repeat(63) },
    { revision: 'x'.repeat(64) },
    { revision: null },
    { until: 1.5 },
    { until: 'never' },
    { until: -1 },
  ])
    await h.publish('song', [{ ...published, ...extra }], 400)
  await h.publish('song', [{ ...published, until: null }])
  await h.post('lin', inbox, { ...sample, revision: 'old' }, 400)
  await h.post('lin', inbox, { ...sample, autoEligible: true }, 400)
  await h.post('lin', inbox, { ...sample, claimed: true }, 400)
  await h.post('lin', inbox, { ...sample, requiresClaim: false }, 400)
  const until = h.advance(0) + 200
  await h.publish('song', [{ ...published, until }])
  assert.deepEqual((await h.get('lin', 'capabilities')).skills, [
    { ...published, until, owner: 'song' },
  ])
  assert.deepEqual((await h.get('chen', 'capabilities')).skills, [])
  const r = await h.create('auto-bind')
  assert.equal(r.revision, published.revision)
  assert.equal(r.autoEligible, undefined)
  assert.equal(r.requiresClaim, undefined)
  assert.equal((await h.get('song', 'requests/' + r.id)).authorized, true)
  h.advance(200)
  assert.deepEqual((await h.get('lin', 'capabilities')).skills, [])
  assert.equal((await h.get('song', 'requests/' + r.id)).authorized, false)
  await h.post('song', update(r.id), claim, 409)
})

test('only an original start response grants execution, including when its key is retried after restart', async (t) => {
  const h = await fixture(t)
  await h.publish('song', [published])
  const r = await h.create('invoke', { ...sample, revision: published.revision })
  const path = update(r.id)
  await h.post('lin', path, claim, 403)
  await h.post('song', path, { ...result, version: 1 }, 409)
  await h.post('song', path, { action: 'complete', version: 1, text: 'bypass' }, 409)
  const attempts = await Promise.all(
    [1, 2].map(() => h.post('song', path, claim, 200, 'same-start')),
  )
  assert.deepEqual(attempts.map((r) => r.claimed).sort(), [false, true])
  for (const running of attempts) {
    assert.equal(running.status, 'running')
    assert.equal(running.version, 2)
    assert.equal(running.revision, published.revision)
    assert.equal(running.authorized, true)
  }
  await h.start()
  assert.equal((await h.post('song', path, claim, 200, 'same-start')).claimed, false)
  assert.equal((await h.get('song', 'requests/' + r.id)).claimed, undefined)
  assert.equal((await h.get('lin', 'requests/' + r.id)).claimed, undefined)
  await h.post('song', path, claim, 409)
  await h.post('song', path, { ...claim, version: 2 }, 409)
  await h.post('lin', path, { version: 2, action: 'cancel' }, 409)
  for (const action of ['decline', 'hold']) await h.post('song', path, { version: 2, action }, 409)
  assert.equal((await h.post('song', path, result)).status, 'completed')
  const duplicate = await h.post('song', path, claim, 200, 'same-start')
  assert.equal(duplicate.status, 'completed')
  assert.equal(duplicate.claimed, false)
  assert.deepEqual(
    duplicate.history.map((h) => h.action),
    ['submit', 'start', 'complete'],
  )
  assert.deepEqual(
    (await h.get('lin', 'device/events')).events.map((e) => e.version),
    [1, 2, 3],
  )
})

test('Relay commits one of competing device claims or sender withdrawal', async (t) => {
  const h = await fixture(t)
  await h.publish('song', [published])
  const first = await h.create('devices')
  const claims = await Promise.all(
    [1, 2].map(() => h.post('song', update(first.id), claim, [200, 409])),
  )
  assert.equal(claims.filter((r) => r.claimed === true).length, 1)
  assert.equal(claims.filter((r) => r.error === 'version_conflict').length, 1)
  const race = await h.create('race')
  const responses = await Promise.all([
    h.post('lin', update(race.id), { action: 'cancel', version: 1 }, [200, 409]),
    h.post('song', update(race.id), claim, [200, 409]),
  ])
  const current = await h.get('lin', 'requests/' + race.id)
  assert.equal(current.version, 2)
  assert.equal(responses.filter((r) => r.error === 'version_conflict').length, 1)
  assert.equal(responses.filter((r) => r.claimed).length, current.status === 'running' ? 1 : 0)
  assert(['cancelled', 'running'].includes(current.status))
})

test('unpublished, expired, unauthorized and mismatched calls never become runnable after a new grant', async (t) => {
  const h = await fixture(t)
  const unpublished = await h.create('initially-missing')
  await h.publish('song', [published])
  const hidden = await h.post('chen', inbox, sample, 201)
  const mismatched = await h.create('changed', { ...sample, revision: nextRevision })
  assert.equal(mismatched.revision, null)
  assert.equal(hidden.revision, undefined)
  await h.publish('song', [{ ...published, until: h.advance(0) }])
  const expired = await h.create('expired-grant')
  await h.publish('song', [{ ...published, revision: nextRevision, scope: 'all' }])
  for (const r of [unpublished, hidden, mismatched, expired]) {
    assert.equal((await h.get('song', 'requests/' + r.id)).authorized, false)
    await h.post('song', update(r.id), claim, 409)
    await h.post('song', update(r.id), { version: 1, action: 'hold' })
    await h.post('song', update(r.id), result, 409)
    assert.equal(
      (await h.post('song', update(r.id), { version: 2, action: 'complete', text: '仅限本人回复' }))
        .status,
      'completed',
    )
  }
  // A publication without a revision cannot be used as a fallback to start a
  // rejected request under the old automatic read-only route either.
  const legacy = await h.create('stale-revision', { ...sample, revision: published.revision })
  await h.publish('song', [{ id: sample.skill, description: 'legacy', scope: 'all' }])
  assert.equal((await h.get('song', 'requests/' + legacy.id)).authorized, false)
  await h.post('song', update(legacy.id), { ...result, version: 1 }, 409)
})

test('only an automatic clarification permits another claim on the same published revision', async (t) => {
  const h = await fixture(t)
  await h.publish('song', [published])
  const automatic = await h.create('auto')
  const manual = await h.create('private')
  for (const [r, action] of [
    [automatic, 'start'],
    [manual, 'hold'],
  ]) {
    const path = update(r.id)
    await h.post('song', path, { version: 1, action })
    await h.post('song', path, { version: 2, action: 'ask', text: '请补充内容' })
    const reply = await h.post('lin', path, {
      version: 3,
      action: 'reply',
      text: '补充',
      args: { value: 'new' },
    })
    assert.equal(reply.status, 'submitted')
    assert.equal(reply.revision, published.revision)
    assert.equal(reply.args.value, 'new')
  }
  const second = await h.post('song', update(automatic.id), { ...claim, version: 4 })
  assert.equal(second.claimed, true)
  assert.equal(second.version, 5)
  assert.equal(
    (await h.post('song', update(manual.id), { ...claim, version: 4 }, 409)).error,
    'manual_only',
  )
})

test('a changed publication, elapsed grant or removed membership prevents both delivery and clarification after claim', async (t) => {
  const h = await fixture(t)
  for (const kind of ['change', 'withdraw', 'end', 'membership']) {
    await h.publish('song', [{ ...published, until: h.advance(0) + 100 }])
    const pending = await h.create('pending-' + kind)
    const running = await h.create('running-' + kind)
    const path = update(running.id)
    await h.post('song', path, claim)
    if (kind === 'change') await h.publish('song', [{ ...published, revision: nextRevision }])
    if (kind === 'withdraw') await h.publish('song', [])
    if (kind === 'end') h.advance(100)
    if (kind === 'membership')
      await h.start({ members: members.map((m) => (m.id === 'lin' ? { ...m, groups: [] } : m)) })
    await h.post('song', update(pending.id), claim, 409)
    assert.equal((await h.post('song', path, result, 409)).error, 'scope_changed')
    await h.post('song', path, { action: 'ask', version: 2, text: 'private detail' }, 409)
    const state = await h.post('song', path, { action: 'fail', version: 2, text: 'private detail' })
    assert.equal(state.status, 'failed')
    assert.equal(state.outcomeUnknown, true)
    assert.doesNotMatch(JSON.stringify(state), /private detail/)
    assert.equal(state.history.length, 3)
  }
})

test('a running call expires to an uncertain outcome without being reclaimed', async (t) => {
  const h = await fixture(t)
  await h.publish('song', [published])
  const r = await h.create('lost-receipt', { ...sample, expiresAt: h.advance(0) + 200 })
  await h.post('song', update(r.id), claim, 200, 'lost-key')
  h.advance(200)
  await h.start()
  await h.post('song', update(r.id), result, 409)
  const expired = await h.get('lin', 'requests/' + r.id)
  assert.equal(expired.status, 'expired')
  assert.equal(expired.outcomeUnknown, true)
  assert.match(expired.history.at(-1).text, /未知/)
  assert.equal((await h.post('song', update(r.id), claim, 200, 'lost-key')).claimed, false)
})

test('Relay enforces the visible input schema atomically, including merged reply args', async (t) => {
  const h = await fixture(t)
  const entry = {
    id: sample.skill,
    description: 'test',
    scope: 'group:alpha',
    revision: 'd'.repeat(64),
    caller_instructions: 'Prepare a value',
    input_schema: {
      type: 'object',
      required: ['value'],
      additionalProperties: false,
      properties: { value: { type: 'string' }, count: { type: 'integer', minimum: 1 } },
    },
  }
  await h.publish('song', [entry])
  await h.publish('song', [{ ...entry, input_schema: { type: 'object', $ref: 'external' } }], 400)
  await h.publish('song', [{ ...entry, caller_instructions: [] }], 400)
  assert.deepEqual((await h.get('lin', 'capabilities')).skills, [{ ...entry, owner: 'song' }])
  const invalid = { ...sample, args: {}, revision: entry.revision }
  assert.equal((await h.post('lin', inbox, invalid, 422)).error, 'invalid_skill_args')
  await h.post('lin', inbox, { ...sample, args: {} }, 422)
  assert.deepEqual((await h.get('song', 'requests')).requests, [])
  // No disclosure of an invisible skill's requirements.
  const hidden = await h.post('chen', inbox, invalid, 201)
  assert.equal(hidden.revision, null)
  const req = await h.create('valid-contract', { ...sample, revision: entry.revision })
  const path = update(req.id)
  await h.post('song', path, { version: 1, action: 'ask', text: 'count?' })
  const reply = { version: 2, action: 'reply', args: { count: 0 } }
  await h.post('lin', path, reply, 422)
  const result = await h.post('lin', path, { ...reply, args: { count: 1 } })
  assert.deepEqual(result.args, { ...sample.args, count: 1 })
  assert.equal(result.version, 3)
})
