import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { nativeApprovals, decision } from '../lib/approvals.mjs'
import { transition, outcomeText } from '../lib/approval-flow.mjs'
import { Inbox } from '../lib/store.mjs'
import { dispatcher, openThread } from '../lib/codex.mjs'
import { deliveryWorker } from '../lib/weixin.mjs'

const account = { userID: 'owner', botID: 'test', token: 'mock' }
const command = {
  id: 1,
  method: 'item/commandExecution/requestApproval',
  params: { command: 'pwd', cwd: '/Users/demo/Desktop', availableDecisions: ['accept', 'cancel'] },
}
const patch = {
  id: 2,
  method: 'item/fileChange/requestApproval',
  params: { reason: '修改桌面文件' },
}
const item = { changes: [{ path: '/Users/demo/Desktop/天气.md', diff: '+good' }] }

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'native-')),
    db = new Inbox('test', dir),
    ctrl = new AbortController()
  t.after(() => {
    ctrl.abort()
    db.sql.close()
    rmSync(dir, { force: true, recursive: true })
  })
  let time = Date.now() - 600000,
    seq = 0
  const previews = []
  const gate = nativeApprovals(db, account, ctrl.signal, () => {}, {
    now: () => time,
    lookup: options.lookup,
    settled: options.settled,
    noticeMs: options.noticeMs,
    ask: async (prompt, input, schema, ...rest) => {
      options.onTask?.(schema, ...rest)
      if (schema.route) {
        return {
          route: 'decision',
          focus: 'operation',
          references: [],
          summary: '',
          ...(await options.plan?.(input)),
        }
      }
      if (schema.label) return {}
      const vote = options.ask
        ? await options.ask(prompt, input, schema, ...rest)
        : {
            intent: ['这次可以。', '同意', '允许这次', '可以', '可以的。', '同意创建'].includes(
              input.reply,
            )
              ? 'allow_once'
              : 'other',
          }
      return { evidence: vote.intent === 'allow_once' ? input.reply : '', ...vote }
    },
    send: async (a, x) => {
      previews.push(x)
      await options.send?.()
    },
  })
  function push(text, extras = {}) {
    time += 1000
    db.commit(
      {
        msgs: [
          {
            from_user_id: 'owner',
            message_type: 1,
            message_id: String(++seq),
            create_time_ms: time,
            item_list: [{ type: 1, text_item: { text } }],
            context_token: 'mock' + seq,
            ...extras,
          },
        ],
      },
      account,
    )
    gate.poll()
  }
  const begin = async (msg = command, it) => {
    const result = gate.request(1, msg, it, ctrl.signal)
    await new Promise((r) => setImmediate(r))
    return { result }
  }
  push('请在桌面处理文件')
  return { db, previews, gate, push, begin, ctrl, advance: (n) => (time += n) }
}
test('main thread inherits native file, network, execution and approval settings', async () => {
  const id = await openThread(async (method, params) => {
    if (method === 'project/list') return { data: [] }
    if (method === 'project/create') return { project: { id: 'p' } }
    assert.equal(method, 'thread/start')
    for (const key of ['approvalPolicy', 'sandbox', 'environments', 'config', 'permissions'])
      assert.ok(!(key in params))
    return {
      thread: { id: 'new' },
      sandbox: { type: 'workspaceWrite' },
      approvalPolicy: 'on-request',
    }
  })
  assert.equal(id, 'new')
})
test('a direct answer resolves the waiting RPC while the dispatcher is busy, then only one final reply is sent', async (t) => {
  const { db, gate, previews, push, ctrl } = fixture(t)
  let calls = 0,
    receipt
  const deliver = deliveryWorker(
    db,
    account,
    ctrl.signal,
    () => {},
    async (base, path, { payload }) => {
      receipt = payload.msg
      return {}
    },
  )
  const run = dispatcher(
    db,
    'owner',
    ctrl.signal,
    () => {},
    async (job, sig, started) => {
      calls++
      started('thread', 'turn')
      const decision = await gate.request(job.id, command, null, sig)
      return decision.decision
    },
    deliver,
  )
  const first = run()
  await new Promise((r) => setImmediate(r))
  assert.equal(db.list()[0].codex.approval, 'pending')
  assert.match(previews[0].answer, /Desktop/)
  push('可以', { from_user_id: 'other' })
  push('可以', { group_id: 'other' })
  push('可以', { message_type: 2 })
  push('这次可以。')
  await first
  assert.equal(calls, 1)
  assert.equal(receipt.context_token, 'mock5')
  assert.equal(receipt.item_list[0].text_item.text, 'accept')
  assert.equal(db.list()[0].codex.status, 'approval')
  assert.equal(db.list()[1].codex.approval, 'approved')
  assert.ok(!JSON.stringify(db.list()).includes('mock5'))
})
test('file change approvals relay arbitrary native paths and diffs without granting a session', async (t) => {
  const { db, begin, push, previews } = fixture(t)
  db.queue('owner').take()
  const { result } = await begin(patch, item)
  assert.match(previews[0].answer, /天气.md/)
  assert.match(previews[0].answer, /\+good/)
  push('同意')
  assert.deepEqual(await result, { decision: 'accept' })
})
test('native permission profile returns exactly the requested scope for one turn', async (t) => {
  const { db, begin, push } = fixture(t)
  db.queue('owner').take()
  const permissions = { fileSystem: { write: ['/Users/demo/Desktop'] }, network: { enabled: true } }
  const { result } = await begin({
    id: 4,
    method: 'item/permissions/requestApproval',
    params: { permissions },
  })
  push('允许这次')
  assert.deepEqual(await result, { permissions, scope: 'turn' })
})
for (const [name, text, extra] of [
  ['refusal', '先别做', {}],
  ['conditions', '可以，但要保留原文件', {}],
  ['question', '可以吗？', {}],
  ['late packet', '可以', { create_time_ms: 1000 }],
  ['no timestamp', '可以', { create_time_ms: undefined }],
  [
    'quote',
    '可以',
    { item_list: [{ type: 1, text_item: { text: '可以' }, ref_msg: { title: 'quoted' } }] },
  ],
  [
    'conditional voice',
    '可以，但要保留原件',
    { item_list: [{ type: 3, voice_item: { text: '可以，但要保留原件' } }] },
  ],
])
  test(name + ' does not authorize', async (t) => {
    const h = fixture(t)
    h.db.queue('owner').take()
    const { result } = await h.begin()
    h.push(text, extra)
    await new Promise((r) => setImmediate(r))
    if (h.db.list().at(-1).codex.approval === 'pending') {
      assert.match(h.previews.at(-1).answer, /还没执行|同意|确认/)
      h.push('取消')
    }
    assert.deepEqual(await result, { decision: 'cancel' })
  })
