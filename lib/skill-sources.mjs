import { contractError, publicContract } from '../relay/skill-contract.mjs'
import { createHash } from 'node:crypto'
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { isMap, isSeq, parseDocument } from 'yaml'
import { ClientError, validate } from './relay-client.mjs'

const entry = 'SKILL.md'
const self = 'yunguo-collaboration'
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/
const validId = (id) =>
  typeof id === 'string' &&
  idPattern.test(id) &&
  id !== 'message' &&
  !Object.hasOwn(Object.prototype, id)
const maxDoc = 256 * 1024
const maxPackage = 16 * 1024 * 1024
const changed = '技能文件发生变化，请重新预览。'
const unavailable = '无法安全读取此技能，请检查本机安装。'
const ambiguous = '发现内容不同的同名技能，请先在本机消除冲突。'
const privateFile =
  '技能包含隐藏文件、凭据或疑似明文密钥。请先移出包，需用密钥的脚本可配置 local_run_only 和本机密钥。'
const ignored = new Set([
  '.DS_Store',
  '.git',
  '.gitignore',
  '.idea',
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '__MACOSX',
])
const credentialName =
  /^(?:credentials?|secrets?|tokens?|auth|cookies?|id_(?:rsa|dsa|ecdsa|ed25519))(?:$|\.(?:json|toml|ya?ml|txt|db|sqlite))|\.(?:env|pem|p12|pfx|key|jks|kdbx)$/i

