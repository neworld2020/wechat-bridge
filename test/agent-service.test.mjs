import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { configAt, startAgentService } from '../lib/agent-service.mjs'
import { sessionKey } from '../lib/store.mjs'
import { createRelay } from '../relay/server.mjs'
import { invoke } from '../skills/wands-collaboration/scripts/client.mjs'

const project = fileURLToPath(new URL('../', import.meta.url))
const client = 'skills/wands-collaboration/scripts/client.mjs'
const mcp = 'skills/wands-collaboration/scripts/mcp.mjs'
const account = {
  userID: 'fixture-user',
  botID: 'fixture-bot',
  token: 'fixture-wechat-token',
  baseURL: 'https://test.weixin.qq.com',
}

// Run the packaged scripts with independent synthetic HOME directories. Short
// paths keep the real macOS Unix socket under sockaddr_un.sun_path's limit.
async function setup(t) {
  const tmp = mkdtempSync('/tmp/wands-uds-')
  const members = [
    { id: 'lin', name: '小林', token: 'test-lin-device', groups: ['test'] },
    { id: 'song', name: '小宋', token: 'test-song-device', groups: ['test'] },
  ]
  const relay = createRelay({ members })
  const active = new Set()
  t.after(async () => {
    for (const close of active) await close()
    await new Promise((resolve) => relay.close(resolve))
    rmSync(tmp, { recursive: true, force: true })
  })
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const url = 'http://127.0.0.1:' + relay.address().port
  function device({ id, token }, custom = false) {
    const home = join(tmp, id)
    const dir = join(home, custom ? 'instance' : 'Library/Application Support/WANDS-Bridge-Codex')
    const env = { HOME: home, ...(custom ? { WANDS_BRIDGE_HOME: dir } : {}) }
    const config = join(dir, 'collaboration.json')
    const socket = join(dir, 'agent.sock')
    const params = { cwd: project, env }
    async function run(script, data, flags = [], expected = 0) {
      const result = await new Promise((resolve) => {
        const proc = execFile(
          process.execPath,
          [script, ...flags],
          { ...params, timeout: 8000 },
          (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }),
        )
        proc.stdin.end(typeof data === 'string' ? data : JSON.stringify(data))
      })
      assert.doesNotMatch(
        result.stdout + result.stderr,
        /test-(lin|song)-device|fixture-wechat-token/,
      )
      assert.equal(result.code, expected, result.stderr)
      return result
    }
    async function service() {
      const svc = await startAgentService(dir)
      assert.ok(svc)
      active.add(svc.close)
      return {
        ...svc,
        close: async () => {
          active.delete(svc.close)
          await svc.close()
        },
      }
    }
    async function worker() {
      const child = spawn(process.execPath, ['bin/worker.mjs'], {
        ...params,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const closed = once(child, 'close')
      const stop = async (signal = 'SIGTERM') => {
        active.delete(stop)
        child.kill(signal)
        return closed
      }
      active.add(stop)
      const ready = await Promise.race([
        once(child.stdout, 'data', { signal: AbortSignal.timeout(8000) }).then(([msg]) =>
          msg.toString(),
        ),
        closed.then(() => ''),
      ])
      assert.match(ready, /已启动/)
      return stop
    }
    return {
      dir,
      config,
      socket,
      service,
      worker,
      run,
      configure: (extra = {}, flags, code) =>
        run('bin/configure.mjs', { url, member: id, token, ...extra }, flags, code),
      cli: async (command) => JSON.parse((await run(client, command)).stdout),
      call: (command) => invoke(command, dir),
    }
  }
  return [device(members[0]), device(members[1], true)]
}

test('invalid setup input is rejected without echoing private JSON or URLs', async (t) => {
  const [lin] = await setup(t)
  const malformed = await lin.run(
    'bin/configure.mjs',
    '{"token":"test-lin-device","url":BAD}',
    [],
    1,
  )
  const invalid = await lin.configure({ url: 'test-lin-device' }, [], 1)
  for (const result of [malformed, invalid]) {
    assert.equal(result.stdout, '')
    assert.doesNotMatch(result.stderr, /file:\/\/|SyntaxError|TypeError/)
  }
  assert.equal(existsSync(lin.config), false)
})

test('missing and malformed worker configuration never echoes file contents or stack traces', async (t) => {
  const [lin] = await setup(t)
  const missing = await lin.run('bin/worker.mjs', '', [], 1)
  mkdirSync(lin.dir, { recursive: true, mode: 0o700 })
  writeFileSync(lin.config, '{"token":"test-lin-device","url":BAD}', { mode: 0o600 })
  const broken = await lin.run('bin/worker.mjs', '', [], 1)
  for (const result of [missing, broken]) {
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /未启动/)
    assert.doesNotMatch(result.stderr, /file:\/\/|SyntaxError|TypeError|wands-uds-/)
  }
  assert.equal(existsSync(lin.socket), false)
})

