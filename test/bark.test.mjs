import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Login, origin, deliveryWorker, validate } from '../lib/weixin.mjs'
import { barkConfig, barkView, pushBark, fallbackWorker } from '../lib/bark.mjs'
import { Inbox } from '../lib/store.mjs'
import { dispatcher } from '../lib/codex.mjs'

const empty = () => {}
const config = barkConfig({ address: 'device_key123', includeBody: false })
const owner = { userID: 'owner', botID: 'test', token: 'token1', baseURL: origin }
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'wands-bark-'))
  const db = new Inbox('test', root)
  const ctrl = new AbortController()
  const account = { ...owner }
  const settings = { bark: config }
  db.barkFor = () => settings.bark
  t.after(() => {
    ctrl.abort()
    db.sql.close()
    rmSync(root, { recursive: true, force: true })
  })
  function add(id, context = true) {
    db.commit(
      {
        msgs: [
          {
            message_type: 1,
            message_id: String(id),
            from_user_id: owner.userID,
            create_time_ms: Date.now(),
            item_list: [{ type: 1, text_item: { text: 'private question' } }],
            context_token: context ? 'sensitive' : null,
          },
        ],
      },
      account,
    )
  }
  return { db, ctrl, account, settings, add }
}

test('Bark derives only HTTPS origin and key and never exposes it to the UI', () => {
  assert.equal(config.origin, 'https://api.day.app')
  const saved = barkConfig({
    address: 'https://example.org:444/abcdef0123/title/body?url=untrusted',
    includeBody: true,
  })
  assert.deepEqual(saved, {
    origin: 'https://example.org:444',
    key: 'abcdef0123',
    includeBody: true,
  })
  assert.deepEqual(barkView(saved), { enabled: true, host: 'example.org:444', includeBody: true })
  assert.deepEqual(barkView(null), { enabled: false })
  assert.deepEqual(barkConfig({ address: '', includeBody: false }, saved), {
    ...saved,
    includeBody: false,
  })
  for (const address of [
    '',
    'abc',
    'https://example.org',
    'http://example.org/devicekey',
    'https://bad:credentials@example.org/devicekey',
    'file:///devicekey',
    'https://example.org/a%2Fb%3Fc',
  ]) {
    assert.throws(() => barkConfig({ address, includeBody: false }))
  }
  assert.throws(() => barkConfig({ address: 'devicekey', includeBody: 'false' }))
})

test('Bark posts a bounded JSON request with no WeChat credentials and checks the JSON response', async () => {
  const result = await pushBark(config, 'title', 'message', undefined, async (url, options) => {
    assert.equal(url.href, 'https://api.day.app/push')
    assert.equal(options.timeout, 6000)
    assert.deepEqual(options.headers, { 'Content-Type': 'application/json' })
    assert.deepEqual(JSON.parse(options.body), {
      device_key: config.key,
      title: 'title',
      body: 'message',
      group: 'WANDS Bridge',
    })
    return Buffer.from('{"code":200}')
  })
  assert.equal(result, 'accepted')
  assert.equal(
    await pushBark(config, 'title', 'message', undefined, async () => Buffer.from('{"code":400}')),
    'rejected',
  )
  await assert.rejects(
    pushBark(config, 'title', 'message', undefined, async () => Buffer.from('invalid')),
  )
})

test('WeChat credential validation drops legacy Bark settings without changing the input', () => {
  const old = Object.freeze({ ...owner, bark: config })
  assert.deepEqual(validate(old), owner)
  assert.equal(old.bark, config)
})

test('pairing never inherits legacy Bark settings, even for the same WeChat account', async () => {
  const old = { ...owner, bark: config }
  for (const [previous, userID, botID] of [
    [null, owner.userID, owner.botID],
    [old, owner.userID, owner.botID],
    [old, 'other', owner.botID],
    [old, owner.userID, 'different'],
  ]) {
    let saved
    const login = new Login(
      (a) => {
        saved = a
      },
      empty,
      async (_base, method, { params, payload }) => {
        assert.doesNotMatch(JSON.stringify({ params, payload }), /device_key123/)
        if (method === 'get_bot_qrcode') {
          assert.deepEqual(payload.local_token_list, previous ? [previous.token] : [])
          return { qrcode: 'dummy', qrcode_img_content: 'dummy' }
        }
        if (!params.verify_code) return { status: 'need_verifycode' }
        return {
          status: 'confirmed',
          ilink_user_id: userID,
          ilink_bot_id: botID,
          bot_token: 'newtoken',
        }
      },
    )
    await login.start(previous)
    assert.equal(saved, undefined)
    assert.doesNotMatch(JSON.stringify(login.view), /device_key123/)
    await login.submit('1')
    assert.equal(saved.userID, userID)
    assert.equal(saved.botID, botID)
    assert.equal(saved.token, 'newtoken')
    assert.equal(Object.hasOwn(saved, 'bark'), false)
  }
})

