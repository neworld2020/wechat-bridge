import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const script = readFileSync(new URL('../install.sh', import.meta.url), 'utf8')
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'yunguo bootstrap-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, '用户 1')
  const tools = join(home, 'Library/Application Support/YunGuo/tools')
  const source = join(root, '云果 app')
  mkdirSync(home)
  mkdirSync(join(source, 'bin'), { recursive: true })
  writeFileSync(
    join(source, 'bin/install.mjs'),
    `
    console.log(JSON.stringify({
      ok: true, args: process.argv.slice(2), bin: process.env.PATH.split(':')[0],
      npm: process.env.YUNGUO_NPM_BIN
    }))
  `,
  )
  // Stub network and machine discovery in an isolated copy, without changing
  // production bootstrap behavior or depending on the host's Homebrew setup.
  const isolated = script
    .replace('$(/usr/bin/uname -s)', 'Darwin')
    .replace('(( EUID != 0 ))', 'true')
    .replace('arch=$(/usr/bin/uname -m)', 'arch=arm64')
    .replace('<<< "$PATH"', '<<< "$FIXTURE_PATH"')
    .replace('/opt/homebrew/bin /usr/local/bin', '')
    .replace('/usr/bin/curl', '"$HOME/fetch"')
  const archive = join(home, 'node.tar.gz')
  writeFileSync(
    join(home, 'fetch'),
    `#!/bin/bash
    echo invoked >> "$HOME/downloads"
    while [[ "$1" != --output ]]; do shift || exit 2; done
    /bin/cp "$HOME/node.tar.gz" "$2"
  `,
    { mode: 0o700 },
  )
  function run(args, bin = '', bootstrap = isolated) {
    const file = join(source, 'install.sh')
    writeFileSync(file, bootstrap)
    const result = spawnSync('/bin/bash', [file, ...args, '--json'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 12000,
      env: {
        HOME: home,
        FIXTURE_PATH: bin || join(home, 'bin'),
        PATH: [bin, '/usr/bin', '/bin'].filter(Boolean).join(':'),
      },
    })
    assert.ok(!result.error, result.error)
    const response = JSON.parse(result.stdout)
    assert.equal(result.status, response.ok ? 0 : 1, result.stderr)
    return response
  }
  function node(bin, npm) {
    mkdirSync(bin, { recursive: true })
    symlinkSync(process.execPath, join(bin, 'node'))
    if (npm) writeFileSync(join(bin, 'npm'), '#!/bin/bash\necho 11\n', { mode: 0o700 })
  }
  return { run, node, home, tools, root, archive, isolated }
}

test('bootstrap uses a compatible PATH pair and forwards flags from any working directory', (t) => {
  const { run, node, home, tools } = fixture(t)
  const bin = join(home, 'node location')
  const old = join(home, 'incompatible')
  mkdirSync(old)
  writeFileSync(join(old, 'node'), '#!/bin/bash\nexit 1\n', { mode: 0o700 })
  node(bin, true)
  const args = ['upgrade', '--no-open']
  assert.deepEqual(run(args, old + ':' + bin), {
    ok: true,
    args: [...args, '--json'],
    bin,
    npm: join(bin, 'npm'),
  })
  assert.equal(existsSync(tools), false)
})

test('doctor and uninstall never install tools or need npm', (t) => {
  const { run, node, home, tools } = fixture(t)
  // PATH uses fixture executables only. Some CI runners have Node in /usr/bin.
  const dir = join(home, 'bin')
  mkdirSync(dir)
  for (const action of ['doctor', 'uninstall'])
    assert.equal(run([action], dir).code, 'NODE_MISSING')
  node(dir, false)
  for (const action of ['doctor', 'uninstall']) assert.equal(run([action], dir).npm, '')
  assert.equal(run(['unknown'], dir).code, 'USAGE')
  assert.equal(existsSync(tools), false)
})

test('private toolchain rejects modified downloads, publishes once and reuses local files', (t) => {
  const { run, node, root, home, tools, archive, isolated } = fixture(t)
  const name = 'node-' + script.match(/^version=(.+)$/m)[1] + '-darwin-arm64'
  node(join(root, name, 'bin'), true)
  execFileSync('/usr/bin/tar', ['-czf', archive, '-C', root, name])
  assert.equal(run(['install']).code, 'NODE_CHECKSUM')
  assert.deepEqual(readdirSync(tools), [])
  const sha = createHash('sha256').update(readFileSync(archive)).digest('hex')
  const pinned = isolated.replace(/arm64\) sha=[a-f0-9]+/, 'arm64) sha=' + sha)
  const bin = join(tools, name, 'bin')
  assert.equal(run([], '', pinned).npm, join(bin, 'npm'))
  assert.equal(run(['upgrade'], '', pinned).bin, bin)
  assert.deepEqual(readdirSync(tools), [name])
  assert.equal(readFileSync(join(home, 'downloads'), 'utf8'), 'invoked\ninvoked\n')
})
