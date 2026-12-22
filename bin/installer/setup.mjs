import { randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { checkCodex } from './codex.mjs'
import { fail, label, macService, url, waitForService } from './mac.mjs'
import { fingerprint, prepareDependencies, skillName, skillPath, sourceHash } from './package.mjs'

const mkdir = (dir) => mkdirSync(dir, { recursive: true, mode: 0o700 })
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const stat = (file) => lstatSync(file, { throwIfNoEntry: false })
const digest = (file) => (stat(file) ? fingerprint(file) : null)
const conflict = () =>
  fail('CONFLICT', '发现其他服务、手动安装或本地修改，未覆盖。请用 doctor 检查。')

export function paths(home) {
  const root = join(home, 'Library/Application Support/YunGuo')
  return {
    home,
    root,
    managed: join(root, 'installer'),
    skill: join(home, '.codex/skills', skillName),
    plist: join(home, 'Library/LaunchAgents', label + '.plist'),
  }
}

function removeRelease(p, id) {
  if (!/^release-[a-f0-9-]{36}$/.test(id ?? '')) return
  const dir = join(p.managed, id)
  if (!stat(dir)?.isDirectory()) return
  // Only clean directories created and marked by this installer. Never touch
  // the data store or manually installed releases under runtime/.
  try {
    if (readFileSync(join(dir, '.managed'), 'utf8') === id)
      rmSync(dir, { recursive: true, force: true })
  } catch {
    /* optional cleanup must not undo a successful activation */
  }
}

function current(paths) {
  const file = join(paths.managed, 'installation.json')
  if (!stat(file)) return null
  const data = read(file)
  if (!/^release-[a-f0-9-]{36}$/.test(data.id) || typeof data.version !== 'string') conflict()
  const dir = join(paths.managed, data.id)
  if (stat(dir)?.isSymbolicLink()) conflict()
  return { ...data, dir, server: join(dir, 'server.mjs') }
}

function exclusive(dir) {
  mkdir(dir)
  const lock = join(dir, 'install.lock')
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
    const owner = Number(readFileSync(lock, 'utf8'))
    if (Number.isSafeInteger(owner) && owner > 0) {
      try {
        process.kill(owner, 0)
      } catch (error) {
        if (error.code === 'ESRCH') {
          rmSync(lock)
          writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
          return () => rmSync(lock, { force: true })
        }
      }
    }
    fail('LOCKED', '已有云果安装流程正在运行，请等待它完成。')
  }
  return () => rmSync(lock, { force: true })
}

function outcome(action, state, codex, service, open) {
  const result = {
    ok: true,
    action,
    version: state.release,
    codex: codex.version,
    wechat: state.wechat,
    wands: state.wands,
    needsPairing: !state.paired,
    url,
  }
  if (!state.paired && open) {
    try {
      service.open()
      result.opened = true
    } catch {
      result.opened = false
    }
  }
  result.message = state.paired
    ? '服务已运行，原微信连接已保留。'
    : result.opened
      ? '已打开微信配对页，请扫码确认。'
      : '服务已运行，请打开 ' + url + ' 扫码连接微信。'
  return result
}

function validManual(job, state, pkg, skillDigest) {
  if (
    !job?.submitted ||
    !state?.release ||
    !isAbsolute(job.node || '') ||
    !isAbsolute(job.server || '') ||
    !job.server.endsWith('/server.mjs')
  )
    return false
  const src = dirname(job.server)
  try {
    const info = read(join(src, 'package.json'))
    return (
      info.name === pkg.name &&
      info.version === state.release &&
      (!skillDigest || digest(join(src, skillPath)) === skillDigest)
    )
  } catch {
    return false
  }
}

function assertIdle(state) {
  if (state?.busy) fail('BUSY', '正在处理消息、协作、登录或配对，请结束后再试。')
}

