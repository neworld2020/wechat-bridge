import { fileURLToPath } from 'node:url'
import { setup } from './installer/setup.mjs'
import { fail } from './installer/mac.mjs'

const args = process.argv.slice(2)
const json = args.includes('--json')
process.umask(0o077)
async function main() {
  if (process.platform !== 'darwin') fail('PLATFORM', '目前只支持 macOS 和 Codex。')
  if (process.getuid() === 0) fail('ROOT', '请在自己的 macOS 图形登录会话中安装，无需 sudo。')
  const operations = args.filter((arg) => arg !== '--json' && arg !== '--no-open')
  const action = operations[0] || 'install'
  if (operations.length > 1 || !['install', 'upgrade', 'doctor', 'uninstall'].includes(action))
    fail('USAGE', '请用 bash ./install.sh --help 查看用法。')
  return setup({
    action,
    open: !args.includes('--no-open'),
    source: fileURLToPath(new URL('../', import.meta.url)),
  })
}
const result = await main().catch((error) => {
  const known =
    /^(CODEX_|UNSAFE_FILE|DEPENDENCIES|NPM_MISSING|ROOT|PLATFORM|USAGE|CONFLICT|PORT_IN_USE|BUSY|LOCKED|ROLLBACK|START_FAILED|LAUNCHD|DOWNGRADE|CUSTOM_HOME|HOME_TOO_LONG)/.test(
      error.code,
    )
  return known
    ? { ok: false, code: error.code, message: error.message }
    : {
        ok: false,
        code: 'INSTALL_FAILED',
        message: '安装检查失败，请检查项目文件、磁盘空间及个人目录权限。',
      }
})
if (json) console.log(JSON.stringify(result))
else {
  const output = result.ok ? console.log : console.error
  output('YunGuo（云果）' + (result.version ? ' ' + result.version : ''))
  output(result.message)
  if (result.codex)
    output(
      'Codex ' +
        result.codex +
        ' · 微信 ' +
        (result.wechat ?? '未连接') +
        ' · WANDS ' +
        (result.wands ?? '未连接'),
    )
}
if (!result.ok) process.exitCode = 1
