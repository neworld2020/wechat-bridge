import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { root } from '../lib/store.mjs'
import { parseCollaborationConfig } from '../lib/wands-session.mjs'
import { relayClient, validate, ClientError } from '../lib/relay-client.mjs'
process.umask(0o077)
try {
  validate(process.argv.length === 2, '配置程序只接受标准输入，请移除额外的命令行参数。')
  const dir = process.env.WANDS_BRIDGE_HOME || root
  const config = parseCollaborationConfig(readFileSync(0, 'utf8'))
  const api = relayClient(config, new AbortController().signal)
  const me = await api('me')
  validate(me.id === config.member, '无法验证成员身份。')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'collaboration.json')
  const tmp = file + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify(config), { mode: 0o600, flag: 'wx' })
  renameSync(tmp, file)
  console.log('已核实成员并保存本机配置。重启 Bridge 后生效。')
} catch (e) {
  console.error(e instanceof ClientError ? e.message : '未能保存，请检查配置格式、目录和中转连接。')
  process.exitCode = 1
}
