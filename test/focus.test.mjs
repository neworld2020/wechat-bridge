import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Inbox } from '../lib/store.mjs'
import { dispatcher } from '../lib/codex.mjs'
import { deliveryWorker } from '../lib/weixin.mjs'
import { nativeApprovals } from '../lib/approvals.mjs'
import { catchupWorker } from '../lib/catchup.mjs'
import { createFocus } from '../lib/focus.mjs'
import { conversation } from '../lib/collaboration-dialogue.mjs'

const noop = () => {}
const next = () => new Promise((resolve) => setImmediate(resolve))
function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'yunguo-focus-'))
  const db = new Inbox('bot', dir)
  const account = { botID: 'bot', userID: 'owner', token: 'mock' }
  db.barkFor = () => options.bark
  const messages = [],
    owners = [],
    actions = [],
    plans = []
  let seq = 0,
    tick = Date.now() - 60000,
    ctrl,
    run,
    gate
  const state = { pending: ['阿林 v1'], presented: 0 }
  const collaboration = {
    labels: () => state.pending,
    hasPending: () => state.pending.length > 0,
    offer: async () => {
      if (state.presented) return null
      await options.offer?.()
      return {
        text: '来自阿林的协作请求',
        delivered: () => {
          state.presented++
        },
      }
    },
    handle: async (job, sig) => {
      await options.handle?.(job, sig)
      actions.push({ text: job.text, fresh: job.fresh, prompted: job.prompted })
      if (options.detail) return options.detail(job)
      if (job.text.startsWith('日常')) return null
      return '已回应协作问题'
    },
  }
  function start() {
    ctrl?.abort()
    ctrl = new AbortController()
    const sig = ctrl.signal
    const focus = createFocus(db, account, sig, options.collaboration || collaboration, {
      now: () => tick,
      ask: async (_prompt, input) => {
        if (options.target) return options.target(input.reply, input)
        return {
          target: input.reply.includes('阿林')
            ? 'collaboration'
            : input.reply.includes('历史')
              ? 'history'
              : 'native',
        }
      },
    })
    gate = nativeApprovals(db, account, sig, noop, {
      focus,
      now: () => tick,
      send: async (_account, r) => {
        messages.push(r.answer)
      },
      ask: async (_prompt, input, schema) => {
        if (schema.route) {
          plans.push(input)
          return { route: 'decision', focus: 'operation', references: [], summary: '' }
        }
        return { intent: 'allow_once', evidence: input.reply }
      },
    })
    const wake = catchupWorker(
      db,
      account,
      sig,
      noop,
      noop,
      async (_prompt, input) =>
        input.answers
          ? { summaries: input.answers.map(() => '早前回复的摘要') }
          : { action: options.historyAction || 'show', indices: [1] },
      focus,
    )
    const deliver = deliveryWorker(
      db,
      account,
      sig,
      noop,
      async (_url, _method, { payload: { msg } }) => {
        const text = msg.item_list[0].text_item.text
        messages.push(text)
        await options.send?.(text)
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
        owners.push(job.text)
        return '个人回复 ' + job.text
      }),
      deliver,
    )
  }
  start()
  function push(text, extras = {}) {
    tick += 1000
    db.commit(
      {
        msgs: [
          {
            from_user_id: 'owner',
            message_type: 1,
            message_id: String(++seq),
            create_time_ms: tick,
            context_token: 'context' + seq,
            item_list: [{ type: 1, text_item: { text } }],
            ...extras,
          },
        ],
      },
      account,
    )
    gate.poll()
  }
  async function begin() {
    push('帮我执行命令')
    const { id } = db.queue(account.userID).take()
    const result = gate.request(
      id,
      {
        id: 7,
        method: 'item/commandExecution/requestApproval',
        params: { command: 'pwd', availableDecisions: ['accept', 'cancel'] },
      },
      null,
      ctrl.signal,
    )
    await next()
    return { result, id }
  }
  t.after(() => {
    ctrl.abort()
    db.sql.close()
    rmSync(dir, { force: true, recursive: true })
  })
  return {
    db,
    account,
    state,
    messages,
    owners,
    actions,
    plans,
    start,
    begin,
    push,
    advance: (ms) => (tick += ms),
    run: () => run(),
    send: async (...args) => {
      push(...args)
      await run()
    },
    prompt: () => db.sql.prepare('SELECT * FROM collaboration_prompts').get(),
    history: () => db.sql.prepare('SELECT state FROM missed_replies').get()?.state,
    native: () =>
      db.sql.prepare('SELECT state,expires FROM approval_events ORDER BY id DESC').get(),
  }
}

