import { request } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
const root =
  process.env.WANDS_BRIDGE_HOME || join(homedir(), 'Library/Application Support/WANDS-Bridge-Codex')
export function invoke(command, dir = root) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: join(dir, 'agent.sock'),
        path: '/tool',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Wands-Agent': '1' },
        signal: AbortSignal.timeout(45000),
      },
      (res) => {
        const data = []
        res.on('data', (x) => data.push(x))
        res.on('error', reject)
        res.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(data).toString('utf8'))
            if (res.statusCode !== 200) return reject(Error(body.error))
            resolve(body.result)
          } catch {
            reject(Error('没有收到有效的本机回执。'))
          }
        })
      },
    )
    req.on('error', (e) =>
      reject(
        Error(
          ['ENOENT', 'ECONNREFUSED'].includes(e.code)
            ? '本机尚未接通 WANDS 协作服务，请确认绑定和启动状态。'
            : '未收到本机回执，请先核对委托，勿重复提交。',
        ),
      ),
    )
    req.end(JSON.stringify(command))
  })
}
import { pathToFileURL } from 'node:url'
import { existsSync, realpathSync } from 'node:fs'
if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  try {
    let raw = ''
    process.stdin.setEncoding('utf8')
    for await (const s of process.stdin) {
      raw += s
      if (raw.length > 60000) throw Error('请求过大。')
    }
    console.log(JSON.stringify(await invoke(JSON.parse(raw)), null, 2))
  } catch (e) {
    console.error(e instanceof SyntaxError ? '需要一条 JSON 工具调用。' : e.message)
    process.exitCode = 1
  }
}
