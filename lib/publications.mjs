import { publicContract, argumentError } from '../relay/skill-contract.mjs'
import { realpathSync } from 'node:fs'
import { writableDirectory } from './skill-turn.mjs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { validatePublicDescription } from './skill-sources.mjs'
import { hash, validate } from './relay-client.mjs'
import { permits } from './collaboration-flow.mjs'
import { secretFile, scriptEnvironment } from './skill-secrets.mjs'

const contains = (base, child) => {
  const path = relative(base, child)
  return !path || (!path.startsWith('../') && path !== '..' && !isAbsolute(path))
}
function accessProfile(v = {}, dir) {
  validate(
    v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      Object.keys(v).every((k) => ['network', 'writeRoots'].includes(k)),
    '授权范围参数无效。',
  )
  const { network = false, writeRoots = [] } = v
  validate(
    typeof network === 'boolean' && Array.isArray(writeRoots) && writeRoots.length <= 16,
    '授权范围参数无效。',
  )
  const roots = writeRoots.map((path) => {
    validate(typeof path === 'string' && isAbsolute(path), '可写目录须为已存在的绝对路径。')
    let root
    try {
      root = writableDirectory(path)
    } catch {}
    validate(
      root && !contains(root, dir) && !contains(dir, root),
      '请指定有效的工作目录，不能包含 YunGuo 的私有状态。',
    )
    return root
  })
  return { network, writeRoots: [...new Set(roots)].sort() }
}

