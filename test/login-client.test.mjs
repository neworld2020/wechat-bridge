import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { serveLocal } from '../lib/agent-service.mjs'
import { invoke } from '../skills/yunguo-collaboration/scripts/client.mjs'

const scripts = new URL('../skills/yunguo-collaboration/scripts/', import.meta.url)
const rpc = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
const call = (id, name, args) => rpc(id, 'tools/call', { name, arguments: args })
const read = (frame) => JSON.parse(frame.result.content[0].text)
const signed = { phase: 'authorized', authorized: true, name: '小林' }
const disconnected = { phase: 'disconnected', authorized: false }

function fixture(t) {
  const dir = mkdtempSync('/tmp/yunguo-login-')
  const servers = []
  t.after(async () => {
    await Promise.all(servers.map((close) => close()))
    rmSync(dir, { recursive: true, force: true })
  })
  async function listen(file, handle) {
    servers.push(await serveLocal(dir, file, handle))
  }
  async function run(file, data, args = [], code = 0) {
    const script = fileURLToPath(new URL(file, scripts))
    const result = await new Promise((resolve) => {
      const proc = execFile(
        process.execPath,
        [script, ...args],
        { env: { HOME: dir, YUNGUO_HOME: dir }, timeout: 8000 },
        (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }),
      )
      proc.stdin.end(data)
    })
    assert.doesNotMatch(result.stdout + result.stderr, /private-fixture|yunguo-login-/)
    assert.equal(result.code, code, result.stderr)
    return result
  }
  async function mcp(data, args) {
    const result = await run('mcp.mjs', rpc(0, 'initialize') + data, args)
    const frames = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.equal(frames[0].id, 0)
    return frames.slice(1)
  }
  return { dir, listen, run, mcp }
}

test('desktop CLI and MCP can sign in before agent.sock exists and never expose the session', async (t) => {
  const { dir, listen, run, mcp } = fixture(t)
  const calls = []
  await listen('login.sock', (cmd, turn) => {
    calls.push([cmd, turn])
    return cmd.op === 'login' ? { ...signed, refreshToken: 'private-fixture' } : disconnected
  })
  const timeouts = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal)
  assert.deepEqual(await invoke({ op: 'access' }, dir), disconnected)
  assert.deepEqual(await invoke({ op: 'login' }, dir), signed)
  assert.deepEqual(
    timeouts.mock.calls.map((c) => c.arguments[0]),
    [45000, 205000],
  )
  timeouts.mock.restore()
  const cli = await run('client.mjs', '{"op":"login"}')
  assert.deepEqual(JSON.parse(cli.stdout), signed)
  const [list, status, auth] = await mcp(
    rpc(1, 'tools/list') +
      call(2, 'yunguo_lookup', { op: 'access' }) +
      call(3, 'yunguo_login', { op: 'login' }),
  )
  const login = list.result.tools.find((tool) => tool.name === 'yunguo_login')
  assert.deepEqual(Object.keys(login.inputSchema.properties), ['op'])
  assert.equal(login.inputSchema.additionalProperties, false)
  assert(!login.annotations?.readOnlyHint)
  assert.deepEqual(read(status), disconnected)
  assert.deepEqual(read(auth), signed)
  assert.deepEqual(
    calls.map(([cmd]) => cmd.op),
    ['access', 'login', 'login', 'access', 'login'],
  )
  assert(calls.every(([, turn]) => turn === undefined))
})

