import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  chmodSync,
  existsSync,
  renameSync,
  linkSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
} from 'node:fs'
import { skillSources, validatePublicDescription } from '../lib/skill-sources.mjs'
import { ClientError } from '../lib/relay-client.mjs'

const doc = (id, desc = '测试说明') =>
  '---\nname: ' + id + '\ndescription: ' + desc + '\n---\n内部测试资料。'
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'wb-source-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const first = join(home, 'first'),
    second = join(home, 'second')
  const install = (name, contents = doc(name), root = first) => {
    const folder = join(root, name)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'SKILL.md'), contents)
    return folder
  }
  return { home, first, second, install, ...skillSources([first, second, first]) }
}

test('discovery returns metadata only, skips hidden packages and the collaboration tool itself', (t) => {
  const { first, install, load, list } = fixture(t)
  const contents = doc('custom-name', '>-\n  first line:\n  second line').replaceAll('\n', '\r\n')
  install('not-the-id', contents)
  install('nested/inner', doc('nested-skill'))
  install('.system', doc('hidden'))
  install('yunguo-collaboration', doc('self'))
  install('renamed', doc('yunguo-collaboration'))
  install('two', doc('two', '"quoted: description"'))
  assert.deepEqual(list(), [
    { id: 'custom-name', description: 'first line: second line' },
    { id: 'two', description: 'quoted: description' },
  ])
  assert.equal(load('custom-name').instructions, contents)
  assert.throws(() => load('not-the-id'), ClientError)
  assert.throws(() => load(first), ClientError)
  assert.throws(() => load('../nested/inner'), ClientError)
  assert.throws(() => skillSources(['relative']), ClientError)
  assert.deepEqual(skillSources([]).list(), [])
})

test('invalid YAML and unsafe descriptions do not leak content or block unrelated packages', (t) => {
  const { install, load, list } = fixture(t)
  install('bad', '---\nname: bad\nname: duplicate\ndescription: secret text\n---\n')
  install('no-front', 'internal text\n' + doc('hidden'))
  install('absolute', doc('absolute', '参考 /Users/someone/project'))
  install('broken', Buffer.from([0x80, 0x81]))
  install('alias', '---\nname: alias\nexample: &a hidden\ndescription: *a\n---\n')
  install('token', doc('token', 'Bearer ' + 'a'.repeat(24)))
  install('valid')
  const catalog = list()
  for (const id of ['bad', 'no-front', 'absolute', 'broken', 'alias', 'token']) {
    assert(catalog.find((s) => s.id === id)?.problem)
    assert.throws(
      () => load(id),
      (e) => e instanceof ClientError && !/hidden|someone|secret text|aaaa/.test(e.message),
    )
  }
  assert.doesNotMatch(JSON.stringify(catalog), /hidden|someone|secret text|aaaa/)
  assert.equal(load('valid').id, 'valid')
})

test('snapshot includes the executable and its resources without running any code', (t) => {
  const { install, load, home } = fixture(t)
  const folder = install('owner', doc('owner') + '\n部署前使用 MCP 并检查 https://example.invalid')
  const file = join(folder, 'scripts', 'run.sh')
  const sentinel = join(home, 'not-run')
  mkdirSync(join(folder, 'scripts'))
  mkdirSync(join(folder, 'assets'))
  mkdirSync(join(folder, 'references'))
  writeFileSync(file, '#!/bin/sh\ntouch "' + sentinel + '"')
  chmodSync(file, 0o755)
  writeFileSync(join(folder, 'assets', 'binary.dat'), Buffer.from([0xff, 0x01, 0x00]))
  writeFileSync(join(folder, 'references', 'guide.md'), 'sample')
  writeFileSync(join(folder, 'NOTICE'), 'notice')
  writeFileSync(join(folder, '.DS_Store'), 'ignore')
  const a = load('owner')
  assert.deepEqual(
    a.files.map((f) => f.path),
    ['NOTICE', 'SKILL.md', 'assets/binary.dat', 'references/guide.md', 'scripts/run.sh'],
  )
  assert.equal(a.files.at(-1).mode, 0o700)
  assert.equal(a.files[0].mode, 0o600)
  assert.deepEqual(a.files[2].bytes, Buffer.from([0xff, 0x01, 0x00]))
  assert.match(a.revision, /^[a-f0-9]{64}$/)
  assert.equal(load('owner').revision, a.revision)
  assert.equal(a.warnings.length, 4)
  assert(!existsSync(sentinel))
  writeFileSync(join(folder, 'NOTICE'), 'NOTICE')
  const b = load('owner')
  assert.notEqual(b.revision, a.revision)
  assert.equal(a.files[0].bytes.toString(), 'notice')
  chmodSync(file, 0o644)
  const c = load('owner')
  assert.notEqual(c.revision, b.revision)
  renameSync(file, join(folder, 'scripts', 'move.sh'))
  assert.notEqual(load('owner').revision, c.revision)
})

