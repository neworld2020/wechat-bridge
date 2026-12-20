import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ownerNotifications, wechatChannel } from '../lib/notifications.mjs'
import { bridgeBark } from '../lib/bark.mjs'
import { hash } from '../lib/relay-client.mjs'
import { Inbox } from '../lib/store.mjs'

const destination = { origin: 'https://push.invalid', key: 'device_abc', includeBody: false }
const notice = { op: 'notify', key: 'report-001', text: '私密报告已生成' }
const status = { op: 'notificationStatus' }
const history = { op: 'notifications' }

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wands-notify-'))
  const pushes = []
  const sessions = new Set()
  t.after(() => {
    for (const close of sessions) close()
    rmSync(dir, { recursive: true, force: true })
  })
  function open({
    member = 'lin',
    url = 'https://relay.invalid',
    wechat,
    push,
    settings = bridgeBark(dir),
  } = {}) {
    // Each collaboration worker has its own journal, all share the profile directory.
    const sql = new DatabaseSync(join(dir, hash([url, member]) + '.sqlite'))
    const ctrl = new AbortController()
    const service = ownerNotifications({
      dir,
      settings,
      sql,
      signal: ctrl.signal,
      now: () => 1234,
      wechat,
      push: async (config, title, body, signal) => {
        pushes.push({ config, title, body, signal })
        return push ? push(signal) : 'accepted'
      },
    })
    function close() {
      ctrl.abort()
      sql.close()
      sessions.delete(close)
    }
    sessions.add(close)
    return { service, settings, ctrl, close }
  }
  return { dir, open, pushes }
}

test('no channel reports disabled, stores a bounded private history and never backfills', async (t) => {
  const { open, pushes } = fixture(t)
  const { service, settings } = open()
  assert.deepEqual(service.call(status), { wechat: false, bark: false, includeBody: false })
  assert.throws(() => service.call(notice, () => false))
  assert.throws(() => service.call({ ...notice, to: 'someone' }))
  assert.throws(() => service.call({ ...history, owner: 'someone' }))
  assert.deepEqual(service.call(history), [])
  for (let i = 0; i < 21; i++) {
    const result = await service.call({ ...notice, key: 'report-' + (100 + i), text: 'item ' + i })
    assert.deepEqual(result, { wechat: 'missing', bark: 'disabled', duplicate: false })
  }
  const records = service.call(history)
  assert.equal(records.length, 20)
  assert.deepEqual(
    { ...records[0] },
    {
      text: 'item 20',
      created: 1234,
      wechat: 'missing',
      bark: 'disabled',
    },
  )
  assert.equal(records.at(-1).text, 'item 1')
  settings.configure(destination)
  assert.deepEqual(service.pending(), [])
  assert.equal(pushes.length, 0)
})

test('a key is reserved before I/O and retains its receipt across restart', async (t) => {
  const { open, pushes } = fixture(t)
  const gate = Promise.withResolvers()
  const { service, settings, close } = open({ push: () => gate.promise })
  settings.configure(destination)
  const sending = service.call(notice)
  assert.deepEqual(await service.call(notice), {
    wechat: 'missing',
    bark: 'unknown',
    duplicate: true,
  })
  await assert.rejects(service.call({ ...notice, text: '不同的正文' }), /同一个通知编号/)
  gate.resolve('accepted')
  const result = await sending
  assert.deepEqual(result, { wechat: 'missing', bark: 'accepted', duplicate: false })
  close()
  const restarted = open().service
  assert.deepEqual(await restarted.call(notice), { ...result, duplicate: true })
  assert.equal(pushes.length, 1)
  assert.equal(restarted.call(history).length, 1)
  assert.deepEqual(
    restarted.pending().map((r) => ({ ...r })),
    [{ key: notice.key, answer: notice.text }],
  )
  restarted.dismiss(restarted.pending())
  assert.deepEqual(restarted.pending(), [])
})