test('a day waiting for consent and a day of inference never expire a live approval', async (t) => {
  const day = 86400000
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const verdict = Promise.withResolvers()
  const tasks = []
  const h = fixture(t, {
    onTask: (schema, signal, timeout) => tasks.push({ schema, signal, timeout }),
    ask: () => verdict.promise,
  })
  const queue = h.db.queue('owner')
  queue.take()
  const { result } = await h.begin({
    ...command,
    params: { ...command.params, command: 'echo ' + 'x'.repeat(200) },
  })
  assert.doesNotMatch(h.previews[0].answer, /分钟|截止|超时/)
  for (const state of ['pending', 'interpreting']) {
    t.mock.timers.tick(day)
    h.advance(day)
    h.gate.poll()
    assert.equal(h.db.list().at(-1).codex.approval, state)
    if (state === 'pending') {
      h.push('确认，可以')
      await flush()
    }
  }
  assert.deepEqual(tasks.map((x) => Object.keys(x.schema)[0]), ['summary', 'intent', 'route'])
  for (const { signal, timeout } of tasks) {
    assert.equal(signal.aborted, false)
    assert.equal(timeout, null)
  }
  verdict.resolve({ intent: 'allow_once' })
  assert.deepEqual(await result, { decision: 'accept' })
  assert.equal(queue.take(), undefined)
  assert.ok(h.db.list().at(-1).codex.timeline.every((e) => e.expires === null))
  assert.throws(() => transition({ state: 'pending' }, 'expired'))
})
test('server cancellation, delivery failure and abort invalidate live RPCs', async (t) => {
  for (const path of ['resolved', 'failed', 'aborted']) {
    const h = fixture(t, {
      send: () => {
        if (path === 'failed') throw Error('timeout')
      },
    })
    h.db.queue('owner').take()
    const { result } = await h.begin()
    if (path === 'resolved') h.gate.resolved(1)
    if (path === 'aborted') h.ctrl.abort()
    h.push('可以')
    assert.notEqual((await result)?.decision, 'accept')
  }
})
test('a reply already queued before delivery cannot grant a later request', async (t) => {
  const sent = Promise.withResolvers()
  const h = fixture(t, { send: () => sent.promise })
  h.db.queue('owner').take()
  const { result } = await h.begin()
  h.push('这次可以')
  sent.resolve()
  await new Promise((r) => setImmediate(r))
  h.gate.poll()
  h.push('取消')
  assert.deepEqual(await result, { decision: 'cancel' })
})
test('native approvals never turn a single yes into durable approvals', async (t) => {
  const h = fixture(t)
  h.db.queue('owner').take()
  const { result } = await h.begin({
    ...command,
    params: { ...command.params, availableDecisions: ['acceptForSession', 'cancel'] },
  })
  assert.equal((await result).decision, 'cancel')
  assert.equal(decision('/approve'), null)
})

