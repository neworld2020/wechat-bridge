import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fail } from './mac.mjs'

export const skillName = 'yunguo-collaboration'
export const skillPath = 'skills/' + skillName
// Never install the checkout wholesale. In particular exclude .git, local state,
// npm configuration, unrelated skills, test fixtures and development dependencies.
const runtime = [
  'package.json',
  'package-lock.json',
  'server.mjs',
  'vendor/wands-auth-0.3.0.tgz',
  'relay/skill-contract.mjs',
  'lib',
  'web',
  skillPath,
]

export function fingerprint(root, files = ['.'], dest) {
  const hash = createHash('sha256')
  function visit(path) {
    const file = join(root, path)
    const info = lstatSync(file)
    if (info.isDirectory()) {
      for (const name of readdirSync(file).sort()) {
        if (name !== '.DS_Store') visit(join(path, name))
      }
      return
    }
    if (!info.isFile()) fail('UNSAFE_FILE', '安装源或技能目录中有符号链接或特殊文件，已停止。')
    const data = readFileSync(file)
    hash.update(JSON.stringify([path, data.length])).update(data)
    if (dest) {
      mkdirSync(dirname(join(dest, path)), { recursive: true, mode: 0o700 })
      copyFileSync(file, join(dest, path))
    }
  }
  files.forEach(visit)
  return hash.digest('hex')
}
export const sourceHash = (dir, dest) => fingerprint(dir, runtime, dest)

export function prepareDependencies(dir, env) {
  const npm = env.YUNGUO_NPM_BIN
  if (!npm) fail('NPM_MISSING', '未找到 npm，请通过 bash ./install.sh 安装。')
  try {
    execFileSync(npm, ['ci', '--omit=dev', '--ignore-scripts', '--no-fund', '--no-audit'], {
      cwd: dir,
      env,
      timeout: 240000,
      stdio: 'pipe',
    })
    checkModules(dir)
  } catch {
    fail('DEPENDENCIES', '依赖安装失败，请检查 npm 网络访问和磁盘空间后重试。')
  }
}

export function checkModules(dir) {
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import 'node:sqlite'; import '@wands/auth'; import 'qrcode-generator'; import 'silk-wasm'; import 'vue'; import 'yaml'; import './lib/codex.mjs'",
    ],
    { cwd: dir, stdio: 'pipe', timeout: 10000 },
  )
}
