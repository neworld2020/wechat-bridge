// macOS integration. No shell interpolation or inherited API keys in the login item.
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname, join } from 'node:path'

export const url = 'http://127.0.0.1:17326/'
export const label = 'hk.yunguo.web'
export function fail(code, message) {
  throw Object.assign(new Error(message), { code })
}

function run(file, args, input) {
  return execFileSync(file, args, { input, timeout: 15000, encoding: 'utf8', stdio: 'pipe' })
}

export function loginItem({ node, binary, server, home, name = label }) {
  const config = {
    Label: name,
    ProgramArguments: [node, server],
    RunAtLoad: true,
    // SIGTERM is handled as a clean shutdown. Restart even on exit 0 while
    // registered. A deliberate stop unloads the job instead of killing Node.
    KeepAlive: true,
    ThrottleInterval: 15,
    WorkingDirectory: dirname(server),
    EnvironmentVariables: {
      HOME: home,
      PATH: dirname(node) + ':/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      YUNGUO_CODEX_BIN: binary,
    },
  }
  return run('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '--', '-'], JSON.stringify(config))
}

// Only report state needed for onboarding. Never return cookies, QR codes, messages or IDs.
export async function probe(origin = url, checkLegacyJobs = false) {
  const get = (path, headers) =>
    fetch(origin + path, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(1800),
    })
  try {
    const page = await get('')
    const cookie = page.headers.get('set-cookie')?.split(';')[0]
    if (
      !page.ok ||
      !cookie?.startsWith('yunGuoSession=') ||
      !(await page.text()).includes('YunGuo')
    )
      return { foreign: true }
    const response = await get('api/state', { cookie })
    if (!response.ok) return { foreign: true }
    const { release, phase, login, wands, bot, busy } = await response.json()
    if (!release || !phase || !login?.phase) return { foreign: true }
    // Only during an explicit upgrade from a release without the busy flag.
    // Reduce the legacy response to a boolean. Never log or persist its contents.
    let legacyBusy = false
    if (checkLegacyJobs && busy === undefined && bot) {
      const old = await get('api/messages', { cookie })
      if (!old.ok) return { foreign: true }
      legacyBusy = (await old.json()).some(
        ({ codex }) =>
          ['queued', 'running', 'wake'].includes(codex?.status) ||
          ['waiting', 'sending'].includes(codex?.delivery),
      )
    }
    return {
      release,
      wechat: phase,
      paired: !!bot && phase !== 'expired',
      wands: wands?.phase,
      busy: legacyBusy || !!busy || !['idle', 'error', 'expired'].includes(login.phase),
    }
  } catch (e) {
    return e.cause?.code === 'ECONNREFUSED' ? null : { foreign: true }
  }
}

export function macService(plist, name = label, origin = url) {
  const domain = 'gui/' + process.getuid()
  const target = domain + '/' + name
  const ctl = (...args) => run('/bin/launchctl', args)
  function job() {
    let text
    try {
      text = ctl('print', target)
    } catch (e) {
      if ([3, 113].includes(e.status) || /Could not find service/.test(e.stderr || '')) return null
      fail('LAUNCHD', '无法访问当前用户的图形登录会话。请在登录 Mac 后运行。')
    }
    const path = text.match(/^\s*path = (.+)$/m)?.[1]
    const args =
      text
        .match(/arguments = \{\n([\s\S]*?)\n\s*\}/)?.[1]
        ?.trim()
        .split(/\n\s*/) || []
    return {
      path,
      keepAlive: /^\s*properties = .*\bkeepalive\b/m.test(text),
      node: args[0],
      server: args[1],
      submitted: path?.startsWith('(submitted by launchctl['),
    }
  }
  return {
    job,
    probe: (legacy) => probe(origin, legacy),
    item: loginItem,
    // Check the same socket and Node launcher that a desktop skill will use.
    // A disconnected WANDS account is a valid first-run state.
    client(skill, home) {
      try {
        const raw = execFileSync('/bin/bash', [join(skill, 'scripts/client.sh')], {
          input: '{"op":"access"}',
          env: { HOME: home, PATH: '/usr/bin:/bin' },
          timeout: 6000,
          encoding: 'utf8',
          stdio: 'pipe',
        })
        return typeof JSON.parse(raw).authorized === 'boolean'
      } catch {
        return false
      }
    },
    async stop() {
      ctl('bootout', target)
      for (let i = 0; i < 80; i++) {
        if (!job() && !(await probe(origin))) return
        await delay(150)
      }
      fail('STOP_FAILED', '原服务尚未完全退出，请稍后重试。')
    },
    start() {
      ctl('bootstrap', domain, plist)
    },
    resume(old) {
      if (old.submitted) ctl('submit', '-l', name, '--', old.node, old.server)
      else ctl('bootstrap', domain, plist)
    },
    open() {
      run('/usr/bin/open', [origin])
    },
  }
}

export async function waitForService(service, version, server) {
  for (let i = 0; i < 60; i++) {
    const state = await service.probe()
    if (state?.release === version && service.job()?.server === server) return state
    if (state?.foreign) break
    await delay(180)
  }
  fail('HEALTH_CHECK', '服务未通过启动检查，请检查端口 17326 和 macOS 后台项目权限。')
}