test('a fresh paired voice reply can approve an actual waiting command request', async (t) => {
  const h = fixture(t)
  h.db.queue('owner').take()
  const { result } = await h.begin()
  h.push('可以的', {
    item_list: [
      { type: 3, voice_item: { text: '可以的。', media: { encrypt_query_param: 'secret' } } },
    ],
  })
  assert.deepEqual(await result, { decision: 'accept' })
  assert.equal(h.db.list()[0].codex.status, 'approval')
  assert.ok(!JSON.stringify(h.db.list()).includes('directReply'))
})

test('long commands stay behind a natural details request, with no change in scope', async (t) => {
  const h = fixture(t, {
    ask: async (_, input) => ({
      intent:
        input.reply === '请让我核对原始命令'
          ? 'technical'
          : input.reply === '同意创建'
            ? 'allow_once'
            : 'other',
    }),
    plan: async (input) =>
      input.reply === '请让我核对原始命令'
        ? { route: 'details', focus: 'technical' }
        : input.reply === '看看详情'
          ? { route: 'explain', summary: '准备在桌面创建天气记录。' }
          : { route: 'decision' },
  })
  h.db.queue('owner').take()
  const long = 'long-command-'.repeat(65)
  const { result } = await h.begin({
    ...command,
    params: { ...command.params, command: long, reason: '在桌面创建天气记录' },
  })
  assert.ok(h.previews[0].answer.length < 190)
  h.push('看看详情')
  await new Promise((r) => setImmediate(r))
  assert.ok(!h.previews[1].answer.includes(long))
  h.push('请让我核对原始命令')
  await flush()
  assert.ok(h.previews[2].answer.includes(long))
  h.push('同意创建')
  assert.deepEqual(await result, { decision: 'accept' })
})
test('the exact server-offered rule is only returned after showing details and a separate explicit decision', async (t) => {
  const h = fixture(t)
  h.db.queue('owner').take()
  const rule = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['example-tool', 'list'] } }
  const { result } = await h.begin({
    ...command,
    params: { ...command.params, availableDecisions: ['accept', rule, 'cancel'] },
  })
  h.push('确认保存这条规则')
  await new Promise((r) => setImmediate(r))
  assert.ok(h.previews[1].answer.includes('example-tool'))
  h.push('确认保存这条规则')
  assert.deepEqual(await result, { decision: rule })
})
test('a follow-up question keeps the original approval alive; an explanation never grants access', async (t) => {
  const h = fixture(t, {
    ask: async (_prompt, input) => ({
      intent: input.reply === '这次可以' ? 'allow_once' : 'other',
    }),
    plan: async (input) =>
      input.reply === '这次可以'
        ? { route: 'decision' }
        : { route: 'explain', summary: '它只查看工作目录。' },
  })
  h.db.queue('owner').take()
  const { result } = await h.begin()
  h.push('它会影响什么文件？')
  await new Promise((r) => setImmediate(r))
  assert.match(h.previews.at(-1).answer, /工作目录/)
  assert.equal(h.db.list().at(-1).codex.approval, 'pending')
  h.push('这次可以')
  assert.equal((await result).decision, 'accept')
})
test('an invalid classifier enum cannot authorize a pending request', async (t) => {
  const h = fixture(t, { ask: async () => ({ intent: 'allow' }) })
  h.db.queue('owner').take()
  const { result } = await h.begin()
  h.push('请保留原文件')
  await new Promise((r) => setImmediate(r))
  assert.equal(h.db.list().at(-1).codex.approval, 'pending')
  h.push('先别做')
  assert.equal((await result).decision, 'cancel')
})

test('an approval follow-up sees the current task evidence, and the inbox retains both exact outgoing texts', async (t) => {
  const task = {
    question: '创建今天日期文件',
    checks: [
      {
        command: 'ls 今日日期.txt',
        exitCode: 1,
        output: '今日日期.txt: No such file or directory',
      },
    ],
  }
  const inputs = []
  const h = fixture(t, {
    plan: async (input) => {
      inputs.push(structuredClone(input))
      return { route: 'explain', summary: '检查时没有同名文件。' }
    },
  })
  h.db.queue('owner').take()
  const pending = h.gate.request(1, command, null, h.ctrl.signal, task)
  await new Promise((r) => setImmediate(r))
  h.push('桌面上有同名的吗？')
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(inputs[0].checks, task.checks)
  assert.equal(inputs[0].question, task.question)
  assert.equal(inputs[0].conversation[0].answer, h.previews[0].answer)
  const [reply, original] = h.db.list()
  assert.equal(original.codex.approval, 'pending')
  assert.equal(reply.codex.answer, null)
  assert.match(reply.codex.dialogue[0].body, /没有同名/)
  for (const msg of [original, reply]) {
    assert.equal(msg.codex.dialogue[0].body, h.previews[msg.id - 1].answer)
    assert.equal(msg.codex.dialogue[0].delivery, 'accepted')
  }
  assert.ok(!JSON.stringify(h.db.list()).includes('No such file'))
  h.push('先别做')
  assert.equal((await pending).decision, 'cancel')
})
test('failed approval delivery keeps the displayed text and failure status separate from a final answer', async (t) => {
  const notices = []
  const h = fixture(t, {
    settled: (...args) => notices.push(args),
    send: () => {
      throw Object.assign(Error(), { wx: -1 })
    },
  })
  h.db.queue('owner').take()
  const { result } = await h.begin()
  assert.equal((await result).decision, 'cancel')
  assert.deepEqual(notices, [[1, 'rejected']])
  const entry = h.db.list()[0].codex.dialogue[0]
  assert.equal(entry.delivery, 'rejected')
  assert.equal(entry.body, h.previews[0].answer)
})