test('the Bridge directory owns one Bark destination while each member retains its private journal', async (t) => {
  const { dir, open, pushes } = fixture(t)
  const lin = open()
  lin.settings.configure(destination)
  await lin.service.call(notice)
  lin.close()
  const profiles = () => readdirSync(dir).filter((name) => name.endsWith('.json'))
  assert.deepEqual(profiles(), ['bark.json'])
  assert.equal(statSync(join(dir, 'bark.json')).mode & 0o777, 0o600)
  for (const other of [{ member: 'song' }, { url: 'https://other.invalid' }]) {
    const { service, close } = open(other)
    assert.equal(service.call(status).bark, true)
    assert.deepEqual(service.call(history), [])
    assert.equal((await service.call(notice)).duplicate, false)
    assert.deepEqual(pushes.at(-1).config, destination)
    close()
  }
  const { service, settings } = open()
  assert.deepEqual(settings.current, destination)
  assert.deepEqual(service.call(status), { wechat: false, bark: true, includeBody: false })
  assert.doesNotMatch(
    JSON.stringify([service.call(status), service.call(history)]),
    /device_abc|push.invalid/,
  )
  settings.configure(null)
  assert.deepEqual(profiles(), [])
  assert.deepEqual(service.pending(), [])
  assert.equal(open({ member: 'song' }).service.call(status).bark, false)
})

test('a running journal follows Bridge changes without inheriting old per-account credentials', async (t) => {
  const { dir, open, pushes } = fixture(t)
  const old = join(dir, 'notifications-' + hash(['https://relay.invalid', 'lin']) + '.json')
  writeFileSync(old, JSON.stringify(destination), { mode: 0o600 })
  const settings = bridgeBark(dir)
  const lin = open({ settings })
  assert.equal(lin.service.call(status).bark, false)
  const before = settings.revision
  settings.configure({ ...destination, key: 'new_device' })
  assert.notEqual(settings.revision, before)
  const saved = settings.revision
  assert.equal(lin.service.call(status).bark, true)
  await lin.service.call(notice)
  lin.close()
  const song = open({ member: 'song', settings })
  assert.equal(settings.revision, saved)
  assert.deepEqual(song.service.call(history), [])
  await song.service.call(notice)
  assert.deepEqual(
    pushes.map((row) => row.config.key),
    ['new_device', 'new_device'],
  )
  settings.configure(null)
  assert.equal(song.service.call(status).bark, false)
  assert.equal(open().service.call(status).bark, false)
  assert.ok(readdirSync(dir).includes(old.split('/').at(-1)))
})

test('an insecure or damaged profile disables Bark without disabling the local journal', async (t) => {
  const { dir, open, pushes } = fixture(t)
  const lin = open()
  lin.settings.configure(destination)
  lin.close()
  const file = join(
    dir,
    readdirSync(dir).find((name) => name.endsWith('.json')),
  )
  chmodSync(file, 0o644)
  const insecure = open()
  assert.equal(insecure.service.call(status).bark, false)
  insecure.close()
  chmodSync(file, 0o600)
  writeFileSync(file, '{')
  const { service } = open()
  assert.equal((await service.call(notice)).bark, 'disabled')
  assert.equal(service.call(history)[0].text, notice.text)
  assert.equal(pushes.length, 0)
})

test('WeChat gets first refusal, and only an unsuccessful send can use Bark', async (t) => {
  const { open, pushes } = fixture(t)
  const sent = []
  const { service, settings } = open({
    wechat: (current) => async (text) => {
      sent.push({ current, text })
      if (sent.length === 2) throw Object.assign(Error('expired'), { wx: -14 })
      if (sent.length > 2) throw Error('timeout')
    },
  })
  settings.configure(destination)
  assert.equal(service.call(status).wechat, true)
  assert.deepEqual(await service.call(notice, () => true), {
    wechat: 'accepted',
    bark: 'skipped',
    duplicate: false,
  })
  assert.deepEqual(sent, [{ current: true, text: notice.text }])
  assert.equal(pushes.length, 0)
  for (const wechat of ['rejected', 'unknown']) {
    const cmd = { ...notice, key: 'report-' + wechat }
    assert.deepEqual(await service.call(cmd), { wechat, bark: 'accepted', duplicate: false })
    assert.equal(sent.at(-1).current, false)
    assert.match(pushes.at(-1).body, /微信.*唤醒/)
    assert.ok(!pushes.at(-1).body.includes(notice.text))
  }
  assert.equal(service.pending().length, 2)
  settings.configure({ ...destination, includeBody: true })
  assert.deepEqual(service.pending(), [])
  await service.call({ ...notice, key: 'report-full' })
  assert.equal(pushes.at(-1).body, notice.text)
  await service.call({ ...notice, key: 'report-long', text: '💬'.repeat(990) })
  assert.ok(Buffer.byteLength(pushes.at(-1).body) <= 2600)
  assert.match(pushes.at(-1).body, /^💬.*完整通知/s)
  assert.doesNotMatch(pushes.at(-1).body, /�/)
  assert.deepEqual(service.pending(), [])
})