// Build and verify before stopping anything. Switch only installer-owned paths.
// Keep the previous release and restore the original login job on failed startup.
async function switchRelease({ paths: p, service, job, next, previous, staged, initial }) {
  const transaction = join(p.managed, 'backup-' + randomUUID())
  const undo = []
  function swap(path, from) {
    let saved
    mkdir(dirname(path))
    if (stat(path)) {
      saved = join(transaction, String(undo.length))
      renameSync(path, saved)
      undo.push(() => renameSync(saved, path))
    }
    if (from) {
      renameSync(from, path)
      undo.push(() => renameSync(path, from))
    }
    return saved
  }
  mkdir(transaction)
  let restarting = false,
    preserve = false
  try {
    const state = await service.probe(true)
    if (
      state?.foreign ||
      service.job()?.server !== job?.server ||
      digest(p.skill) !== initial.skill ||
      digest(p.plist) !== initial.plist
    )
      conflict()
    assertIdle(state)
    if (job) {
      undo.push(async () => {
        if (!service.job()) service.resume(job)
        if (state?.release) await waitForService(service, state.release, job.server)
      })
      await service.stop()
    } else if (state) conflict()
    swap(p.plist, next && join(staged, 'agent.plist'))
    const saved = swap(
      p.skill,
      next ? join(staged, skillName) : previous.originalSkill && join(p.managed, 'original-skill'),
    )
    swap(join(p.managed, 'installation.json'), next && join(staged, 'installation.json'))
    if (!next) {
      removeRelease(p, previous.id)
      removeRelease(p, previous.previousId)
      return {
        ok: true,
        action: 'uninstalled',
        message: '已移除云果服务、登录启动项和托管技能，保留本机数据。',
      }
    }
    if (next.originalSkill && !previous) {
      const original = join(p.managed, 'original-skill')
      if (stat(original)) conflict()
      renameSync(saved, original)
      undo.push(() => renameSync(original, saved))
    }
    restarting = true
    service.start()
    const result = await waitForService(service, next.version, join(staged, 'server.mjs'))
    if (!service.client(p.skill, p.home)) fail('CLIENT', '本机协作客户端未就绪。')
    removeRelease(p, previous?.previousId)
    return result
  } catch (error) {
    try {
      if (restarting && service.job()?.server === join(staged, 'server.mjs')) await service.stop()
      for (const rollback of undo.reverse()) await rollback()
    } catch {
      preserve = true
      fail('ROLLBACK', '切换未完成，原文件保留在 ' + transaction + '。请检查启动项和服务状态。')
    }
    if (error.code === 'BUSY' || error.code === 'CONFLICT') throw error
    fail('START_FAILED', '切换失败，已回退本次改动。请检查 macOS 后台项目权限和端口 17326。')
  } finally {
    if (!preserve) {
      try {
        rmSync(transaction, { recursive: true, force: true })
      } catch {
        /* keep backup */
      }
    }
  }
}

