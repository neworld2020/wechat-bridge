import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

const run = promisify(execFile)
const messages = {
  CODEX_MISSING:
    '找不到可执行的 Codex。请安装带 Codex 的桌面应用，或用 YUNGUO_CODEX_BIN 指定可执行文件的绝对路径。',
  CODEX_LOGIN: '请先在这台 Mac 上登录 Codex，再重试。无需在聊天中发送密码或令牌。',
  CODEX_INCOMPATIBLE:
    'Codex 检查失败。请确认 Codex 可正常启动且支持 App Server 的 project/list，更新后重试。',
}
const failure = (code) => Object.assign(new Error(messages[code]), { code })

function findBinary(env) {
  const candidates = env.YUNGUO_CODEX_BIN
    ? [env.YUNGUO_CODEX_BIN]
    : [
        ...['/Applications', join(env.HOME, 'Applications')].flatMap((dir) => [
          join(dir, 'ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'),
          join(dir, 'Codex.app/Contents/Resources/codex'),
        ]),
        ...(env.PATH || '')
          .split(':')
          .filter(isAbsolute)
          .map((dir) => join(dir, 'codex')),
      ]
  const binary = candidates.find((file) => {
    if (!isAbsolute(file)) return false
    try {
      accessSync(file, constants.X_OK)
      return statSync(file).isFile()
    } catch {
      return false
    }
  })
  if (!binary) throw failure('CODEX_MISSING')
  return binary
}

// Probe the experimental RPC required before YunGuo can create a chat. Never
// start a thread or retain project details, login output or CLI diagnostics.
function probe(binary, options) {
  return new Promise((resolve, reject) => {
    let step = 1
    const child = execFile(binary, ['app-server', '--listen', 'stdio://'], options, (error) => {
      if (!error && step === 3) resolve()
      else reject(failure('CODEX_INCOMPATIBLE'))
    })
    const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n')
    const stop = () => child.kill('SIGKILL')
    child.stdin.on('error', stop)
    const lines = createInterface({ input: child.stdout })
    lines.on('line', (line) => {
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (msg?.method || msg?.id !== step || step === 3) return
      if (msg.error || !msg.result) return stop()
      if (step === 1) {
        step = 2
        send({ method: 'initialized', params: {} })
        send({ id: 2, method: 'project/list', params: { limit: 1 } })
      } else {
        if (!Array.isArray(msg.result.data)) return stop()
        step = 3
        child.stdin.end()
      }
    })
    send({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'yunguo', version: '0.20.2' },
        capabilities: { experimentalApi: true },
      },
    })
  })
}

export async function checkCodex({ env = process.env, timeoutMs = 10000 } = {}) {
  const binary = findBinary(env)
  // Match lib/codex.mjs. A login visible only through shell variables such
  // as CODEX_HOME or an API key won't be available to the background service.
  const options = {
    cwd: env.HOME,
    env: {
      HOME: env.HOME,
      USER: env.USER,
      PATH:
        dirname(process.execPath) +
        ':/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      LANG: 'en_US.UTF-8',
    },
    timeout: timeoutMs,
    maxBuffer: 256 * 1024,
    killSignal: 'SIGKILL',
  }
  try {
    const { stdout } = await run(binary, ['--version'], options)
    const version = stdout.trim().match(/^(?:codex(?:-cli)?\s+)?v?(\d+\.\d+\.\d+[.\w+-]*)$/)?.[1]
    if (!version) throw failure('CODEX_INCOMPATIBLE')
    await run(binary, ['login', 'status'], options).catch((error) => {
      if (error.code === 1) throw failure('CODEX_LOGIN')
      throw error
    })
    await probe(binary, options)
    return { binary, version }
  } catch (error) {
    throw failure(error.code === 'CODEX_LOGIN' ? 'CODEX_LOGIN' : 'CODEX_INCOMPATIBLE')
  }
}