test('a linked skill reports a missing service and works unchanged when the service starts', async (t) => {
  const [lin] = await setup(t)
  mkdirSync(lin.dir, { recursive: true, mode: 0o700 })
  const link = join(lin.dir, 'linked-skill')
  symlinkSync(join(project, 'skills/wands-collaboration'), link)
  const script = join(link, 'scripts/client.mjs')
  const missing = await lin.run(script, { op: 'status' }, [], 1)
  assert.equal(missing.stdout, '')
  assert.match(missing.stderr, /尚未接通/)
  assert.doesNotMatch(missing.stderr, /file:\/\/|agent\.sock|wands-uds-/)
  await lin.configure()
  await lin.service()
  const response = await lin.run(script, { op: 'status' })
  assert.equal(JSON.parse(response.stdout).member, 'lin')
  const imported = await lin.run(
    '--input-type=module',
    `
    import { invoke } from './skills/wands-collaboration/scripts/client.mjs'
    console.log((await invoke({op:'status'})).member)
  `,
    ['-'],
  )
  assert.equal(imported.stdout.trim(), 'lin')
})

test('setup verifies the relay identity before persisting private configuration', async (t) => {
  const [lin, song] = await setup(t)
  assert.equal(await startAgentService(lin.dir), null)
  await assert.rejects(lin.call({ op: 'status' }), /尚未接通/)
  await lin.configure({ member: 'song' }, [], 1)
  await lin.configure({ token: 'bad-device' }, [], 1)
  await lin.configure({}, ['--bind-wechat'], 1)
  await song.configure({}, ['--bind-wechat'], 1)
  assert.equal(existsSync(lin.config), false)
  assert.equal(existsSync(song.config), false)
  await lin.configure({ wechatBinding: sessionKey(account), bindWeChat: true, notifyBark: true })
  assert.equal(statSync(lin.config).mode & 0o777, 0o600)
  const saved = readFileSync(lin.config, 'utf8')
  assert.doesNotMatch(saved, /wechatBinding|bindWeChat|notifyBark/)
  await lin.configure({ member: 'song' }, [], 1)
  assert.equal(readFileSync(lin.config, 'utf8'), saved)
  chmodSync(lin.config, 0o644)
  await assert.rejects(startAgentService(lin.dir), /仅本人/)
  assert.equal(existsSync(lin.socket), false)
})

test('a token for another identity cannot sync or submit through the local socket', async (t) => {
  const [lin, song] = await setup(t)
  await lin.configure()
  await song.configure()
  const config = JSON.parse(readFileSync(lin.config, 'utf8'))
  config.token = 'test-song-device'
  writeFileSync(lin.config, JSON.stringify(config))
  await lin.service()
  await song.service()
  await assert.rejects(lin.call({ op: 'sync' }), /身份不匹配/)
  await assert.rejects(
    lin.call({
      op: 'request',
      key: 'wrong-identity',
      to: 'song',
      text: 'test',
    }),
    /身份不匹配/,
  )
  assert.equal((await lin.call({ op: 'status' })).online, false)
  assert.deepEqual(await song.call({ op: 'list' }), [])
})

