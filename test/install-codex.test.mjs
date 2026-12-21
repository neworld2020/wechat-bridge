import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkCodex } from '../bin/installer/codex.mjs'

function fake(t, mode = 'ready') {
  const home = mkdtempSync(join(tmpdir(), 'yunguo codex '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const binary = join(home, 'mock codex')
  const env = {
    HOME: home,
    USER: 'fixture',
    PATH: '/should-not-be-inherited',
    CODEX_HOME: '/private-fixture',
    OPENAI_API_KEY: 'private-fixture',
    YUNGUO_CODEX_BIN: binary,
  }
  writeFileSync(
    binary,
    `#!/usr/bin/env node
const { appendFileSync } = require('node:fs')
const mode = ${JSON.stringify(mode)}
if (process.env.CODEX_HOME || process.env.OPENAI_API_KEY) process.exit(2)
const log = s => appendFileSync(process.env.HOME + '/calls', s + '\\n')
const cmd = process.argv.slice(2).join(' ')
log(cmd)
console.error('private-fixture')
if (cmd === '--version') console.log('codex-cli 0.179.0-alpha.5.1')
else if (cmd === 'login status') process.exitCode = mode === 'signed-out' ? 1 : 0
else if (cmd === 'app-server --listen stdio://') {
  const send = msg => console.log(JSON.stringify(msg))
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, id, params } = JSON.parse(line)
    log(method)
    if (method === 'initialize' && params.capabilities.experimentalApi) {
      send({ method: 'notice' })
      send({ id, result: {} })
    } else if (method === 'initialized') return
    else if (method === 'project/list' && params.limit === 1) {
      if (mode === 'missing-method') send({ id, error: { message: 'private-fixture' } })
      else if (mode === 'stall') return
      else send({ id, result: { data: [{ name: 'private-fixture' }] } })
    } else process.exit(2)
  })
} else process.exit(2)
`,
    { mode: 0o700 },
  )
  return { binary, env, calls: () => readFileSync(join(home, 'calls'), 'utf8').trim().split('\n') }
}

test('Codex preflight checks a read-only app-server session with only service credentials', async (t) => {
  const { binary, env, calls } = fake(t)
  assert.deepEqual(await checkCodex({ env }), { binary, version: '0.179.0-alpha.5.1' })
  assert.deepEqual(calls(), [
    '--version',
    'login status',
    'app-server --listen stdio://',
    'initialize',
    'initialized',
    'project/list',
  ])
})

test('an unavailable Codex override cannot silently fall back to a different CLI', async (t) => {
  const { env } = fake(t)
  env.YUNGUO_CODEX_BIN = env.HOME
  await assert.rejects(checkCodex({ env }), { code: 'CODEX_MISSING' })
})

test('Codex preflight does not launch login or echo its output when signed out', async (t) => {
  const { env, calls } = fake(t, 'signed-out')
  await assert.rejects(checkCodex({ env }), (e) => {
    assert.equal(e.code, 'CODEX_LOGIN')
    assert.doesNotMatch(e.stack, /private-fixture/)
    return true
  })
  assert.deepEqual(calls(), ['--version', 'login status'])
})

for (const mode of ['missing-method', 'stall']) {
  test('Codex preflight rejects an unusable app-server: ' + mode, { timeout: 8000 }, async (t) => {
    const { env } = fake(t, mode)
    await assert.rejects(checkCodex({ env, timeoutMs: 1200 }), (e) => {
      assert.equal(e.code, 'CODEX_INCOMPATIBLE')
      assert.doesNotMatch(e.stack, /private-fixture/)
      return true
    })
  })
}
