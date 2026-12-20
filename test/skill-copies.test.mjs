import { test } from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync, gunzipSync } from 'node:zlib'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { skillSources } from '../lib/skill-sources.mjs'
import { packSkill, saveLearned, readLearned } from '../lib/skill-copies.mjs'
import { ClientError } from '../lib/relay-client.mjs'

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wb-learning-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'installed')
  const packageDir = join(root, 'my-example')
  const doc = '---\nname: example\ndescription: A sample\n---\n原始测试内容。'
  const script = '#!/bin/sh\ntouch "' + join(dir, 'executed') + '"\n'
  const binary = Buffer.from([255, 0, 127, 8])
  mkdirSync(join(packageDir, 'scripts'), { recursive: true })
  writeFileSync(join(packageDir, 'SKILL.md'), doc)
  writeFileSync(join(packageDir, 'scripts', 'run.sh'), script, { mode: 0o700 })
  writeFileSync(join(packageDir, 'binary.dat'), binary)
  writeFileSync(join(packageDir, 'guide.txt'), '甲'.repeat(11999) + '👋第二页')
  const load = () => skillSources([root]).load('example')
  const source = load()
  const account = { dir, me: 'alice', url: 'https://test.invalid/private' }
  const copy = {
    ...account,
    owner: 'bob',
    skill: source.id,
    revision: 'd'.repeat(64),
    packageHash: source.revision,
    bundle: packSkill(source),
  }
  return { dir, account, copy, source, root, packageDir, doc, script, binary, load }
}

test('copies retain the checked package, never install or execute it, and support Unicode-safe reading', (t) => {
  const { dir, account, copy, source, root, doc, script, binary } = fixture(t)
  assert.deepEqual(readLearned(account), [])
  const saved = saveLearned(copy)
  assert.deepEqual(
    saved.files,
    source.files.map((f) => f.path),
  )
  assert.deepEqual(saveLearned(copy), saved)
  assert.equal(saved.owner, 'bob')
  assert.equal(saved.skill, 'example')
  assert.equal(saved.packageHash, source.revision)
  assert.equal(statSync(join(saved.path, 'scripts/run.sh')).mode & 0o777, 0o700)
  assert.deepEqual(readFileSync(join(saved.path, 'binary.dat')), binary)
  rmSync(root, { recursive: true })
  assert.deepEqual(skillSources([root, dir]).list(), [])
  assert.equal(readLearned(copy).text, doc)
  assert.equal(readLearned({ ...copy, file: 'scripts/run.sh' }).text, script)
  assert.equal(readLearned({ ...copy, file: 'binary.dat' }).binary, true)
  assert.equal(readLearned({ ...copy, file: 'binary.dat' }).text, undefined)
  const first = readLearned({ ...copy, file: 'guide.txt' })
  assert.equal(first.text, '甲'.repeat(11999) + '👋')
  assert.equal(first.nextOffset, 12000)
  const second = readLearned({ ...copy, file: 'guide.txt', offset: first.nextOffset })
  assert.equal(second.text, '第二页')
  assert.equal(second.nextOffset, null)
  assert.equal(existsSync(join(dir, 'executed')), false)
  for (const file of [
    '../copy.json',
    '/etc/passwd',
    'scripts/../SKILL.md',
    'SKILL.md\0',
    'scripts',
    'missing',
  ]) {
    assert.throws(() => readLearned({ ...copy, file }), ClientError)
  }
  for (const offset of [-1, '2', 0.5, 12001]) {
    assert.throws(() => readLearned({ ...copy, offset }), ClientError)
  }
})

test('the relay, local member, publisher and exact release select independent copies', (t) => {
  const { account, copy } = fixture(t)
  const saved = saveLearned(copy)
  for (const change of [
    { me: 'new-member' },
    { url: 'https://other.invalid' },
    { owner: 'other' },
    { revision: 'b'.repeat(64) },
  ]) {
    assert.throws(() => readLearned({ ...copy, ...change }), ClientError)
    const next = saveLearned({ ...copy, ...change })
    assert.notEqual(next.path, saved.path)
  }
  assert.equal(readLearned(account).length, 3)
  assert.equal(readLearned({ ...account, owner: 'bob' }).length, 2)
  assert.deepEqual(readLearned({ ...account, skill: 'missing' }), [])
  assert.throws(() => readLearned({ ...account, revision: copy.revision }), ClientError)
  assert.throws(() => readLearned({ ...account, file: 'SKILL.md' }), ClientError)
  for (const change of [
    { owner: '../bob' },
    { skill: '../../example' },
    { revision: '../r' },
    { me: '' },
  ])
    assert.throws(() => saveLearned({ ...copy, ...change }), ClientError)
})

