import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { ClientError } from '../lib/relay-client.mjs'
import { skillInvocations } from '../lib/skill-invocations.mjs'

// A disposable relay double with the same per-key start replay contract as
// RelayStore.mutate. Each poll is driven explicitly to control race ordering.
function fixture(t, { block = false, fault } = {}) {
  const sql = new DatabaseSync(':memory:')
  const remote = new Map(),
    keys = new Map()
  const calls = [],
    starts = [],
    replies = []
  const ctrl = new AbortController()
  async function request(id) {
    if (!remote.has(id)) throw new ClientError('gone', 404)
    return structuredClone(remote.get(id))
  }
  async function api(path, method, body, key) {
    assert.equal(method, 'POST')
    assert.equal(body.action, 'start')
    const id = path.split('/')[1]
    if (fault === 'late' && starts.length === 1) {
      // The first POST reaches the relay after the second GET.
      Object.assign(remote.get(id), { status: 'running', version: 2 })
      keys.set(id, starts[0])
    }
    const r = await request(id)
    starts.push(key)
    if (keys.get(id) === key) return { ...r, claimed: false }
    if (r.status !== 'submitted' || r.version !== body.version)
      throw new ClientError('conflict', 409)
    if (starts.length === 1 && ['before', 'late'].includes(fault))
      throw new ClientError('offline', 503)
    const running = { ...r, status: 'running', version: r.version + 1 }
    remote.set(id, running)
    keys.set(id, key)
    if (starts.length === 1 && fault === 'after') throw new ClientError('offline', 503)
    return { ...running, claimed: true }
  }
  function open() {
    return skillInvocations({
      sql,
      now: Date.now,
      signal: ctrl.signal,
      request,
      api,
      record() {},
      exclusive: async () => {},
      resolveCall: (r) => (r.authorized && r.fromGroups.includes('lab') ? {} : undefined),
      async change(r, action, text) {
        replies.push({ id: r.id, action, text })
        remote.set(r.id, {
          ...r,
          status: action === 'complete' ? 'completed' : 'failed',
          version: r.version + 1,
        })
      },
      async run({ request, signal }) {
        calls.push({ id: request.id, signal })
        if (block) await once(signal, 'abort')
        return { type: 'completed', text: 'PRIVATE-RESULT' }
      },
    })
  }
  const jobs = open()
  function add(id) {
    const r = {
      id,
      status: 'submitted',
      version: 1,
      revision: 'v1',
      authorized: true,
      fromGroups: ['lab'],
      expiresAt: Date.now() + 60000,
      history: [],
    }
    remote.set(id, structuredClone(r))
    jobs.accept(r)
    return r
  }
  t.after(async () => {
    ctrl.abort()
    await jobs.close()
    sql.close()
  })
  return { add, jobs, open, remote, starts, replies, calls }
}

for (const change of [{ authorized: false }, { fromGroups: [] }]) {
  test(
    'a running worker aborts on a fresh relay access change ' + JSON.stringify(change),
    async (t) => {
      const { add, jobs, remote, replies, calls } = fixture(t, { block: true })
      const r = add('active')
      await jobs.pump()
      await jobs.pump()
      assert.equal(calls[0].signal.aborted, false)
      Object.assign(remote.get(r.id), change) // no new request version or event
      await jobs.pump()
      assert.equal(calls[0].signal.aborted, true)
      await jobs.close()
      await jobs.pump()
      jobs.accept(r)
      await jobs.pump()
      assert.equal(calls.length, 1)
      assert.equal(replies.length, 1)
      assert.equal(replies[0].action, 'fail')
      assert.doesNotMatch(replies[0].text, /PRIVATE-RESULT/)
    },
  )
}

test('a disappeared running request is aborted and never replayed', async (t) => {
  const { add, jobs, remote, calls, replies } = fixture(t, { block: true })
  const r = add('active')
  await jobs.pump()
  remote.delete(r.id)
  await jobs.pump()
  assert.equal(calls[0].signal.aborted, true)
  await jobs.close()
  await jobs.pump()
  assert.equal(jobs.status(r.id).state, 'closed')
  add(r.id)
  await jobs.pump()
  assert.equal(calls.length, 1)
  assert.deepEqual(replies, [])
})

for (const state of ['queued', 'returning']) {
  test('a missing ' + state + ' request does not block the next invocation', async (t) => {
    const { add, jobs, remote, calls, replies } = fixture(t)
    add('gone')
    if (state === 'returning') {
      await jobs.pump()
      await jobs.close()
    }
    assert.equal(jobs.status('gone').state, state)
    remote.delete('gone')
    add('next')
    await jobs.pump()
    assert.equal(jobs.status('gone').state, 'closed')
    assert.equal(calls.at(-1).id, 'next')
    await jobs.close()
    add('gone')
    await jobs.pump()
    assert.deepEqual(
      calls.map((c) => c.id),
      state === 'queued' ? ['next'] : ['gone', 'next'],
    )
    assert.deepEqual(
      replies.map((r) => r.id),
      ['next'],
    )
  })
}

for (const fault of ['before', 'after', 'late']) {
  test('recovery when a start receipt is lost (' + fault + ')', async (t) => {
    const { add, jobs, open, calls, starts, replies } = fixture(t, { fault })
    const original = add('item')
    await assert.rejects(jobs.pump(), { status: 503 })
    assert.equal(jobs.status('item').state, 'claiming')
    const resumed = open()
    await resumed.pump()
    await resumed.close()
    await resumed.pump()
    resumed.accept(original)
    await resumed.pump()
    assert.equal(calls.length, fault === 'before' ? 1 : 0)
    assert.equal(replies.length, 1)
    assert.equal(replies[0].action, fault === 'before' ? 'complete' : 'fail')
    assert.equal(starts.length, 2)
    assert.equal(starts[0], starts[1])
    assert.equal(resumed.status('item').state, 'delivered')
  })
}

test('a lost start to another device never fails its running request', async (t) => {
  const { add, jobs, open, remote, calls, replies } = fixture(t, { fault: 'before' })
  add('item')
  await assert.rejects(jobs.pump(), { status: 503 })
  Object.assign(remote.get('item'), { status: 'running', version: 2 })
  const resumed = open()
  await resumed.pump()
  await resumed.pump()
  assert.equal(resumed.status('item').state, 'closed')
  assert.deepEqual(calls, [])
  assert.deepEqual(replies, [])
})