test('only a successfully delivered offer targets an immediate single request, without Bark', async (t) => {
  const h = fixture(t)
  await h.send('日常问题')
  assert.deepEqual(h.messages, ['个人回复 日常问题', '来自阿林的协作请求'])
  assert.equal(h.state.presented, 1)
  assert.equal(h.prompt().delivery, 'accepted')
  h.start()
  await h.send('好。', { item_list: [{ type: 3, voice_item: { text: '好。' } }] })
  assert.deepEqual(h.actions.at(-1), { text: '好。', fresh: true, prompted: true })
  assert.deepEqual(h.owners, ['日常问题'])
  assert.deepEqual(h.messages.slice(2), ['已回应协作问题'])
  await h.send('好')
  assert.equal(h.actions.at(-1).prompted, false)
})

test('a failed primary answer cannot trigger an offer, a lost offer cannot count as presented', async (t) => {
  const h = fixture(t, {
    send: async (text) => {
      if (text.startsWith('来自')) throw Error('timeout')
    },
  })
  await h.send('日常问题', { context_token: 'bad' })
  assert.equal(h.prompt(), undefined)
  await h.send('日常再问')
  assert.equal(h.state.presented, 0)
  assert.equal(h.prompt().delivery, 'unknown')
  h.start()
  await h.send('同意')
  assert.equal(h.actions.at(-1).prompted, false)
  assert.equal(h.messages.length, 4)
})

test('a changed request, stale timestamp, ambiguous batch, quote or message during offer cannot target it', async (t) => {
  for (const scenario of ['version', 'stale', 'extra', 'quote', 'racing', 'pairing']) {
    const h = fixture(t, {
      send: async (text) => {
        if (scenario === 'racing' && text.startsWith('来自')) h.push('同意')
      },
    })
    await h.send('日常问题')
    if (scenario === 'pairing') {
      h.account.token = 'another-token'
      h.start()
    }
    if (scenario === 'version') h.state.pending = ['阿林 v2']
    if (scenario === 'extra') h.state.pending.push('阿文 v1')
    if (scenario !== 'racing')
      await h.send(
        '同意',
        scenario === 'quote'
          ? { item_list: [{ type: 1, text_item: { text: '同意' }, ref_msg: { title: '旧消息' } }] }
          : scenario === 'stale'
            ? { create_time_ms: h.prompt().ready }
            : {},
      )
    assert.equal(h.actions.at(-1).prompted, false, scenario)
    if (scenario === 'quote') assert.equal(h.actions.at(-1).fresh, false)
  }
})

test('an unchanged collaboration prompt and its interpretation have no approval deadline', async (t) => {
  const h = fixture(t, {
    handle: async (job) => {
      if (job.text === '同意') h.advance(86400000)
    },
  })
  await h.send('日常问题')
  h.advance(86400000)
  await h.send('同意')
  assert.deepEqual(h.actions.at(-1), { text: '同意', fresh: true, prompted: true })
})

test('a newer message during semantic interpretation invalidates both getters before any action', async (t) => {
  let initial
  const h = fixture(t, {
    handle: async (job) => {
      if (job.text === '好') {
        initial = [job.fresh, job.prompted]
        h.push('先等一下')
      }
    },
  })
  await h.send('日常问题')
  await h.send('好')
  assert.deepEqual(initial, [true, true])
  assert.deepEqual(h.actions[1], { text: '好', fresh: false, prompted: false })
})

