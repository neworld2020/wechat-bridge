// Opt-in smoke test. Temporary HOME and LaunchAgent, a random service label and
// a free loopback port. Never launch or stop the normal YunGuo login item.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { loginItem, macService } from '../bin/installer/mac.mjs'
import { paths, setup } from '../bin/installer/setup.mjs'
import { sourceHash } from '../bin/installer/package.mjs'

assert.equal(process.platform, 'darwin')
const home = realpathSync(mkdtempSync(join('/tmp', '云果 安装-')))
const name = 'hk.yunguo.test.' + randomUUID()
const listener = createServer().listen(0, '127.0.0.1')
await once(listener, 'listening')
const port = listener.address().port
listener.close()
assert.notEqual(port, 17326)
const { skill, plist } = paths(home)
const service = macService(plist, name, 'http://127.0.0.1:' + port + '/')
service.item = (options) => loginItem({ ...options, name })
const source = join(home, 'source')
const env = {
  HOME: home,
  USER: process.env.USER,
  PATH: process.env.PATH,
  YUNGUO_NPM_BIN: execFileSync('/usr/bin/which', ['npm'], { encoding: 'utf8' }).trim(),
  npm_config_cache: execFileSync('npm', ['config', 'get', 'cache'], { encoding: 'utf8' }).trim(),
  npm_config_offline: 'true',
}
const run = (action) =>
  setup({
    source,
    service,
    env,
    open: false,
    action,
    check: async () => ({ binary: '/usr/bin/false', version: 'fixture' }),
  })
try {
  sourceHash(fileURLToPath(new URL('../', import.meta.url)), source)
  const file = join(source, 'server.mjs')
  const content = readFileSync(file, 'utf8')
  assert.equal(content.split('port = 17326,').length, 2)
  writeFileSync(
    file,
    `import {homedir as isolatedHome} from 'node:os'
 if(isolatedHome()!==${JSON.stringify(home)})process.exit(91)
 ` + content.replace('port = 17326,', 'port = ' + port + ','),
  )
  const first = await run('install')
  assert.equal(first.action, 'installed')
  assert.equal(first.needsPairing, true)
  assert.equal(first.wechat, 'unpaired')
  const health = await run('doctor')
  assert.ok(health.ok)
  assert.equal(health.checks.autoRestart, true)
  const target = 'gui/' + process.getuid() + '/' + name
  const launch = (...args) => execFileSync('/bin/launchctl', args, { encoding: 'utf8' })
  const pid = () => launch('print', target).match(/^\s*pid = (\d+)/m)?.[1]
  // Both a handled, zero-exit SIGTERM and an abrupt exit must recover.
  // The unique launchd label can never select the user's real process.
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    const previous = pid()
    assert.ok(previous)
    launch('kill', signal, target)
    for (let attempt = 0; attempt < 110; attempt++) {
      await delay(250)
      const next = pid()
      if (next && next !== previous && (await service.probe())?.release === first.version) break
    }
    assert.ok(pid() && pid() !== previous)
    assert.equal((await run('doctor')).checks.client, true)
    console.log(signal, 'recovered in isolated launchd service')
  }
  assert.equal((await run('install')).action, 'unchanged')
  const access = JSON.parse(
    execFileSync('/bin/bash', [join(skill, 'scripts/client.sh')], {
      input: '{"op":"access"}',
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      timeout: 6000,
      encoding: 'utf8',
    }),
  )
  assert.equal(access.authorized, false)
  writeFileSync(file, readFileSync(file, 'utf8') + '\n// fixture upgrade\n')
  assert.equal((await run('upgrade')).action, 'upgraded')
  assert.equal((await run('uninstall')).action, 'uninstalled')
  assert.equal(service.job(), null)
  assert.equal(await service.probe(), null)
  console.log(
    'Isolated launchd, fresh install, doctor, idempotence, SKILL, upgrade and uninstall passed',
  )
} finally {
  if (service.job()) await service.stop()
  if (!service.job()) rmSync(home, { recursive: true, force: true })
}
