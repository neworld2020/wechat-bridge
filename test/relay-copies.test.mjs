import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { copyTransfers } from '../relay/copies.mjs'
import { createRelay } from '../relay/server.mjs'

const revision = 'a'.repeat(64)
const packageHash = 'b'.repeat(64)
const old = { id: 'demo', description: 'demo', scope: 'group:lab', revision }
const local = { ...old, local_run_only: true }
const shared = { ...old, local_run_only: false, packageHash }
const target = { owner: 'owner', skill: shared.id, revision }
const prefix = { offset: 0, chunk: 'ABCD'.repeat(15000), final: false }
const single = { offset: 0, chunk: Buffer.from('private-fixture').toString('base64'), final: true }

async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'yunguo-copy-'))
  const dbPath = join(dir, 'relay.sqlite')
  let relay,
    url,
    clock = 1800000000000
  const members = ['owner', 'peer', 'third', 'other'].map((id) => ({
    id,
    name: id,
    token: id,
    groups: id === 'other' ? [] : ['lab'],
  }))
  const stop = async () => {
    if (relay?.listening) await new Promise((resolve) => relay.close(resolve))
  }
  const start = async () => {
    await stop()
    relay = createRelay({
      ...(!options.wandsDirectoryUrl && { members }),
      ...options,
      now: () => clock,
      dbPath,
    })
    relay.listen(0, '127.0.0.1')
    await once(relay, 'listening')
    url = 'http://127.0.0.1:' + relay.address().port + '/v1/'
  }
  t.after(async () => {
    await stop()
    rmSync(dir, { recursive: true, force: true })
  })
  await start()
  async function call(actor, method, path, body, status = 200) {
    const response = await fetch(url + path, {
      method,
      body: JSON.stringify(body),
      headers: actor ? { Authorization: 'Bearer ' + actor } : {},
    })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.status, status, method + ' ' + path + ' by ' + actor)
    const data = await response.json()
    if (status >= 400) assert.deepEqual(Object.keys(data), ['error'])
    if (data.bundle) assert.equal(response.headers.get('x-accel-buffering'), 'no')
    return data
  }
  return {
    call,
    publish: (skills, status) => call('owner', 'PUT', 'capabilities', { skills }, status),
    start: (body = target, status, actor = 'peer') => call(actor, 'POST', 'copies', body, status),
    read: (id, status, actor = 'peer') => call(actor, 'GET', 'copies/' + id, undefined, status),
    send: (id, data, status, actor = 'owner') => call(actor, 'PUT', 'copies/' + id, data, status),
    events: (actor = 'owner') => call(actor, 'GET', 'device/events?after=0'),
    now: () => clock,
    advance: (ms) => (clock += ms),
    restart: start,
    dbPath,
  }
}

test('only explicitly copyable, visible, versioned publications may be requested for learning', async (t) => {
  const h = await fixture(t)
  for (const item of [
    { ...shared, revision: undefined },
    { ...shared, packageHash: undefined },
    { ...shared, packageHash: 'C'.repeat(64) },
    { ...shared, packageHash: 'a'.repeat(63) },
    { ...shared, local_run_only: 'false' },
    { ...shared, local_run_only: null },
    { ...local, packageHash },
    { ...old, packageHash },
  ])
    await h.publish([item], 400)
  for (const item of [old, local]) {
    await h.publish([item])
    await h.start(target, 404)
    assert.deepEqual(await h.events(), { events: [] })
    const { skills } = await h.call('peer', 'GET', 'capabilities')
    assert.deepEqual(skills, [{ ...item, owner: 'owner' }])
  }
  await h.publish([shared])
  await h.start(target, 401, null)
  await h.start(target, 404, 'other')
  await h.start(target, 400, 'owner')
  await h.start({ ...target, revision: packageHash }, 404)
  await h.start({ ...target, skill: 'absent' }, 404)
  await h.start({ ...target, from: 'third' }, 400)
  await h.start({ ...target, revision: undefined }, 400)
  await h.start({ ...target, allowContact: true }, 400)
  assert.deepEqual(await h.events(), { events: [] })
  const first = await h.start()
  assert.equal(first.phase, 'pending')
  assert.equal(first.expiresAt, h.now() + 120000)
  assert.deepEqual(await h.start(), first)
  assert.deepEqual(await h.events(), {
    events: [],
    copies: [
      {
        id: first.id,
        from: 'peer',
        fromGroups: ['lab'],
        skill: 'demo',
        revision,
        packageHash,
        offset: 0,
      },
    ],
  })
  assert.deepEqual(await h.events('peer'), { events: [] })
  assert.deepEqual(await h.events('third'), { events: [] })
})

