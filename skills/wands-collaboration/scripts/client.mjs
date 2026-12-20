import { request } from 'node:http'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const root =
  process.env.WANDS_BRIDGE_HOME || join(homedir(), 'Library/Application Support/WANDS-Bridge-Codex')

// The launcher selects the channel once. A WeChat turn never uses the desktop
// socket, even after sign-in or when its own socket is unavailable.
export function clientForArgs(args) {
  if (!args.length) return invoke
  if (
    args.length !== 2 ||
    args[0] !== '--wechat' ||
    !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(args[1])
  )
    throw Error('无效的微信会话参数。')
  const turn = args[1]
  return (command) => call(command, root, turn)
}

export function invoke(command, dir = root) {
  return call(command, dir)
}

// The desktop client and the MCP adapter share the same owner-only schema.
export const notificationKey = /^[A-Za-z0-9._-]{8,128}$/
export function validNotificationArgs(command) {
  if (command.op === 'notifications' || command.op === 'notificationStatus')
    return Object.keys(command).length === 1
  if (command.op !== 'notify') return true
  return (
    Object.keys(command).length === 3 &&
    typeof command.key === 'string' &&
    notificationKey.test(command.key) &&
    typeof command.text === 'string' &&
    command.text.trim().length > 0 &&
    command.text.length <= 2000
  )
}

// Keep routing state, device keys and addresses out of the tool response.
function publicResult(op, result) {
  const delivery = ({ wechat, bark }) => {
    if (
      !['accepted', 'rejected', 'unknown', 'missing'].includes(wechat) ||
      !['accepted', 'rejected', 'unknown', 'disabled', 'skipped'].includes(bark)
    )
      throw Error()
    return { wechat, bark }
  }
  if (op === 'notify') {
    if (typeof result.duplicate !== 'boolean') throw Error()
    return { ...delivery(result), duplicate: result.duplicate }
  }
  if (op === 'notifications')
    return result.map(({ text, created, wechat, bark }) => {
      if (typeof text !== 'string' || !Number.isSafeInteger(created)) throw Error()
      return { text, created, ...delivery({ wechat, bark }) }
    })
  if (op === 'notificationStatus') {
    const { wechat, bark, includeBody } = result
    if (![wechat, bark, includeBody].every((value) => typeof value === 'boolean')) throw Error()
    return { wechat, bark, includeBody }
  }
  return result
}

function call(command, dir, turn) {
  return new Promise((resolve, reject) => {
    const access = command?.op === 'access' || command?.op === 'login'
    if (access && Object.keys(command).length !== 1) throw Error('登录工具只接受 op。')
    if (command && !validNotificationArgs(command)) throw Error('本人通知参数无效。')
    const gateway = access || Boolean(turn)
    const req = request(
      {
        socketPath: join(dir, gateway ? 'login.sock' : 'agent.sock'),
        path: '/tool',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Wands-Agent': '1',
          ...(turn ? { 'X-Wands-Turn': turn } : {}),
        },
        // The local sign-in window stays open for up to three minutes.
        signal: AbortSignal.timeout(command?.op === 'login' ? 205000 : 45000),
      },
      (res) => {
        const data = []
        res.on('data', (x) => data.push(x))
        res.on('error', reject)
        res.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(data).toString('utf8'))
            if (res.statusCode !== 200) return reject(Error(body.error))
            if (!access) return resolve(publicResult(command?.op, body.result))
            // Only forward public authorization state, never the session.
            const { phase, authorized, name, message } = body.result
            if (typeof phase !== 'string' || typeof authorized !== 'boolean') throw Error()
            resolve({
              phase,
              authorized,
              ...(typeof name === 'string' && { name }),
              ...(typeof message === 'string' && { message }),
            })
          } catch {
            reject(Error('没有收到有效的本机回执。'))
          }
        })
      },
    )
    req.on('error', (e) => {
      const unavailable = gateway
        ? '本机尚未接通 WANDS Bridge，请先启动或更新 Bridge。'
        : '本机尚未接通 WANDS 协作服务，请确认登录和启动状态。'
      const unknown = access
        ? '未收到 WANDS 授权结果，请检查当前登录状态。'
        : command?.op === 'notify'
          ? '未收到通知回执，请先查看最近通知，勿换键重发。'
          : '未收到本机回执，请先核对操作结果，勿重复提交。'
      reject(Error(['ENOENT', 'ECONNREFUSED'].includes(e.code) ? unavailable : unknown))
    })
    req.end(JSON.stringify(command))
  })
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  try {
    const submit = clientForArgs(process.argv.slice(2))
    let raw = ''
    process.stdin.setEncoding('utf8')
    for await (const s of process.stdin) {
      raw += s
      if (raw.length > 60000) throw Error('请求过大。')
    }
    console.log(JSON.stringify(await submit(JSON.parse(raw)), null, 2))
  } catch (e) {
    console.error(e instanceof SyntaxError ? '需要一条 JSON 工具调用。' : e.message)
    process.exitCode = 1
  }
}