// Discovery contains metadata only. Copying a reviewed snapshot and running
// a request are separate operations, each rechecking the current publication.
export function publications({ sql, dir, me, url, sources, now, hostSkill }) {
  dir = realpathSync(dir)
  sql.exec(`CREATE TABLE IF NOT EXISTS publications(
    id TEXT PRIMARY KEY, state TEXT NOT NULL, manifest TEXT NOT NULL, updated INTEGER NOT NULL)`)
  const get = sql.prepare('SELECT * FROM publications WHERE id=?')
  const all = sql.prepare('SELECT * FROM publications ORDER BY id')
  const save = sql.prepare('INSERT OR REPLACE INTO publications VALUES(?,?,?,?)')
  const pause = sql.prepare(
    "UPDATE publications SET state=?,updated=? WHERE id=? AND state='active'",
  )
  const current = (id) => {
    const row = get.get(id)
    if (!row) return
    const manifest = JSON.parse(row.manifest)
    // A legacy publication granted invocation only. Never expand that grant.
    return { ...manifest, state: row.state, local_run_only: manifest.local_run_only !== false }
  }
  const namespace = hash([url, me]).slice(0, 24)
  function check(id, groups) {
    const manifest = current(id)
    if (!manifest || manifest.state !== 'active') return { manifest }
    let source, reason
    if (manifest.until != null && manifest.until <= now()) reason = 'expired'
    else if (groups && !permits(manifest.scope, groups)) reason = 'membership_changed'
    else {
      try {
        source = sources.load(id)
        if (
          source.revision !== manifest.sourceRevision ||
          hostSkill(id) ||
          source.local_script !== manifest.local_script ||
          (source.local_run_only && !manifest.local_run_only)
        )
          reason = 'changed'
        else if (hash(accessProfile(manifest.permissions, dir)) !== hash(manifest.permissions))
          reason = 'permissions_changed'
      } catch {
        reason = 'unavailable'
      }
    }
    if (reason) {
      pause.run(reason, now(), id)
      return { manifest: { ...manifest, state: reason } }
    }
    return { manifest, source }
  }
  function records(groups) {
    return all.all().map(({ id }) => {
      const { manifest } = check(id, groups)
      return { ...manifest, scope: manifest.state === 'active' ? manifest.scope : 'off' }
    })
  }
  function installed(query = '', groups) {
    const q = String(query).trim().toLowerCase()
    return sources
      .list()
      .filter((s) => (s.id + ' ' + s.description).toLowerCase().includes(q))
      .map((item) => {
        const { id, description, problem, local_run_only } = item
        const manifest = check(id, groups).manifest
        return {
          id,
          description,
          ...publicContract(item),
          problem: hostSkill(id) ? '与本机注册的处理器重名。' : problem,
          state: manifest?.state ?? 'unpublished',
          local_run_only: !!local_run_only || !!manifest?.local_run_only,
        }
      })
  }
  function preview(cmd, groups) {
    const id = cmd.skill,
      previous = check(id, groups).manifest
    if (cmd.scope === 'off') {
      validate(previous, '该技能没有发布记录。')
      return {
        previous,
        skill: id,
        mode: 'installed',
        local_run_only: previous.local_run_only,
        impact: ['停止新调用和复制。已取走的副本无法收回，进行中的操作可能已产生影响。'],
      }
    }
    validate(!hostSkill(id), '已有同名处理器。')
    const source = sources.load(id)
    validate(
      cmd.local_run_only === undefined || typeof cmd.local_run_only === 'boolean',
      'local_run_only 必须是布尔值。',
    )
    const local = cmd.local_run_only ?? (source.local_run_only || previous?.local_run_only === true)
    validate(
      local || !source.local_run_only,
      'SKILL.md 指定 local_run_only，仅可在发布者本机运行，不能开放复制。',
    )
    let entry
    if (source.local_script) {
      const path = secretFile(dir, namespace, id)
      let ready = false
      try {
        scriptEnvironment(path, source.local_secrets)
        ready = true
      } catch {}
      entry = {
        local_script: source.local_script,
        local_secrets: source.local_secrets,
        secretFile: path,
        secretsReady: ready,
      }
    }
    const permissions = accessProfile(cmd.permissions ?? previous?.permissions, dir)
    const description = cmd.description ?? previous?.description ?? source.description
    validate(
      typeof description === 'string' && description.trim() && description.length <= 2000,
      '请提供 1 至 2000 字的公开技能说明。',
    )
    validatePublicDescription(description)
    return {
      previous: previous ?? null,
      skill: id,
      mode: 'installed',
      local_run_only: local,
      ...entry,
      sourceRevision: source.revision,
      description: description.trim(),
      ...publicContract(source),
      permissions,
      files: source.files.length,
      ...(!local && { copyFiles: source.files.map((f) => f.path) }),
      impact: [
        local
          ? '仅在你的本机运行。对方可以委托并接收结果，不能通过 YunGuo 复制技能包。'
          : '允许受众复制完整技能包（含 SKILL.md、脚本及资源）到自己的设备学习。副本经中转传输，撤销共享也无法收回已取得的副本。',
        ...(!local && previous?.local_run_only ? ['这是从仅调用扩大到允许复制。'] : []),
        ...(local && previous?.local_run_only === false ? ['以前已取得的副本无法收回。'] : []),
        ...(entry
          ? [
              '只有固定入口 ' +
                entry.local_script +
                ' 可使用专属密钥 ' +
                entry.local_secrets.join('、') +
                '。确认脚本会校验调用者输入，不会把密钥写入文件、日志或发往非预期地址。',
            ]
          : []),
        entry
          ? '受众可以反复委托本机 Codex 使用该入口，无需你逐次同意。只向模型提供脚本退出码。'
          : '受众可以反复调用，无需你逐次同意。每次由本机 Codex 根据技能说明回答或执行操作，可运行命令和随包脚本。',
        '每个请求使用独立的本地工作目录。系统和 Homebrew 运行环境只读。' +
          (permissions.writeRoots.length
            ? '额外授权目录内的文件可能被读取、修改或删除，请确认其中没有无关私密数据。'
            : '不另授工作目录外的写权限。'),
        permissions.network
          ? '允许执行环境联网，可能访问或修改外部服务。不会自动带入你的个人登录状态。'
          : '本地工具不联网。模型推理及 Relay 收发仍需联网。',
        '技能说明和调用参数会用于 Codex 推理。单次委托只向调用方返回答复，答复可能包含技能中的信息。',
        ...(source.caller_instructions || source.input_schema
          ? ['受众在调用前即可查看调用方准备说明和参数定义，即使不允许复制技能包。']
          : []),
        ...source.warnings,
      ],
    }
  }
  function commit(p) {
    if (p.scope === 'off') {
      sql.prepare("UPDATE publications SET state='off',updated=? WHERE id=?").run(now(), p.skill)
      return { ...current(p.skill), scope: 'off' }
    }
    const { description, sourceRevision, scope, until, permissions, local_run_only } = p
    validate(typeof local_run_only === 'boolean', '请明确技能包是否允许复制。')
    validate(
      !p.local_script || (local_run_only && p.secretsReady),
      '本机密钥未就绪，请按预览配置后重新预览。',
    )
    const manifest = {
      id: p.skill,
      description,
      ...publicContract(p),
      sourceRevision,
      scope,
      until,
      permissions,
      local_run_only,
      ...(p.local_script && { local_script: p.local_script, local_secrets: p.local_secrets }),
      revision: hash([
        namespace,
        p.skill,
        sourceRevision,
        permissions,
        scope,
        until,
        local_run_only,
        randomUUID(),
      ]),
    }
    save.run(p.skill, 'active', JSON.stringify(manifest), now())
    return { ...manifest, state: 'active' }
  }
  function resolveCall(r, groups) {
    if (
      !r.revision ||
      !r.authorized ||
      r.to !== me ||
      r.expiresAt <= now() ||
      r.history.some((h) => h.action === 'hold')
    )
      return
    const { manifest, source } = check(r.skill, groups)
    if (!source || manifest.revision !== r.revision || !permits(manifest.scope, r.fromGroups))
      return
    if (argumentError(source.input_schema, r.args)) return
    const workspace = resolve(
      join(dir, 'skill-work', namespace, hash([r.from, r.id, r.version]).slice(0, 32)),
    )
    return {
      source,
      permissions: manifest.permissions,
      workspace,
      local_run_only: manifest.local_run_only,
      ...(source.local_script && { secretFile: secretFile(dir, namespace, r.skill) }),
    }
  }
  function resolveCopy(r, groups) {
    const { manifest, source } = check(r.skill, groups)
    if (
      !source ||
      source.local_run_only ||
      manifest.local_run_only !== false ||
      manifest.revision !== r.revision ||
      source.revision !== r.packageHash ||
      !permits(manifest.scope, r.fromGroups) ||
      !r.from ||
      r.from === me
    )
      return
    return source
  }
  return { installed, records, preview, commit, resolveCall, resolveCopy, current }
}