test('the CLI socket rejects duplicate launches and preserves other files', async (t) => {
  const [lin] = await setup(t)
  await lin.configure()
  writeFileSync(lin.socket, 'keep')
  await assert.rejects(startAgentService(lin.dir), /占用/)
  assert.equal(readFileSync(lin.socket, 'utf8'), 'keep')
  rmSync(lin.socket)
  const svc = await lin.service()
  assert.equal(statSync(lin.socket).mode & 0o777, 0o600)
  await assert.rejects(startAgentService(lin.dir), /已有协作服务/)
  assert.deepEqual(await lin.cli({ op: 'members', query: '小宋' }), [
    { id: 'song', name: '小宋', aliases: [] },
  ])
  await assert.rejects(lin.call({ op: 'not-an-operation' }), /未知/)
  await lin.run(client, '{bad-json', [], 1)
  const code = await new Promise((resolve, reject) => {
    const req = request({ socketPath: lin.socket, method: 'POST', path: '/tool' }, (res) => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end(JSON.stringify({ op: 'members' }))
  })
  assert.equal(code, 400)
  await svc.close()
  assert.equal(existsSync(lin.socket), false)
  await lin.run(client, { op: 'status' }, [], 1)
})

test('legacy pairing options cannot authorize WeChat or overwrite a custom configuration', async (t) => {
  const [lin] = await setup(t)
  await lin.configure({ skillRoots: [] })
  writeFileSync(join(lin.dir, 'account.json'), JSON.stringify(account), { mode: 0o600 })
  const clean = configAt(lin.dir)
  const legacy = JSON.stringify({ ...clean, wechatBinding: sessionKey(account), notifyBark: true })
  writeFileSync(lin.config, legacy)
  await lin.configure({}, ['--bind-wechat'], 1)
  assert.equal(readFileSync(lin.config, 'utf8'), legacy)
  assert.deepEqual(configAt(lin.dir), clean)
  const svc = await lin.service()
  assert.equal(svc.forWeChat, undefined)
  assert.equal((await svc.call({ op: 'status' })).member, 'lin')
  assert.equal(typeof svc.chat.hasPending, 'function')
  await svc.close()
  assert.equal(readFileSync(lin.config, 'utf8'), legacy)
})

test('two real command-line clients complete an owner decision, recover a killed worker and keep the receipt', async (t) => {
  const [lin, song] = await setup(t)
  await lin.configure()
  await song.configure()
  const stop = await lin.worker()
  await song.service()
  assert.deepEqual((await song.cli({ op: 'skills' })).skills, [])
  const cmd = {
    op: 'request',
    to: 'song',
    text: '请确认收到了这条消息。',
    skill: 'test.unregistered',
    key: 'test-request-123',
    allowContact: true,
  }
  const created = await lin.cli(cmd)
  assert.equal(created.from, 'lin')
  assert.equal(created.to, 'song')
  assert.equal(created.status, 'submitted')
  await song.cli({ op: 'sync' })
  const [notice] = await song.cli({ op: 'notices' })
  assert.equal(notice.id, created.id)
  assert.equal(notice.kind, 'decision')
  assert.deepEqual(await stop('SIGKILL'), [null, 'SIGKILL'])
  const response = { op: 'respond', id: notice.id, version: notice.version }
  // A missing handler must never run, even with one-time approval. An owner
  // can still answer the original request with an explicit text response.
  await song.run(client, { ...response, action: 'allow' }, [], 1)
  const answered = await song.cli({ ...response, action: 'complete', text: '已收到。' })
  assert.equal(answered.status, 'completed')
  assert.equal(answered.history.at(-1).text, '已收到。')
  const restart = await lin.worker()
  await lin.cli({ op: 'sync' })
  const [result] = await lin.cli({ op: 'notices' })
  assert.equal(result.id, created.id)
  assert.equal(result.kind, 'result')
  const replay = await lin.cli(cmd)
  assert.equal(replay.id, created.id)
  assert.equal(replay.status, 'completed')
  assert.equal(replay.history.at(-1).text, '已收到。')
  assert.equal(replay.history.filter((h) => h.action === 'complete').length, 1)
  assert.equal((await lin.cli({ op: 'list', direction: 'out' })).length, 1)
  await lin.cli({ op: 'seen', id: result.id, version: result.version })
  assert.deepEqual(await lin.call({ op: 'notices' }), [])
  assert.deepEqual(await restart(), [0, null])
  assert.equal(existsSync(lin.socket), false)
})

const rpc = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
const initialize = rpc(0, 'initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'test-agent', version: '1' },
})
const initialized = rpc(undefined, 'notifications/initialized')
const tool = (id, args, name = 'wands_collaboration') =>
  rpc(id, 'tools/call', { name, arguments: args })

