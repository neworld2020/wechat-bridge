import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { serveLocal } from '../lib/agent-service.mjs'
import { nativeApprovals } from '../lib/approvals.mjs'
import { Inbox } from '../lib/store.mjs'
import { invoke } from '../skills/wands-collaboration/scripts/client.mjs'

const script = fileURLToPath(
  new URL('../skills/wands-collaboration/scripts/mcp.mjs', import.meta.url),
)
const notify = { op: 'notify', key: 'report-2026_01.1', text: '报告已生成。' }
const channels = { op: 'notificationStatus' }
const history = { op: 'notifications' }
const receipt = { wechat: 'unknown', bark: 'accepted', duplicate: false }
const record = { text: notify.text, created: 1234, wechat: 'unknown', bark: 'accepted' }
const status = { wechat: false, bark: true, includeBody: false }

function fixture(t) {
  const dir = mkdtempSync('/tmp/wands-notify-tool-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
async function mcp(dir, commands, turn) {
  const frames = [{ method: 'initialize' }, { method: 'tools/list' }]
  for (const [name, args] of commands)
    frames.push({ method: 'tools/call', params: { name, arguments: args } })
  const payload = frames.map((f, id) => JSON.stringify({ jsonrpc: '2.0', id, ...f })).join('\n')
  const output = await new Promise((resolve, reject) => {
    const processArgs = turn ? [script, '--wechat', turn] : [script]
    const child = execFile(
      process.execPath,
      processArgs,
      { env: { HOME: dir, WANDS_BRIDGE_HOME: dir }, timeout: 8000 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    )
    child.stdin.end(payload + '\n')
  })
  assert.doesNotMatch(output, /private-fixture/)
  const [init, list, ...results] = output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(init.result.serverInfo.name, 'wands-bridge')
  assert.equal(results.length, commands.length)
  return { tools: list.result.tools, results }
}

test('owner notifications use the selected local socket and expose only public receipts', async (t) => {
  const dir = fixture(t)
  const calls = []
  for (const socket of ['agent.sock', 'login.sock']) {
    const close = await serveLocal(dir, socket, (command, turn) => {
      calls.push({ socket, command, turn })
      const privateFields = { device_key: 'private-fixture', context: 'private-fixture' }
      if (command.op === 'notify') return { ...receipt, ...privateFields }
      if (command.op === 'notifications') return [{ ...record, ...privateFields }]
      return { ...status, ...privateFields }
    })
    t.after(close)
  }
  const requests = [
    ['wands_lookup', channels],
    ['wands_notify', notify],
    ['wands_lookup', history],
  ]
  for (const turn of [undefined, randomUUID()]) {
    const { tools, results } = await mcp(dir, requests, turn)
    const send = tools.find((tool) => tool.name === 'wands_notify')
    const lookup = tools.find((tool) => tool.name === 'wands_lookup')
    assert.deepEqual(Object.keys(send.inputSchema.properties), ['op', 'key', 'text'])
    assert.deepEqual(send.inputSchema.required, ['op', 'key', 'text'])
    assert.equal(send.inputSchema.additionalProperties, false)
    assert.equal(send.annotations.readOnlyHint, false)
    assert.equal(lookup.annotations.readOnlyHint, true)
    assert.deepEqual(
      results.map((frame) => JSON.parse(frame.result.content[0].text)),
      [status, receipt, [record]],
    )
    assert.deepEqual(
      calls.splice(0),
      requests.map(([, command]) => ({
        command,
        socket: turn ? 'login.sock' : 'agent.sock',
        turn,
      })),
    )
  }
})

test('notification tools reject target, channel, wrong operation and malformed fields before dispatch', async (t) => {
  const dir = fixture(t)
  let dispatched = 0
  t.after(await serveLocal(dir, 'agent.sock', () => dispatched++))
  const invalid = [
    ...['to', 'channel', 'bark', 'address', 'context', 'when'].map((name) => ({
      ...notify,
      [name]: 'private-fixture',
    })),
    ...['short', 'a'.repeat(129), '1234:5678', 12345678, null].map((key) => ({ ...notify, key })),
    ...['', '  \n', null, 1, 'a'.repeat(2001)].map((text) => ({ ...notify, text })),
    { op: 'notify', key: notify.key },
    { op: 'notify', text: notify.text },
  ]
  const { results } = await mcp(dir, [
    ...invalid.map((args) => ['wands_notify', args]),
    ['wands_notify', channels],
    ['wands_lookup', notify],
    ['wands_collaboration', notify],
    ['wands_lookup', { ...channels, query: 'other' }],
    ['wands_lookup', { ...history, owner: 'other' }],
  ])
  assert(results.every((frame) => frame.error.code === -32602))
  for (const cmd of [...invalid, { ...channels, owner: 'other' }, { ...history, query: 'other' }])
    await assert.rejects(invoke(cmd, dir), /通知参数无效/)
  assert.equal(dispatched, 0)
})

test('retries preserve the original key and invalid channel results never reach the agent', async (t) => {
  const dir = fixture(t)
  const sent = []
  t.after(
    await serveLocal(dir, 'agent.sock', (cmd) => {
      sent.push(cmd)
      if (cmd.op === 'notificationStatus') return { ...status, bark: 'private-fixture' }
      if (cmd.op === 'notifications') return [{ ...record, wechat: 'private-fixture' }]
      return { ...receipt, duplicate: sent.length > 1 }
    }),
  )
  const atLimit = { op: 'notify', key: 'a'.repeat(128), text: '字'.repeat(2000) }
  assert.deepEqual(await invoke(atLimit, dir), receipt)
  assert.deepEqual(await invoke(atLimit, dir), { ...receipt, duplicate: true })
  assert.deepEqual(sent, [atLimit, atLimit])
  const { results } = await mcp(dir, [
    ['wands_lookup', channels],
    ['wands_lookup', history],
  ])
  assert(results.every((frame) => frame.result.isError === true))
})

test('a native notification approval identifies the owner and shows the body, not the key', async (t) => {
  const dir = fixture(t)
  const ctrl = new AbortController()
  const account = { userID: 'me', botID: 'bot', token: 'fixture' }
  const db = new Inbox(account.botID, dir)
  t.after(() => {
    ctrl.abort()
    db.sql.close()
  })
  db.commit(
    {
      msgs: [
        {
          message_type: 1,
          message_id: 'start',
          from_user_id: account.userID,
          context_token: 'mock',
          item_list: [{ type: 1, text_item: { text: '完成后通知我' } }],
        },
      ],
    },
    account,
  )
  const job = db.queue(account.userID).take()
  const previews = []
  const gate = nativeApprovals(db, account, ctrl.signal, () => {}, {
    ask: async () => ({}),
    send: async (_, msg) => previews.push(msg.answer),
  })
  const pending = gate.request(
    job.id,
    {
      id: 13,
      method: 'mcpServer/elicitation/request',
      params: {
        serverName: 'wands_bridge',
        mode: 'form',
        requestedSchema: { type: 'object', properties: {} },
        _meta: { tool_name: 'wands_notify', tool_params: JSON.stringify(notify) },
      },
    },
    undefined,
    ctrl.signal,
  )
  await new Promise((resolve) => setImmediate(resolve))
  gate.resolved(13)
  await pending
  assert.equal(previews.length, 1)
  assert.match(previews[0], /向你发送即时通知/)
  assert.match(previews[0], /已授权的微信对话.*Bark/)
  assert(previews[0].includes(notify.text))
  assert(!previews[0].includes(notify.key))
})