test('collaboration alerts use the same priority, expose a count and do not create a second task', async (t) => {
  const { open, pushes } = fixture(t)
  let available = true
  const sent = []
  const { service, settings } = open({
    wechat: (current) => available && !current && (async (text) => sent.push(text)),
  })
  settings.configure(destination)
  assert.equal(await service.alert(2), 'accepted')
  assert.match(sent[0], /2 项协作更新/)
  assert.equal(pushes.length, 0)
  available = false
  assert.equal(await service.alert(3), 'accepted')
  assert.equal(pushes.length, 1)
  assert.match(pushes[0].body, /3 项协作更新/)
  assert.deepEqual(service.call(history), [])
  assert.deepEqual(service.pending(), [])
})

test('changing settings or signing out cancels an in-flight push without retrying an unknown result', async (t) => {
  const { open, pushes } = fixture(t)
  for (const member of ['settings', 'logout']) {
    const gate = Promise.withResolvers()
    const { service, settings, ctrl, close } = open({ member, push: () => gate.promise })
    settings.configure(destination)
    const sending = service.call(notice)
    const { signal } = pushes.at(-1)
    assert.equal(signal.aborted, false)
    if (member === 'settings') settings.configure({ ...destination, key: 'new_device' })
    else ctrl.abort()
    assert.equal(signal.aborted, true)
    gate.resolve('accepted')
    assert.equal((await sending).bark, 'unknown')
    assert.deepEqual(service.pending(), [])
    if (ctrl.signal.aborted) assert.throws(() => service.call(history))
    close()
    const restarted = open({ member }).service
    assert.deepEqual(await restarted.call(notice), {
      wechat: 'missing',
      bark: 'unknown',
      duplicate: true,
    })
  }
  assert.equal(pushes.length, 2)
})

test('lost consent during a WeChat attempt cannot authorize a later fallback', async (t) => {
  const { open, pushes } = fixture(t)
  const gate = Promise.withResolvers()
  const { service, settings } = open({ wechat: () => () => gate.promise })
  settings.configure(destination)
  let authorized = true
  const result = service.call(notice, () => authorized)
  authorized = false
  gate.reject(Error('timeout'))
  assert.deepEqual(await result, { wechat: 'unknown', bark: 'skipped', duplicate: false })
  assert.equal(pushes.length, 0)
  assert.deepEqual(service.pending(), [])
})

