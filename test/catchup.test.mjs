import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Inbox } from '../lib/store.mjs'
import { dispatcher } from '../lib/codex.mjs'
import { deliveryWorker } from '../lib/weixin.mjs'
import { fallbackWorker } from '../lib/bark.mjs'
import { catchupWorker } from '../lib/catchup.mjs'

const noop = () => {}
function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'yunguo-wake-'))
  const db = new Inbox('bot', dir)
  const account = { botID: 'bot', userID: 'me', token: 'session' }
  const settings = { bark: { includeBody: false } }
  db.barkFor = () => settings.bark
  const messages = [],
    calls = [],
    notices = [],
    events = []
  let id = 0,
    ctrl,
    run,
    resetOwner
  function start() {
    ctrl?.abort()
    ctrl = new AbortController()
    const sig = ctrl.signal
    const backup = fallbackWorker(db, account, sig, noop, async (_c, title, body) => {
      notices.push({ title, body })
      return 'accepted'
    })
    const wake = catchupWorker(
      db,
      account,
      sig,
      noop,
      backup.settled,
      async (_prompt, input) => {
        if (input.answers) {
          events.push('summary')
          if (options.noAI) throw Error('timeout')
          assert.doesNotMatch(JSON.stringify(input), /token|session/)
          return { summaries: input.answers.map((_, i) => '概要' + (i + 1)) }
        }
        if (options.route) return options.route(input)
        return { action: 'other', indices: [] }
      },
      undefined,
      options.ownerFor,
    )
    resetOwner = wake.clearOwner
    const deliver = deliveryWorker(
      db,
      account,
      sig,
      noop,
      async (_url, _method, { payload: { msg } }) => {
        const text = msg.item_list[0].text_item.text
        events.push('wx:' + text)
        messages.push({ text, context: msg.context_token })
        if (options.fail?.(text)) throw Error('timeout')
        return { ret: msg.context_token === 'bad' ? -14 : 0 }
      },
      wake.settled,
      wake.afterAccepted,
    )
    run = dispatcher(
      db,
      account.userID,
      sig,
      noop,
      wake.wrap(async (job) => {
        calls.push(job.text)
        return options.reply?.(job) || '回答' + job.id + ' ' + job.text
      }),
      deliver,
    )
  }
  start()
  async function send(text, context = 'new', extras = {}) {
    db.commit(
      {
        msgs: [
          {
            message_id: String(++id),
            message_type: 1,
            from_user_id: account.userID,
            create_time_ms: Date.now(),
            context_token: context,
            item_list: [{ type: 1, text_item: { text } }],
            ...extras,
          },
        ],
      },
      account,
    )
    await run()
  }
  t.after(() => {
    ctrl.abort()
    db.sql.close()
    rmSync(dir, { force: true, recursive: true })
  })
  return {
    db,
    account,
    settings,
    messages,
    calls,
    notices,
    events,
    resetOwner: () => resetOwner(),
    start,
    send,
    states: () =>
      db.sql
        .prepare('SELECT state FROM missed_replies ORDER BY id')
        .all()
        .map((r) => r.state),
  }
}

test('wake answers first, then sends a separate summary and only replays stored text on consent', async (t) => {
  const h = fixture(t)
  await h.send('原问题', 'bad')
  assert.match(h.notices[0].body, /微信.*任意一条消息.*唤醒/)
  assert.doesNotMatch(h.notices[0].body, /原问题/)
  assert.deepEqual(h.states(), ['pending'])
  h.start()
  await h.send('几点了', 'fresh')
  assert.deepEqual(h.events.slice(1, 3), ['wx:回答2 几点了', 'summary'])
  assert.deepEqual(
    h.messages.map((m) => m.context),
    ['bad', 'fresh', 'fresh'],
  )
  const job = h.db.list()[0].codex
  assert.equal(job.delivery, 'accepted')
  assert.equal(job.answer, '回答2 几点了')
  assert.equal(job.offer.delivery, 'accepted')
  assert.match(job.offer.body, /概要1.*原文/s)
  assert.doesNotMatch(job.offer.body, /原问题/)
  h.start()
  await h.send('', 'voice', { item_list: [{ type: 3, voice_item: { text: '好呀。' } }] })
  assert.deepEqual(h.calls, ['原问题', '几点了'])
  assert.equal(h.messages.at(-1).context, 'voice')
  assert.match(h.messages.at(-1).text, /回答1 原问题/)
  assert.deepEqual(h.states(), ['shown'])
  await h.send('下一题')
  assert.equal(h.messages.length, 5)
})