test('MCP negotiates over open stdio and uses the same local inbox as the CLI', async (t) => {
  const [lin, song] = await setup(t)
  const adapter = spawn(process.execPath, [mcp], {
    cwd: project,
    env: { HOME: song.dir, WANDS_BRIDGE_HOME: song.dir },
    timeout: 8000,
  })
  const closed = once(adapter, 'close')
  t.after(async () => {
    adapter.kill()
    await closed
  })
  let errors = ''
  adapter.stderr.setEncoding('utf8').on('data', (chunk) => {
    errors += chunk
  })
  const lines = createInterface({ input: adapter.stdout, crlfDelay: Infinity })[
    Symbol.asyncIterator
  ]()
  async function exchange(message, id) {
    adapter.stdin.write(message)
    const { done, value } = await lines.next()
    assert(!done, errors || 'MCP ended before replying')
    assert.doesNotMatch(value, /test-(lin|song)-device|fixture-wechat-token|wands-uds-/)
    const response = JSON.parse(value)
    assert.equal(response.jsonrpc, '2.0')
    assert.equal(response.id, id)
    assert.equal(response.error, undefined)
    return response.result
  }
  async function call(id, args) {
    const result = await exchange(tool(id, args), id)
    assert(!result.isError, result.content[0].text)
    assert.equal(result.content[0].type, 'text')
    return JSON.parse(result.content[0].text)
  }
  const info = await exchange(initialize, 0)
  assert.equal(info.protocolVersion, '2025-06-18')
  assert(info.capabilities.tools)
  assert(info.serverInfo.name)
  const list = await exchange(initialized + rpc('tools', 'tools/list'), 'tools')
  const registered = list.tools.find((item) => item.name === 'wands_collaboration')
  assert.equal(registered.inputSchema.type, 'object')
  assert(registered.inputSchema.required.includes('op'))
  assert(registered.inputSchema.properties.op.enum.includes('request'))
  assert.equal(Object.hasOwn(registered.inputSchema.properties, 'continue'), false)
  const offline = await exchange(tool(1, { op: 'status' }), 1)
  assert.equal(offline.isError, true)
  assert.match(offline.content[0].text, /尚未接通/)

  await song.configure()
  await song.service()
  await lin.configure()
  await lin.service()
  assert.equal((await call(2, { op: 'status' })).member, 'song')
  assert.deepEqual(await call(3, { op: 'members', query: '小林' }), [
    { id: 'lin', name: '小林', aliases: [] },
  ])
  const cmd = {
    op: 'request',
    key: 'mcp-request-1',
    to: 'lin',
    text: '第一行\n第二行',
    allowContact: true,
  }
  const request = await call(4, cmd)
  assert.equal(request.from, 'song')
  assert.equal((await song.cli(cmd)).id, request.id)
  await lin.call({ op: 'sync' })
  const [notice] = await lin.cli({ op: 'notices' })
  assert.equal(notice.id, request.id)
  assert.equal(notice.kind, 'decision')
  await lin.call({
    op: 'respond',
    id: notice.id,
    version: notice.version,
    action: 'complete',
    text: '收到。',
  })
  const receipt = await call(5, { op: 'inspect', id: request.id })
  assert.equal(receipt.status, 'completed')
  assert.equal(receipt.history.at(-1).text, '收到。')
  const failure = await exchange(tool(6, { ...cmd, text: '重复使用相同的提交键' }), 6)
  assert.equal(failure.isError, true)
  assert.equal((await call(7, { op: 'list' })).length, 1)
  adapter.stdin.end()
  assert.deepEqual(await closed, [0, null])
  assert.equal((await lines.next()).done, true)
  assert.doesNotMatch(errors, /test-(lin|song)-device|fixture-wechat-token|wands-uds-/)
})

test('MCP handles bad frames, ignores notifications and does not dispatch another tool', async (t) => {
  const [, song] = await setup(t)
  await song.configure()
  await song.service()
  const command = {
    op: 'request',
    key: 'mcp-must-not-submit',
    to: 'lin',
    text: 'should never be submitted',
    allowContact: true,
  }
  const invalidIds = [null, false, [], {}, 1.5, Number.MAX_SAFE_INTEGER + 1]
  const input = [
    tool('early', command),
    initialize,
    initialized,
    rpc('ping', 'ping'),
    '{"token":"test-song-device","broken":}\n',
    rpc('unknown', 'unknown/method'),
    tool(undefined, command),
    ...invalidIds.map((id) => tool(id, command)),
    tool('wrong-tool', command, 'other_tool'),
    tool('local-plan', { ...command, continue: {} }),
    tool('read-only', command, 'wands_lookup'),
    tool('lookup', { op: 'status' }, 'wands_lookup'),
    tool('wrong-op', { ...command, op: 'unsupported' }),
    tool('ok', { op: 'status' }),
  ].join('')
  const { stdout } = await song.run(mcp, input)
  const messages = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const byId = new Map(messages.map((msg) => [msg.id, msg]))
  assert.equal(messages.length, 11 + invalidIds.length)
  assert.equal(byId.get('early').error.code, -32002)
  assert.deepEqual(byId.get('ping').result, {})
  const invalid = messages.filter((msg) => msg.id === null)
  assert.equal(invalid.filter((msg) => msg.error.code === -32700).length, 1)
  assert.equal(invalid.filter((msg) => msg.error.code === -32600).length, invalidIds.length)
  assert.equal(byId.get('unknown').error.code, -32601)
  assert.equal(byId.get('wrong-tool').error.code, -32602)
  assert.equal(byId.get('local-plan').error.code, -32602)
  assert.equal(byId.get('wrong-op').error.code, -32602)
  assert.equal(byId.get('read-only').error.code, -32602)
  assert.equal(JSON.parse(byId.get('lookup').result.content[0].text).member, 'song')
  assert.equal(JSON.parse(byId.get('ok').result.content[0].text).member, 'song')
  assert.deepEqual(await song.call({ op: 'list' }), [])
})