export async function setup({
  action = 'install',
  open = true,
  source,
  env = process.env,
  service = macService(paths(env.HOME).plist),
  check = checkCodex,
  prepare = prepareDependencies,
}) {
  const home = env.HOME,
    p = paths(home)
  if (env.CODEX_HOME && resolve(env.CODEX_HOME) !== join(home, '.codex'))
    fail('CUSTOM_HOME', '当前仅支持默认的 ~/.codex 目录，请在同一用户的默认 Codex 环境中安装。')
  if (Buffer.byteLength(join(p.root, 'login.sock')) > 103)
    fail('HOME_TOO_LONG', '个人目录路径过长，无法建立 macOS 本机通信套接字。')
  if (stat(p.root)?.isSymbolicLink() || stat(p.managed)?.isSymbolicLink()) conflict()
  const releaseLock = action === 'doctor' ? () => {} : exclusive(p.managed)
  let staged
  try {
    const pkg = read(join(source, 'package.json'))
    const previous = current(p)
    const job = service.job(),
      state = await service.probe()
    const initial = { skill: digest(p.skill), plist: digest(p.plist) }
    const owned = previous && job?.server === previous.server && job?.path === p.plist
    const manual = !previous && !initial.plist && validManual(job, state, pkg, initial.skill)
    if (action === 'doctor') {
      const codex = await check({ env })
      const checks = {
        service: !!state?.release && !!job && !!(owned || manual),
        skill:
          !!initial.skill &&
          (manual || initial.skill === (previous?.skillHash ?? digest(join(source, skillPath)))),
        loginItem: !!previous && initial.plist === previous.plistHash,
        autoRestart: !!(owned && job.keepAlive && initial.plist === previous.plistHash),
        current: state?.release === pkg.version,
      }
      if (checks.service && checks.skill && checks.loginItem)
        checks.client = service.client(p.skill, p.home)
      const ok =
        checks.service && checks.skill && (!previous || (checks.loginItem && checks.client))
      return {
        ok,
        action,
        code: ok ? 'OK' : state?.foreign ? 'PORT_IN_USE' : 'CHECK_INSTALL',
        checks,
        codex: codex.version,
        version: state?.release,
        wechat: state?.wechat,
        wands: state?.wands,
        needsPairing: state?.paired === false,
        message: ok
          ? !checks.current
            ? '服务可用，当前运行版本与安装包不同。'
            : manual
              ? '原有手动安装可用，未改动启动方式。'
              : 'Codex、服务和协作技能可用。'
          : '未检测到完整安装，请检查服务、技能目录和登录启动项。',
      }
    }
    if (action === 'uninstall' && !previous)
      return {
        ok: true,
        action: 'unchanged',
        message: '没有由安装器管理的云果，未更改任何服务或技能。',
      }
    if (state?.foreign || (state && !job))
      fail('PORT_IN_USE', '端口 17326 已被占用，未停止占用进程。')
    if (previous) {
      if (
        (job && !owned) ||
        (initial.plist && initial.plist !== previous.plistHash) ||
        (initial.skill && initial.skill !== previous.skillHash)
      )
        conflict()
    } else {
      if (initial.plist || (job && !(manual && action === 'upgrade'))) conflict()
      if (initial.skill && !manual && initial.skill !== digest(join(source, skillPath))) conflict()
    }
    const change = { paths: p, job, service, initial, previous }
    if (action === 'uninstall') return await switchRelease({ ...change, next: null })
    const codex = await check({ env })
    if (
      pkg.version.localeCompare(previous?.version ?? state?.release ?? '0', 'en', {
        numeric: true,
      }) < 0
    )
      fail('DOWNGRADE', '当前运行的版本较新，请从最新代码安装。')
    // Keep Homebrew's stable executable link when it refers to this exact Node.
    const node =
      env.YUNGUO_NODE_BIN &&
      isAbsolute(env.YUNGUO_NODE_BIN) &&
      realpathSync(env.YUNGUO_NODE_BIN) === realpathSync(process.execPath)
        ? env.YUNGUO_NODE_BIN
        : process.execPath
    const hash = sourceHash(source)
    // Launch policy is outside the runtime tree. Apply template-only upgrades too.
    const itemFor = (server) => service.item({ node, binary: codex.binary, home, server })
    if (
      previous &&
      previous.hash === hash &&
      previous.binary === codex.binary &&
      previous.node === node &&
      initial.skill &&
      initial.plist &&
      owned &&
      state?.release === pkg.version &&
      existsSync(previous.server) &&
      readFileSync(p.plist, 'utf8') === itemFor(previous.server) &&
      service.client(p.skill, p.home)
    ) {
      return outcome('unchanged', state, codex, service, open)
    }
    assertIdle(state)
    const id = 'release-' + randomUUID()
    staged = join(p.managed, id)
    mkdirSync(staged, { mode: 0o700 })
    writeFileSync(join(staged, '.managed'), id, { mode: 0o600 })
    if (sourceHash(source, staged) !== hash) conflict()
    await prepare(staged, env)
    const skillHash = fingerprint(join(staged, skillPath), ['.'], join(staged, skillName))
    const item = itemFor(join(staged, 'server.mjs'))
    writeFileSync(join(staged, 'agent.plist'), item, { mode: 0o600 })
    const next = {
      id,
      hash,
      previousId: previous?.id,
      version: pkg.version,
      node,
      binary: codex.binary,
      skillHash,
      plistHash: digest(join(staged, 'agent.plist')),
      originalSkill: previous?.originalSkill ?? !!initial.skill,
    }
    writeFileSync(join(staged, 'installation.json'), JSON.stringify(next), { mode: 0o600 })
    const updated = await switchRelease({ ...change, next, staged })
    staged = undefined
    return outcome(previous || manual ? 'upgraded' : 'installed', updated, codex, service, open)
  } catch (error) {
    if (staged && error.code !== 'ROLLBACK') rmSync(staged, { recursive: true, force: true })
    throw error
  } finally {
    releaseLock()
  }
}