test('MCP rejects credentials and channel overrides before dispatch', async (t) => {
  const { listen, run, mcp } = fixture(t)
  let called = false
  const sent = () => {
    called = true
  }
  await listen('login.sock', sent)
  await listen('agent.sock', sent)
  await run('client.mjs', '{"op":"login","password":"private-fixture"}', [], 1)
  const rejected = await mcp(
    call(1, 'yunguo_login', { op: 'login', token: 'private-fixture' }) +
      call(2, 'yunguo_login', { op: 'access', wechat: false }) +
      call(3, 'yunguo_login', { op: 'members' }) +
      call(4, 'yunguo_lookup', { op: 'access', query: 'private-fixture' }) +
      call(5, 'yunguo_lookup', { op: 'login' }) +
      call(6, 'yunguo_collaboration', { op: 'request', turn: 'private-fixture' }) +
      call(7, 'yunguo_collaboration', { op: 'login' }),
    ['--wechat', randomUUID()],
  )
  assert.equal(rejected.length, 7)
  assert(rejected.every((frame) => frame.error.code === -32602))
  assert.equal(called, false)
})

test('a WeChat turn stays on the guarded socket through authorization and receipt inspection', async (t) => {
  const { listen, mcp } = fixture(t)
  const turn = randomUUID()
  const calls = []
  await listen('login.sock', (cmd, id) => {
    calls.push([cmd.op, id])
    return {
      access: disconnected,
      login: signed,
      members: [{ name: '小林' }],
      request: { status: 'submitted', id: 'request-id' },
      inspect: { status: 'completed', id: cmd.id },
    }[cmd.op]
  })
  const [access, login, members, result] = await mcp(
    call(1, 'yunguo_login', { op: 'access' }) +
      call(2, 'yunguo_login', { op: 'login' }) +
      call(3, 'yunguo_lookup', { op: 'members' }) +
      call(4, 'yunguo_collaboration', { op: 'request' }),
    ['--wechat', turn],
  )
  assert.deepEqual(read(access), disconnected)
  assert.deepEqual(read(login), signed)
  assert.deepEqual(read(members), [{ name: '小林' }])
  assert.deepEqual(read(result), { status: 'completed', id: 'request-id' })
  assert.deepEqual(
    calls,
    ['access', 'login', 'members', 'request', 'inspect'].map((op) => [op, turn]),
  )
  assert(!JSON.stringify([access, login, members, result]).includes(turn))
})

test('invalid launcher arguments or a missing login socket cannot fall back to desktop access', async (t) => {
  const { listen, run, mcp } = fixture(t)
  let count = 0
  await listen('agent.sock', () => ++count)
  const query = call(1, 'yunguo_lookup', { op: 'members' })
  for (const args of [
    ['--wechat'],
    ['--wechat', 'private-fixture'],
    ['--wechat', randomUUID(), 'extra'],
    ['--other'],
  ]) {
    const result = await run('mcp.mjs', rpc(0, 'initialize') + query, args, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /无效/)
  }
  const [missing] = await mcp(query, ['--wechat', randomUUID()])
  assert.equal(missing.result.isError, true)
  assert.equal(count, 0)
  const [desktop] = await mcp(query)
  assert.equal(read(desktop), 1)
})

test('WeChat only offers one path to each read and keeps writes out of the login tool', async (t) => {
  const { listen, mcp } = fixture(t)
  const seen = []
  await listen('login.sock', (cmd) => {
    seen.push(cmd.op)
    return { skills: [] }
  })
  const [list, skills, duplicate, write] = await mcp(
    rpc(1, 'tools/list') +
      call(2, 'yunguo_lookup', { op: 'skills' }) +
      call(3, 'yunguo_collaboration', { op: 'skills' }) +
      call(4, 'yunguo_login', { op: 'publish' }),
    ['--wechat', randomUUID()],
  )
  const ops = (name) =>
    list.result.tools.find((t) => t.name === name).inputSchema.properties.op.enum
  assert.deepEqual(ops('yunguo_login'), ['access', 'login'])
  assert.deepEqual(ops('yunguo_collaboration'), [
    'sync',
    'seen',
    'publish',
    'learn',
    'request',
    'respond',
    'stop',
  ])
  assert.ok(ops('yunguo_lookup').includes('skills'))
  assert.deepEqual(read(skills), { skills: [] })
  assert.equal(duplicate.error.code, -32602)
  assert.equal(write.error.code, -32602)
  assert.deepEqual(seen, ['skills'])
})