test('multiple missed replies form one numbered offer and a semantic choice selects only the requested answer', async (t) => {
  const h = fixture(t, {
    route: ({ reply }) => ({ action: 'show', indices: reply.includes('后面') ? [2] : [] }),
  })
  await h.send('A', 'bad')
  await h.send('B', null)
  await h.send('你好')
  assert.match(h.messages.at(-1).text, /2 条.*1\. 概要1.*2\. 概要2/s)
  await h.send('后面那份我想再读一下')
  assert.match(h.messages.at(-1).text, /回答2 B/)
  assert.doesNotMatch(h.messages.at(-1).text, /回答1 A/)
  assert.deepEqual(h.states(), ['dismissed', 'shown'])
})

test('declines, topic changes and quotes never repeat the question or execute the old job', async (t) => {
  for (const text of ['不用了', '给我讲个新故事', '好']) {
    const h = fixture(t)
    await h.send('旧任务', 'bad')
    await h.send('你好')
    await h.send(
      text,
      'new',
      text === '好'
        ? { item_list: [{ type: 1, text_item: { text }, ref_msg: { partial_text: '别的话题' } }] }
        : {},
    )
    assert.deepEqual(h.states(), ['dismissed'])
    assert.equal(h.messages.length, 4)
    assert.equal(h.calls.length, text === '不用了' ? 2 : 3)
    await h.send('继续')
    assert.equal(h.messages.length, 5)
  }
})

test('a failed offer leaves successful wake answer intact, failures on expansion restore the original once', async (t) => {
  let failOffer = true
  const h = fixture(t, { fail: (text) => failOffer && text.includes('原文发给你') })
  await h.send('首条', 'bad')
  await h.send('第一问')
  assert.equal(h.db.list()[0].codex.delivery, 'accepted')
  assert.equal(h.db.list()[0].codex.offer.delivery, 'unknown')
  assert.equal(h.notices.length, 1)
  assert.deepEqual(h.states(), ['pending'])
  failOffer = false
  await h.send('第二问')
  await h.send('好', 'bad')
  assert.deepEqual(h.states(), ['pending'])
  await h.send('我来了')
  await h.send('要')
  assert.deepEqual(h.states(), ['shown'])
  assert.equal(h.calls.length, 4)
})

test('body opt-in, disabled Bark and another pairing never expose old answers', async (t) => {
  for (const mode of ['body', 'off', 'pair']) {
    const h = fixture(t)
    if (mode === 'body') h.settings.bark.includeBody = true
    if (mode === 'off') delete h.settings.bark
    await h.send('首条', 'bad')
    if (mode === 'pair') {
      h.account.token = 'another'
      h.start()
    }
    await h.send('回来')
    assert.equal(h.messages.length, 2)
    if (mode === 'body') assert.match(h.notices[0].body, /首条/)
    if (mode === 'off') assert.equal(h.notices.length, 0)
  }
})

test('enabling Bark later never exposes an earlier failed job', async (t) => {
  const h = fixture(t)
  const original = h.settings.bark
  delete h.settings.bark
  await h.send('启用前的任务', 'bad')
  assert.deepEqual(h.states(), [])
  assert.equal(h.notices.length, 0)
  h.settings.bark = original
  await h.send('启用后的任务', 'bad')
  assert.deepEqual(h.states(), ['pending'])
  assert.equal(h.notices.length, 1)
  await h.send('回来')
  assert.deepEqual(h.states(), ['offered'])
  await h.send('好')
  assert.match(h.messages.at(-1).text, /启用后的任务/)
  assert.doesNotMatch(h.messages.at(-1).text, /启用前的任务/)
})

test('ordinary missed replies survive WANDS sign-in and logout before and after an offer', async (t) => {
  const h = fixture(t, { ownerFor: () => undefined })
  await h.send('普通问题', 'bad')
  h.resetOwner()
  assert.deepEqual(h.states(), ['pending'])
  h.start()
  await h.send('唤醒')
  h.resetOwner()
  assert.deepEqual(h.states(), ['offered'])
  await h.send('好')
  assert.match(h.messages.at(-1).text, /普通问题/)
})

test('switching owner invalidates mixed numbering without losing ordinary replies', async (t) => {
  const source = { pending: () => [] }
  let signedIn = false
  const h = fixture(t, { ownerFor: () => (signedIn ? source : undefined) })
  await h.send('普通问题', 'bad')
  signedIn = true
  await h.send('受保护的问题', 'bad')
  await h.send('唤醒')
  assert.deepEqual(h.states(), ['offered', 'offered'])
  h.resetOwner()
  signedIn = false
  assert.deepEqual(h.states(), ['pending', 'dismissed'])
  await h.send('好')
  assert.match(h.messages.at(-1).text, /1 条回复/)
  await h.send('展开')
  assert.match(h.messages.at(-1).text, /普通问题/)
  assert.doesNotMatch(h.messages.at(-1).text, /受保护/)
})

