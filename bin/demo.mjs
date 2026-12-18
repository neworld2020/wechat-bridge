import { once } from 'node:events'
import { mkdtempSync, copyFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { createRelay } from '../relay/server.mjs'
import { createCollaboration } from '../lib/collaboration.mjs'

// Entirely disposable identities. Only --model uses Codex, for one private question.
const dir = mkdtempSync(join(tmpdir(), 'wands-demo-'))
const sample = (name) => fileURLToPath(new URL('../examples/' + name, import.meta.url))
const report = join(dir, 'weekly.md')
const members = [
  { id: 'lin', name: '小林' },
  { id: 'song', name: '小宋' },
].map((m) => ({ ...m, groups: ['lab'], token: 'demo-' + m.id }))
const relay = createRelay({ members, dbPath: join(dir, 'relay.sqlite') })
let lin, song
try {
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const url = 'http://127.0.0.1:' + relay.address().port
  copyFileSync(sample('weekly.md'), report)
  const sender = () =>
    createCollaboration({
      dir: join(dir, 'lin'),
      config: { url, member: 'lin', token: 'demo-lin', reportDir: dir },
    })
  lin = sender()
  song = createCollaboration({
    dir: join(dir, 'song'),
    config: {
      url,
      member: 'song',
      token: 'demo-song',
      experimentsFile: sample('runs.json'),
      scopes: { 'experiment.status': 'group:lab' },
    },
    ask: process.argv.includes('--model')
      ? undefined
      : async () => ({ action: 'detail', index: 1, quote: '' }),
  })
  const sync = (c) => c.call({ op: 'sync' })
  const inspect = (c, id) => c.call({ op: 'inspect', id })
  const decide = (c, r, action, text) =>
    c.call({ op: 'respond', id: r.id, version: r.version, action, text })
  const signal = new AbortController().signal
  await sync(song)
  const [m] = await lin.call({ op: 'members', query: '小宋' })
  const [skill] = await lin.call({ op: 'discover', owner: m.id })
  assert.equal(skill.id, 'experiment.status')
  const task = {
    op: 'request',
    to: m.id,
    args: { runId: '6-332-main', version: 'v1' },
    origin: '组内周报',
    continue: { file: 'weekly.md' },
  }
  const a = await lin.call({ ...task, key: 'demo-status', skill: skill.id, text: '想要实验进度。' })
  const b = await lin.call({
    ...task,
    key: 'demo-p90',
    skill: 'experiment.p90',
    allowContact: true,
    text: '能提供定位误差的 P90 吗？',
  })
  await sync(song)
  await sync(lin)
  assert.equal((await inspect(lin, a.id)).local.state, 'applied')
  const pending = await inspect(song, b.id)
  assert.equal(pending.status, 'waiting_owner')
  console.log('小林的工作助手　进度已补入草稿。P90 在等小宋确认。')
  const offer = await song.chat.offer()
  console.log('小宋的工作助手　' + offer.text)
  offer.delivered()
  const answer = await song.chat.handle(
    { text: '小林刚才申请了什么？', prompted: true, fresh: true },
    signal,
  )
  assert.match(answer?.text, /P90/)
  assert.equal((await inspect(lin, b.id)).version, pending.version)
  console.log('私下查看　' + answer.text)
  answer.delivered()
  const question = await decide(song, pending, 'ask', '打算用在哪里？')
  assert.equal(question.status, 'waiting_sender')
  const supplemented = await decide(lin, question, 'reply', '仅用于本周的组内周报。')
  assert.equal(supplemented.status, 'submitted')
  await lin.close()
  await sync(song)
  const next = await song.chat.offer()
  console.log('补充后　' + next.text)
  next.delivered()
  const confirmation = await song.chat.handle(
    { text: '这次可以。', fresh: true, prompted: true },
    signal,
  )
  assert.equal((await inspect(song, b.id)).status, 'completed')
  console.log('小宋同意后　' + confirmation)
  lin = sender()
  await sync(lin)
  await sync(lin)
  const r = await inspect(lin, b.id)
  assert.equal(r.local.state, 'applied')
  const draft = readFileSync(report, 'utf8')
  assert.equal(draft.match(/<!-- wands-bridge /g)?.length, 2)
  assert.equal(draft.match(/1\.76/g)?.length, 1)
  console.log(
    '小林重启后　' +
      r.local.outcome +
      '\n' +
      draft
        .split('\n')
        .filter((l) => l.startsWith('- 实验'))
        .join('\n'),
  )
} finally {
  await Promise.all([lin?.close(), song?.close()])
  relay.closeAllConnections()
  await new Promise((resolve) => relay.close(resolve))
  rmSync(dir, { recursive: true, force: true })
}