test('only new failed replies trigger Bark, with separate outcomes for timeout, rejection and missing context', async (t) => {
  const { db, account, ctrl, add } = fixture(t)
  for (let i = 1; i <= 4; i++) add(i, i !== 4)
  const notices = []
  const fallback = fallbackWorker(db, account, ctrl.signal, empty, async (_cfg, title, body) => {
    notices.push({ title, body })
    if (notices.length === 2) throw Error('network')
    return notices.length === 1 ? 'accepted' : 'rejected'
  })
  let calls = 0
  const deliver = deliveryWorker(
    db,
    account,
    ctrl.signal,
    empty,
    async () => {
      calls++
      if (calls === 1) return {}
      if (calls === 2) return { ret: -14 }
      throw Error('timeout')
    },
    fallback.settled,
  )
  const run = dispatcher(
    db,
    owner.userID,
    ctrl.signal,
    empty,
    async () => 'private answer',
    deliver,
  )
  await run()
  await run()
  assert.equal(calls, 3)
  assert.equal(notices.length, 3)
  assert.doesNotMatch(JSON.stringify(notices), /private|sensitive|device_key123|token1/)
  assert.match(notices[1].title, /未知/)
  assert.deepEqual(
    db
      .list()
      .reverse()
      .map(({ codex: c }) => [c.delivery, c.bark?.result]),
    [
      ['accepted', undefined],
      ['rejected', 'accepted'],
      ['unknown', 'unknown'],
      ['missing', 'rejected'],
    ],
  )
  await fallback.settled(2, 'rejected', 'duplicate')
  assert.equal(notices.length, 3)
})

test('fallback checks the job destination before sending an approval or a reply', async (t) => {
  const { db, account, ctrl, add } = fixture(t)
  db.barkFor = (id) => (id === 2 ? config : undefined)
  add(1)
  add(2)
  const sent = []
  const worker = fallbackWorker(db, account, ctrl.signal, empty, async (_, title) => {
    sent.push(title)
    return 'accepted'
  })
  await worker.settled(1, 'rejected')
  await worker.settled(1, 'missing', 'private reply')
  await worker.settled(2, 'unknown')
  assert.equal(sent.length, 1)
  assert.match(sent[0], /审批/)
  assert.equal(db.sql.prepare('SELECT id FROM bark_deliveries').get().id, 2)
})

test('disabled, mismatched sessions, aborted sends and already finished messages do not backfill', async (t) => {
  const { db, account, ctrl, settings, add } = fixture(t)
  add(1)
  let calls = 0
  const push = async () => {
    calls++
    return 'accepted'
  }
  settings.bark = undefined
  const fallback = fallbackWorker(db, account, ctrl.signal, empty, push)
  const deliver = deliveryWorker(
    db,
    account,
    ctrl.signal,
    empty,
    async () => ({ ret: -1 }),
    fallback.settled,
  )
  await dispatcher(db, owner.userID, ctrl.signal, empty, async () => 'answer', deliver)()
  assert.equal(db.list()[0].codex.delivery, 'rejected')
  settings.bark = config
  await deliver()
  const alt = fallbackWorker(db, { ...account, token: 'other' }, ctrl.signal, empty, push)
  await alt.settled(1, 'rejected', 'private')
  ctrl.abort()
  await fallback.settled(1, 'unknown', 'private')
  assert.equal(calls, 0)
})

test('body opt-in caps UTF-8 and approval failure sends only a generic alert once per job', async (t) => {
  const { db, account, ctrl, settings, add } = fixture(t)
  settings.bark = { ...config, includeBody: true }
  add(1)
  add(2)
  const bodies = []
  const worker = fallbackWorker(db, account, ctrl.signal, empty, async (_cfg, _title, body) => {
    bodies.push(body)
    return 'accepted'
  })
  await worker.settled(1, 'rejected', '💬'.repeat(1500))
  await worker.settled(2, 'unknown')
  await worker.settled(2, 'rejected', 'private result')
  assert.equal(bodies.length, 2)
  assert(Buffer.byteLength(bodies[0]) < 2700)
  assert.match(bodies[0], /^💬.*完整回复/s)
  assert.doesNotMatch(bodies[0], /�/)
  assert.match(bodies[1], /审批/)
  assert.doesNotMatch(bodies[1], /private/)
  assert.equal(db.list()[0].codex.bark.kind, 'approval')
})

test('settings changes, pause and crash recovery leave uncertain deliveries terminal', async (t) => {
  const { db, account, ctrl, add } = fixture(t)
  add(1)
  add(2)
  add(3)
  let calls = 0
  const push = async (_cfg, _title, _body, signal) => {
    calls++
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
    return 'accepted'
  }
  const worker = fallbackWorker(db, account, ctrl.signal, empty, push)
  const first = worker.settled(1, 'unknown', 'reply')
  worker.reset()
  await first
  const second = worker.settled(2, 'unknown', 'reply')
  ctrl.abort()
  await second
  db.sql.exec("INSERT INTO bark_deliveries VALUES(3,'reply','sending')")
  const restart = fallbackWorker(db, account, new AbortController().signal, empty, push)
  await restart.settled(3, 'unknown', 'reply')
  assert.equal(calls, 2)
  assert.deepEqual(
    db.list().map((x) => x.codex.bark.result),
    ['unknown', 'unknown', 'unknown'],
  )
})