test('defer new history behind a collaboration offer, then clarify before expanding old history', async (t) => {
  const h = fixture(t, { bark: { includeBody: false } })
  await h.send('日常问题', { context_token: 'bad' })
  await h.send('日常再问')
  assert.equal(h.history(), 'pending')
  assert.equal(h.messages.at(-1), '来自阿林的协作请求')
  await h.send('日常唤醒')
  assert.equal(h.history(), 'offered')
  assert.match(h.messages.at(-1), /早前回复/)
  await h.send('好')
  assert.match(h.messages.at(-1), /历史回复、协作请求/)
  assert.equal(h.history(), 'offered')
  await h.send('历史回复展开')
  assert.equal(h.history(), 'shown')
  assert.match(h.messages.at(-1), /个人回复 日常问题/)
  assert.equal(h.actions.length, 3)
})

test('an ambiguous response and collaboration asides never vote or close a pending native approval', async (t) => {
  const h = fixture(t)
  const { result } = await h.begin()
  const initial = h.native()
  assert.equal(initial.state, 'pending')
  h.push('好。')
  await next()
  assert.deepEqual(h.native(), initial)
  assert.match(h.messages.at(-1), /本机操作、协作请求/)
  assert.equal(h.actions.length, 0)
  h.push('阿林的请求我同意')
  await next()
  assert.deepEqual(h.native(), initial)
  assert.deepEqual(h.actions, [{ text: '阿林的请求我同意', fresh: true, prompted: false }])
  assert.equal(h.plans.length, 0)
  assert.match(h.messages.at(-1), /已回应协作问题/)
  h.push('同意这次本机运行')
  assert.deepEqual(await result, { decision: 'accept' })
  assert.equal(h.plans.length, 1)
  assert.doesNotMatch(JSON.stringify(h.plans), /阿林|已回应协作问题/)
  assert.equal(h.db.list().filter((m) => m.codex.status === 'approval').length, 3)
})

test('a competing target is resolved against the actual delivered proposal', async (t) => {
  let shown
  const h = fixture(t, {
    target: (reply, input) => {
      shown = input.native
      return { target: 'native' }
    },
  })
  const { result } = await h.begin()
  h.push('查看当前工作目录吧')
  assert.deepEqual(await result, { decision: 'accept' })
  assert.equal(shown.action, '执行命令')
  assert.equal(shown.request, h.messages[0])
  assert.match(shown.request, /pwd/)
  assert.ok(!JSON.stringify(shown).includes('mock'))
  assert.deepEqual(h.actions, [])
})

test('failed or invalid routing under contention never falls through into an approval', async (t) => {
  const h = fixture(t, {
    target: async (text) => {
      if (text === '撤回一项') throw Error('timeout')
      return { target: 'bad' }
    },
  })
  await h.begin()
  const initial = h.native()
  for (const text of ['撤回一项', '同意运行', '不同意']) {
    h.push(text)
    await next()
    assert.deepEqual(h.native(), initial)
    assert.match(h.messages.at(-1), /本机操作、协作请求/)
  }
  assert.equal(h.actions.length, 0)
  assert.equal(h.plans.length, 0)
})

test('a consumed native response before sending an offer does not mask its real checkpoint', async (t) => {
  const h = fixture(t)
  const { id, result } = await h.begin()
  h.push('同意运行本机命令')
  assert.deepEqual(await result, { decision: 'accept' })
  h.db.sql.prepare("UPDATE codex_jobs SET status='done',answer='执行完成' WHERE id=?").run(id)
  await h.run()
  assert.equal(h.prompt().after_id, 2)
  assert.equal(h.prompt().job, 1)
  await h.send('好')
  assert.equal(h.actions.at(-1).prompted, true)
})

test('a retracted offer is not delivered and a target disagreement cannot become an agent instruction', async (t) => {
  const h = fixture(t, {
    bark: { includeBody: false },
    historyAction: 'other',
    offer: async () => {
      h.state.pending = []
    },
  })
  await h.send('日常问题', { context_token: 'bad' })
  await h.send('日常唤醒')
  assert.equal(h.state.presented, 0)
  assert.equal(h.prompt(), undefined)
  await h.send('日常唤醒2')
  assert.equal(h.history(), 'offered')
  h.state.pending = ['阿林 v2']
  await h.send('历史里是哪个文件？')
  assert.match(h.messages.at(-1), /历史回复、协作请求/)
  assert.equal(h.history(), 'offered')
  assert.equal(h.owners.length, 3)
})

