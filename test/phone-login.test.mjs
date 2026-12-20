import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { agentLogin } from '../lib/agent-login.mjs'
import { phoneLogin } from '../lib/phone-login.mjs'
import { createRelay } from '../relay/server.mjs'
import { wandsSettings } from '../lib/wands-settings.mjs'
import { wandsRelay } from '../lib/wands-session.mjs'
import { Inbox } from '../lib/store.mjs'

const member = {
  id: '01234567-1234-4567-9876-123456789abc',
  name: 'Test',
  role: 'student',
  status: 'active',
}
async function fixture(t) {
  const dir = mkdtempSync('/tmp/wx-phone-')
  const relay = createRelay({
    wandsDirectoryUrl: 'https://mock.invalid/users',
    wandsVerifyUrl: 'https://mock.invalid/auth/verify',
    fetchImpl: async (url, init) => {
      if (url.pathname === '/users') return Response.json([member])
      assert.equal(init.headers.Authorization, 'Bearer mock-wands')
      return Response.json(member)
    },
  })
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const network = fetch
  const path = 'http://127.0.0.1:' + relay.address().port
  const calls = []
  globalThis.fetch = async (url, init) => {
    assert.ok(url.startsWith(wandsRelay + '/v1/'))
    calls.push(url.slice(wandsRelay.length))
    return network(path + url.slice(wandsRelay.length), init)
  }
  const db = new Inbox('bot', dir)
  const account = { botID: 'bot', userID: 'fixture-wx-owner', token: 'fixture-wx-token' }
  const current = { account, db, revision: 1 }
  const ctrl = new AbortController()
  const collaboration = wandsSettings({ dir, changed: () => {} })
  await collaboration.initialize()
  const messages = [],
    links = []
  let count = 0,
    credential
  const login = agentLogin({
    origin: 'http://127.0.0.1:17326',
    current: () => current,
    collaboration,
    launchPage: async (url) => {
      links.push(url)
    },
    notify: async (a, msg) => {
      assert.equal(a, account)
      messages.push(msg.answer)
    },
    mobile: (input, signal) => phoneLogin(input, signal, { interval: 10 }),
    acceptDevice: async (p, device) => {
      credential = device.token
      await collaboration.update('login', {}, () => login.committing(p), device)
      current.revision++
      login.committed(p)
    },
  })
  t.after(async () => {
    login.close()
    ctrl.abort()
    await collaboration.close()
    db.sql.close()
    globalThis.fetch = network
    relay.closeAllConnections()
    await new Promise((done) => relay.close(done))
    rmSync(dir, { recursive: true, force: true })
  })
  async function turn(topic, run) {
    const id = ++count
    db.commit(
      {
        msgs: [
          {
            from_user_id: account.userID,
            message_type: 1,
            message_id: 'id' + id,
            context_token: 'mock-context',
            item_list: [{ type: 1, text_item: { text: 'test' } }],
          },
        ],
      },
      account,
    )
    const queue = db.queue(account.userID)
    const job = { ...queue.take(), topic }
    const result = await login.withTurn(job, ctrl.signal, () =>
      run((op) => login.call({ op }, job.collaboration.turn, ctrl.signal)),
    )
    queue.finish(job.id, 'ok', null)
    return result
  }
  async function page(index) {
    for (let i = 0; i < 100 && !messages[index]; i++) await delay(10)
    assert.ok(messages[index])
    const link = new URL(messages[index].split('\n').at(-1))
    assert.equal(link.origin + link.pathname, wandsRelay + '/mobile/')
    assert.match(link.hash, /^#[\w-]{43}$/)
    assert.doesNotMatch(messages[index], /mock-|wb1_|fixture-|localhost|127\.0\.0\.1/)
    const phone = link.hash.slice(1)
    async function send(op) {
      const reply = await network(path + '/v1/device/' + op, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(op === 'approve' && { authorization: 'Bearer mock-wands' }),
        },
        body: JSON.stringify({ phone }),
      })
      assert.equal(reply.status, 200)
      return reply.json()
    }
    const info = await send('inspect')
    assert.ok(messages[index].includes(info.code))
    return { info, send }
  }
  return {
    login,
    turn,
    page,
    calls,
    current,
    links,
    messages,
    collaboration,
    path: join(dir, 'collaboration.json'),
    credentialStatus: async () =>
      (await network(path + '/v1/me', { headers: { authorization: 'Bearer ' + credential } }))
        .status,
  }
}

test('WeChat opens a one-time phone link only on demand, resumes the same request and isolates topics', async (t) => {
  const h = await fixture(t)
  await h.turn(3, async (call) => {
    assert.equal((await call('access')).phase, 'disconnected')
    assert.deepEqual(h.calls, [])
    assert.deepEqual(h.messages, [])
    const pending = call('login')
    const { info, send } = await h.page(0)
    assert.equal(info.action, 'login')
    assert.equal(existsSync(h.path), false)
    await assert.rejects(call('skills'), /授权/)
    assert.equal(h.messages.length, 1)
    assert.equal((await send('approve')).phase, 'approved')
    assert.equal((await pending).authorized, true)
    assert.equal((await send('inspect')).phase, 'completed')
    const published = await call('skills')
    assert.equal(published.directorySynced, true)
    assert.deepEqual(published.skills, [])
    assert.equal(h.messages.length, 1)
    assert.equal((await call('members'))[0].id, member.id)
  })
  const config = readFileSync(h.path, 'utf8')
  assert.doesNotMatch(config, /fixture-|mock-|refresh|password|phone|wechat/i)
  assert.match(JSON.parse(config).token, /^wb1_/)
  assert.equal(statSync(h.path).mode & 0o077, 0)
  assert.equal(await h.credentialStatus(), 200)
  await h.turn(3, async (call) => assert.equal((await call('login')).authorized, true))
  assert.equal(h.messages.length, 1)
  await h.turn(4, async (call) => {
    assert.equal((await call('access')).phase, 'consent')
    const waiting = call('login')
    const { info, send } = await h.page(1)
    assert.equal(info.action, 'approve')
    await send('approve')
    assert.equal((await waiting).authorized, true)
    assert.equal((await send('inspect')).phase, 'completed')
  })
  assert.deepEqual(h.links, [])
  assert.equal(readFileSync(h.path, 'utf8'), config)
  await h.collaboration.update('logout', {})
  assert.equal(await h.credentialStatus(), 401)
  assert.equal(existsSync(h.path), false)
})
test('phone cancellation or changed pairing never approves or writes a session', async (t) => {
  const h = await fixture(t)
  await h.turn(1, async (call) => {
    const waiting = call('login')
    const { send } = await h.page(0)
    await send('decline')
    assert.equal((await waiting).phase, 'cancelled')
    assert.equal((await call('login')).phase, 'cancelled')
  })
  await h.turn(2, async (call) => {
    const waiting = call('login')
    const { send } = await h.page(1)
    h.current.revision++
    h.login.check()
    assert.equal((await waiting).phase, 'changed')
    for (let i = 0; i < 50 && (await send('inspect')).phase === 'waiting'; i++) await delay(10)
    assert.equal((await send('inspect')).phase, 'failed')
  })
  assert.equal(existsSync(h.path), false)
  assert.equal(h.messages.length, 2)
  assert.deepEqual(h.links, [])
})