// Reject obvious literals, not typical references such as $TOKEN or process.env.KEY.
// This is a preflight check. The owner still needs to review what the skill exposes.
const literal =
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:sk-(?:proj-)?[\w-]{18,}|(?:github_pat_|gh[pousr]_|xox[baprs]-)[\w-]{16,}|AKIA[A-Z0-9]{16})|\bBearer\s+[\w./+=-]{16,}|\b(?:[\w-]{0,48}[_-])?(?:token|password|passwd|api[_-]?key|secret(?:[_-]?key)?)["']?\s*[:=]\s*["']?[A-Za-z0-9_+/-]{12,}/i
const sensitive = (text) => validate(!literal.test(text), privateFile)
export function validatePublicDescription(text) {
  validate(typeof text === 'string' && text.trim() && text.length <= 16384, '需要有效的技能说明。')
  sensitive(text)
  // Paths relative to a package, placeholders and documentation URLs are fine.
  const prose = text.replace(/https?:\/\/[^\s<>"']+/gi, '')
  validate(
    !/(?:~\/|\/(?:Users|home|private|var|tmp)\/|[A-Z]:\\)/i.test(prose),
    '技能说明包含本机路径，请先调整说明。',
  )
  return text.trim()
}
const safeMessage = (e) => (e instanceof ClientError ? e.message : unavailable)
const stat = (path) => lstatSync(path, { bigint: true })
const same = (a, b) =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.ctimeNs === b.ctimeNs &&
  a.mtimeNs === b.mtimeNs &&
  a.size === b.size

// A snapshot is a collection of bytes, never a set of paths for a later tool to reopen.
function fileBytes(path, before, limit) {
  validate(before.isFile() && before.nlink === 1n, '技能文件必须是普通文件，不能包含链接或设备。')
  validate(before.size <= limit, '技能文件过大，入口上限 256 KiB，整包上限 16 MiB。')
  validate(realpathSync.native(path) === path, changed)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    validate(same(before, fstatSync(fd, { bigint: true })), changed)
    const bytes = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
      validate(count > 0, changed)
      offset += count
    }
    validate(
      same(before, fstatSync(fd, { bigint: true })) &&
        same(before, stat(path)) &&
        realpathSync.native(path) === path,
      changed,
    )
    return bytes
  } finally {
    closeSync(fd)
  }
}

function metadata(bytes) {
  const instructions = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const header = /^---[ \t]*\r?\n([\s\S]*?)^(?:---|\.\.\.)[ \t]*\r?$/m.exec(instructions)
  validate(
    header?.index === 0 && header[1].length <= 32768 && !instructions.includes('\0'),
    '缺少有效的 SKILL.md 头部。',
  )
  const doc = parseDocument(header[1], { schema: 'core', prettyErrors: false, uniqueKeys: true })
  validate(
    isMap(doc.contents) && !doc.errors.length && !doc.warnings.length,
    '无法解析 SKILL.md 头部。',
  )
  const id = doc.get('name')
  const description = doc.get('description')
  validate(validId(id), '技能名称无效或已保留。')
  sensitive(id)
  const local = doc.get('local_run_only')
  validate(local === undefined || typeof local === 'boolean', 'local_run_only 必须是布尔值。')
  const script = doc.get('local_script')
  const names = doc.get('local_secrets')
  const policy = { local_run_only: local === true }
  if (doc.has('caller_instructions')) policy.caller_instructions = doc.get('caller_instructions')
  if (doc.has('input_schema')) {
    const schema = doc.get('input_schema')
    validate(isMap(schema), 'input_schema 必须是对象参数的结构说明。')
    try {
      policy.input_schema = schema.toJS(doc, { maxAliasCount: 0 })
    } catch {
      throw new ClientError('input_schema 不支持 YAML 引用。')
    }
  }
  const invalid = contractError(policy)
  validate(!invalid, invalid + ' 无效，请检查类型、长度及支持的关键字。')
  if (policy.caller_instructions)
    policy.caller_instructions = validatePublicDescription(policy.caller_instructions)
  if (policy.input_schema) validatePublicDescription(JSON.stringify(policy.input_schema))
  // Secret-bearing commands are opt-in and fixed by the reviewed snapshot,
  // never by a request or an argument supplied by the publishing agent.
  if (script !== undefined || names !== undefined) {
    validate(local === true, '使用专属密钥时，必须在 SKILL.md 声明 local_run_only: true。')
    validate(
      typeof script === 'string' &&
        /^scripts\/[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/.test(script),
      'local_script 必须指向 scripts 下的固定入口。',
    )
    sensitive(script)
    validate(
      isSeq(names) && names.items.length > 0 && names.items.length <= 16,
      '请在 local_secrets 中列出密钥名称。',
    )
    const keys = names.items.map((_, i) => names.get(i))
    validate(
      keys.every((key) => typeof key === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(key)) &&
        new Set(keys).size === keys.length,
      'local_secrets 只接受互不重复的大写变量名，不能在技能包中填写密钥值。',
    )
    for (const key of keys) sensitive(key)
    Object.assign(policy, { local_script: script, local_secrets: keys })
  }
  return { id, description: validatePublicDescription(description), instructions, ...policy }
}

function snapshot(folder, expectedId) {
  const files = []
  const warnings = new Set()
  let budget = maxPackage,
    count = 0
  function walk(dir, prefix, depth) {
    validate(depth <= 12, '技能目录超过 12 层。')
    const before = stat(dir)
    validate(before.isDirectory() && realpathSync.native(dir) === dir, changed)
    for (const name of readdirSync(dir).sort()) {
      if (ignored.has(name) || name.startsWith('._')) continue
      sensitive(name)
      validate(++count <= 512, '技能包超过 512 个文件和目录。')
      validate(!name.startsWith('.') && !credentialName.test(name), privateFile)
      validate(!/[\\:\p{C}]/u.test(name), '技能包有不支持的文件名。')
      const path = join(dir, name)
      const relative = prefix + name
      const info = stat(path)
      if (info.isDirectory()) {
        walk(path, relative + '/', depth + 1)
        continue
      }
      const bytes = fileBytes(path, info, relative === entry ? Math.min(budget, maxDoc) : budget)
      budget -= bytes.length
      const mode = info.mode & 0o111n ? 0o700 : 0o600
      files.push({ path: relative, bytes, mode })
      const text = bytes.toString('utf8')
      sensitive(text)
      if (
        mode === 0o700 ||
        relative.startsWith('scripts/') ||
        /(?:```(?:sh|bash|zsh|python|powershell)|\b(?:node|python3?|bash)\s)/i.test(text)
      )
        warnings.add('可能运行脚本或命令。')
      if (/https?:\/\/|\b(?:curl|wget|fetch|requests|ssh)\b|联网|上传|下载/i.test(text))
        warnings.add('可能访问网络或外部服务。')
      if (
        /~\/|\/(?:Users|home)\/|\b(?:MCP|credential|token|login)\b|[_-](?:KEY|TOKEN|SECRET|PASSWORD)\b|凭据|登录|密钥/i.test(
          text,
        )
      )
        warnings.add('可能依赖本机路径、登录状态或外部工具。')
      if (
        /\b(?:delete|post|put|patch|remove|upload|publish|deploy)\b|写入|修改|删除|提交|发布|部署/i.test(
          text,
        )
      )
        warnings.add('可能修改本机或外部数据。')
    }
    validate(same(before, stat(dir)) && realpathSync.native(dir) === dir, changed)
  }
  walk(folder, '', 0)
  const main = files.find((f) => f.path === entry)
  validate(main, changed)
  const doc = metadata(main.bytes)
  validate(doc.id === expectedId, changed)
  if (doc.local_script)
    validate(
      files.some((file) => file.path === doc.local_script && file.mode === 0o700),
      'local_script 入口不存在或没有执行权限。',
    )
  const hash = createHash('sha256').update('wands-skill-v1\0')
  for (const f of files)
    hash.update(JSON.stringify([f.path, f.mode, f.bytes.length])).update(f.bytes)
  return { ...doc, files, revision: hash.digest('hex'), warnings: [...warnings] }
}

// Index only immediate child directories. Discovery never imports a script, follows
// package links, or returns document bodies, file names or installation locations.
function index(roots) {
  const groups = new Map()
  for (const root of roots) {
    let dir, entries
    try {
      dir = realpathSync.native(root)
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const item of entries) {
      const name = item.name
      if (!item.isDirectory() || name.startsWith('.') || name === self || name === '__MACOSX')
        continue
      const folder = join(dir, name)
      const file = join(folder, entry)
      let skill
      try {
        const doc = metadata(fileBytes(file, stat(file), maxDoc))
        if (doc.id === self) continue
        skill = {
          id: doc.id,
          ...(doc.local_run_only && { local_run_only: true }),
          description: doc.description,
          ...publicContract(doc),
          folder,
          docHash: createHash('sha256').update(doc.instructions).digest('hex'),
        }
      } catch (e) {
        if (e.code === 'ENOENT' || !validId(name) || literal.test(name)) continue
        skill = { id: name, description: '', problem: safeMessage(e) }
      }
      const group = groups.get(skill.id) ?? []
      group.push(skill)
      groups.set(skill.id, group)
    }
  }
  return groups
}

export function skillSources(roots) {
  validate(
    Array.isArray(roots) && roots.every((v) => typeof v === 'string' && isAbsolute(v)),
    '请指定本机技能根目录。',
  )
  const sourceRoots = [...new Set(roots)]
  function list() {
    return [...index(sourceRoots).values()]
      .map((group) => {
        const { id, description, problem } = group[0]
        if (group.some((s) => s.docHash !== group[0].docHash || s.problem !== problem))
          return { id, description: '', problem: ambiguous }
        return problem
          ? { id, description, problem }
          : {
              id,
              description,
              ...publicContract(group[0]),
              ...(group[0].local_run_only && { local_run_only: true }),
            }
      })
      .sort((a, b) => a.id.localeCompare(b.id, 'en'))
  }
  function load(id) {
    const group = index(sourceRoots).get(id)
    validate(group, '找不到已安装的本机技能。')
    try {
      let result
      for (const candidate of group) {
        validate(!candidate.problem, candidate.problem)
        const next = snapshot(candidate.folder, id)
        validate(!result || result.revision === next.revision, ambiguous)
        result = next
      }
      return result
    } catch (e) {
      throw new ClientError(safeMessage(e))
    }
  }
  return { list, load }
}
