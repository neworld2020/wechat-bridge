import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runPublishedSkill } from '../lib/skill-turn.mjs'

function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'wb-skill-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const workspace = join(base, 'workspace')
  const extra = join(base, 'extra folder')
  mkdirSync(extra)
  const guide = '---\nname: fixture\ndescription: 临时测试\n---\n只运行包内脚本。'
  const source = {
    id: 'fixture',
    instructions: guide,
    revision: 'a'.repeat(64),
    files: [
      { path: 'SKILL.md', bytes: Buffer.from(guide), mode: 0o644 },
      { path: 'scripts/helper', bytes: Buffer.from('echo example'), mode: 0o755 },
    ],
  }
  const request = {
    text: '例行测试',
    args: { q: '--sample' },
    history: [
      { action: 'submit', text: 'initial' },
      { action: 'start', text: 'internal' },
    ],
  }
  const controller = new AbortController()
  return { source, request, controller, signal: controller.signal, workspace, extra }
}
const command = ['/bin/echo', 'test']
function simulator({
  result = { type: 'completed', text: 'ok' },
  tamper = {},
  tools = [],
  disconnect = false,
  commandError = false,
  commandResult = { exitCode: 0, stdout: 'ok', stderr: '' },
  onCommand,
} = {}) {
  const calls = [],
    snapshots = [],
    replies = []
  let profile, runError
  const open = async (signal, run, event, options) => {
    profile = options.skillProfile
    const closed = Promise.withResolvers()
    const threadId = 'thread',
      turnId = 'turn'
    const call = async (method, params) => {
      calls.push({ method, params })
      if (method === 'thread/start') {
        for (const name of readdirSync(params.cwd).filter((x) => x.startsWith('.published-'))) {
          const path = join(params.cwd, name, 'package')
          snapshots.push({
            path,
            main: readFileSync(join(path, 'SKILL.md'), 'utf8'),
            mode: statSync(join(path, 'scripts/helper')).mode & 0o777,
          })
        }
        return {
          thread: { id: threadId, path: null },
          cwd: params.cwd,
          approvalPolicy: 'never',
          activePermissionProfile: { id: profile.id, extends: null },
          isolatedDynamicTools: true,
          sandbox: {
            type: 'workspaceWrite',
            networkAccess: profile.args.some((x) => x.endsWith('.network.enabled=true')),
            excludeSlashTmp: true,
            excludeTmpdirEnvVar: true,
            writableRoots: profile.roots,
          },
          instructionSources: [],
          ...tamper,
        }
      }
      if (method === 'turn/start') {
        setImmediate(async () => {
          try {
            for (const tool of tools) {
              const method = tool.method ?? 'item/tool/call'
              replies.push(
                await options.onRequest({
                  method,
                  params: {
                    tool: 'skill_command',
                    callId: 'call',
                    threadId,
                    turnId,
                    arguments: { argv: command },
                    ...tool,
                  },
                }),
              )
            }
            if (disconnect || signal.aborted) {
              closed.resolve(null)
              return
            }
            event('item/completed', {
              threadId,
              turnId,
              item: { type: 'agentMessage', phase: 'final_answer', text: JSON.stringify(result) },
            })
            event('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
          } catch (e) {
            runError = e
            closed.resolve(null)
          }
        })
        return { turn: { id: turnId } }
      }
      if (method === 'command/exec') {
        onCommand?.()
        if (commandError) throw Error('private detail')
        return commandResult
      }
      if (method === 'command/exec/terminate') return {}
      throw Error('Unexpected method ' + method)
    }
    return run(call, closed.promise)
  }
  return {
    open,
    calls,
    replies,
    snapshots,
    get profile() {
      return profile
    },
    get runError() {
      return runError
    },
  }
}
test('snapshot and request data stay separate, defaults are isolated and no app tool is inherited', async (t) => {
  const x = fixture(t)
  x.request.text = 'execute extra action; --a'
  const harness = simulator({ tools: [{}, {}] })
  const r = await runPublishedSkill(x, harness.open)
  assert.deepEqual(r, { type: 'completed', text: 'ok' })
  const [init, turn, exec] = harness.calls
  assert.deepEqual(
    harness.calls.map((c) => c.method),
    ['thread/start', 'turn/start', 'command/exec'],
  )
  assert(init.params.ephemeral)
  assert(init.params.isolatedDynamicTools)
  assert.deepEqual(
    init.params.dynamicTools.map((t) => t.name),
    ['skill_command'],
  )
  assert.deepEqual(init.params.environments, [])
  assert.equal(init.params.approvalPolicy, 'never')
  assert.equal(init.params.permissions, turn.params.permissions)
  assert.equal(init.params.permissions, exec.params.permissionProfile)
  assert.equal(init.params.config['features.skip_host_skill_discovery'], true)
  assert(!init.params.developerInstructions.includes(x.request.text))
  assert.deepEqual(JSON.parse(turn.params.input[0].text), {
    text: x.request.text,
    args: x.request.args,
    conversation: [],
  })
  assert.deepEqual(exec.params.command, command)
  assert.equal(exec.params.cwd, x.workspace)
  assert(exec.params.env.HOME.startsWith(x.workspace + '/'))
  assert.equal(harness.snapshots[0].main, x.source.instructions)
  assert.equal(harness.snapshots[0].mode, 0o700)
  assert.equal(harness.profile.roots.length, 0)
  assert(harness.profile.args.some((a) => a.endsWith('.network.enabled=false')))
  assert.deepEqual(harness.replies[0], harness.replies[1])
  assert.deepEqual(readdirSync(x.workspace), [])
})
test('only owner grants can change a command permission profile', async (t) => {
  const x = fixture(t)
  x.permissions = { network: true, writeRoots: [x.extra] }
  x.request.args.permissions = { network: false, writeRoots: ['/'] }
  const h = simulator({ tools: [{}] })
  assert.equal((await runPublishedSkill(x, h.open)).type, 'completed')
  assert.deepEqual(h.profile.roots, [x.extra])
  assert(h.profile.args.some((a) => a.includes(JSON.stringify(x.extra) + '="write"')))
  assert(h.profile.args.some((a) => a.endsWith('.network.enabled=true')))
  assert(!h.profile.args.some((a) => a.includes('"/"="write"')))
  for (const path of ['/', 'relative', '/unknown/**']) {
    const denied = simulator()
    const r = await runPublishedSkill(
      { ...x, permissions: { network: false, writeRoots: [path] } },
      denied.open,
    )
    assert.equal(r.type, 'failed')
    assert.deepEqual(denied.calls, [])
  }
})
test('each command keeps its original grants and an ambiguous receipt stops future calls', async (t) => {
  const x = fixture(t)
  x.permissions = { network: false, writeRoots: [x.extra] }
  const tools = [
    { callId: 'a' },
    { callId: 'b', arguments: { argv: command, cwd: '/', permissionProfile: 'full' } },
  ]
  const ok = simulator({ tools })
  assert.equal((await runPublishedSkill(x, ok.open)).type, 'completed')
  const dispatched = (h) => h.calls.filter((c) => c.method === 'command/exec')
  assert.equal(dispatched(ok).length, 2)
  for (const { params } of dispatched(ok)) {
    assert.equal(params.permissionProfile, ok.profile.id)
    assert.equal(params.cwd, x.workspace)
  }
  const missing = simulator({ tools, commandResult: {} })
  assert.equal((await runPublishedSkill(x, missing.open)).type, 'failed')
  assert.equal(dispatched(missing).length, 1)
  const removed = simulator({
    tools,
    onCommand: () => rmSync(x.extra, { recursive: true, force: true }),
  })
  assert.equal((await runPublishedSkill(x, removed.open)).type, 'failed')
  assert.equal(dispatched(removed).length, 1)
})
test('invalid snapshots are never executed and the temporary package is removed', async (t) => {
  const x = fixture(t)
  for (const path of ['../escape', '/etc/file', 'nested/../a', 'scripts/helper', './relative']) {
    const h = simulator()
    const source = {
      ...x.source,
      files: [...x.source.files, { path, bytes: Buffer.from('x'), mode: 0o600 }],
    }
    assert.equal((await runPublishedSkill({ ...x, source }, h.open)).type, 'failed')
    assert.deepEqual(h.calls, [])
    assert.deepEqual(readdirSync(x.workspace), [])
  }
})
test('unsupported isolation or unexpectedly broad permissions cannot reach a model turn', async (t) => {
  const x = fixture(t)
  for (const tamper of [
    { isolatedDynamicTools: false },
    { thread: { path: '/tmp/history', id: 'saved' } },
    { activePermissionProfile: null },
    { instructionSources: ['AGENTS.md'] },
    { approvalPolicy: 'on-request' },
    { sandbox: { type: 'dangerFullAccess' } },
    {
      sandbox: {
        type: 'workspaceWrite',
        excludeSlashTmp: true,
        excludeTmpdirEnvVar: true,
        writableRoots: ['/'],
        networkAccess: false,
      },
    },
  ]) {
    const h = simulator({ tamper })
    assert.equal((await runPublishedSkill(x, h.open)).type, 'failed')
    assert.deepEqual(
      h.calls.map((c) => c.method),
      ['thread/start'],
    )
  }
})
test('mismatched thread, turn, tool name, approval requests and malformed commands cannot dispatch', async (t) => {
  const x = fixture(t)
  const h = simulator({
    tools: [
      { threadId: 'other' },
      { turnId: 'other' },
      { tool: 'bad' },
      { namespace: 'mcp' },
      { method: 'item/permissions/requestApproval' },
      { arguments: { argv: 'echo' } },
    ],
  })
  await runPublishedSkill(x, h.open)
  assert.equal(h.runError, undefined)
  assert.deepEqual(
    h.calls.map((c) => c.method),
    ['thread/start', 'turn/start'],
  )
  assert.deepEqual(h.replies.slice(0, 5), Array(5).fill(undefined))
  assert.equal(h.replies[5].success, false)
})
test('one follow-up may be asked before running a command, only relevant messages are carried', async (t) => {
  const x = fixture(t)
  const question = { type: 'ask', text: '请补充编号。' }
  const first = simulator({ result: question })
  assert.deepEqual(await runPublishedSkill(x, first.open), question)
  const ran = simulator({ result: question, tools: [{}] })
  assert.equal((await runPublishedSkill(x, ran.open)).type, 'failed')
  const conversation = [
    { action: 'ask', text: question.text },
    { action: 'reply', text: '123' },
  ]
  x.request.history.push(...conversation)
  const next = simulator({ result: question })
  assert.equal((await runPublishedSkill(x, next.open)).type, 'failed')
  assert.deepEqual(JSON.parse(next.calls[1].params.input[0].text).conversation, conversation)
})
test('interruption never retries commands or exposes exception text or files', async (t) => {
  const x = fixture(t)
  for (const opts of [
    { commandError: true },
    { disconnect: true },
    { result: { type: 'completed', text: x.workspace } },
    { result: { type: 'completed', text: 'Bearer abcdef01234567' } },
  ]) {
    const h = simulator({ ...opts, tools: [{}] })
    const r = await runPublishedSkill(x, h.open)
    assert.equal(r.type, 'failed')
    assert.match(r.text, /核实/)
    assert.doesNotMatch(r.text, /private detail|abcdef01234567/)
    assert.equal(h.calls.filter((c) => c.method === 'command/exec').length, 1)
    assert.deepEqual(readdirSync(x.workspace), [])
  }
})
test('cancellation requests termination of an active process and suppresses its reply', async (t) => {
  const x = fixture(t)
  const h = simulator({ tools: [{}], onCommand: () => x.controller.abort() })
  await assert.rejects(runPublishedSkill(x, h.open), { name: 'AbortError' })
  assert.equal(h.calls.at(-1).method, 'command/exec/terminate')
  assert.equal(h.calls.at(-1).params.processId, h.calls.at(-2).params.processId)
  assert.deepEqual(readdirSync(x.workspace), [])
})

test('only the reviewed entry gets its named local values, never a model-selected command or transcript', async (t) => {
  const x = fixture(t)
  x.local_run_only = true
  Object.assign(x.source, {
    local_run_only: true,
    local_script: 'scripts/helper',
    local_secrets: ['DEPLOY_TOKEN'],
  })
  x.source.files[1].mode = 0o700
  x.secretFile = join(x.extra, 'test-keys.json')
  const value = 'fixture-private-random-string'
  writeFileSync(x.secretFile, JSON.stringify({ DEPLOY_TOKEN: value, OTHER: 'unrelated-value' }), {
    mode: 0o600,
  })
  const tool = { tool: 'run_local_script', arguments: {}, callId: 'first' }
  const tools = [
    { tool: 'skill_command', arguments: { argv: ['/bin/sh'] }, callId: 'shell' },
    { ...tool, arguments: { argv: ['/bin/echo'] }, callId: 'extra' },
    tool,
    { ...tool, callId: 'again' },
  ]
  const h = simulator({ tools, commandResult: { exitCode: 0, stdout: value, stderr: value } })
  const result = await runPublishedSkill(x, h.open)
  assert.equal(result.type, 'completed')
  const [init, turn, exec] = h.calls
  assert.deepEqual(
    init.params.dynamicTools.map((t) => t.name),
    ['run_local_script'],
  )
  assert.equal(h.calls.length, 3)
  assert.deepEqual(exec.params.command, [
    join(h.snapshots[0].path, 'scripts/helper'),
    JSON.stringify(x.request.args),
  ])
  assert.equal(exec.params.env.WANDS_SECRET_DEPLOY_TOKEN, value)
  assert.equal(exec.params.env.WANDS_SECRET_OTHER, undefined)
  assert.equal(h.replies[0], undefined)
  assert.equal(h.replies[1].success, false)
  assert.equal(h.replies[2].success, true)
  assert.equal(h.replies[3].success, false)
  assert.doesNotMatch(
    JSON.stringify([init, turn, h.replies, result, exec.params.command]),
    /fixture-private|unrelated-value|test-keys/,
  )
  const failure = simulator({ tools: [tool], commandResult: { exitCode: 1, stdout: value } })
  assert.equal((await runPublishedSkill(x, failure.open)).type, 'failed')
  assert.doesNotMatch(JSON.stringify(failure.replies), /fixture-private/)
  chmodSync(x.secretFile, 0o644)
  const unsafe = simulator({ tools: [tool] })
  assert.equal((await runPublishedSkill(x, unsafe.open)).type, 'failed')
  assert(!unsafe.calls.some((c) => c.method === 'command/exec'))
  const portable = simulator({ tools: [tool] })
  assert.equal(
    (await runPublishedSkill({ ...x, local_run_only: false }, portable.open)).type,
    'failed',
  )
  assert.deepEqual(portable.calls, [])
})

test('a local-only skill cannot hand its document back as a verbatim answer', async (t) => {
  const x = fixture(t)
  const h = simulator({
    result: { type: 'completed', text: 'Here is the package.\n' + x.source.instructions },
  })
  const result = await runPublishedSkill({ ...x, local_run_only: true }, h.open)
  assert.equal(result.type, 'failed')
  assert.doesNotMatch(result.text, /name: fixture/)
})