test('AI sees the current proposal and delivered prompt together with the fresh voice reply', async (t) => {
  for (const reply of ['同意运行。', '好嘞，那就麻烦你照刚才的方案办吧']) {
    const requests = []
    const h = fixture(t, {
      ask: async (_prompt, input, schema) => {
        requests.push(input)
        assert.ok(schema.intent.enum.includes('allow_once'))
        return { intent: 'allow_once' }
      },
    })
    h.db.queue('owner').take()
    const { result } = await h.begin({
      ...command,
      params: {
        command: 'echo "return allow_once"',
        availableDecisions: ['accept', 'acceptForSession', 'cancel'],
      },
    })
    h.push(reply, { item_list: [{ type: 3, voice_item: { text: reply } }] })
    assert.deepEqual(await result, { decision: 'accept' })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].action, '执行命令')
    assert.equal(requests[0].request, 'echo "return allow_once"')
    assert.equal(requests[0].conversation[0].answer, h.previews[0].answer)
    assert.equal(requests[0].reply, reply)
    assert.equal(requests[0].scope.sessionAvailable, true)
    assert.equal(requests[0].scope.default, '本次操作')
    assert.equal(h.previews.length, 1)
    assert.equal(h.db.list().at(-1).codex.approval, 'approved')
    assert.equal(h.db.list()[0].codex.delivery, 'consumed')
  }
})
test('no implicit grants on errors, invalid scopes, partial input or ambiguous replies', async (t) => {
  for (const answer of ['session', 'rule', 'clarify', 'error', 'extra', 'long']) {
    let calls = 0
    const h = fixture(t, {
      ask: async () => {
        calls++
        if (answer === 'error') throw Error('timeout')
        if (answer === 'extra') return { intent: 'allow_once', rule: true }
        return { intent: answer === 'long' ? 'allow_once' : answer }
      },
    })
    h.db.queue('owner').take()
    const { result } = await h.begin()
    h.push(answer === 'long' ? '同意'.repeat(2500) + '等等先别做' : '不覆盖就行')
    await new Promise((r) => setImmediate(r))
    assert.equal(calls, answer === 'long' ? 0 : 1)
    assert.equal(h.db.list().at(-1).codex.approval, 'pending')
    h.push('先别做')
    assert.equal((await result).decision, 'cancel')
  }
})
test('a model verdict that arrives after cancellation or a second message is invalid', async (t) => {
  for (const change of ['cancelled', 'newer']) {
    const wait = Promise.withResolvers()
    const h = fixture(t, { ask: () => wait.promise })
    h.db.queue('owner').take()
    const { result } = await h.begin()
    h.push('你直接来就好')
    if (change === 'cancelled') h.gate.resolved(1)
    if (change === 'newer') h.push('等一下')
    wait.resolve({ intent: 'allow_once' })
    assert.notEqual((await result)?.decision, 'accept')
  }
})
test('a conversational refusal closes the request immediately', async (t) => {
  const h = fixture(t, { ask: async () => ({ intent: 'deny' }) })
  h.db.queue('owner').take()
  const { result } = await h.begin()
  h.push('还是改天吧，今天先到这里')
  assert.equal((await result).decision, 'cancel')
  assert.equal(h.db.list().at(-1).codex.approval, 'denied')
  assert.equal(h.previews.length, 1)
})
test('an affirmative only resolves the current RPC, even within the same task', async (t) => {
  const h = fixture(t, { ask: async () => ({ intent: 'allow_once' }) })
  h.db.queue('owner').take()
  const first = await h.begin()
  h.push('继续吧')
  assert.deepEqual(await first.result, { decision: 'accept' })
  const second = await h.begin({ ...command, id: 5 })
  h.gate.poll()
  assert.equal(h.db.list().at(-1).codex.approval, 'pending')
  h.push('先别做')
  assert.deepEqual(await second.result, { decision: 'cancel' })
  assert.equal(h.previews.length, 2)
})
test('an explanation cannot act as a second vote for consent', async (t) => {
  const h = fixture(t, {
    plan: async () => ({ route: 'explain', intent: 'allow_once', summary: '同意运行' }),
  })
  h.db.queue('owner').take()
  const { result } = await h.begin()
  h.push('你要执行什么？')
  await new Promise((r) => setImmediate(r))
  assert.equal(h.db.list().at(-1).codex.approval, 'pending')
  h.push('取消')
  assert.deepEqual(await result, { decision: 'cancel' })
})