test('native approval, offered history and a third-party request cannot share one consent', async (t) => {
  const h = fixture(t, { bark: { includeBody: false } })
  h.state.pending = []
  await h.send('日常问题', { context_token: 'bad' })
  await h.send('日常唤醒')
  assert.equal(h.history(), 'offered')
  h.state.pending = ['阿林 v1']
  await h.begin()
  const initial = h.native()
  h.push('可以')
  await next()
  assert.match(h.messages.at(-1), /本机操作、历史回复、协作请求/)
  assert.equal(h.history(), 'offered')
  assert.deepEqual(h.native(), initial)
  assert.equal(h.actions.length, 0)
  h.push('先看阿林那件事')
  await next()
  assert.equal(h.actions.length, 1)
  assert.equal(h.history(), 'offered')
  assert.deepEqual(h.native(), initial)
})

test('only an accepted, single-item private detail may explicitly renew focus', async (t) => {
  for (const scenario of ['ok', 'failure', 'time', 'multiple']) {
    let received = 0
    const h = fixture(t, {
      detail: (job) =>
        job.text === '他要什么'
          ? {
              text: '阿林想获取这条查询结果，要发给他一次吗？',
              refocus: true,
              delivered: () => {
                received++
              },
            }
          : '收到',
    })
    if (scenario === 'multiple') h.state.pending.push('阿文 v1')
    await h.send('他要什么', { context_token: scenario === 'failure' ? 'bad' : 'valid' })
    assert.equal(received, ['ok', 'time'].includes(scenario) ? 1 : 0)
    const extras = scenario === 'time' ? { create_time_ms: h.prompt().ready - 300000 } : {}
    await h.send('那就给他这一次', extras)
    assert.equal(h.actions.at(-1).prompted, scenario === 'ok')
    if (scenario === 'time') assert.equal(h.actions.at(-1).fresh, false)
    assert.equal(h.messages.length, 2)
  }
})

test('owner can privately inspect a real collaboration prompt then approve only the same version', async (t) => {
  const item = {
    id: 'request-12345',
    version: 3,
    state: 'new',
    kind: 'decision',
    name: '阿林',
    title: '测试查询',
    r: { skill: 'test.echo', args: { value: 'sample' }, text: '请返回这段内容', history: [] },
  }
  const mutations = []
  const collaboration = conversation({
    pending: () => (item.state === 'done' ? [] : [item]),
    known: () => true,
    mark: () => {
      item.state = 'presented'
    },
    ask: async (_prompt, { message }) => ({
      action: message === '日常问题' ? 'other' : message === '阿林要看什么' ? 'detail' : 'allow',
      index: 1,
      quote: '',
    }),
    call: async (cmd, check) => {
      if (!check()) throw Error('stale')
      mutations.push({ id: cmd.id, version: cmd.version, action: cmd.action })
      item.state = 'done'
      return { status: 'completed' }
    },
  })
  const h = fixture(t, { collaboration })
  await h.send('日常问题')
  assert.equal(item.state, 'presented')
  assert.equal(h.messages.length, 2)
  await h.send('阿林要看什么')
  assert.match(h.messages.at(-1), /请返回这段内容/)
  assert.deepEqual(mutations, [])
  await h.send('那就给他这一次')
  assert.deepEqual(mutations, [{ id: item.id, version: 3, action: 'allow' }])
  assert.deepEqual(h.owners, ['日常问题'])
})

test('native approval and semantic target must agree, a private answer cannot ask a second question', async (t) => {
  let competing = false
  const h = fixture(t, {
    target: async (text) => ({ target: text.includes('阿林') ? 'collaboration' : 'chat' }),
    handle: async (job) => {
      competing = !job.canRefocus
    },
  })
  await h.begin()
  const initial = h.native()
  h.push('换一种方式吧')
  await next()
  assert.equal(h.plans.length, 1)
  assert.deepEqual(h.native(), initial)
  h.push('阿林是为了什么')
  await next()
  assert.equal(competing, true)
  assert.deepEqual(h.native(), initial)
})
