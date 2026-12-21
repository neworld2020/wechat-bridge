import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { agentLogin } from '../lib/agent-login.mjs'
import { Inbox } from '../lib/store.mjs'

function setup(t, { launchPage } = {}) {
  const dir = mkdtempSync('/tmp/login-')
  const db = new Inbox('fixture', dir)
  const context = {
    account: { userID: 'owner', botID: 'fixture', token: 'private-key' },
    revision: 'original',
    db,
  }
  db.commit(
    {
      msgs: [
        {
          message_id: 'inbound',
          from_user_id: 'owner',
          message_type: 1,
          context_token: 'secret-context',
          item_list: [{ type: 1, text_item: { text: '查目录' } }],
        },
      ],
    },
    context.account,
  )
  const job = db.queue('owner').take()
  let time = 0,
    phase = 'disconnected'
  const collaboration = {
    view: () => ({ phase, name: '小林' }),
    service: { call: () => ['demo'] },
  }
  const pages = [],
    notices = []
  const login = agentLogin({
    current: () => context,
    collaboration,
    now: () => time,
    origin: 'http://127.0.0.1:17326',
    launchPage:
      launchPage ??
      (async (url) => {
        pages.push(new URL(url).hash.split('=')[1])
      }),
    notify: async (_, message) => notices.push(message.answer),
  })
  t.after(() => {
    login.close()
    db.sql.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const ctrl = new AbortController()
  const request = (ref) => login.call({ op: 'login' }, ref, ctrl.signal)
  return {
    login,
    job,
    ctrl,
    pages,
    notices,
    context,
    collaboration,
    request,
    expire: () => (time += 181000),
    change: (p) => {
      phase = p
      login.check()
    },
  }
}

test('only one browser, explicit rejection and timeout invalidate even a previously checked request', async (t) => {
  const { request, login, pages, expire, ctrl } = setup(t)
  const wait = request()
  const duplicate = request()
  assert.equal(pages.length, 1)
  const args = { authorization: pages[0] }
  const grant = login.permit('login', args)
  assert.throws(() => login.permit('bind', args))
  assert.equal(login.inspect(pages[0], { cancel: true }).phase, 'cancelled')
  assert.deepEqual(await wait, await duplicate)
  assert.throws(() => login.committing(grant))
  assert.throws(() => login.permit('login', args))
  const timeout = request()
  expire()
  assert.equal(login.inspect(pages[1]).phase, 'expired')
  assert.equal((await timeout).authorized, false)
  const abandoned = request()
  ctrl.abort()
  assert.equal((await abandoned).phase, 'cancelled')
  assert.throws(() => login.permit('login', { authorization: pages[2] }))
})

test('desktop login covers every live owner turn across topics and receiver lifetimes', async (t) => {
  const { login, request, ctrl, pages, job, change, notices } = setup(t)
  change('online')
  assert.equal((await request()).authorized, true)
  let previous
  const check = async (topic, signal) => {
    const next = { ...job, topic }
    await login.withTurn(next, signal, async () => {
      const ref = next.collaboration.turn
      if (previous) await assert.rejects(login.call({ op: 'members' }, previous))
      const access = await login.call({ op: 'access' }, ref)
      assert.equal(access.authorized, true)
      assert.deepEqual(await login.call({ op: 'members' }, ref), ['demo'])
      assert.deepEqual(await request(ref), access)
      previous = ref
    })
    await assert.rejects(login.call({ op: 'members' }, previous))
  }
  await check(45, ctrl.signal)
  await check(46, ctrl.signal)
  await check(45, new AbortController().signal)
  await assert.rejects(login.call({ op: 'members' }))
  assert.deepEqual(pages, [])
  assert.deepEqual(notices, [])
})

test('a live turn loses WANDS access on expiry or logout and cannot reuse an old service', async (t) => {
  const { login, ctrl, job, change, collaboration } = setup(t)
  change('online')
  let stillCurrent
  collaboration.service.call = (_, check) => {
    stillCurrent = check
    return ['demo']
  }
  await login.withTurn(job, ctrl.signal, async () => {
    const ref = job.collaboration.turn
    assert.deepEqual(await login.call({ op: 'members' }, ref), ['demo'])
    assert.equal(stillCurrent(), true)
    for (const phase of ['expired', 'disconnected']) {
      change(phase)
      assert.equal(stillCurrent(), false)
      assert.equal((await login.call({ op: 'access' }, ref)).phase, phase)
      await assert.rejects(login.call({ op: 'members' }, ref))
    }
    collaboration.service = { call: () => ['new identity'] }
    change('online')
    assert.equal(stillCurrent(), false)
    assert.equal((await login.call({ op: 'access' }, ref)).phase, 'changed')
    await assert.rejects(login.call({ op: 'members' }, ref))
  })
  await login.withTurn(job, ctrl.signal, async () => {
    const ref = job.collaboration.turn
    assert.deepEqual(await login.call({ op: 'members' }, ref), ['new identity'])
    ctrl.abort()
    await assert.rejects(login.call({ op: 'members' }, ref))
  })
})

test('renewing an expired YunGuo login resumes the requesting turn exactly once', async (t) => {
  const { login, job, ctrl, change, request, pages, collaboration, context } = setup(t)
  change('expired')
  await login.withTurn(job, ctrl.signal, async () => {
    const ref = job.collaboration.turn
    const waiting = request(ref)
    const grant = login.permit('login', { authorization: pages[0] })
    login.committing(grant)
    change('connecting')
    collaboration.service = { call: () => ['renewed'] }
    context.revision = 'renewed'
    login.committed(grant)
    change('online')
    assert.equal((await waiting).authorized, true)
    assert.deepEqual(await login.call({ op: 'members' }, ref), ['renewed'])
    assert.equal((await request(ref)).authorized, true)
    assert.equal(pages.length, 1)
  })
})

test('a different WeChat pairing or revision cannot consume the pending authorization', async (t) => {
  const { login, request, ctrl, pages, job, context, notices } = setup(t)
  await login.withTurn(job, ctrl.signal, async () => {
    const ref = job.collaboration.turn
    const waiting = request(ref)
    assert.equal((await request()).phase, 'busy')
    assert.equal(notices.length, 1)
    assert.doesNotMatch(notices[0], /secret-|private-|127\.0\.0\.1|绑定/)
    assert.equal(login.inspect(pages[0]).phase, 'waiting')
    const args = { authorization: pages[0] }
    const grant = login.permit('login', args)
    context.account.token = 'new-connection'
    assert.throws(() => login.committing(grant))
    assert.equal((await waiting).phase, 'changed')
    await assert.rejects(request(ref))
  })
  const wait = request()
  context.revision = 'other'
  assert.equal(login.inspect(pages[1]).phase, 'changed')
  assert.equal((await wait).authorized, false)
})

test('authorization does not complete before relay sync and a failure cannot start a new action', async (t) => {
  const { login, request, change, pages, context } = setup(t)
  const wait = request()
  const id = pages[0]
  const grant = login.permit('login', { authorization: id })
  login.committing(grant)
  change('connecting')
  context.revision = 'new'
  login.committed(grant)
  change('offline')
  assert.equal((await wait).authorized, false)
  assert.equal((await request()).phase, 'offline')
  assert.equal(pages.length, 1)
  change('online')
  assert.equal((await request()).authorized, true)
  assert.equal(login.inspect(id).phase, 'offline')
})

test('browser launch errors are sanitized, and a refused authorization never reopens for the same turn', async (t) => {
  let opened = 0
  const { login, job, request, ctrl } = setup(t, {
    launchPage: async () => {
      opened++
      throw Error('private diagnostic')
    },
  })
  await login.withTurn(job, ctrl.signal, async () => {
    const ref = job.collaboration.turn
    const outcome = await request(ref)
    assert.equal(outcome.phase, 'failed')
    assert.doesNotMatch(JSON.stringify(outcome), /private/)
    assert.deepEqual(await request(ref), outcome)
    assert.equal(opened, 1)
  })
})