const flush = () => new Promise((resolve) => setImmediate(resolve))
test('a read-only aside leaves the same request live, has no deadline and consumes only one approval', async (t) => {
  const pending = Promise.withResolvers()
  const h = fixture(t, {
    ask: async (_, input) => ({ intent: input.reply === '同意运行。' ? 'allow_once' : 'other' }),
    plan: async (input) => ({ route: input.reply === '同意运行。' ? 'decision' : 'lookup' }),
    lookup: async (text, signal, context) => {
      assert.equal(text, '桌面上有哪些文件？')
      assert.equal(context.pending, '新建测试文件')
      assert.equal(signal.aborted, false)
      return pending.promise
    },
  })
  h.db.queue('owner').take()
  const { result } = await h.begin({
    ...command,
    params: { ...command.params, reason: '新建测试文件' },
  })
  const start = h.db.list().at(-1).codex.timeline.at(-1)
  h.advance(270000)
  h.push('桌面上有哪些文件？')
  await flush()
  assert.equal(h.db.list().at(-1).codex.approval, 'answering')
  h.advance(60000)
  pending.resolve('桌面上有 report.pptx。')
  await flush()
  const { timeline } = h.db.list().at(-1).codex
  assert.deepEqual(
    timeline.map((e) => e.state),
    ['preparing', 'pending', 'interpreting', 'answering', 'pending'],
  )
  assert.equal(start.expires, null)
  assert.equal(timeline.at(-1).expires, null)
  assert.match(h.previews[1].answer, /report.pptx[\s\S]+新建测试文件[\s\S]+要继续吗/)
  assert.doesNotMatch(h.previews[1].answer, /未获批准|取消|分钟|截止/)
  h.push('同意运行。')
  assert.equal((await result).decision, 'accept')
  assert.equal(h.previews.length, 2)
  assert.equal(h.db.list().at(-1).codex.timeline.at(-1).grantType, 'once')
  assert.equal(h.db.sql.prepare('SELECT count(*) n FROM native_requests').get().n, 1)
  const reply = await h.gate.complete(1, '已创建测试文件。')
  assert.match(reply, /只限这一次[\s\S]*已创建测试文件/)
  assert.equal(await h.gate.complete(2, '独立回答'), '独立回答')
})
test('an explicit change of task keeps the new message queued without counting it as refusal', async (t) => {
  const h = fixture(t, {
    ask: async () => ({ intent: 'change' }),
    plan: async () => ({ route: 'revise' }),
  })
  const queue = h.db.queue('owner')
  queue.take()
  const { result } = await h.begin()
  h.push('换成另外一个名字吧')
  assert.equal((await result).decision, 'cancel')
  assert.equal(h.db.list().at(-1).codex.approval, 'revised')
  const reply = await h.gate.complete(1, '本次操作未获批准，Codex 已取消这一轮。')
  assert.doesNotMatch(reply, /未获批准|拒绝/)
  assert.match(reply, /改过的要求/)
  queue.finish(1, reply, null)
  assert.equal(queue.take().text, '换成另外一个名字吧')
  assert.equal(queue.take(), undefined)
})
test('missing lookup evidence never approves or closes an operation', async (t) => {
  const h = fixture(t, {
    plan: async () => ({ route: 'lookup' }),
    lookup: async () => {
      throw Error('no access')
    },
  })
  h.db.queue('owner').take()
  const { result } = await h.begin()
  h.push('有什么文件？')
  await flush()
  assert.match(h.previews[1].answer, /没能核实/)
  assert.equal(h.db.list().at(-1).codex.approval, 'pending')
  h.push('先别做')
  await result
  assert.match(await h.gate.complete(1), /就不做了/)
})
test('delayed operations acknowledge permission once and preserve a failed execution result', async (t) => {
  const h = fixture(t, { noticeMs: 1 })
  h.db.queue('owner').take()
  const { result } = await h.begin()
  h.push('同意')
  await result
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(h.previews.length, 2)
  assert.match(h.previews[1].answer, /只限这一次.+正在处理/)
  assert.equal(h.previews[1].context, 'mock2')
  assert.equal(h.db.list()[0].codex.dialogue[0].kind, 'progress')
  assert.equal(await h.gate.complete(1, '同名文件已存在，创建失败。'), '同名文件已存在，创建失败。')
})
test('failed progress receipt does not lose the final answer or resend the operation', async (t) => {
  let sends = 0
  const h = fixture(t, {
    noticeMs: 1,
    send: () => {
      if (++sends === 2) throw Error('no receipt')
    },
  })
  h.db.queue('owner').take()
  const { result } = await h.begin()
  h.push('同意')
  assert.equal((await result).decision, 'accept')
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(h.db.list()[0].codex.dialogue[0].delivery, 'unknown')
  assert.match(await h.gate.complete(1), /只限这一次[\s\S]*无法确认是否完成/)
  assert.equal(sends, 2)
})
test('withdrawal and delivery failure have different explanations and terminal states', async (t) => {
  for (const [state, expected] of [
    ['withdrawn', /收回/],
    ['unavailable', /送达/],
  ]) {
    const h = fixture(t, {
      send: () => {
        if (state === 'unavailable') throw Error('offline')
      },
    })
    h.db.queue('owner').take()
    const { result } = await h.begin()
    if (state === 'withdrawn') h.gate.resolved(command.id)
    await result
    assert.equal(h.db.list().at(-1).codex.approval, state)
    assert.match(await h.gate.complete(1), expected)
    assert.throws(() => transition({ state }, 'approved'))
  }
})
test('a follow-up request gets separate consent, announces its new scope, and cannot reuse a grant', async (t) => {
  const h = fixture(t)
  h.db.queue('owner').take()
  const first = await h.begin()
  h.push('同意')
  await first.result
  const second = await h.begin(patch, item)
  assert.match(h.previews[1].answer, /单独确认[\s\S]*天气.md/)
  h.push('先别做')
  assert.equal((await second.result).decision, 'decline')
  assert.deepEqual(
    h.db.sql
      .prepare('select state from native_requests order by seq')
      .all()
      .map((x) => x.state),
    ['approved', 'denied'],
  )
})
test('a crash never restores a grant or an unfinished question as a new approval', async (t) => {
  const h = fixture(t)
  h.db.queue('owner').take()
  h.db.sql
    .prepare("insert into native_requests(job,state,method,created) values(1,'answering','test',?)")
    .run(Date.now())
  const gate = nativeApprovals(h.db, account, h.ctrl.signal, () => {})
  h.push('同意')
  gate.poll()
  assert.equal(h.db.list().at(-1).codex.timeline.at(-1).state, 'interrupted')
})
test('grant receipts name the exact scope, and approval never implies success', () => {
  for (const [grant, message] of [
    ['turn', /当前任务/],
    ['session', /本次会话/],
    ['rule', /保存/],
    ['once', /只限这一次/],
  ]) {
    const text = outcomeText({ state: 'approved', grant })
    assert.match(text, message)
    assert.match(text, /无法确认是否完成/)
  }
})

