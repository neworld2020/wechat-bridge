import {
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { ClientError, hash, validate } from './relay-client.mjs'
import { skillSources } from './skill-sources.mjs'

// Only regular files from the validated snapshot cross this boundary. The
// transport cannot express links, absolute destinations, hooks or permissions
// beyond the original snapshot's single executable bit.
const magic = Buffer.from('wands-skill-copy-v1\0')
const maxBundle = 32 * 1024 * 1024
const maxBytes = 16 * 1024 * 1024
const maxEntries = 512
const maxPath = 4096
const headerSize = 8 // u16 path byte length, u16 mode, u32 file byte length
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const id = (s) => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/.test(s)
const digest = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
const invalid = '技能副本不完整、内容有变或未通过安全检查。'
const check = (ok) => validate(ok, invalid)

function fileChecks() {
  const names = new Set()
  let remaining = maxBytes
  return ({ path, mode, bytes }) => {
    check(typeof path === 'string' && path && Buffer.byteLength(path) <= maxPath)
    const parts = path.split('/')
    check(parts.length <= 13 && !/[\\:\p{C}]/u.test(path))
    check(parts.every((p) => p && !p.startsWith('.')) && !names.has(path))
    for (let i = 1; i <= parts.length; i++) names.add(parts.slice(0, i).join('/'))
    check(names.size <= maxEntries && (mode === 0o600 || mode === 0o700))
    check(Buffer.isBuffer(bytes) && bytes.length <= remaining)
    if (path === 'SKILL.md') check(bytes.length <= 256 * 1024)
    remaining -= bytes.length
  }
}

export function packSkill(source) {
  validate(!source.local_run_only, '此技能仅限在发布者本机运行，不能复制。')
  check(source.files.length > 0 && source.files.length <= maxEntries)
  const chunks = [magic]
  const inspect = fileChecks()
  for (const file of source.files) {
    inspect(file)
    const path = Buffer.from(file.path)
    const header = Buffer.alloc(headerSize)
    header.writeUInt16BE(path.length)
    header.writeUInt16BE(file.mode, 2)
    header.writeUInt32BE(file.bytes.length, 4)
    chunks.push(header, path, file.bytes)
  }
  const bundle = gzipSync(Buffer.concat(chunks)).toString('base64')
  check(bundle.length <= maxBundle)
  return bundle
}

function unpack(bundle) {
  check(typeof bundle === 'string' && bundle.length > 0 && bundle.length <= maxBundle)
  const compressed = Buffer.from(bundle, 'base64')
  check(compressed.toString('base64') === bundle)
  const { buffer: data, engine } = gunzipSync(compressed, {
    info: true,
    maxOutputLength: magic.length + maxBytes + maxEntries * (headerSize + maxPath),
  })
  check(engine.bytesWritten === compressed.length && data.subarray(0, magic.length).equals(magic))
  const inspect = fileChecks()
  const files = []
  for (let pos = magic.length; pos < data.length; ) {
    check(pos + headerSize <= data.length)
    const length = data.readUInt16BE(pos)
    const mode = data.readUInt16BE(pos + 2)
    const size = data.readUInt32BE(pos + 4)
    pos += headerSize
    check(length <= maxPath && pos + length + size <= data.length)
    const path = utf8.decode(data.subarray(pos, pos + length))
    pos += length
    const file = { path, mode, bytes: data.subarray(pos, pos + size) }
    inspect(file)
    files.push(file)
    pos += size
  }
  check(files.some((f) => f.path === 'SKILL.md'))
  return files
}

const stat = (path) => lstatSync(path, { throwIfNoEntry: false })
function directory(path) {
  check(stat(path)?.isDirectory() && realpathSync.native(path) === path)
  return path
}
function library({ dir, url, me }, create) {
  check(id(me) && typeof url === 'string' && url)
  let path = realpathSync.native(dir)
  for (const name of ['learned-skills', hash([url, me])]) {
    path = join(path, name)
    if (!stat(path)) {
      if (!create) return
      mkdirSync(path, { mode: 0o700 })
    }
    directory(path)
  }
  return path
}

const key = ({ owner, skill, revision }) => hash([owner, skill, revision])
function identity({ owner, skill, revision, packageHash }) {
  check(id(owner) && id(skill) && digest(revision) && digest(packageHash))
  return { owner, skill, revision, packageHash }
}
function describe(folder) {
  directory(folder)
  const file = join(folder, 'copy.json')
  const info = stat(file)
  check(info?.isFile() && info.nlink === 1 && info.size <= 1024)
  const meta = identity(
    JSON.parse(readFileSync(file, { flag: constants.O_RDONLY | constants.O_NOFOLLOW })),
  )
  check(folder === join(dirname(folder), key(meta)))
  return { ...meta, path: directory(join(folder, 'package')) }
}

// Re-index the staged copy with the same parser and secret checks as a local
// skill. Match every record, including files an ordinary scanner would ignore.
function verify(folder, meta, files) {
  // An unrelated sibling directory must not satisfy the lookup if the
  // original package was moved or replaced after delivery.
  check(readdirSync(folder).every((name) => name === 'package' || name === 'copy.json'))
  const source = skillSources([folder]).load(meta.skill)
  check(!source.local_run_only && source.revision === meta.packageHash)
  if (files) {
    check(files.length === source.files.length)
    for (const [i, f] of source.files.entries()) {
      const copy = files[i]
      check(copy.path === f.path && copy.mode === f.mode && copy.bytes.equals(f.bytes))
    }
  }
  return source.files
}

export function saveLearned(input) {
  let stage
  try {
    const meta = identity(input)
    const files = unpack(input.bundle)
    const root = library(input, true)
    const folder = join(root, key(meta))
    if (stat(folder)) {
      // Idempotent delivery can reuse only the exact, intact previous copy.
      check(describe(folder).packageHash === meta.packageHash)
      verify(folder, meta, files)
    } else {
      stage = mkdtempSync(join(root, '.incoming-'))
      const path = join(stage, 'package')
      for (const file of files) {
        const target = join(path, file.path)
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
        writeFileSync(target, file.bytes, { flag: 'wx', mode: file.mode })
      }
      verify(stage, meta, files)
      writeFileSync(join(stage, 'copy.json'), JSON.stringify(meta), { flag: 'wx', mode: 0o600 })
      renameSync(stage, folder)
      stage = undefined
    }
    return { ...meta, path: join(folder, 'package'), files: files.map((f) => f.path) }
  } catch {
    throw new ClientError(invalid)
  } finally {
    if (stage) rmSync(stage, { recursive: true, force: true })
  }
}

function page(bytes, offset) {
  let text
  try {
    if (bytes.includes(0)) return { binary: true }
    text = utf8.decode(bytes)
  } catch {
    return { binary: true }
  }
  // Count Unicode code points, so a page boundary cannot split an emoji.
  let count = 0,
    start = 0,
    end = 0
  for (const point of text) {
    if (count < offset) start += point.length
    if (count === offset + 12000) break
    end += point.length
    count++
  }
  validate(offset <= count, '阅读位置超过文件长度。')
  return {
    binary: false,
    text: text.slice(start, end),
    offset,
    nextOffset: end === text.length ? null : count,
  }
}

export function readLearned(input) {
  try {
    const { owner, skill, revision, file = 'SKILL.md', offset = 0 } = input
    check(owner === undefined || id(owner))
    check(skill === undefined || id(skill))
    const root = library(input, false)
    if (revision === undefined) {
      validate(input.file === undefined && input.offset === undefined, '请先选择具体的技能副本。')
      if (!root) return []
      return readdirSync(root)
        .filter(digest)
        .sort()
        .flatMap((name) => {
          try {
            const meta = describe(join(root, name))
            return (!owner || owner === meta.owner) && (!skill || skill === meta.skill)
              ? [meta]
              : []
          } catch {
            // A damaged entry must not interfere with other, independent copies.
            return []
          }
        })
    }
    check(id(owner) && id(skill) && digest(revision) && Number.isSafeInteger(offset) && offset >= 0)
    const folder = root && join(root, key(input))
    validate(folder && stat(folder), '未找到这份技能副本。')
    const meta = describe(folder)
    const files = verify(folder, meta)
    // Resolve by exact snapshot membership only, never by joining a caller path.
    const selected = files.find((f) => f.path === file)
    validate(selected, '副本中没有这个文件。')
    return {
      ...meta,
      files: files.map((f) => f.path),
      file,
      bytes: selected.bytes.length,
      ...page(selected.bytes, offset),
    }
  } catch (error) {
    if (error instanceof ClientError) throw error
    throw new ClientError(invalid)
  }
}