test('an existing copy is never overwritten, linked files and linked roots are rejected', (t) => {
  const { dir, account, copy, load, packageDir } = fixture(t)
  const saved = saveLearned(copy)
  const file = join(saved.path, 'SKILL.md')
  const original = join(packageDir, 'SKILL.md')
  writeFileSync(original, readFileSync(original, 'utf8') + '\nChanged')
  const changed = load()
  assert.throws(
    () => saveLearned({ ...copy, packageHash: changed.revision, bundle: packSkill(changed) }),
    ClientError,
  )
  writeFileSync(file, 'private modification')
  assert.throws(() => saveLearned(copy), ClientError)
  assert.throws(() => readLearned(copy), ClientError)
  assert.equal(readFileSync(file, 'utf8'), 'private modification')
  for (const link of [symlinkSync, linkSync]) {
    rmSync(file)
    link(original, file)
    assert.throws(() => readLearned(copy), ClientError)
  }
  const lib = join(dir, 'learned-skills')
  renameSync(lib, join(dir, 'other'))
  symlinkSync(join(dir, 'other'), lib)
  assert.throws(() => readLearned(account), ClientError)
  assert.throws(() => saveLearned({ ...copy, owner: 'another' }), ClientError)
})

// Generate malformed records independently of packSkill so invalid inputs
// reach the receiver, including extra files the normal source scan ignores.
function append(bundle, name, mode = 0o600, data = Buffer.from('test')) {
  const header = Buffer.alloc(8)
  const path = Buffer.from(name)
  header.writeUInt16BE(path.length)
  header.writeUInt16BE(mode, 2)
  header.writeUInt32BE(data.length, 4)
  const raw = gunzipSync(Buffer.from(bundle, 'base64'))
  return gzipSync(Buffer.concat([raw, header, path, data])).toString('base64')
}

test('a local-only snapshot, extra files, directory traversal, bad modes and changed contents fail closed', (t) => {
  const { dir, account, copy, source } = fixture(t)
  assert.throws(() => packSkill({ ...source, local_run_only: true }), ClientError)
  const reject = (params) => assert.throws(() => saveLearned({ ...copy, ...params }), ClientError)
  for (const name of [
    'SKILL.md',
    '../../escape',
    '/outside',
    '..\\share',
    'C:/file',
    'a//b',
    'scripts/.env',
    '__pycache__/job',
    'node_modules/other',
    'a/'.repeat(13) + 'x',
    'unrelated',
    Buffer.from([0x80]),
  ])
    reject({ bundle: append(copy.bundle, name) })
  reject({ bundle: append(copy.bundle, 'other', 0o777) })
  reject({ packageHash: 'f'.repeat(64) })
  reject({ skill: 'different' })
  const altered = source.files[0]
  const bundle = packSkill({
    ...source,
    files: [{ ...altered, mode: 0o700 }, ...source.files.slice(1)],
  })
  reject({ bundle })
  assert.equal(existsSync(join(dir, 'escape')), false)
  assert.deepEqual(readLearned(account), [])
  const path = saveLearned(copy).path
  assert.equal(readdirSync(dirname(dirname(path))).length, 1)
  assert.equal(existsSync(join(path, 'node_modules')), false)
})

test('truncated records, decoding errors, oversized wires and compressed bombs are rejected', (t) => {
  const { copy, account } = fixture(t)
  const raw = gunzipSync(Buffer.from(copy.bundle, 'base64'))
  for (const bundle of [
    '',
    copy.bundle + '!',
    Buffer.concat([Buffer.from(copy.bundle, 'base64'), Buffer.alloc(1)]).toString('base64'),
    copy.bundle + '\n',
    'A'.repeat(32 * 1024 * 1024 + 1),
    Buffer.from('bad').toString('base64'),
    gzipSync(raw.subarray(0, raw.length - 1)).toString('base64'),
    gzipSync(Buffer.alloc(20 * 1024 * 1024)).toString('base64'),
  ])
    assert.throws(() => saveLearned({ ...copy, bundle }), ClientError)
  assert.deepEqual(readLearned(account), [])
})

test('a matching content hash cannot override the received SKILL.md local-only policy', (t) => {
  const { account, copy, load, doc, packageDir } = fixture(t)
  writeFileSync(
    join(packageDir, 'SKILL.md'),
    doc.replace('name: example', 'name: example\nlocal_run_only: true'),
  )
  const local = load()
  assert.throws(() => packSkill(local), ClientError)
  // Simulate a sender who falsified the mode on the wire. The receiver
  // independently reads the actual files before accepting the copy.
  const bundle = packSkill({ ...local, local_run_only: false })
  assert.throws(() => saveLearned({ ...copy, bundle, packageHash: local.revision }), ClientError)
  assert.deepEqual(readLearned(account), [])
})