test('identical duplicate packages can be used but any different file makes the id ambiguous', (t) => {
  const { install, load, list, second } = fixture(t)
  const folder = install('first-copy', doc('dup'))
  const mirror = install('other-copy', doc('dup'), second)
  assert.equal(list().length, 1)
  const revision = load('dup').revision
  writeFileSync(join(mirror, 'README.md'), 'different')
  assert.throws(() => load('dup'), /同名/)
  writeFileSync(join(folder, 'README.md'), 'different')
  assert.notEqual(load('dup').revision, revision)
  writeFileSync(join(folder, 'SKILL.md'), doc('dup') + '\nanother version')
  assert.match(list()[0].problem, /同名/)
  assert.throws(() => load('dup'), /同名/)
})

test('discovery and snapshot cannot read external files through links or shared inodes', (t) => {
  const { install, load, list, home, first } = fixture(t)
  const outside = install('external', doc('outside'), home)
  const outsideDoc = join(outside, 'SKILL.md')
  const folder = install('safe')
  symlinkSync(outside, join(first, 'escape'))
  mkdirSync(join(first, 'linked-doc'))
  symlinkSync(outsideDoc, join(first, 'linked-doc', 'SKILL.md'))
  assert(!list().some((s) => s.id === 'outside'))
  assert.throws(() => load('linked-doc'), ClientError)
  const link = join(folder, 'ref')
  for (const make of [
    () => symlinkSync(outsideDoc, link),
    () => symlinkSync(outside, link),
    () => linkSync(outsideDoc, link),
  ]) {
    make()
    assert.throws(
      () => load('safe'),
      (e) => e instanceof ClientError && !e.message.includes(home),
    )
    unlinkSync(link)
  }
  assert.equal(load('safe').files.length, 1)
})

test('private files and obvious literal credentials block the entire package', (t) => {
  const { install, load, list } = fixture(t)
  const folder = install('candidate', doc('candidate') + '\nRead API_KEY from process.env.API_KEY')
  assert.equal(load('candidate').files.length, 1)
  for (const [name, body] of [
    ['.env', 'test'],
    ['.hidden', 'test'],
    ['credentials.json', '{}'],
    ['key.pem', 'test'],
    ['notes.md', '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----'],
    ['client.js', 'const API_KEY = "' + 'b'.repeat(24) + '"'],
    ['input.txt', 'Bearer ' + 'c'.repeat(24)],
    ['secret.md', 'github_pat_' + 'd'.repeat(32)],
  ]) {
    writeFileSync(join(folder, name), body)
    assert.throws(
      () => load('candidate'),
      (e) => e instanceof ClientError && !e.message.includes(body),
    )
    unlinkSync(join(folder, name))
  }
  assert.equal(list()[0].id, 'candidate')
})

test('size, entry count and depth limits fail locally without a partial snapshot', (t) => {
  const { install, load } = fixture(t)
  const big = install('large')
  const file = join(big, 'large.bin')
  writeFileSync(file, '')
  truncateSync(file, 16 * 1024 * 1024)
  assert.throws(() => load('large'), /过大/)
  const deep = install('deep')
  mkdirSync(join(deep, ...Array(14).fill('level')), { recursive: true })
  assert.throws(() => load('deep'), /12 层/)
  const many = install('many')
  for (let i = 0; i < 512; i++) writeFileSync(join(many, String(i)), '')
  assert.throws(() => load('many'), /512/)
  install('long', doc('long') + 'x'.repeat(256 * 1024))
  assert.throws(() => load('long'), /过大/)
})

test('publication descriptions reject private details and allow ordinary installation guidance', () => {
  const example =
    '运行 npm install，再用 node scripts/main.mjs。详情 https://example.org/users/help。需要设置 $API_TOKEN。'
  assert.equal(validatePublicDescription(example), example)
  assert.throws(
    () => validatePublicDescription('翻阅 /Users/owner/Documents/start.md'),
    ClientError,
  )
  assert.throws(
    () => validatePublicDescription('网络请求 API_TOKEN=' + 'a'.repeat(24)),
    ClientError,
  )
})

test('invalid or sensitive public caller fields fail before preview without revealing contents', (t) => {
  const { install, load, list } = fixture(t)
  const invalid = [
    'caller_instructions: Read /Users/private-name/files',
    'caller_instructions: [invalid]',
    'caller_instructions: ' + 'a'.repeat(4001),
    'input_schema: {type: object, description: "/home/private-name/files"}',
    'input_schema: {type: string}',
    'input_schema: {type: object, required: [not_declared]}',
    'input_schema: {type: object, properties: {constructor: {type: string}}}',
    'input_schema: {type: object, properties: {x: {type: string, pattern: unsupported}}}',
    'input_schema: {type: object, properties: {x: {type: number, minimum: .inf}}}',
    'input_schema: {type: object, properties: {x: {type: string, enum: ["Bearer abcdefghijklmnop"]}}}',
    'private: &ref private-name\ninput_schema: {type: object, description: *ref}',
  ]
  invalid.forEach((line, i) => install('invalid' + i, doc('invalid' + i, 'Test\n' + line)))
  const catalog = list()
  assert.equal(catalog.length, invalid.length)
  for (const item of catalog) {
    assert.ok(item.problem, item.id)
    assert.throws(() => load(item.id), ClientError)
  }
  assert.doesNotMatch(JSON.stringify(catalog), /private-name|abcdefghijklmnop/)
})