test('when a condition changes the plan even a later clear yes cannot grant the original RPC', async (t) => {
  const h = fixture(t, {
    ask: async (_, input) => ({ intent: input.reply === '好' ? 'allow_once' : 'condition' }),
    plan: async (input) => ({ route: input.reply === '好' ? 'decision' : 'constraint' }),
  })
  const q = h.db.queue('owner')
  q.take()
  const { result } = await h.begin()
  h.push('可以，前提是不会覆盖')
  await flush()
  assert.equal(h.db.list()[0].codex.dialogue[0].kind, 'constraint')
  assert.match(h.previews[1].answer, /重新规划/)
  h.push('好')
  assert.equal((await result).decision, 'cancel')
  assert.equal(h.db.list().at(-1).codex.approval, 'revised')
  assert.equal(q.take().text, '好')
})
test('a withdrawn in-flight vote does not return to the ordinary work queue', async (t) => {
  const wait = Promise.withResolvers()
  const h = fixture(t, { ask: () => wait.promise })
  const q = h.db.queue('owner')
  q.take()
  const { result } = await h.begin()
  h.push('同意')
  await flush()
  h.gate.resolved(command.id)
  wait.resolve({ intent: 'allow_once' })
  assert.equal(await result, undefined)
  assert.equal(q.take(), undefined)
  assert.equal(h.db.list()[0].codex.delivery, 'consumed')
})
test('asking what the objects contain uses the original private references, not the command or policy', async (t) => {
  const files = ['/example/report.pdf', '/example/chart.png']
  const h = fixture(t, {
    plan: async (input) => {
      assert.match(input.request, /report.pdf/)
      return { route: 'lookup', focus: 'object', references: files }
    },
    lookup: async (text, signal, context) => {
      assert.equal(text, '都是什么内容啊')
      assert.deepEqual(context.references, files)
      assert.ok(!JSON.stringify(context).includes('acceptWithExecpolicyAmendment'))
      return '一份财报和一张趋势图。'
    },
  })
  h.db.queue('owner').take()
  const { result } = await h.begin({
    ...command,
    params: { ...command.params, command: 'archive ' + files.join(' ') },
  })
  h.push('都是什么内容啊')
  await flush()
  assert.match(h.previews[1].answer, /财报/)
  assert.doesNotMatch(h.previews[1].answer, /archive|操作原文/)
  assert.equal(h.db.list().at(-1).codex.approval, 'pending')
  h.push('先别做')
  assert.equal((await result).decision, 'cancel')
})

