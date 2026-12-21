import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createRelay } from '../relay/server.mjs'
import { createCollaboration } from '../lib/collaboration.mjs'

// Two disposable identities and an empty catalog. Only --model uses Codex,
// to interpret one private question without forwarding it to the sender.
const dir = mkdtempSync(join(tmpdir(), 'yunguo-demo-'))
const members = [
  { id: 'lin', name: '小林', token: 'demo-lin' },
  { id: 'song', name: '小宋', token: 'demo-song' },
]
const relay = createRelay({ members, dbPath: join(dir, 'relay.sqlite') })
let lin, song
try {
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const url = 'http://127.0.0.1:' + relay.address().port
  const open = (member) =>
    createCollaboration({
      dir: join(dir, member),
      config: { url, member, token: 'demo-' + member },
      ask: process.argv.includes('--model')
        ? undefined
        : async () => ({ action: 'detail', index: 1, quote: '' }),
    })
  lin = open('lin')
  song = open('song')
  const sync = (c) => c.call({ op: 'sync' })
  const inspect = (c, id) => c.call({ op: 'inspect', id })
  const decide = (c, r, action, text) =>
    c.call({ op: 'respond', id: r.id, version: r.version, action, text })
  await sync(song)
  const [member] = await lin.call({ op: 'members', query: '小宋' })
  assert.deepEqual(await lin.call({ op: 'discover', owner: member.id }), [])
  const message = {
    op: 'request',
    key: 'demo-message',
    to: member.id,
    text: '小宋，你方便聊一下吗？',
    allowContact: true,
  }
  const { id } = await lin.call(message)
  await sync(song)
  const pending = await inspect(song, id)
  assert.equal(pending.status, 'waiting_owner')
  const offer = await song.chat.offer()
  console.log('小宋收到留言　' + offer.text)
  offer.delivered()
  const detail = await song.chat.handle(
    { text: '小林刚才问了什么？', prompted: true, fresh: true },
    new AbortController().signal,
  )
  const answer = detail?.text ?? detail
  assert.match(answer, /方便聊一下/)
  assert.equal((await inspect(lin, id)).version, pending.version)
  console.log('小宋私下查看　' + answer)
  const question = await decide(song, pending, 'ask', '想聊多久？')
  assert.equal(question.status, 'waiting_sender')
  const supplemented = await decide(lin, question, 'reply', '大概五分钟。')
  assert.equal(supplemented.status, 'submitted')
  await lin.close()
  await sync(song)
  const next = await song.chat.offer()
  assert.match(next.text, /五分钟/)
  console.log('小林补充后　' + next.text)
  next.delivered()
  const result = await decide(song, await inspect(song, id), 'complete', '好，我现在方便。')
  assert.equal(result.status, 'completed')
  lin = open('lin')
  await sync(lin)
  await sync(lin)
  assert.equal((await lin.call(message)).id, id)
  const notices = await lin.call({ op: 'notices' })
  assert.equal(notices.length, 1)
  assert.equal(notices[0].id, id)
  const reply = await lin.chat.offer()
  assert.match(reply.text, /我现在方便/)
  console.log('小林重启后　' + reply.text)
  reply.delivered()
  assert.deepEqual(await lin.call({ op: 'notices' }), [])
} finally {
  await Promise.all([lin?.close(), song?.close()])
  relay.closeAllConnections()
  await new Promise((resolve) => relay.close(resolve))
  rmSync(dir, { recursive: true, force: true })
}
