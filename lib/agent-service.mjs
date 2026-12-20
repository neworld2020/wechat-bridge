import { createServer } from 'node:http'
import { connect } from 'node:net'
import { readFileSync, existsSync, mkdirSync, chmodSync, lstatSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { skillSources } from './skill-sources.mjs'
import { runPublishedSkill } from './skill-turn.mjs'
import { createCollaboration } from './collaboration.mjs'
import { ClientError, validate } from './relay-client.mjs'
import { sessionKey } from './store.mjs'
import { pushBark } from './bark.mjs'

// Only local processes of the owning OS user can reach this socket.
// The dashboard manages the local connection only, never requests or publications.
export function configAt(dir) {
  const path = join(dir, 'collaboration.json')
  if (!existsSync(path)) return null
  const file = lstatSync(path)
  validate(
    file.isFile() && file.uid === process.getuid() && file.nlink === 1 && (file.mode & 0o077) === 0,
    '协作配置需仅本人可读。',
  )
  return JSON.parse(readFileSync(path, 'utf8'))
}
async function available(path) {
  if (!existsSync(path)) return
  const old = lstatSync(path)
  validate(old.isSocket() && old.uid === process.getuid(), '本机协作地址被占用。')
  const stopped = await new Promise((resolve) => {
    const net = connect(path)
    net.once('error', (err) => resolve(err.code === 'ECONNREFUSED'))
    net.once('connect', () => {
      net.end()
      resolve(false)
    })
  })
  validate(stopped, '本机已有协作服务运行。')
  if (existsSync(path) && lstatSync(path).ino === old.ino) unlinkSync(path)
}
// The sign-in listener survives replacement of the authenticated worker.
export async function serveLocal(dir, file, call) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, file)
  validate(Buffer.byteLength(path) < 103, '本机套接字路径过长，请换用较短的本地目录。')
  await available(path)
  const server = createServer({ requestTimeout: 15000 }, async (req, res) => {
    const finish = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(value))
    }
    try {
      validate(
        req.method === 'POST' && req.url === '/tool' && req.headers['x-wands-agent'] === '1',
        '无效的调用。',
      )
      const chunks = []
      let size = 0
      for await (const block of req) {
        size += block.length
        validate(size <= 60000, '请求过大。')
        chunks.push(block)
      }
      const command = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const agent = new AbortController()
      res.once('close', () => agent.abort())
      const result = await call(command, req.headers['x-wands-turn'], agent.signal)
      finish(200, { result })
    } catch (e) {
      if (e instanceof ClientError) finish(e.status, { error: e.message })
      else finish(503, { error: '无法确认操作结果，请先检查协作服务和最新状态。' })
    }
  })
  try {
    await new Promise((ok, fail) => {
      server.once('error', fail)
      server.listen(path, ok)
    })
    chmodSync(path, 0o600)
  } catch (e) {
    server.close()
    throw e
  }
  return () =>
    new Promise((resolve) => {
      server.close(resolve)
      server.closeAllConnections()
    })
}

export async function startAgentService(
  dir,
  account = () => null,
  { runSkill = runPublishedSkill, onConnection } = {},
) {
  const config = configAt(dir)
  if (!config) return null
  const bound = (a) => a && config.wechatBinding && config.wechatBinding === sessionKey(a)
  const client = createCollaboration({
    config,
    dir,
    sources: skillSources(
      config.skillRoots ?? [
        join(homedir(), '.codex', 'skills'),
        join(homedir(), '.agents', 'skills'),
      ],
    ),
    runSkill,
    onConnection,
    notify: async (n, signal) => {
      const a = account()
      if (!bound(a) || !a.bark || !config.notifyBark) return
      return pushBark(
        a.bark,
        'WANDS · 协作更新',
        '有 ' + n + ' 项协作更新，回微信发消息或问工作助手即可查看。',
        signal,
      )
    },
  })
  let closeSocket
  try {
    closeSocket = await serveLocal(dir, 'agent.sock', (command) => client.call(command))
    client.start()
  } catch (e) {
    await closeSocket?.()
    await client.close()
    throw e
  }
  return {
    forWeChat: (a) => (bound(a) ? client.chat : undefined),
    call: client.call,
    close: async () => {
      await Promise.all([closeSocket(), client.close()])
    },
  }
}
