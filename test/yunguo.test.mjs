import { dispatcher, openThread } from '../lib/codex.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes, createCipheriv } from 'node:crypto'
import { encode } from 'silk-wasm'
import { Login, origin, receive, trustedURL, deliveryWorker, replyText } from '../lib/weixin.mjs'
import { Inbox } from '../lib/store.mjs'
import { download } from '../lib/media.mjs'

const account = { botID: 'bot', token: 'demo', userID: 'owner', baseURL: origin }
const row = (id, items, from = 'owner') => ({
  message_id: id,
  from_user_id: from,
  message_type: 1,
  create_time_ms: 123456,
  item_list: items,
})
const text = [{ type: 1, text_item: { text: '/reset' } }]
function local(t) {
  const dir = mkdtempSync(join(tmpdir(), 'yunguo-test-'))
  const db = new Inbox('bot', dir)
  t.after(() => {
    db.sql.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return db
}
test('replay, private sender, group filter, cursor persistence and atomic rollback', (t) => {
  const db = local(t)
  const msgs = [
    row('18446744073709551615', text),
    row('18446744073709551614', text),
    row('3', text, 'other'),
    { ...row('4', text), group_id: 'g' },
    row('5', text, 'bot'),
  ]
  assert.equal(db.commit({ msgs, get_updates_buf: 'first' }, account), 2)
  assert.equal(db.commit({ msgs, get_updates_buf: 'second' }, account), 0)
  assert.throws(() =>
    db.commit({ msgs: [row('6', text), row('7', {})], get_updates_buf: 'third' }, account),
  )
  const reopened = new Inbox('bot', join(db.dir, '..'))
  assert.equal(reopened.cursor(), 'second')
  assert.equal(reopened.list().length, 2)
  assert.equal(reopened.list()[0].items[0].text, '/reset')
  reopened.sql.close()
})
test('receiver uses stored cursor and stops on expired credentials', async (t) => {
  const db = local(t),
    state = {}
  db.commit({ get_updates_buf: 'before' }, account)
  await receive(
    account,
    db,
    state,
    () => {},
    new AbortController().signal,
    async (base, path, { payload }) => {
      assert.equal(payload.get_updates_buf, 'before')
      assert.equal(path, 'getupdates')
      throw Object.assign(Error(), { wx: -14 })
    },
  )
  assert.equal(state.phase, 'expired')
})
test('encrypted image, file and video, original voice, WeChat transcript, WAV playback', async (t) => {
  const db = local(t)
  const key = randomBytes(16),
    hex = key.toString('hex')
  const media = { aes_key: Buffer.from(hex).toString('base64'), encrypt_query_param: 'a+b=' }
  const pcm = Buffer.alloc(48000)
  for (let i = 0; i < 24000; i++)
    pcm.writeInt16LE(Math.round(3000 * Math.sin((2 * Math.PI * 440 * i) / 24000)), i * 2)
  const silk = Buffer.from((await encode(pcm, 24000)).data)
  const items = [
    { type: 2, image_item: { aeskey: hex, media } },
    { type: 3, voice_item: { text: '测试语音', media } },
    { type: 4, file_item: { file_name: '../original.pdf', media } },
    { type: 5, video_item: { media: { ...media, aes_key: key.toString('base64') } } },
  ]
  const input = [
    Buffer.from('89504e470d0a1a0a', 'hex'),
    silk,
    Buffer.from('%PDF-test'),
    Buffer.from('00000018667479706d703432', 'hex'),
  ]
  db.commit({ msgs: [row('one', items)] }, account)
  for (const expected of input) {
    const job = db.pending(),
      cipher = createCipheriv('aes-128-ecb', key, null)
    const result = await download(db, job, null, async (url) => {
      assert.equal(url.searchParams.get('encrypted_query_param'), 'a+b=')
      return Buffer.concat([cipher.update(expected), cipher.final()])
    })
    db.patch(job.id, job.n, result)
    assert.deepEqual(readFileSync(join(db.dir, '1-' + job.n + '.raw')), expected)
  }
  assert.equal(db.pending(), undefined)
  assert.equal(readFileSync(join(db.dir, '1-1.wav')).length, 48044)
  const view = db.list()[0].items
  assert.equal(view[0].mime, 'image/png')
  assert.equal(view[1].text, '测试语音')
  assert.equal(view[1].wav, true)
  assert.equal(view[3].mime, 'video/mp4')
  assert(!JSON.stringify(view).includes('aes_key'))
  assert(!existsSync(join(db.dir, '../original.pdf')))
})
test('no audio provided retains voice transcript', (t) => {
  const db = local(t)
  db.commit({ msgs: [row('2', [{ type: 3, voice_item: { text: '仅转写' } }])] }, account)
  assert.equal(db.list()[0].items[0].status, 'unavailable')
  assert.equal(db.list()[0].items[0].text, '仅转写')
})
test('reject unrelated URLs and plaintext hosts', () => {
  for (const url of [
    'http://x.weixin.qq.com',
    'https://127.0.0.1',
    'https://x.weixin.qq.com.evil.example',
    'https://evil@x.weixin.qq.com',
  ])
    assert.throws(() => trustedURL(url))
})
test('Web pairing QR, PIN, and confirmation save only validated credentials', async () => {
  let saved
  const pending = [
    { qrcode: 'demo', qrcode_img_content: 'https://example.invalid/login' },
    { status: 'confirmed_but_need_verifycode' },
    { status: 'need_verifycode' },
    { status: 'confirmed', ilink_bot_id: 'b', ilink_user_id: 'u', bot_token: 'fake' },
  ]
  const states = []
  const login = new Login(
    (a) => {
      saved = a
    },
    () => {
      states.push(login.view)
    },
    async () => pending.shift(),
  )
  await login.start()
  assert.match(states.find((s) => s.phase === 'qr').image, /^data:image\/gif;base64,/)
  assert.equal(login.view.phase, 'pin')
  await login.submit('0101')
  assert(login.view.wrong)
  assert(!saved)
  await login.submit('0202')
  assert.equal(saved.botID, 'b')
  assert.equal(login.view.phase, 'idle')
  assert(!JSON.stringify(states).includes('fake'))
})
test('cancelled login cannot overwrite state', async () => {
  let resolve
  const login = new Login(
    () => assert.fail('unexpected save'),
    () => {},
    () =>
      new Promise((f) => {
        resolve = f
      }),
  )
  const task = login.start()
  login.cancel()
  resolve({ qrcode: 'demo', qrcode_img_content: 'https://example.invalid/qr' })
  await task
  assert.equal(login.view.phase, 'idle')
})

test('only new owner messages trigger once, in order, with text and voice transcripts only', async (t) => {
  const db = local(t)
  db.sql
    .prepare("INSERT INTO messages(msgid,sent,received,items) VALUES('old',1,1,?)")
    .run(JSON.stringify([{ type: 'text', text: 'old' }]))
  const voice = {
    type: 3,
    voice_item: { text: '微信转写', media: { encrypt_query_param: 'private' } },
    ref_msg: { title: 'not forwarded' },
  }
  const msgs = [
    row('old', text),
    row('1', text),
    row('1', text),
    row('2', [voice]),
    row('3', [{ type: 2, image_item: { text: 'private' } }]),
    row('4', [{ type: 3, voice_item: {} }]),
    row('5', text, 'stranger'),
    { ...row('6', text), group_id: 'group' },
    { ...row('7', text), message_type: 2 },
  ]
  const calls = []
  const ctrl = new AbortController()
  const dispatch = dispatcher(
    db,
    account.userID,
    ctrl.signal,
    () => {},
    async (job, signal, started) => {
      calls.push([job.text, job.threadId])
      await Promise.resolve()
      started('one-thread', 'turn-' + job.id)
      return 'ok'
    },
  )
  let poll = 0,
    drain
  await receive(
    account,
    db,
    {},
    () => {
      drain = dispatch()
    },
    ctrl.signal,
    async () => {
      if (poll++) throw Object.assign(Error(), { wx: -14 })
      return { msgs, get_updates_buf: 'next' }
    },
  )
  await drain
  db.commit({ msgs }, account)
  db.commit({ msgs: [row('8', text)] }, { ...account, userID: null })
  await Promise.all([dispatch(), dispatch()])
  assert.deepEqual(calls, [
    ['/reset', undefined],
    ['微信转写', 'one-thread'],
  ])
  assert.equal(db.list().filter((m) => m.codex?.answer === 'ok').length, 2)
  assert.equal(db.cursor(), 'next')
})
test('aborting a turn does not replay it or discard the next queued message', async (t) => {
  const db = local(t),
    ctrl = new AbortController()
  db.commit({ msgs: [row('1', text), row('2', text)] }, account)
  const calls = []
  const run = dispatcher(
    db,
    account.userID,
    ctrl.signal,
    () => {},
    async (job, signal, started) => {
      calls.push(job.id)
      started('thread', 'turn')
      ctrl.abort()
      return 'late reply'
    },
  )
  await run()
  const next = dispatcher(
    db,
    account.userID,
    new AbortController().signal,
    () => {},
    async (job) => {
      calls.push(job.id)
      assert.equal(job.threadId, 'thread')
      throw Error('secret')
    },
  )
  await next()
  await next()
  assert.deepEqual(calls, [1, 2])
  const [b, a] = db.list()
  assert.equal(a.codex.status, 'interrupted')
  assert.equal(b.codex.status, 'failed')
  assert.ok(!JSON.stringify(b).includes('secret'))
})

test('writer collisions preserve the last turn without overriding Codex permissions', async () => {
  const methods = []
  const call = async (method, params) => {
    methods.push(method)
    if (method === 'thread/resume') throw Error('already has an active writer')
    assert.equal(params.lastTurnId, 'last')
    assert.equal(params.sandbox, undefined)
    assert.equal(params.approvalPolicy, undefined)
    assert.equal(params.environments, undefined)
    return {
      thread: { id: 'new' },
      cwd: params.cwd,
      sandbox: { type: 'readOnly', networkAccess: false },
      approvalPolicy: 'never',
    }
  }
  assert.equal(await openThread(call, 'old', 'last'), 'new')
  assert.deepEqual(methods, ['thread/resume', 'thread/fork'])
  await assert.rejects(
    openThread(
      async () => {
        throw Error('no login')
      },
      'old',
      'last',
    ),
    /no login/,
  )
  await assert.rejects(
    openThread(
      async (method, p) => ({
        thread: { id: 'wrong' },
        cwd: p.cwd,
        sandbox: { type: 'dangerFullAccess' },
        approvalPolicy: 'never',
      }),
      'old',
      'last',
    ),
    /Unexpected thread ID/,
  )
})

test('reply only once to each paired DM, never to echoes, other users, groups or pre-upgrade rows', async (t) => {
  const db = local(t),
    ctrl = new AbortController()
  const message = (id, token) => ({ ...row(id, text), context_token: token })
  const batch = {
    msgs: [
      message('1', 'private1'),
      message('2', 'private2'),
      message('3', undefined),
      { ...message('4', 'wrong'), from_user_id: 'other' },
      { ...message('5', 'bot'), message_type: 2 },
      { ...message('6', 'group'), group_id: 'group' },
    ],
  }
  db.commit(batch, account)
  db.commit(batch, account)
  const calls = [],
    events = []
  const deliver = deliveryWorker(
    db,
    account,
    ctrl.signal,
    () => {},
    async (base, method, { token, payload }) => {
      calls.push([base, method, token, payload.msg])
      events.push('send')
      return { ret: 0, message_id: '18446744073709551615' }
    },
  )
  const run = dispatcher(
    db,
    account.userID,
    ctrl.signal,
    () => {},
    async (job) => {
      events.push('codex')
      assert.ok(!JSON.stringify(job).includes('private'))
      return 'answer-' + job.id
    },
    deliver,
  )
  await run()
  await run()
  assert.deepEqual(events, ['codex', 'send', 'codex', 'send', 'codex'])
  assert.equal(calls.length, 2)
  for (const [i, [base, path, token, msg]] of calls.entries()) {
    assert.deepEqual([base, path, token], [origin, 'sendmessage', account.token])
    assert.equal(msg.to_user_id, account.userID)
    assert.equal(msg.context_token, 'private' + (i + 1))
    assert.equal(msg.message_type, 2)
    assert.equal(msg.message_state, 2)
    assert.deepEqual(msg.item_list, [{ type: 1, text_item: { text: 'answer-' + (i + 1) } }])
  }
  assert.deepEqual(
    db.list().map((m) => m.codex.delivery),
    ['missing', 'accepted', 'accepted'],
  )
  assert.ok(!JSON.stringify(db.list()).includes('private'))
  assert.equal(db.sql.prepare('select count(*) as n from replies where context is not null').get().n, 0)
})

test('legacy jobs, unsuccessful turns and a different login are never sent', async (t) => {
  const db = local(t),
    ctrl = new AbortController()
  const msgs = [1, 2, 3].map((n) => ({ ...row('id' + n, text), context_token: 'context' + n }))
  db.commit({ msgs }, account)
  db.sql.exec('DELETE FROM replies WHERE id=1')
  db.commit({ msgs }, account)
  const calls = []
  const request = async (...args) => {
    calls.push(args)
    return {}
  }
  const deliver = deliveryWorker(db, account, ctrl.signal, () => {}, request)
  const run = dispatcher(
    db,
    account.userID,
    ctrl.signal,
    () => {},
    async (job) => {
      if (job.id === 2) throw Error('unavailable')
      if (job.id === 3) ctrl.abort()
      return 'ok'
    },
    deliver,
  )
  await run()
  db.commit({ msgs: [{ ...row('id4', text), context_token: 'old' }] }, account)
  const next = new AbortController()
  const changed = deliveryWorker(db, { ...account, token: 'new' }, next.signal, () => {}, request)
  await dispatcher(
    db,
    account.userID,
    next.signal,
    () => {},
    async () => 'ok',
    changed,
  )()
  assert.equal(calls.length, 0)
  assert.deepEqual(
    db.list().map((m) => m.codex.delivery),
    ['skipped', 'skipped', 'skipped', null],
  )
})

test('send timeout, refusal and a crash after dispatch never result in a second attempt', async (t) => {
  const db = local(t),
    ctrl = new AbortController()
  db.commit(
    { msgs: [1, 2, 3].map((n) => ({ ...row('id' + n, text), context_token: 'context' + n })) },
    account,
  )
  let calls = 0
  const request = async () => {
    calls++
    if (calls === 1) throw Error('network error')
    if (calls === 2) return { ret: -2 }
    ctrl.abort()
    return {}
  }
  const deliver = deliveryWorker(db, account, ctrl.signal, () => {}, request)
  await dispatcher(
    db,
    account.userID,
    ctrl.signal,
    () => {},
    async () => 'ok',
    deliver,
  )()
  const after = deliveryWorker(db, account, new AbortController().signal, () => {}, request)
  await after()
  assert.equal(calls, 3)
  assert.deepEqual(
    db.list().map((m) => m.codex.delivery),
    ['unknown', 'rejected', 'unknown'],
  )
  assert.equal(db.list()[1].codex.code, -2)
  assert.equal(db.sql.prepare('select count(*) as n from replies where context is not null').get().n, 0)
})

test('long Unicode answers are sent sequentially with distinct IDs', async () => {
  const answer = '微信'.repeat(666) + '😊'.repeat(10) + 'end'
  const sent = []
  const receipts = await replyText(
    account,
    { answer, context: 'ctx', client: 'test' },
    new AbortController().signal,
    async (base, path, { payload }) => {
      sent.push(payload.msg)
      return { message_id: String(sent.length) }
    },
  )
  const parts = sent.map((m) => m.item_list[0].text_item.text)
  assert.equal(parts.join(''), answer)
  assert.ok(parts.every((s) => s.isWellFormed() && Buffer.byteLength(s) <= 4000))
  assert.equal(new Set(sent.map((m) => m.client_id)).size, 2)
  assert.deepEqual(receipts, ['1', '2'])
})

test('a fresh pairing never treats a timestamped backlog as new instructions', (t) => {
  const db = local(t)
  const now = 1770000000000
  const paired = { ...account, pairedAt: now / 1000 - 978307200 }
  const msgs = [
    { ...row('old', text), create_time_ms: now - 1000 },
    { ...row('new', text), create_time_ms: now + 1000 },
  ]
  assert.equal(db.commit({ msgs, get_updates_buf: 'live' }, paired), 1)
  assert.equal(db.cursor(), 'live')
  assert.equal(db.list().length, 1)
  assert.equal(db.sql.prepare('SELECT msgid FROM messages').get().msgid, 'new')
})
