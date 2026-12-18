// Local only. The remote endpoint never receives this plan or picks a path.
// The worker owns the waiting -> applying -> applied/conflict/failed transitions.
import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  rmdirSync,
  writeSync,
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { experimentResult } from './shared-skills.mjs'

const digest = (value) => createHash('sha256').update(value).digest('hex')
const limit = 4 * 1024 * 1024
const conflict = { status: 'conflict', text: '草稿已变更或正在使用，未自动追加。请核对后再继续。' }
const failed = { status: 'failed', text: '无法核实实验结果或草稿，未自动追加。' }

function target(config, file) {
  if (
    typeof config.reportDir !== 'string' ||
    !isAbsolute(config.reportDir) ||
    typeof file !== 'string' ||
    isAbsolute(file) ||
    file.split(/[\\/]/).some((p) => !p || p.startsWith('.')) ||
    !/\.md$/i.test(file) ||
    /[\p{C}\\]/u.test(file)
  )
    throw Error('无效的周报路径')
  const path = join(realpathSync(config.reportDir), file)
  if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw Error('不支持链接或特殊文件')
  return path
}

function snapshot(fd, path) {
  const meta = fstatSync(fd, { bigint: true })
  if (!meta.isFile() || meta.nlink !== 1n || meta.size > limit) throw Error('无效的草稿')
  const content = Buffer.alloc(Number(meta.size))
  if (
    readSync(fd, content, 0, content.length, 0) !== content.length ||
    !isUtf8(content) ||
    content.includes(0)
  )
    throw Error('无法核对草稿')
  return {
    identity: digest([path, meta.dev, meta.ino, meta.birthtimeNs].join('\0')),
    content,
    meta,
  }
}

function unchanged(path, before) {
  const current = lstatSync(path, { bigint: true })
  return ['dev', 'ino', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].every(
    (field) => before[field] === current[field],
  )
}

const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK

export function prepareContinuation(config, spec) {
  let fd
  try {
    const file = spec.file,
      path = target(config, file)
    fd = openSync(path, flags | constants.O_RDONLY)
    const { identity, content } = snapshot(fd, path)
    return { file, identity, size: content.length, hash: digest(content) }
  } catch {
    throw Error('请指定周报目录中现有的 UTF-8 Markdown 草稿（相对路径，不含链接）。')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// Two actions can start from the same document (e.g. status now and P90
// tomorrow). After the snapshot, accept only intact Bridge appends. The hashes
// detect edits and duplicate deliveries, they do not confer write permission.
function appendRecord(text, key, chain) {
  const hash = chain
    .copy()
    .update(JSON.stringify([key, text]))
    .digest('hex')
  return '\n- ' + text + '\n<!-- wands-bridge ' + key + ' ' + hash + ' -->\n'
}

function inspect(content, plan, key, text, data) {
  if (!Number.isSafeInteger(plan.size) || plan.size < 0 || content.length < plan.size) return
  const prefix = content.subarray(0, plan.size)
  if (digest(prefix) !== plan.hash || prefix.includes('<!-- wands-bridge ' + key + ' ')) return
  const suffix = content.subarray(plan.size).toString('utf8')
  const entry = /\n- ([^\n]{1,500})\n<!-- wands-bridge ([a-f0-9]{64}) [a-f0-9]{64} -->\n/y
  const chain = createHash('sha256').update(prefix)
  let replay = false
  while (entry.lastIndex < suffix.length) {
    const hit = entry.exec(suffix)
    if (!hit || hit[0] !== appendRecord(hit[1], hit[2], chain)) return
    const start = '实验 ' + data.runId + '（'
    if (hit[1].startsWith(start) && !hit[1].startsWith(start + data.version + '）')) return
    if (hit[2] === key) {
      if (hit[1] !== text) return
      replay = true
    }
    chain.update(hit[0])
  }
  return replay ? '' : appendRecord(text, key, chain)
}

export function applyContinuation(config, plan, request) {
  let result
  try {
    const last = request.history.at(-1)
    if (
      !request.id ||
      typeof request.id !== 'string' ||
      last.action !== 'complete' ||
      (request.status !== undefined && request.status !== 'completed')
    )
      return failed
    result = experimentResult(request.skill, last.data, request.args)
  } catch {
    return failed
  }
  const key = digest(request.id)
  let fd,
    lock,
    writing = false
  try {
    const path = target(config, plan.file)
    const dir = join(dirname(path), '.wands-' + plan.identity + '.lock')
    if (!/^[a-f0-9]{64}$/.test(plan.identity)) return failed
    // Serialize local processes without truncating the report. On crash, a
    // leftover lock blocks further writes until the file can be inspected.
    mkdirSync(dir, { mode: 0o700 })
    lock = dir
    fd = openSync(path, flags | constants.O_RDWR | constants.O_APPEND)
    const { identity, content, meta } = snapshot(fd, path)
    if (identity !== plan.identity) return conflict
    const extra = inspect(content, plan, key, result.text, result.data)
    if (extra === undefined || !unchanged(path, meta)) return conflict
    if (!extra) return { status: 'applied', text: '已核对草稿里的这条结果，没有重复追加。' }
    const line = Buffer.from(extra)
    if (content.length + line.length > limit) return failed
    writing = true
    if (writeSync(fd, line) !== line.length) throw Error('写入不完整')
    fsyncSync(fd)
    const verified = snapshot(fd, path)
    if (!verified.content.equals(Buffer.concat([content, line])) || !unchanged(path, verified.meta))
      throw Error('需要核对')
    return { status: 'applied', text: '已追加到周报草稿，尚未发送。' }
  } catch (error) {
    if (writing) return { status: 'failed', text: '写入结果尚未核实，请检查草稿，暂不重试。' }
    return ['EEXIST', 'ENOENT', 'ELOOP'].includes(error.code) ? conflict : failed
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (lock) rmdirSync(lock)
  }
}