test('MCP distinguishes invoking from learning, an explicitly copied version survives withdrawal', async (t) => {
  const [lin, song] = await setup(t)
  const root = join(song.dir, 'private-skills')
  const skill = 'test-write'
  const pkg = join(root, skill)
  mkdirSync(pkg, { recursive: true })
  writeFileSync(
    join(pkg, 'SKILL.md'),
    '---\nname: test-write\ndescription: 演示写入\n---\nprivate-manual\n',
  )
  await lin.configure({ skillRoots: [] })
  await song.configure({ skillRoots: [root] })
  await lin.service()
  await song.service()
  async function call(cmd, device = song) {
    const write = ['publish', 'learn'].includes(cmd.op)
    const { stdout } = await device.run(
      mcp,
      initialize + initialized + tool(1, cmd, write ? 'wands_collaboration' : 'wands_lookup'),
    )
    const { result, error } = JSON.parse(stdout.trim().split('\n').at(-1))
    assert.equal(error, undefined)
    if (result.isError) throw Error(result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  assert.deepEqual(await call({ op: 'installed' }), [
    { id: skill, description: '演示写入', state: 'unpublished', local_run_only: false },
  ])
  assert.deepEqual(await lin.cli({ op: 'discover' }), [])
  const options = {
    skill,
    scope: 'all',
    description: '演示',
    local_run_only: true,
    permissions: { network: true, writeRoots: [] },
  }
  const preview = await call({ op: 'preview', ...options })
  assert.deepEqual(preview.audience, ['lin'])
  assert.deepEqual(preview.permissions, options.permissions)
  assert.equal(preview.local_run_only, true)
  assert.match(preview.impact.join(' '), /反复调用/)
  assert.doesNotMatch(JSON.stringify(preview), /private-manual/)
  const grant = await call({ op: 'publish', ...options, confirmation: preview.confirmation })
  assert.equal(grant.state, 'active')
  assert.deepEqual(await lin.cli({ op: 'discover' }), [
    {
      owner: 'song',
      id: skill,
      description: '演示',
      scope: 'all',
      local_run_only: true,
      revision: grant.revision,
      until: null,
    },
  ])
  const local = { op: 'learn', owner: 'song', skill, revision: grant.revision }
  await assert.rejects(call(local, lin))
  assert.deepEqual(await call({ op: 'learned' }, lin), [])
  const portable = { ...options, local_run_only: false }
  const proposal = await call({ op: 'preview', ...portable })
  assert.equal(proposal.local_run_only, false)
  const revised = await call({ op: 'publish', ...portable, confirmation: proposal.confirmation })
  const [entry] = await call({ op: 'discover' }, lin)
  assert.equal(entry.local_run_only, false)
  assert.equal(entry.revision, revised.revision)
  assert.notEqual(entry.revision, grant.revision)
  assert.doesNotMatch(JSON.stringify(entry), /private-manual|private-skills/)
  const ref = { owner: entry.owner, skill: entry.id, revision: entry.revision }
  const saved = await call({ op: 'learn', ...ref }, lin)
  assert.equal(saved.packageHash, entry.packageHash)
  assert.deepEqual(saved.files, ['SKILL.md'])
  assert.deepEqual(await call({ op: 'installed' }, lin), [])
  assert.deepEqual(await call({ op: 'list' }, lin), [])
  const off = { skill, scope: 'off' }
  const { confirmation } = await call({ op: 'preview', ...off })
  assert.equal((await call({ op: 'publish', ...off, confirmation })).state, 'off')
  assert.deepEqual(await lin.cli({ op: 'discover' }), [])
  const copy = await call({ op: 'learned', ...ref }, lin)
  assert.equal(copy.file, 'SKILL.md')
  assert.match(copy.text, /private-manual/)
})