test('resumable chunks are ordered, immutable and private to the named pair, with one pickup', async (t) => {
  const h = await fixture(t)
  await h.publish([shared])
  const { id } = await h.start()
  for (const actor of ['third', 'other', 'owner']) await h.read(id, 404, actor)
  for (const actor of ['third', 'other', 'peer']) await h.send(id, prefix, 404, actor)
  for (const invalid of [
    { ...single, chunk: '???' },
    { ...single, chunk: 'AB==' },
    { ...single, chunk: '' },
    { ...single, chunk: 'abcd'.repeat(15001) },
    { ...single, offset: -1 },
    { ...single, final: false },
    { ...single, final: undefined },
    { ...single, decline: true },
    { ...prefix, chunk: prefix.chunk.slice(4) + 'AA==' },
  ])
    await h.send(id, invalid, 400)
  await h.send(id, { ...single, offset: 100 }, 409)
  const pending = await h.send(id, prefix)
  assert.deepEqual(pending, { phase: 'pending', offset: 60000 })
  assert.deepEqual(await h.send(id, prefix), pending)
  assert.deepEqual(await h.read(id), { phase: 'pending' })
  assert.equal((await h.events()).copies[0].offset, 60000)
  assert.equal((await h.start()).id, id)
  await h.send(id, { ...prefix, final: true }, 409)
  await h.send(id, { ...prefix, chunk: 'X'.repeat(60000) }, 409)
  const final = { ...single, offset: 60000 }
  const sealed = await h.send(id, final)
  assert.deepEqual(sealed, { phase: 'ready', offset: prefix.chunk.length + single.chunk.length })
  assert.deepEqual(await h.send(id, final), sealed)
  await h.send(id, { ...single, offset: sealed.offset }, 409)
  await h.read(id, 404, 'third')
  assert.deepEqual(await h.events(), { events: [] })
  assert.deepEqual(await h.read(id), {
    phase: 'ready',
    bundle: prefix.chunk + single.chunk,
    packageHash,
  })
  await h.read(id, 404)
  await h.send(id, final, 404)
  for (const actor of ['owner', 'peer'])
    assert.deepEqual(await h.call(actor, 'GET', 'requests'), { requests: [] })
})

test('unpublishing, policy or version changes drop partial and ready copies, even after restoration', async (t) => {
  const h = await fixture(t)
  for (const replacement of [
    [],
    [old],
    [local],
    [{ ...shared, scope: 'all' }],
    [{ ...shared, until: h.now() + 60000 }],
    [{ ...shared, revision: packageHash }],
    [{ ...shared, packageHash: revision }],
  ]) {
    await h.publish([shared])
    const first = await h.start()
    const second = await h.start(target, 200, 'third')
    await h.send(first.id, prefix)
    await h.send(second.id, single)
    await h.publish([shared])
    assert.equal((await h.events()).copies[0].offset, 60000)
    await h.publish(replacement)
    await h.publish([shared])
    await h.send(first.id, { ...single, offset: 60000 }, 404)
    await h.read(second.id, 404, 'third')
    assert.deepEqual(await h.events(), { events: [] })
  }
})