test('a photo or untranscribed voice wakes locally only when needed, with excerpt fallback', async (t) => {
  for (const item of [
    { type: 2, image_item: {} },
    { type: 3, voice_item: {} },
  ]) {
    const h = fixture(t, { noAI: true })
    await h.send('', 'ignored', { item_list: [item] })
    assert.equal(h.messages.length, 0)
    await h.send('未送达', 'bad')
    await h.send('', 'photo', { item_list: [item] })
    assert.equal(h.calls.length, 1)
    assert.match(h.messages.at(-2).text, /收到/)
    assert.match(h.messages.at(-1).text, /节选.*未送达/)
    assert.equal(h.messages.at(-1).context, 'photo')
  }
})

test('all chunks of a long answer arrive before the offer, and local numbered selection works without AI', async (t) => {
  const h = fixture(t, {
    noAI: true,
    reply: (job) => (job.text === '长回答' ? '长'.repeat(3000) : '原文' + job.id),
  })
  await h.send('第一问', 'bad')
  await h.send('第二问', 'bad')
  await h.send('长回答')
  assert.equal(
    h.messages
      .slice(2, -1)
      .map((m) => m.text)
      .join(''),
    '长'.repeat(3000),
  )
  assert.match(h.messages.at(-1).text, /2 条回复/)
  await h.send('只看第二条')
  assert.match(h.messages.at(-1).text, /原文2/)
  assert.doesNotMatch(h.messages.at(-1).text, /原文1/)
})

test('an unanswered offer from a different pairing is never expanded', async (t) => {
  const h = fixture(t)
  await h.send('旧连接', 'bad')
  await h.send('你好')
  h.account.token = 'new session'
  h.start()
  await h.send('好')
  assert.deepEqual(h.calls, ['旧连接', '你好', '好'])
  assert.doesNotMatch(h.messages.at(-1).text, /旧连接/)
})

test('an arrival while preparing the offer is answered before the prompt, never treated as consent', async (t) => {
  const h = fixture(t)
  await h.send('第一条', 'bad')
  await Promise.all([h.send('你在吗'), h.send('好')])
  assert.deepEqual(h.calls, ['第一条', '你在吗', '好'])
  assert.match(h.messages.at(-1).text, /概要1/)
  assert.equal(h.messages.filter((x) => x.text.includes('概要')).length, 1)
  assert.deepEqual(h.states(), ['offered'])
})

test('an undeliverable decline does not generate a fresh prompt', async (t) => {
  const h = fixture(t)
  await h.send('旧问题', 'bad')
  await h.send('你好')
  await h.send('先不看', 'bad')
  await h.send('新问题')
  assert.deepEqual(h.states(), ['dismissed'])
  assert.equal(h.notices.length, 1)
  assert.match(h.messages.at(-1).text, /新问题/)
})

test('personal notifications require a fresh authorized offer and are expanded only on request', async (t) => {
  let granted = false,
    pending = [{ key: 'one', answer: '单独的通知正文' }]
  const source = {
    pending: () => pending,
    dismiss: (rows) => {
      assert.equal(rows[0].key, 'one')
      pending = []
    },
  }
  const h = fixture(t, { ownerFor: () => (granted ? source : undefined) })
  await h.send('未授权对话')
  assert.equal(h.messages.length, 1)
  granted = true
  await h.send('你好')
  assert.deepEqual(h.events.slice(-3, -1), ['wx:回答2 你好', 'summary'])
  assert.match(h.messages.at(-1).text, /1 条通知.*概要1/s)
  assert.doesNotMatch(h.messages.at(-1).text, /单独的通知正文/)
  assert.equal(pending.length, 1)
  await h.send('展开')
  assert.match(h.messages.at(-1).text, /单独的通知正文/)
  assert.equal(pending.length, 0)
  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.states(), [])
})

test('an old offer cannot reveal a different WANDS account after logout', async (t) => {
  let source = {
    pending: () => [{ key: 'one', answer: '原账号内容' }],
    dismiss: () => assert.fail(),
  }
  const h = fixture(t, { ownerFor: () => source })
  await h.send('你好')
  source = { pending: () => [], dismiss: () => assert.fail() }
  await h.send('展开')
  assert.doesNotMatch(JSON.stringify(h.messages), /原账号内容/)
})

test('a restart requires a newly authorized wake before a past answer can be shown', async (t) => {
  let authorized = true
  const source = { pending: () => [] }
  const h = fixture(t, { ownerFor: () => (authorized ? source : undefined) })
  await h.send('原问题', 'bad')
  await h.send('唤醒')
  assert.deepEqual(h.states(), ['offered'])
  authorized = false
  h.start()
  await h.send('好')
  assert.deepEqual(h.states(), ['pending'])
  assert.doesNotMatch(h.messages.at(-1).text, /原问题/)
  authorized = true
  await h.send('已授权')
  assert.deepEqual(h.states(), ['offered'])
  await h.send('展开')
  assert.match(h.messages.at(-1).text, /原问题/)
})
