import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { ClientError } from './relay-client.mjs'

// This file lives outside every package and execution workspace. No tool for
// the model, the relay or the remote caller accepts its path or values.
export function secretFile(dir, namespace, skill) {
  return join(dir, 'skill-secrets', namespace, skill + '.json')
}

export function scriptEnvironment(path, names) {
  let fd
  try {
    if (realpathSync.native(path) !== path) throw Error()
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 65536 ||
      stat.mode & 0o077 ||
      stat.uid !== process.getuid()
    )
      throw Error()
    const data = JSON.parse(readFileSync(fd, 'utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error()
    const env = {}
    for (const name of names) {
      const value = data[name]
      if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw Error()
      env['WANDS_SECRET_' + name] = value
    }
    return env
  } catch {
    throw new ClientError(
      '本机密钥未就绪，请按预览中的名称配置独立的 0600 文件，不要在聊天中发送密钥。',
    )
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
