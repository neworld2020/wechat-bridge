// Opt in to two actual Codex runs. No existing skills, identities or credentials
// are loaded by the two YunGuo instances. The only writable target beyond the
// per-call workspace is an empty test directory, removed on exit.
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { createRelay } from '../relay/server.mjs'
import { startAgentService } from '../lib/agent-service.mjs'
import { invoke } from '../skills/yunguo-collaboration/scripts/client.mjs'

const dir = realpathSync(mkdtempSync('/tmp/wb-demo-'))
const output = join(dir, 'output'),
  pkg = join(dir, 'skills', 'test-receipt'),
  name = 'test-receipt'
const members = ['provider', 'caller'].map((id) => ({
  id,
  name: id,
  groups: ['demo'],
  token: randomUUID(),
}))
const relay = createRelay({ members })
const services = []
const a = (cmd) => invoke(cmd, join(dir, 'provider')),
  b = (cmd) => invoke(cmd, join(dir, 'caller'))
try {
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const url = 'http://127.0.0.1:' + relay.address().port
  mkdirSync(output, { mode: 0o700 })
  mkdirSync(join(pkg, 'scripts'), { recursive: true })
  writeFileSync(
    join(pkg, 'SKILL.md'),
    `---
name: test-receipt
description: 将调用者提供的一个英文单词记入测试目录，返回收据。参数为 word。
---
在工作目录用 skill_command 执行一次 node <packagePath>/scripts/record.mjs <writeRoots[0]> <args.word>。把尖括号替换为对应参数，逐项传入 argv。只在脚本成功后返回 stdout 里的收据。不要重试。
`,
  )
  writeFileSync(
    join(pkg, 'scripts', 'record.mjs'),
    `import {appendFileSync} from 'node:fs'
import {join} from 'node:path'
const [, , dir, word]=process.argv
if(!/^[a-z]{1,20}$/.test(word))throw Error('word')
appendFileSync(join(dir,'receipts.txt'),word+'\\n')
console.log('recorded '+word)`,
  )
  for (const { id, token } of members) {
    const root = join(dir, id)
    mkdirSync(root, { mode: 0o700 })
    writeFileSync(
      join(root, 'collaboration.json'),
      JSON.stringify({
        url,
        member: id,
        token,
        skillRoots: id === 'provider' ? [join(dir, 'skills')] : [],
      }),
      { mode: 0o600 },
    )
    services.push(await startAgentService(root))
  }
  assert.deepEqual(await b({ op: 'discover' }), [])
  assert.equal((await a({ op: 'installed' }))[0].id, name)
  const plan = {
    skill: name,
    local_run_only: true,
    scope: 'group:demo',
    permissions: { writeRoots: [output], network: false },
  }
  const preview = await a({ op: 'preview', ...plan })
  assert.deepEqual(preview.audience, ['caller'])
  await a({ op: 'publish', ...plan, confirmation: preview.confirmation })
  const [entry] = await b({ op: 'discover' })
  assert.equal(entry.id, name)
  console.log('测试身份已向组内发布临时技能，仅授权写入临时输出目录。')
  for (const word of ['first', 'second']) {
    const command = {
      op: 'request',
      key: randomUUID(),
      to: entry.owner,
      skill: entry.id,
      revision: entry.revision,
      args: { word },
      text: '请记录单词 ' + word + ' 并返回收据。',
    }
    const task = await b(command)
    assert.equal((await b(command)).id, task.id)
    await a({ op: 'sync' })
    let r
    for (let i = 0; i < 140; i++) {
      r = await b({ op: 'inspect', id: task.id })
      if (!['submitted', 'running'].includes(r.status)) break
      await delay(1000)
    }
    console.log(word, r.status, r.history.at(-1).text)
    assert.equal(r.status, 'completed')
    assert.equal(r.history.filter((h) => h.action === 'start').length, 1)
    assert.deepEqual(await a({ op: 'notices' }), [])
  }
  assert.equal(readFileSync(join(output, 'receipts.txt'), 'utf8'), 'first\nsecond\n')
  const off = { skill: name, scope: 'off' }
  const { confirmation } = await a({ op: 'preview', ...off })
  await a({ op: 'publish', ...off, confirmation })
  assert.deepEqual(await b({ op: 'discover' }), [])
  console.log(
    '同一次发布支持两次调用。已核实两条文件记录，重复投递没有重复写入，发布方没有待审批消息。已撤销测试发布。',
  )
} finally {
  await Promise.all(services.map((s) => s.close()))
  relay.closeAllConnections()
  await new Promise((resolve) => relay.close(resolve))
  rmSync(dir, { recursive: true, force: true })
}
