import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Inbox } from '../lib/store.mjs'
import { dispatcher } from '../lib/codex.mjs'
import { managedChat } from '../lib/sessions.mjs'

function harness(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'yunguo-sessions-'))
  const db = new Inbox('fake', dir),
    calls = [],
    tasks = []
  let seq = 0,
    clock = Date.now()
  t.after(() => {
    db.sql.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function connect(userID = 'alice') {
    const send = managedChat(db, userID, {
      now: () => clock,
      policy: overrides.policy,
      ask: async (prompt, input, ...rest) => {
        tasks.push(input)
        if (!overrides.ask) throw Error('offline')
        return overrides.ask(input, ...rest)
      },
      reply: async (job, signal, started) => {
        calls.push(job)
        started(job.threadId || 'thread' + job.id, 'turn' + job.id)
        if (overrides.reply) return overrides.reply(job)
        return 'reply' + job.id
      },
    })
    const ctrl = new AbortController()
    const run = dispatcher(db, userID, ctrl.signal, () => {}, send)
    return async (text, quote) => {
      db.commit(
        {
          msgs: [
            {
              message_type: 1,
              from_user_id: userID,
              message_id: String(++seq),
              context_token: 'sensitive',
              item_list: [
                { type: 1, text_item: { text }, ref_msg: quote ? { title: quote } : undefined },
              ],
            },
          ],
        },
        { userID, botID: 'fake', token: 'secret' },
      )
      await run()
      assert.equal(db.list().find((m) => m.id === seq).codex.status, 'done')
      return calls.at(-1)
    }
  }
  return { db, connect, calls, tasks, advance: (ms) => (clock += ms) }
}

test('the first 100 user messages stay together across restart and idle, then routing resumes', async (t) => {
  const h = harness(t, { ask: () => ({ pick: 0, confidence: 99 }) })
  const send = h.connect()
  await send('上周的会议')
  for (let i = 2; i <= 97; i++) assert.equal((await send('继续')).threadId, 'thread1')
  h.advance(7 * 3600000)
  const resume = h.connect()
  for (const text of ['你好', '换个话题，去游泳', '今天的天气怎么样']) {
    assert.equal((await resume(text)).threadId, 'thread1')
  }
  assert.equal(h.tasks.length, 0)
  assert.equal((await resume('请写一篇关于深海的文章')).threadId, undefined)
  assert.equal(h.tasks.length, 1)
  assert.equal((await resume('回到会议', 'reply100')).threadId, 'thread101')
  assert.equal((await resume('从头开始，讲一个故事')).threadId, undefined)
  assert.equal(h.tasks.length, 1)
})

test('a short conversation survives the history cutoff', async (t) => {
  const h = harness(t)
  const send = h.connect()
  await send('这周开会')
  h.advance(31 * 24 * 3600000)
  assert.equal((await send('早上好')).threadId, 'thread1')
  assert.equal(h.tasks.length, 0)
})

test('100 completed messages allow routing without forcing a switch', async (t) => {
  const h = harness(t)
  const send = h.connect()
  await send('这周开会')
  for (let i = 2; i <= 100; i++) await send('继续')
  assert.equal((await send('继续')).threadId, 'thread1')
  assert.equal(h.tasks.length, 0)
  for (let i = 102; i <= 160; i++) assert.equal((await send('继续')).threadId, 'thread1')
  const compacted = await send('继续')
  assert.equal(compacted.threadId, undefined)
  assert.equal(compacted.topic, 1)
  assert.equal(h.tasks[0].history.length, 160)
})

test('long replies and token pressure wait for 100 turns, then compaction resets the count', async (t) => {
  const h = harness(t, {
    reply(job) {
      job.usage = { used: 70, window: 100 }
      return 'x'.repeat(4096)
    },
    ask: () => ({ summary: '保存会议记录' }),
  })
  const send = h.connect()
  await send('会议记录')
  for (let i = 2; i <= 100; i++) assert.equal((await send('继续')).threadId, 'thread1')
  assert.equal(h.tasks.length, 0)
  const next = await send('继续')
  assert.equal(next.threadId, undefined)
  assert.equal(next.topic, 1)
  assert.equal(JSON.parse(next.context).summary, '保存会议记录')
  assert.equal((await send('换个话题，海边散步')).threadId, 'thread101')
  assert.equal(h.tasks.length, 1)
})

test('natural followups bypass agent, topic switch and explicit return survive a restart', async (t) => {
  const h = harness(t, { policy: { minTurns: 1 }, ask: () => ({ pick: 2, confidence: 99 }) })
  const send = h.connect()
  await send('中文摘要怎么写')
  assert.equal((await send('再短一点')).threadId, 'thread1')
  assert.equal((await send('换个话题，周末去海边')).threadId, undefined)
  assert.equal(h.tasks.length, 0)
  const resume = h.connect()
  assert.equal((await resume('回到之前的中文摘要')).threadId, 'thread1')
  assert.equal(h.tasks.length, 1)
  assert.equal((await resume('这个呢', 'reply3')).threadId, 'thread3')
  assert.equal(h.tasks.length, 1)
  assert.ok(!JSON.stringify(h.tasks).includes('sensitive'))
  assert.ok(!JSON.stringify(h.db.list()).includes('confidence'))
})
test('a new owner or explicit clean start cannot select older context', async (t) => {
  const h = harness(t, { policy: { minTurns: 1 }, ask: () => ({ pick: 1, confidence: 95 }) })
  const alice = h.connect()
  await alice('old private data')
  const bob = h.connect('bob')
  assert.equal((await bob('继续')).threadId, undefined)
  assert.equal((await alice('从头开始，讲讲一加一')).threadId, undefined)
  assert.equal((await alice('解释一下加法')).threadId, 'thread3')
  assert.equal((await bob('好的')).threadId, 'thread2')
  assert.equal(h.tasks.length, 1)
  assert.ok(!JSON.stringify(h.tasks).includes('old private data'))
})
test('after a long idle interval return by relevance, ignore invalid or foreign model selections', async (t) => {
  const h = harness(t, { policy: { minTurns: 1 }, ask: () => ({ pick: 'evil-id', confidence: 100 }) })
  const send = h.connect()
  await send('小熊的生日是周日')
  h.advance(10 * 3600000)
  assert.equal((await send('小熊的生日是周日吗')).threadId, 'thread1')
  assert.equal((await send('数据科学有什么用')).threadId, undefined)
  h.advance(31 * 24 * 3600000)
  assert.equal((await send('继续')).threadId, undefined)
})
test('compaction is scoped to a single topic and retains the last corrections', async (t) => {
  const h = harness(t, {
    policy: { minTurns: 1, turns: 2 },
    ask: (x) => (x.history ? { summary: '9 人' } : { pick: 2, confidence: 100 }),
  })
  const send = h.connect()
  await send('7 人')
  await send('改成 9 人')
  await send('换个话题，咖啡')
  const next = await send('上面说的是几个人')
  assert.equal(next.threadId, undefined)
  assert.equal(JSON.parse(next.context).summary, '9 人')
  assert.ok(next.context.includes('改成 9 人') && !next.context.includes('咖啡'))
  assert.ok(!JSON.stringify(h.tasks.at(-1)).includes('咖啡'))
  assert.equal((await send('继续')).threadId, 'thread4')
})
test('context pressure uses last token usage and works even when the summary agent fails', async (t) => {
  const h = harness(t, {
    policy: { minTurns: 1 },
    reply: (job) => {
      job.usage = { used: 70, window: 100 }
      return 'test'
    },
  })
  const send = h.connect()
  await send('记住测试数字 987')
  const next = await send('继续')
  assert.equal(next.threadId, undefined)
  assert.ok(next.context.includes('987'))
  assert.equal(h.tasks.length, 1)
})

test('local fallback during manager downtime avoids repeated calls and recovers automatically', async (t) => {
  const h = harness(t, { policy: { minTurns: 1 } })
  const send = h.connect()
  await send('请教一个数学问题')
  await send('苹果应该怎样种植')
  await send('如何选择背包')
  assert.equal(h.tasks.length, 1)
  h.advance(121000)
  await send('量子计算入门需要什么')
  assert.equal(h.tasks.length, 2)
})

test('an unavailable conversation recovers from a bounded handoff, then reuses the new thread', async (t) => {
  const h = harness(t, {
    reply: (job) => {
      if (job.id === 2) {
        assert.ok(job.recovery.includes('水果清单'))
        job.recovered = true
      }
      return 'test'
    },
  })
  const send = h.connect()
  await send('水果清单')
  await send('继续')
  assert.equal(h.db.sql.prepare('select mode from session_turns where id=2').get().mode, 'recover')
  assert.equal(h.db.sql.prepare('select segment from session_turns where id=2').get().segment, 2)
})

test('approval revisions preserve conditions, redirects drop asides and respect the threshold', async (t) => {
  for (const [state, minTurns] of [['revised', 100], ['redirected', 100], ['redirected', 1]]) {
    const h = harness(t, {
      policy: { minTurns },
      ask: () => {
        throw Error('do not reroute')
      },
    })
    const send = h.connect()
    const first = await send('归档两份材料')
    const sql = h.db.sql
    const id = sql
      .prepare(
        "INSERT INTO native_requests(job,state,method,created,response) VALUES(1,?,'command',0,2)",
      )
      .run(state).lastInsertRowid
    for (const [kind, body] of [
      ['lookup', '第一份预算，第二份报价。'],
      ['details', 'raw_secret'],
      ['constraint', '仅保留新条件'],
    ]) {
      sql
        .prepare(
          "INSERT INTO approval_messages(request,source,kind,body,delivery,created) VALUES(?,1,?,?,'accepted',0)",
        )
        .run(id, kind, body)
    }
    const second = await send(state === 'revised' ? '只处理第二份' : '帮我写份演讲稿')
    assert.equal(h.tasks.length, 0)
    if (state === 'revised') {
      assert.equal(second.threadId, 'thread' + first.id)
      assert.equal(second.text, '只处理第二份')
      for (const ctx of [second.context, second.recovery]) {
        assert.match(ctx, /第二份报价/)
        assert.doesNotMatch(ctx, /raw_secret/)
        assert.equal(JSON.parse(ctx).conditions.length, 1)
      }
    } else if (minTurns === 100) {
      assert.equal(second.threadId, 'thread1')
      assert.equal(second.context, undefined)
      assert.doesNotMatch(JSON.stringify(second.recent), /第二份报价|raw_secret|仅保留新条件/)
    } else {
      assert.equal(second.threadId, undefined)
      assert.equal(second.context, undefined)
      assert.equal(second.recent, undefined)
    }
  }
})