test('decline, expiry, capacity and restart cannot leak bytes or create a durable request', async (t) => {
  const h = await fixture(t)
  await h.publish([{ ...shared, until: h.now() + 30000 }])
  const first = await h.start()
  assert.equal(first.expiresAt, h.now() + 30000)
  await h.send(first.id, single)
  h.advance(30000)
  await h.read(first.id, 404)
  await h.start(target, 404)
  const skills = [shared, ...[1, 2, 3, 4].map((n) => ({ ...shared, id: 'demo' + n }))]
  await h.publish(skills)
  const second = await h.start()
  await h.send(second.id, prefix)
  await h.send(second.id, { decline: true })
  await h.send(second.id, single, 409)
  assert.deepEqual(await h.read(second.id), { phase: 'declined' })
  assert.deepEqual(await h.events(), { events: [] })
  for (const item of skills.slice(1, 4)) await h.start({ ...target, skill: item.id })
  await h.start({ ...target, skill: 'demo4' }, 429)
  h.advance(120000)
  await h.read(second.id, 404)
  assert.deepEqual(await h.events(), { events: [] })
  const last = await h.start()
  await h.send(last.id, single)
  await h.restart()
  await h.read(last.id, 404)
  assert.deepEqual(await h.events(), { events: [] })
  assert.equal(readFileSync(h.dbPath).includes(single.chunk), false)
  assert.equal(readFileSync(h.dbPath).includes(last.id), false)
})

test('WANDS membership is verified again before source pickup, including inside the ordinary cache window', async (t) => {
  const users = ['owner', 'peer'].map((name, i) => ({
    id: 'dea335db-c0f7-40e5-9788-00000000000' + i,
    name,
    role: 'student',
    status: 'active',
  }))
  let roster = users
  const h = await fixture(t, {
    wandsVerifyUrl: 'https://mock.invalid/verify',
    wandsDirectoryUrl: 'https://mock.invalid/users',
    fetchImpl: async (url, options) => {
      if (url.pathname === '/users') return Response.json(roster)
      return Response.json(users.find((u) => options.headers.Authorization === 'Bearer ' + u.name))
    },
  })
  const pub = { ...shared, scope: 'all' }
  const request = { ...target, owner: users[0].id }
  await h.publish([pub])
  const { id } = await h.start(request)
  await h.send(id, single)
  roster = [users[1]]
  await h.read(id, 404)
  roster = users
  await h.read(id, 404)
  const next = await h.start(request)
  roster = [users[0]]
  await h.send(next.id, single, 404)
  assert.deepEqual(await h.events(), { events: [] })
  roster = users
  const last = await h.start(request)
  await h.send(last.id, single)
  roster = [users[0]]
  await h.read(last.id, 403)
  roster = users
  await h.read(last.id, 404)
})

test('copy quotas count every accepted byte and release memory on decline', (t) => {
  // Shared fixture strings exercise the full accounting without allocating a
  // separate 64 MiB in every test worker or transmitting the payload over HTTP.
  const copies = copyTransfers({
    now: Date.now,
    publication: () => ({ skill: shared, visible: true }),
  })
  t.after(copies.close)
  const limit = 32 * 1024 * 1024
  const first = copies.start('alice', target)
  const second = copies.start('bob', target)
  const third = copies.start('charlie', target)
  for (const { id } of [first, second]) {
    let offset = 0
    while (offset + prefix.chunk.length <= limit) {
      offset = copies.upload('owner', id, { ...prefix, offset }).offset
    }
    assert.throws(() => copies.upload('owner', id, { ...prefix, offset }), { status: 413 })
    const last = { offset, final: true, chunk: 'A'.repeat(limit - offset) }
    assert.equal(copies.upload('owner', id, last).offset, limit)
  }
  assert.throws(() => copies.upload('owner', third.id, single), { status: 429 })
  copies.upload('owner', first.id, { decline: true })
  assert.equal(copies.read('alice', first.id).phase, 'declined')
  assert.equal(copies.upload('owner', third.id, single).phase, 'ready')
})