test('learning and publishing use the guarded write tool, reading a copy never writes', async (t) => {
  const { listen, mcp } = fixture(t)
  const turn = randomUUID()
  const seen = []
  await listen('login.sock', (cmd, ref) => {
    seen.push([cmd, ref])
    return { op: cmd.op }
  })
  const id = { owner: 'lin', skill: 'sample', revision: 'a'.repeat(64) }
  const operations = [
    [
      'yunguo_lookup',
      {
        op: 'preview',
        skill: id.skill,
        local_run_only: true,
        caller_instructions: 'Prepare inputs',
        input_schema: { type: 'object' },
      },
    ],
    ['yunguo_collaboration', { op: 'publish', skill: id.skill, local_run_only: false }],
    ['yunguo_collaboration', { op: 'publish', skill: id.skill, scope: 'off' }],
    ['yunguo_collaboration', { op: 'learn', ...id }],
    ['yunguo_lookup', { op: 'learned' }],
    ['yunguo_lookup', { op: 'learned', owner: id.owner, skill: id.skill }],
    ['yunguo_lookup', { op: 'learned', ...id, file: 'scripts/entry.mjs', offset: 12 }],
  ]
  const [list, ...results] = await mcp(
    rpc(1, 'tools/list') + operations.map(([tool, args], i) => call(i + 2, tool, args)).join(''),
    ['--wechat', turn],
  )
  for (const name of ['yunguo_lookup', 'yunguo_collaboration']) {
    const { properties } = list.result.tools.find((t) => t.name === name).inputSchema
    assert.equal(properties.local_run_only.type, 'boolean')
    assert.equal(properties.caller_instructions.type, 'string')
    assert.equal(properties.input_schema.type, 'object')
    assert.equal(properties.op.enum.includes('learned'), name === 'yunguo_lookup')
    assert.equal(properties.op.enum.includes('learn'), name === 'yunguo_collaboration')
  }
  assert.deepEqual(
    results.map((result) => read(result).op),
    operations.map(([, cmd]) => cmd.op),
  )
  assert.deepEqual(
    seen,
    operations.map(([, cmd]) => [cmd, turn]),
  )
})

test('a malformed sharing command cannot broaden access or execute a learning request', async (t) => {
  const { listen, mcp, dir } = fixture(t)
  let count = 0
  await listen('login.sock', () => ++count)
  await listen('agent.sock', () => ++count)
  const learn = { op: 'learn', owner: 'lin', skill: 'sample', revision: 'a'.repeat(64) }
  const readCopy = { ...learn, op: 'learned' }
  const invalid = [
    { op: 'request', skill: learn.skill, input_schema: {} },
    { op: 'preview', skill: learn.skill, caller_instructions: ['x'] },
    { op: 'preview', skill: learn.skill, input_schema: [] },
    { op: 'publish', skill: learn.skill },
    { op: 'publish', skill: learn.skill, local_run_only: 'false' },
    { op: 'preview', skill: learn.skill, local_run_only: 0 },
    { ...learn, revision: undefined },
    { ...learn, args: { run: true } },
    { ...learn, owner: '' },
    { ...learn, local_run_only: false },
    { ...readCopy, offset: -1 },
    { ...readCopy, file: '../SKILL.md' },
    { ...readCopy, file: '/SKILL.md' },
    { op: 'learned', file: 'SKILL.md' },
  ]
  const blocked = await mcp(
    call(1, 'yunguo_lookup', learn) +
      call(2, 'yunguo_collaboration', readCopy) +
      invalid
        .map((cmd, i) =>
          call(
            i + 3,
            ['learned', 'preview'].includes(cmd.op) ? 'yunguo_lookup' : 'yunguo_collaboration',
            cmd,
          ),
        )
        .join(''),
    ['--wechat', randomUUID()],
  )
  assert(blocked.every((frame) => frame.error.code === -32602))
  for (const cmd of invalid) await assert.rejects(invoke(cmd, dir), /技能共享参数/)
  assert.equal(count, 0)
})