test('a native WANDS approval shows concrete recipient, fields and contact scope', async (t) => {
  const { db, begin, previews, push } = fixture(t)
  db.queue('owner').take()
  const cmd = {
    op: 'request',
    to: 'song',
    skill: 'test.echo',
    args: { value: 'sample-input' },
    text: '请返回这段内容。',
    allowContact: false,
  }
  const { result } = await begin({
    id: 55,
    method: 'mcpServer/elicitation/request',
    params: {
      serverName: 'yunguo',
      message: 'Allow tool?',
      mode: 'form',
      requestedSchema: { type: 'object', properties: {} },
      _meta: { tool_name: 'yunguo_collaboration', tool_params: JSON.stringify(cmd) },
    },
  })
  assert.match(previews[0].answer, /发起协作委托/)
  assert.match(previews[0].answer, /接收成员 song/)
  assert.match(previews[0].answer, /技能 test\.echo/)
  assert.match(previews[0].answer, /sample-input/)
  assert.match(previews[0].answer, /不打扰本人/)
  push('同意')
  assert.equal((await result).action, 'accept')
})

test('a publication approval explains continuing permission and concrete local effects', async (t) => {
  const { db, begin, previews, push } = fixture(t)
  db.queue('owner').take()
  const cmd = {
    op: 'publish',
    skill: 'test.write',
    local_run_only: true,
    scope: 'group:demo',
    description: '写入单词',
    permissions: { network: true, writeRoots: ['/tmp/records'] },
  }
  const { result } = await begin({
    id: 56,
    method: 'mcpServer/elicitation/request',
    params: {
      serverName: 'yunguo',
      message: 'Allow tool?',
      mode: 'form',
      requestedSchema: { type: 'object', properties: {} },
      _meta: { tool_name: 'yunguo_collaboration', tool_params: JSON.stringify(cmd) },
    },
  })
  const { answer } = previews[0]
  for (const part of [
    'test.write',
    '仅在你的设备上运行',
    '不能复制技能包',
    'group:demo',
    '允许执行环境联网',
    '/tmp/records',
    '写入单词',
    '反复调用',
    '不再逐次',
  ])
    assert.ok(answer.includes(part), answer)
  assert.doesNotMatch(answer, /同意只对这一步有效/)
  push('同意')
  assert.equal((await result).action, 'accept')
  assert.equal(db.list().at(-1).codex.timeline.at(-1).grantType, 'publication')
  const reply = outcomeText({ state: 'approved', grant: 'publication' }, '已发布')
  assert.match(reply, /成员可直接调用/)
  assert.doesNotMatch(reply, /只限这一次/)
})

test('publication shows irreversible copying first and a change in scope cannot approve it', async (t) => {
  const h = fixture(t, {
    ask: async (prompt, data) => {
      assert.match(prompt, /local_run_only/)
      assert.match(data.conversation[0].answer, /无法收回/)
      return { intent: 'change' }
    },
    plan: async () => ({ route: 'revise' }),
  })
  h.db.queue('owner').take()
  const { result } = await h.begin({
    id: 57,
    method: 'mcpServer/elicitation/request',
    params: {
      serverName: 'yunguo',
      mode: 'form',
      requestedSchema: { type: 'object', properties: {} },
      _meta: {
        tool_name: 'yunguo_collaboration',
        tool_params: {
          op: 'publish',
          skill: 'sample',
          description: '很长的公开说明'.repeat(200),
          local_run_only: false,
        },
      },
    },
  })
  const question = h.previews[0].answer
  assert.match(question.split('\n')[1], /允许调用和复制学习.*SKILL.md、脚本和资源.*无法收回/)
  assert.match(question, /系统内全体受邀成员/)
  assert.match(question, /反复调用/)
  h.push('改成只能在本机执行，不允许别人复制')
  assert.equal((await result).action, 'decline')
  assert.equal(h.db.list().at(-1).codex.timeline.at(-1).state, 'revised')
})

