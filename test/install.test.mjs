import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  appendFileSync,
  symlinkSync,
  cpSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setup, paths } from '../bin/installer/setup.mjs'
import { sourceHash, skillPath } from '../bin/installer/package.mjs'
import { probe } from '../bin/installer/mac.mjs'

const sourceDir = fileURLToPath(new URL('../', import.meta.url))
const text = (f) => readFileSync(f, 'utf8')
function fixture(t) {
  const home = mkdtempSync('/tmp/云果 test-')
  t.after(() => rmSync(home, { force: true, recursive: true }))
  const p = paths(home),
    source = join(home, 'repo')
  sourceHash(sourceDir, source)
  const file = join(p.skill, 'SKILL.md')
  const manifest = join(p.managed, 'installation.json')
  const license = join(p.root, 'account.json')
  mkdirSync(p.root, { recursive: true })
  writeFileSync(license, 'private fixture')
  const counts = { start: 0, stop: 0, open: 0, prepare: 0 }
  let job = null,
    state = null
  function start(j) {
    counts.start++
    job = j
    const release = JSON.parse(text(join(dirname(j.server), 'package.json'))).version
    state = { release, wechat: 'unpaired', paired: false, wands: 'disconnected' }
  }
  const service = {
    client: () => true,
    job: () => job,
    probe: async () => state,
    item: JSON.stringify,
    start() {
      const item = JSON.parse(text(p.plist))
      start({ ...item, path: p.plist })
    },
    resume: start,
    stop() {
      counts.stop++
      job = null
      state = null
    },
    open() {
      counts.open++
    },
  }
  const env = { HOME: home }
  const run = (action = 'install', extra = {}) =>
    setup({
      env,
      service,
      action,
      source,
      check: async () => ({ binary: '/fake/Codex App', version: 'fake' }),
      prepare() {
        counts.prepare++
      },
      ...extra,
    })
  const releases = () => readdirSync(p.managed).filter((n) => n.startsWith('release-'))
  const edit = () => appendFileSync(join(source, skillPath, 'SKILL.md'), '\nEdited\n')
  return { home, p, service, source, file, manifest, license, counts, run, releases, edit }
}
test('first install, repeat, scoped upgrade and uninstall preserve personal data', async (t) => {
  const { p, service, file, manifest, license, counts, run, releases, edit } = fixture(t)
  const first = await run()
  assert.equal(first.action, 'installed')
  assert.equal(first.needsPairing, true)
  assert.equal(counts.open, 1)
  assert.ok((await run('doctor')).ok)
  const old = text(file)
  Object.assign(await service.probe(), { paired: true, wechat: 'online' })
  assert.equal((await run()).action, 'unchanged')
  assert.deepEqual(counts, { prepare: 1, start: 1, stop: 0, open: 1 })
  edit()
  assert.equal((await run('upgrade', { open: false })).action, 'upgraded')
  assert.notEqual(text(file), old)
  edit()
  await run('upgrade', { open: false })
  assert.equal(releases().length, 2)
  assert.equal((await run('uninstall')).action, 'uninstalled')
  for (const f of [manifest, p.plist, p.skill]) assert.equal(existsSync(f), false)
  assert.equal(releases().length, 0)
  assert.equal(text(license), 'private fixture')
  assert.equal((await run('uninstall')).action, 'unchanged')
})
test('foreign listeners, local edits and symlinks are never replaced', async (t) => {
  const { service, p, run, file, counts } = fixture(t)
  const original = service.probe
  service.probe = async () => ({ foreign: true })
  await assert.rejects(run(), { code: 'PORT_IN_USE' })
  service.probe = original
  mkdirSync(p.skill, { recursive: true })
  writeFileSync(file, 'my edits')
  await assert.rejects(run(), { code: 'CONFLICT' })
  assert.equal(text(file), 'my edits')
  rmSync(file)
  symlinkSync('/not-a-target', file)
  await assert.rejects(run(), { code: 'UNSAFE_FILE' })
  assert.equal(counts.prepare, 0)
})
test('upgrade fails before switching on npm errors, in-flight work or a concurrent installer', async (t) => {
  const { service, run, manifest, counts, edit } = fixture(t)
  await run()
  edit()
  const saved = text(manifest)
  await assert.rejects(
    run('upgrade', {
      prepare: () => {
        throw Error('npm error')
      },
    }),
    /npm error/,
  )
  await assert.rejects(
    run('upgrade', {
      prepare: async () => {
        await assert.rejects(run('upgrade'), { code: 'LOCKED' })
        Object.assign(await service.probe(), { busy: true })
      },
    }),
    { code: 'BUSY' },
  )
  assert.equal(counts.stop, 0)
  assert.equal(text(manifest), saved)
})
test('failed restart restores the previous agent, skill, login item and receipt', async (t) => {
  const { service, file, run, p, manifest, releases, edit } = fixture(t)
  await run()
  const before = [file, p.plist, manifest].map(text)
  const old = service.job()
  edit()
  service.start = () => {
    throw Error('bootstrap failed')
  }
  await assert.rejects(run('upgrade'), { code: 'START_FAILED' })
  assert.deepEqual(service.job(), old)
  assert.deepEqual([file, p.plist, manifest].map(text), before)
  assert.equal(releases().length, 1)
})
test('no duplicate service for manual installs, adopt only on explicit upgrade and restore preexisting skill', async (t) => {
  const { service, run, p, file, source, home } = fixture(t)
  const old = join(home, 'manual')
  sourceHash(source, old)
  cpSync(join(old, skillPath), p.skill, { recursive: true })
  const original = text(file)
  service.resume({ submitted: true, node: process.execPath, server: join(old, 'server.mjs') })
  assert.ok((await run('doctor')).ok)
  await assert.rejects(run(), { code: 'CONFLICT' })
  appendFileSync(join(source, skillPath, 'SKILL.md'), '\nNew\n')
  await run('upgrade')
  assert.notEqual(text(file), original)
  await run('uninstall')
  assert.equal(text(file), original)
})
test('refuse downgrades, changed skills and changed launch items', async (t) => {
  const { run, p, source, service, file } = fixture(t)
  await run()
  const job = service.job()
  const pkg = join(source, 'package.json')
  writeFileSync(pkg, JSON.stringify({ name: 'yunguo', version: '0.1.0' }))
  await assert.rejects(run('upgrade'), { code: 'DOWNGRADE' })
  const before = text(file)
  appendFileSync(file, 'manual change')
  await assert.rejects(run('uninstall'), { code: 'CONFLICT' })
  writeFileSync(file, before)
  appendFileSync(p.plist, 'extra')
  await assert.rejects(run('uninstall'), { code: 'CONFLICT' })
  assert.deepEqual(service.job(), job)
})
test('status projection omits QR, cookies, identities and credentials and blocks while pairing', async (t) => {
  const server = createServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('Set-Cookie', 'yunGuoSession=secret; HttpOnly')
      return res.end('YunGuo')
    }
    if (req.headers.cookie !== 'yunGuoSession=secret') return res.writeHead(403).end()
    res.end(
      JSON.stringify({
        release: 'fixture',
        phase: 'unpaired',
        login: { phase: 'qr', qr: 'secret' },
        wands: { phase: 'disconnected', name: 'secret' },
        settingsRevision: 'secret',
      }),
    )
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const result = await probe('http://127.0.0.1:' + server.address().port + '/')
  assert.equal(result.busy, true)
  assert.equal(result.paired, false)
  assert.doesNotMatch(JSON.stringify(result), /secret/)
})

test('a broken skill socket fails installation and leaves no job, receipt or skill', async (t) => {
  const { service, p, manifest, license, run, releases } = fixture(t)
  service.client = () => false
  await assert.rejects(run(), { code: 'START_FAILED' })
  assert.equal(service.job(), null)
  for (const file of [p.plist, p.skill, manifest]) assert.equal(existsSync(file), false)
  assert.equal(releases().length, 0)
  assert.equal(text(license), 'private fixture')
})
test('a partial bootout failure recovers the old job before reporting rollback', async (t) => {
  const { service, run, edit } = fixture(t)
  await run()
  const original = service.job()
  const stop = service.stop
  service.stop = () => {
    stop()
    throw Error('timeout')
  }
  edit()
  await assert.rejects(run('upgrade'), { code: 'START_FAILED' })
  assert.deepEqual(service.job(), original)
})

test('a login item policy change upgrades even with identical service sources', async (t) => {
  const { service, run, counts } = fixture(t)
  await run()
  service.item = (options) => JSON.stringify({ ...options, KeepAlive: true })
  assert.equal((await run('upgrade')).action, 'upgraded')
  assert.equal((await run('upgrade')).action, 'unchanged')
  assert.equal(counts.start, 2)
})