function receiver(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wands-channel-'))
  const account = { botID: 'bot', userID: 'owner', token: 'session' }
  const ctrl = new AbortController()
  const db = new Inbox(account.botID, dir)
  t.after(() => {
    ctrl.abort()
    db.sql.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const state = { ready: true, sent: [] }
  const wx = wechatChannel({
    db,
    account,
    signal: ctrl.signal,
    active: () => state.active?.id,
    ready: () => state.ready,
    send: async (_, msg, signal) => {
      state.sent.push({ ...msg, signal })
      if (state.failure) throw state.failure
    },
  })
  const queue = db.queue(account.userID)
  const replies = db.replies(account)
  let seq = 0
  function add(context) {
    db.commit(
      {
        msgs: [
          {
            message_type: 1,
            message_id: String(++seq),
            from_user_id: account.userID,
            item_list: [{ type: 1, text_item: { text: 'hello' } }],
            context_token: context,
          },
        ],
      },
      account,
    )
  }
  function begin() {
    state.active = { id: queue.take().id }
  }
  function finish() {
    queue.finish(state.active.id, 'done', null)
    const reply = replies.take()
    replies.finish(reply.id, 'accepted', [], null)
    wx.remember(reply)
    state.active = undefined
  }
  return { ctrl, state, db, account, wx, add, begin, finish }
}

test('only the authorized running turn or its last accepted reply supplies the matching context', async (t) => {
  const { ctrl, state, db, account, wx, add, begin, finish } = receiver(t)
  assert.equal(wx.select(), undefined)
  add('context-1')
  assert.equal(wx.busy(), true)
  begin()
  assert.equal(wx.select(), undefined)
  state.ready = false
  assert.equal(wx.select(true), undefined)
  state.ready = true
  await wx.select(true)('current', ctrl.signal)
  finish()
  assert.equal(db.sql.prepare('SELECT context FROM replies').get().context, null)
  assert.equal(wx.select(true), undefined)
  assert.equal(wx.busy(), false)
  wx.presenting = true
  assert.equal(wx.busy(), true)
  wx.presenting = false
  await wx.select()('background', ctrl.signal)
  assert.deepEqual(
    state.sent.map(({ context, answer }) => [context, answer]),
    [
      ['context-1', 'current'],
      ['context-1', 'background'],
    ],
  )
  assert.notEqual(state.sent[0].client, state.sent[1].client)
  state.ready = false
  assert.equal(wx.select(), undefined)
  state.ready = true
  account.token = 'repaired'
  assert.equal(wx.select(), undefined)
  account.token = 'session'
  ctrl.abort()
  assert.equal(wx.select(), undefined)
  assert.equal(state.sent[1].signal.aborted, true)
})

test('reconnecting cannot reuse a reply accepted while signed out or forgotten on logout', (t) => {
  const { state, wx, add, begin, finish } = receiver(t)
  state.ready = false
  add('signed-out')
  begin()
  finish()
  state.ready = true
  assert.equal(wx.select(), undefined)
  add('signed-in')
  begin()
  finish()
  assert.equal(typeof wx.select(), 'function')
  wx.forget()
  assert.equal(wx.select(), undefined)
})

test('new arrivals, missing tokens and failed sends invalidate a previously usable route', async (t) => {
  const { ctrl, state, wx, add, begin, finish } = receiver(t)
  add('old')
  begin()
  finish()
  const selected = wx.select()
  assert.equal(typeof selected, 'function')
  add(null)
  await assert.rejects(selected('outdated', ctrl.signal))
  assert.equal(state.sent.length, 0)
  assert.equal(wx.select(), undefined)
  begin()
  assert.equal(wx.select(true), undefined)
  finish()
  assert.equal(wx.select(), undefined)
  add('next')
  begin()
  add('newest')
  assert.equal(wx.select(true), undefined)
  finish()
  assert.equal(wx.select(), undefined)
  begin()
  finish()
  state.failure = Error('expired')
  await assert.rejects(wx.select()('first', ctrl.signal), /expired/)
  assert.equal(state.sent[0].context, 'newest')
  assert.equal(wx.select(), undefined)
})

test('approval and history prompts block both interactive and remembered channels', (t) => {
  const { db, wx, add, begin, finish } = receiver(t)
  add('token')
  begin()
  db.sql.exec("INSERT INTO native_requests(job,state,method,created) VALUES(1,'pending','test',0)")
  for (const current of [true, false]) {
    for (const state of ['preparing', 'pending', 'interpreting', 'answering']) {
      db.sql.prepare('UPDATE native_requests SET state=?').run(state)
      assert.equal(wx.select(current), undefined)
    }
    db.sql.exec("UPDATE native_requests SET state='resolved'")
    assert.equal(typeof wx.select(current), 'function')
    db.sql.exec("INSERT INTO missed_replies(id,after_id,state) VALUES(1,1,'offered')")
    assert.equal(wx.select(current), undefined)
    db.sql.exec('DELETE FROM missed_replies')
    if (current) finish()
  }
})