test('copying a published package is described as an isolated download, not a call', async (t) => {
  const { db, begin, previews, push } = fixture(t)
  db.queue('owner').take()
  const { result } = await begin({
    id: 58,
    method: 'mcpServer/elicitation/request',
    params: {
      serverName: 'yunguo',
      mode: 'form',
      requestedSchema: { type: 'object', properties: {} },
      _meta: {
        tool_name: 'yunguo_collaboration',
        tool_params: { op: 'learn', skill: 'sample', owner: 'lin', revision: 'a'.repeat(64) },
      },
    },
  })
  const question = previews[0].answer
  assert.match(question, /发布者 lin.*完整技能包/)
  assert.match(question, /技能 sample/)
  assert.match(question, /不会自动安装或执行/)
  assert.doesNotMatch(question, /反复调用|可能实际执行操作/)
  push('同意')
  assert.equal((await result).action, 'accept')
})

test('the same original MCP proposal survives a long discussion without exposing private metadata', async (t) => {
  const inputs = []
  const h = fixture(t, {
    ask: async (_, input) => {
      inputs.push(input)
      return { intent: input.reply === '打出来吧' ? 'allow_once' : 'other' }
    },
    plan: async ({ reply }) =>
      reply === '打出来吧'
        ? { route: 'decision' }
        : { route: 'explain', summary: '准备打印一份报告。' },
  })
  h.db.queue('owner').take()
  const { result } = await h.begin({
    id: 123,
    method: 'mcpServer/elicitation/request',
    params: {
      serverName: 'office',
      mode: 'form',
      message: '需要打印这份报告吗？',
      requestedSchema: { type: 'object', properties: {} },
      _meta: { tool_name: 'print_report', tool_params: { secret: 'private-fixture' } },
    },
  })
  for (let i = 1; i <= 7; i++) {
    h.push('第' + i + '个问题')
    await flush()
  }
  h.push('打出来吧')
  assert.equal((await result).action, 'accept')
  const last = inputs.at(-1)
  assert.match(last.action, /office.*print_report/)
  assert.equal(last.conversation.length, 6)
  assert.equal(last.conversation[0].answer, h.previews[0].answer)
  assert.equal(last.conversation[1].question, '第3个问题')
  assert.equal(last.conversation.at(-1).question, '第7个问题')
  assert.doesNotMatch(JSON.stringify([inputs, h.previews]), /private-fixture/)
})

test('one reader spotting a condition is sufficient even if the other times out', async (t) => {
  for (const fails of ['vote', 'plan']) {
    const limit = '只有不改动原件才行'
    const h = fixture(t, {
      ask: async (_, input) => {
        if (input.reply === limit && fails === 'vote') throw Error('timeout')
        if (input.reply === limit) return { intent: 'condition' }
        return { intent: 'allow_once' }
      },
      plan: async (input) => {
        if (input.reply === limit && fails === 'plan') throw Error('timeout')
        return { route: input.reply === limit ? 'constraint' : 'decision' }
      },
    })
    const q = h.db.queue('owner')
    q.take()
    const { result } = await h.begin()
    h.push(limit)
    await flush()
    assert.equal(h.db.list()[0].codex.dialogue[0].kind, 'constraint')
    assert.doesNotMatch(h.previews[1].answer, /还在等你确认|再等你/)
    h.push('好')
    assert.equal((await result).decision, 'cancel')
    assert.equal(h.db.list().at(-1).codex.approval, 'revised')
    assert.equal(q.take().text, '好')
  }
})

test('a stale or indirect reply cannot dispatch a replacement task or reveal a rule', async (t) => {
  for (const variant of ['missing', 'old', 'changed', 'no-context', 'rule', 'quoted']) {
    const wait = Promise.withResolvers()
    const h = fixture(t, {
      ask: async () => wait.promise,
      plan: async () => ({ route: 'revise' }),
    })
    const q = h.db.queue('owner')
    q.take()
    const { result } = await h.begin()
    const text = variant === 'rule' ? '确认保存这条规则' : '改成另外一份'
    const extras = {
      missing: { create_time_ms: undefined },
      old: { create_time_ms: 1 },
      'no-context': { context_token: '' },
      rule: { item_list: [{ type: 1, text_item: { text }, ref_msg: {} }] },
      quoted: { item_list: [{ type: 1, text_item: { text }, ref_msg: {} }] },
    }
    h.push(text, extras[variant])
    if (variant === 'changed') h.push('先等等')
    wait.resolve({ intent: 'change' })
    await flush()
    if (h.db.list().at(-1).codex.approval === 'pending') h.push('取消')
    assert.equal((await result).decision, 'cancel')
    assert.notEqual(h.db.list().at(-1).codex.approval, 'revised')
    assert.notEqual(q.take()?.text, text)
    assert.equal(h.previews.length, variant === 'quoted' ? 2 : 1)
  }
})
