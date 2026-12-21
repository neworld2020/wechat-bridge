import { mkdirSync, writeFileSync, renameSync, unlinkSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { configAt, startAgentService } from './agent-service.mjs'
import { deviceSession, revokeDevice } from './phone-login.mjs'
import { loginWands, yunGuoRelay } from './wands-session.mjs'
import { ClientError, validate } from './relay-client.mjs'

function persist(dir, config) {
  const path = join(dir, 'collaboration.json')
  if (!config) return unlinkSync(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = path + '.' + randomUUID()
  try {
    writeFileSync(tmp, JSON.stringify(config), { flag: 'wx', mode: 0o600, flush: true })
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}
const managed = (c) =>
  deviceSession(c) || (c?.url === yunGuoRelay && c.wands?.refreshToken && !c.token)
// One account owns the local agent socket. Existing administrator-managed
// configurations are never replaced by a request from the setup page.
export function wandsSettings({
  dir,
  changed,
  channels,
  signIn = loginWands,
  revoke = revokeDevice,
  start = startAgentService,
}) {
  let phase = 'disconnected',
    service = null,
    busy = false,
    name,
    member,
    closing = false
  function view() {
    return { phase, ...(name ? { name } : {}) }
  }
  async function open() {
    const config = configAt(dir)
    phase = !config ? 'disconnected' : managed(config) ? 'connecting' : 'custom'
    name = managed(config) ? config.name : undefined
    member = managed(config) ? config.member : undefined
    if (config)
      service = await start(dir, {
        channels,
        onConnection(next) {
          if (phase === 'custom' || phase === next || closing) return
          phase = next
          changed()
        },
      })
  }
  async function initialize() {
    try {
      await open()
    } catch {
      phase = 'custom'
      console.error('协作服务未启动，请检查本机配置或套接字。')
    }
  }
  async function update(action, input, beforeSwap = () => {}, device) {
    validate(!busy && !closing, '正在更新协作连接，请稍后再试。')
    busy = true
    try {
      const original = configAt(dir)
      validate(!original || managed(original), '当前协作由配置文件管理，无法从此处替换。')
      let next
      if (action === 'login') {
        validate(!original || phase === 'expired', '本机已连接协作。更换账号前请先退出。')
        // A delegated session is supplied only by the private device client,
        // never via a credential or flag in the local HTTP login payload.
        if (device) validate(deviceSession(device), '无效的手机授权。')
        const verified = device ?? (await signIn({ email: input.email, password: input.password }))
        validate(
          !original || original.member === verified.member,
          '账号已变更，请先退出原来的协作账号。',
        )
        const { token, wands, deviceExpiresAt, ...preferences } = original ?? {}
        next = { ...preferences, ...verified }
      } else {
        validate(action === 'logout', '不支持此 WANDS 操作。')
        validate(original, '请先登录个人 WANDS 账号。')
      }
      validate(!closing, '本机服务正在关闭。')
      beforeSwap()
      // Stop the previous refresh loop before reading the final refresh token.
      await service?.close()
      service = null
      let previous
      try {
        previous = configAt(dir)
        validate(
          (!original && !previous) || (managed(previous) && previous.member === original?.member),
          '本机协作已变更，请刷新后重新操作。',
        )
        persist(dir, next)
        try {
          await open()
          if (deviceSession(previous) && previous.token !== next?.token)
            await revoke(previous).catch(() => {})
        } catch (error) {
          persist(dir, previous)
          throw error
        }
      } catch (e) {
        await initialize()
        throw e
      }
    } catch (e) {
      if (e instanceof ClientError) throw e
      throw new ClientError('未能更新协作连接，请检查本机设置和网络。', 503)
    } finally {
      busy = false
    }
  }
  return {
    initialize,
    view,
    update,
    get member() {
      return member
    },
    get service() {
      return service
    },
    get busy() {
      return busy
    },
    async close() {
      closing = true
      await service?.close()
    },
  }
}
