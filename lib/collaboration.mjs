import { publicContract, contractError, argumentError } from '../relay/skill-contract.mjs'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { hash, relayClient, validate, ClientError } from './relay-client.mjs'
import { noticeKind, routeIncoming, terminal, transition } from './collaboration-flow.mjs'
import { publications } from './publications.mjs'
import { skillInvocations } from './skill-invocations.mjs'
import { skillTransfer } from './skill-transfer.mjs'
import { skillRegistry } from './skill-registry.mjs'
import { ownerNotifications } from './notifications.mjs'
import { conversation } from './collaboration-dialogue.mjs'

const json = JSON.stringify,
  parse = JSON.parse
const urlId = (id) => encodeURIComponent(id)
const plain = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const sendable = (x) => typeof x === 'string' && x.trim() && x.length <= 2000
const invalid = (e) => e instanceof ClientError && [400, 403, 404, 409, 413, 422].includes(e.status)
export function createCollaboration({
  config,
  dir,
  channels,
  ask,
  now = Date.now,
  skills,
  sources,
  runSkill,
  continuation,
  onConnection,
}) {
  const { catalog: available, known, describe, run } = skillRegistry(skills)
  if (continuation)
    validate(
      typeof continuation.prepare === 'function' && typeof continuation.apply === 'function',
      '缺少本地后续动作的处理函数。',
    )

  const ctrl = new AbortController()
  const { signal } = ctrl
  const me = config.member
  validate(typeof me === 'string' && me.length > 0, '请指定本机成员 ID。')
  const api = relayClient(config, signal, dir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const sql = new DatabaseSync(
    join(dir, 'collab-' + hash([config.url, me]).slice(0, 24) + '.sqlite'),
  )
  sql.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE IF NOT EXISTS local_requests(id TEXT PRIMARY KEY, version INTEGER, content TEXT, updated INTEGER);
    CREATE TABLE IF NOT EXISTS submissions(
      key TEXT PRIMARY KEY, input_hash TEXT, payload TEXT, state TEXT, request TEXT UNIQUE, plan TEXT, local_state TEXT, outcome TEXT, origin TEXT);
    CREATE TABLE IF NOT EXISTS notices(
      id TEXT PRIMARY KEY, version INTEGER, kind TEXT, state TEXT, created INTEGER, alert TEXT);
    CREATE TABLE IF NOT EXISTS scopes(id TEXT PRIMARY KEY, scope TEXT, until_ms INTEGER);
    CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY, time INTEGER,skill TEXT,scope TEXT,until_ms INTEGER);
  `)
  const notifications = ownerNotifications({
    dir,
    settings: channels?.bark,
    sql,
    signal,
    now,
    wechat: channels?.wechat,
    push: channels?.push,
  })
  const get = (q, ...args) => sql.prepare(q).get(...args)
  const rows = (q, ...args) => sql.prepare(q).all(...args)
  const put = (q, ...args) => sql.prepare(q).run(...args)
  const meta = (k) => get('SELECT value FROM meta WHERE key=?', k)?.value
  const set = (k, v) => put('INSERT OR REPLACE INTO meta VALUES(?,?)', k, String(v))
  const atomic = (f) => {
    sql.exec('BEGIN IMMEDIATE')
    try {
      const r = f()
      sql.exec('COMMIT')
      return r
    } catch (e) {
      sql.exec('ROLLBACK')
      throw e
    }
  }
  const grants = () =>
    available.map((item) => {
      const { id, description } = item
      const saved = get('SELECT scope,until_ms FROM scopes WHERE id=?', id)
      const until = saved?.until_ms
      let scope = until && until <= now() ? 'off' : (saved?.scope ?? config.scopes?.[id] ?? 'off')
      if (scope.startsWith('group:') && !identity?.groups.includes(scope.slice(6))) scope = 'off'
      return { id, description, ...publicContract(item), scope, until, local_run_only: true }
    })
  const published =
    sources && publications({ sql, dir, me, url: config.url, sources, now, hostSkill: known })
  if (published) validate(typeof runSkill === 'function', '未配置本地技能执行器。')
  const allGrants = () => [...grants(), ...(published?.records(identity?.groups) ?? [])]
  const copies = skillTransfer({
    dir,
    url: config.url,
    me,
    api,
    signal,
    resolveCopy: published && ((job) => published.resolveCopy(job, identity?.groups)),
  })
  const scopeOf = (id) => grants().find((s) => s.id === id)?.scope
  const latest = (id) => {
    const v = get('SELECT content FROM local_requests WHERE id=?', id)
    return v && parse(v.content)
  }
  const local = (id) =>
    get('SELECT local_state AS state,outcome,origin FROM submissions WHERE request=?', id)
  const view = (r) => ({ ...r, local: local(r.id), execution: jobs?.status(r.id) })
  const request = (id) => api('requests/' + urlId(id))
  const names = new Map()
  let timer,
    chain = Promise.resolve(),
    online = false,
    stopped = false,
    registered = '',
    lastSync = 0,
    identity
  function exclusive(fn) {
    const next = chain.then(() => {
      signal.throwIfAborted()
      return fn()
    })
    chain = next.catch(() => {})
    return next
  }
  const jobs =
    published &&
    skillInvocations({
      sql,
      now,
      signal,
      api,
      request,
      record,
      change,
      exclusive,
      resolveCall: (r) => published.resolveCall(r, identity?.groups),
      run: runSkill,
    })
  function directory(granted = allGrants()) {
    const skills = granted
      .filter((s) => s.scope !== 'off')
      .map(
        ({
          id,
          description,
          scope,
          revision,
          until,
          local_run_only,
          sourceRevision,
          ...other
        }) => ({
          id,
          description,
          ...publicContract(other),
          scope,
          ...(revision
            ? {
                revision,
                until,
                local_run_only,
                ...(local_run_only === false && { packageHash: sourceRevision }),
              }
            : {}),
        }),
      )
    validate(
      Buffer.byteLength(json({ skills })) <= 65536,
      '共享目录总大小超过 64 KiB，请缩短说明或减少发布的技能。',
    )
    return skills
  }
  let checkIdentityAt = 0
  async function connect(publish = false, retry = true) {
    if (!identity || now() >= checkIdentityAt) {
      identity = null
      const data = await api('me')
      validate(data.id === me, '中转身份不匹配，已停止协作。')
      identity = data
      checkIdentityAt = now() + 60000
    }
    if (!publish) return
    const skills = directory()
    jobs?.recheck()
    if (registered !== json(skills)) {
      try {
        await api('capabilities', 'PUT', { skills })
      } catch (e) {
        registered = ''
        if (!retry || e.status !== 400) throw e
        identity = null
        return connect(true, false)
      }
      registered = json(skills)
    }
  }
  async function members() {
    const { members } = await api('members')
    names.clear()
    for (const m of members) names.set(m.id, m.name)
    return members
  }
  function stepNotice(row, event) {
    put(
      'UPDATE notices SET state=? WHERE id=? AND version=?',
      transition('notice', row.state, event),
      row.id,
      row.version,
    )
  }
  function advance(id, event, outcome = null) {
    const row = local(id)
    put(
      'UPDATE submissions SET local_state=?,outcome=? WHERE request=?',
      transition('continuation', row.state, event),
      outcome,
      id,
    )
  }
  function resume(r) {
    const sub = get('SELECT * FROM submissions WHERE request=?', r.id)
    if (!sub?.plan || !['waiting', 'applying'].includes(sub.local_state) || !terminal.has(r.status))
      return
    const original = parse(sub.payload)
    // No evidence that an interrupted external effect did or did not run.
    // Never repeat it based only on the cursor being replayed.
    if (sub.local_state === 'applying') {
      advance(r.id, 'failed', '上次本地操作中断，结果待核实，未自动重试。')
      return
    }
    const saved = parse(sub.plan)
    if (
      !continuation ||
      saved?.format !== 'local-plan-v1' ||
      saved.adapter !== (continuation.id ?? null)
    ) {
      advance(r.id, 'obsolete', '原本地后续动作已不可用，委托结果仍可查看。')
      return
    }
    if (
      r.redacted ||
      r.expiresAt <= now() ||
      r.status !== 'completed' ||
      original.to !== r.to ||
      r.from !== me ||
      original.body.skill !== r.skill ||
      !isDeepStrictEqual(original.body.args, r.args)
    ) {
      advance(r.id, 'obsolete', '委托未完成、已过期或参数发生变化，已停止后续动作。')
      return
    }
    advance(r.id, 'arrive')
    try {
      const result = continuation.apply(saved.plan, structuredClone(r))
      validate(
        ['applied', 'failed', 'conflict'].includes(result?.status) && sendable(result.text),
        '本地操作回执无效。',
      )
      advance(r.id, result.status, result.text)
    } catch {
      advance(r.id, 'failed', '无法核实本地后续动作的结果，请先核对。')
    }
  }
  function record(r) {
    validate(r.from === me || r.to === me, '该事件不属于当前身份。')
    const old = latest(r.id)
    if (old && old.version > r.version) return
    resume(r)
    if (old?.version === r.version) return
    atomic(() => {
      put('INSERT OR REPLACE INTO local_requests VALUES(?,?,?,?)', r.id, r.version, json(r), now())
      const prior = get('SELECT * FROM notices WHERE id=?', r.id)
      if (prior && prior.state !== 'obsolete') stepNotice(prior, 'replace')
      const kind = noticeKind(r, me)
      if (kind)
        put(
          "INSERT OR REPLACE INTO notices VALUES(?,?,?,'new',?,NULL)",
          r.id,
          r.version,
          kind,
          now(),
        )
    })
  }
  async function change(r, action, text, data, args, check) {
    if (check) validate(check(), '消息已有更新，未执行。')
    const body = { action, text, version: r.version, data, args }
    const updated = await api(
      'requests/' + urlId(r.id) + '/updates',
      'POST',
      body,
      hash([me, r.id, r.version, action, text, data, args]),
    )
    record(updated)
    return updated
  }
  async function execute(r, manual = false, check) {
    const scope = scopeOf(r.skill)
    const route = manual ? 'execute' : routeIncoming(r, scope, known(r.skill))
    if (route === 'none') {
      record(r)
      return r
    }
    if (route === 'hold') return change(r, 'hold', '已转交本人，等待决定。')
    if (route === 'fail') return change(r, 'fail', '无法自动处理。按你的要求，没有打扰本人。')
    const result = await run(r.skill, r.args, signal)
    signal.throwIfAborted()
    if (!manual && scope !== scopeOf(r.skill)) return processRequest(await request(r.id))
    if (!manual && result.type === 'ask' && r.history.filter((h) => h.action === 'ask').length >= 2)
      return r.allowContact
        ? change(r, 'hold', '仍需要补充信息，已转交本人。')
        : change(r, 'fail', '未能确定查询条件，没有打扰本人。')
    if (result.type === 'ask') return change(r, 'ask', result.text, undefined, undefined, check)
    if (result.type === 'failed') return change(r, 'fail', result.text, undefined, undefined, check)
    validate(result.type === 'completed', '技能没有返回有效结果。')
    return change(r, 'complete', result.text, result.data, undefined, check)
  }
  async function processRequest(r) {
    if (r.to === me && r.status === 'submitted') {
      try {
        if (jobs && r.revision) {
          if (jobs.accept(r)) return r
          return await change(r, 'fail', '已发布技能的版本、权限或期限已变化，未执行。')
        }
        return await execute(r)
      } catch (e) {
        if (e.status !== 409) throw e
        r = await request(r.id)
        if (r.status === 'submitted' && !r.authorized) return execute(r)
        if (r.status === 'submitted') throw e
      }
    }
    record(r)
    return r
  }
  async function flush(row) {
    const { to, body } = parse(row.payload)
    let r
    try {
      r = await api('inboxes/' + urlId(to) + '/requests', 'POST', body, row.key)
    } catch (e) {
      if (invalid(e))
        put(
          'UPDATE submissions SET state=? WHERE key=?',
          transition('creation', row.state, 'invalid'),
          row.key,
        )
      throw e
    }
    put(
      'UPDATE submissions SET state=?,request=? WHERE key=?',
      transition('creation', row.state, 'accepted'),
      r.id,
      row.key,
    )
    record(r)
    return r
  }
  // A request may come from a fresh client with no prior discover call.
  // Never preflight a replay against a newer contract or trust a caller-supplied schema.
  async function preflight(to, skill, revision, args) {
    if (skill === 'message') return
    const { skills } = await api('capabilities')
    const item = skills.find(
      (s) =>
        s.owner === to && s.id === skill && (revision === undefined || s.revision === revision),
    )
    if (!item) return
    validate(!contractError(item), '技能参数定义无效，请重新核对目录。')
    const error = argumentError(item.input_schema, args)
    validate(!error, error)
  }
  async function submit(cmd) {
    const {
      to,
      key,
      skill = 'message',
      args = {},
      text,
      allowContact = false,
      expiresAt,
      origin = '',
    } = cmd
    validate(typeof key === 'string' && /^[\w-]{8,100}$/.test(key), '需要稳定且唯一的提交键。')
    validate(
      typeof to === 'string' &&
        to !== me &&
        !!to &&
        plain(args) &&
        typeof skill === 'string' &&
        sendable(text) &&
        typeof allowContact === 'boolean',
      '委托参数不完整。',
    )
    validate(typeof origin === 'string' && origin.length <= 300, '原任务说明过长。')
    if (cmd.revision !== undefined)
      validate(
        typeof cmd.revision === 'string' && /^[a-f0-9]{64}$/.test(cmd.revision),
        '技能版本无效。',
      )
    const body = { skill, args, text, allowContact, expiresAt, revision: cmd.revision }
    const fingerprint = hash([to, body, cmd.continue, origin])
    const prev = get('SELECT * FROM submissions WHERE key=?', key)
    if (prev) {
      validate(prev.input_hash === fingerprint, '同一提交键不能指向另一项委托。')
      validate(prev.state !== 'failed', '这项提交已被拒绝。')
      return view(prev.request ? await request(prev.request) : await flush(prev))
    }
    await preflight(to, skill, cmd.revision, args)
    // Freeze the creation deadline before the first network attempt.
    if (body.expiresAt === undefined) body.expiresAt = now() + 7 * 86400000
    let plan = null
    if (cmd.continue !== undefined) {
      validate(continuation && plain(cmd.continue), '本机没有可用的后续动作处理器。')
      const prepared = continuation.prepare(
        structuredClone(cmd.continue),
        structuredClone({ from: me, to, ...body }),
      )
      validate(plain(prepared) && typeof prepared.then !== 'function', '本地后续计划无效。')
      plan = { format: 'local-plan-v1', adapter: continuation.id ?? null, plan: prepared }
    }
    put(
      "INSERT INTO submissions(key,input_hash,payload,state,plan,local_state,origin) VALUES(?,?,?,'queued',?,?,?)",
      key,
      fingerprint,
      json({ to, body }),
      plan ? json(plan) : null,
      plan ? 'waiting' : null,
      origin,
    )
    return view(await flush(get('SELECT * FROM submissions WHERE key=?', key)))
  }
  async function update(cmd, check) {
    const { id, version, action, text, args } = cmd
    // The local follow-up can still be cancelled even if the server is unreachable.
    const localRequest = action === 'cancel' ? latest(id) : null
    if (
      localRequest?.from === me &&
      localRequest.version === version &&
      local(id)?.state === 'waiting'
    ) {
      if (check) validate(check(), '消息已经更新。')
      advance(id, 'cancel', '已停止本地后续动作。')
    }
    const r = await request(id)
    if (r.version !== version) {
      record(r)
      throw new ClientError('请求已经更新，请查看最新内容再决定。', 409)
    }
    const owner = r.to === me && r.status === 'waiting_owner'
    const sender = r.from === me
    if (action === 'allow') {
      validate(owner, '当前没有待你决定的事项。')
      return view(await execute(r, true, check))
    }
    if (action === 'cancel') {
      validate(sender && !terminal.has(r.status), '这项请求无法撤回。')
      validate(r.status !== 'running', '对方已开始执行，不能保证撤回。请先核对结果。')
      if (check) validate(check(), '消息已经更新。')
      if (local(id)?.state === 'waiting') advance(id, 'cancel', '已停止本地后续动作。')
    } else if (action === 'reply') {
      validate(
        sender && r.status === 'waiting_sender' && sendable(text) && (!args || plain(args)),
        '只能回答对方正在等待的问题。',
      )
      if (args) await preflight(r.to, r.skill, r.revision, { ...r.args, ...args })
    } else {
      validate(owner && ['complete', 'decline', 'ask'].includes(action), '没有适用的待办。')
      if (action !== 'decline') validate(sendable(text), '需要明确的对外文字。')
    }
    return view(
      await change(
        r,
        action,
        action === 'cancel' ? '已撤回。' : action === 'decline' ? '这次暂不提供。' : text,
        undefined,
        action === 'reply' ? args : undefined,
        check,
      ),
    )
  }

  function pending() {
    return rows("SELECT * FROM notices WHERE state IN ('new','presented') ORDER BY created,id")
      .map((n) => ({ ...n, r: latest(n.id) }))
      .filter((n) => n.kind === 'result' || n.r.expiresAt > now())
      .map((n) => ({
        ...n,
        name:
          names.get(n.r.from === me ? n.r.to : n.r.from) ?? (n.r.from === me ? n.r.to : n.r.from),
        title: n.r.skill === 'message' ? '留言' : n.r.skill,
        description: describe(n.r.skill),
        local: local(n.id),
      }))
  }
  function mark(row, op) {
    const active = get('SELECT * FROM notices WHERE id=? AND version=?', row.id, row.version)
    if (active && (active.state === 'new' || (op === 'read' && active.state === 'presented')))
      stepNotice(active, op)
  }
  let nextAlert = 0
  async function alerts() {
    if (now() < nextAlert || channels?.defer?.()) return
    const waiting = pending().filter(
      (n) => n.state === 'new' && !n.alert && n.created <= now() - 15000,
    )
    if (!waiting.length) return
    nextAlert = now() + 60000
    for (const n of waiting)
      put("UPDATE notices SET alert='attempted' WHERE id=? AND version=?", n.id, n.version)
    let result
    try {
      result = await notifications.alert(waiting.length)
    } catch {
      result = 'unknown'
    }
    for (const n of waiting)
      put(
        'UPDATE notices SET alert=? WHERE id=? AND version=?',
        result || 'disabled',
        n.id,
        n.version,
      )
  }
  async function sync() {
    await connect(true)
    if (!names.size) await members()
    for (const row of rows("SELECT * FROM submissions WHERE state='queued'")) {
      try {
        await flush(row)
      } catch (e) {
        if (!invalid(e)) throw e
      }
    }
    const {
      events,
      reset,
      copies: transfers,
    } = await api('device/events?after=' + (meta('cursor') || 0))
    copies.offer(transfers)
    if (reset) {
      set('cursor', 0)
      registered = ''
    }
    for (const e of events) {
      if (!Number.isSafeInteger(e.seq) || e.seq <= Number(meta('cursor') || 0)) continue
      const known = latest(e.requestId)
      if (!known || known.version < e.version || (known.to === me && known.status === 'submitted'))
        await processRequest(await request(e.requestId))
      set('cursor', e.seq)
    }
    await jobs?.pump()
    lastSync = now()
    online = true
    await alerts()
    return { count: events.length }
  }
  async function preview(cmd) {
    const { skill } = cmd
    validate(
      known(skill) || (published && typeof skill === 'string' && skill !== 'message'),
      '本机未配置这项技能。',
    )
    // A copy-policy edit must not silently expand a group's audience or
    // remove a deadline. Explicit changes still go through the same preview.
    const prior = !known(skill) && published?.current(skill)
    const active =
      prior?.state === 'active' && cmd.scope !== 'off' && (!prior.until || prior.until > now())
    const { scope = active ? prior.scope : 'all', until = active ? prior.until : null } = cmd
    validate(
      typeof scope === 'string' &&
        (scope === 'off' ||
          scope === 'all' ||
          (scope.startsWith('group:') && identity.groups.includes(scope.slice(6)))),
      '范围须为本人所在组、all 或 off。',
    )
    validate(until === null || (Number.isSafeInteger(until) && until > now()), '截止时间无效。')
    const audience = (await api('audience?scope=' + urlId(scope))).members.sort()
    if (known(skill))
      validate(
        cmd.local_run_only === undefined || cmd.local_run_only === true,
        '本机注册的处理器只能在本机运行，不能复制。',
      )
    const details = known(skill)
      ? {
          previous: grants().find((s) => s.id === skill),
          ...publicContract(available.find((s) => s.id === skill)),
          local_run_only: true,
        }
      : published.preview(cmd, identity.groups)
    for (const [key, value] of Object.entries(publicContract(cmd)))
      validate(
        isDeepStrictEqual(details[key], value),
        '公开调用要求有变化，请核对技能文件并重新预览。',
      )
    const revision = get('SELECT max(seq) AS seq FROM changes').seq
    return {
      ...details,
      scope,
      until,
      audience,
      confirmation: hash([config.url, me, skill, details, revision, scope, until, audience]),
    }
  }
  async function invoke(cmd, check) {
    validate(plain(cmd), '缺少操作。')
    if (cmd.caller_instructions !== undefined || cmd.input_schema !== undefined)
      validate(['preview', 'publish'].includes(cmd.op), '调用要求由发布版本决定。')
    if (cmd.op === 'installed') return published?.installed(cmd.query, identity?.groups) ?? []
    if (cmd.op === 'status') return { member: me, online, lastSync, waiting: pending().length }
    if (cmd.op === 'stop') {
      validate(local(cmd.id)?.state === 'waiting', '没有待停止的本地后续动作。')
      advance(cmd.id, 'cancel', '已停止本地后续动作，委托仍在。')
      return local(cmd.id)
    }
    if (cmd.op === 'notices')
      return pending().map((n) => ({
        id: n.id,
        version: n.version,
        kind: n.kind,
        name: n.name,
        title: n.title,
        state: n.state,
      }))
    if (cmd.op === 'seen') {
      const n = pending().find(
        (x) => x.id === cmd.id && x.version === cmd.version && x.kind === 'result',
      )
      validate(n, '未找到相应的未读结果。')
      mark(n, 'read')
      return { seen: true }
    }
    if (cmd.op === 'sync') return sync()
    if (cmd.op === 'respond' && cmd.action === 'cancel' && identity) return update(cmd, check)
    await connect()
    switch (cmd.op) {
      case 'learned':
        return copies.learned(cmd)
      case 'notify':
      case 'notificationStatus':
      case 'notifications':
        return notifications.call(cmd, check)
      case 'members': {
        const q = String(cmd.query || '')
          .trim()
          .toLowerCase()
        return (await members()).filter((m) =>
          [m.id, m.name, ...m.aliases].some((n) => n.toLowerCase().includes(q)),
        )
      }
      case 'discover': {
        const { skills } = await api('capabilities')
        const q = String(cmd.query || '').toLowerCase()
        return skills
          .filter(
            (s) =>
              s.owner !== me &&
              (!cmd.owner || s.owner === cmd.owner) &&
              (s.id + ' ' + s.description).toLowerCase().includes(q),
          )
          .slice(0, 40)
          .map((s) => ({ ...s, local_run_only: s.local_run_only !== false }))
      }
      case 'skills': {
        const skills = allGrants()
        if (cmd.peer) {
          validate(
            registered === json(directory(skills)),
            '本机共享目录还未确认同步，请先同步再查询。',
          )
          const scopes = [...new Set(skills.map((s) => s.scope))]
          const allowed = new Set()
          for (const scope of scopes)
            if ((await api('audience?scope=' + urlId(scope))).members.includes(cmd.peer))
              allowed.add(scope)
          return skills.filter((s) => allowed.has(s.scope))
        }
        return {
          member: me,
          directorySynced: registered === json(directory(skills)),
          groups: identity.groups,
          skills,
          changes: rows('SELECT * FROM changes ORDER BY seq DESC LIMIT 12'),
        }
      }
      case 'preview':
        return preview(cmd)
      case 'publish': {
        const p = await preview(cmd)
        validate(cmd.confirmation === p.confirmation, '范围或版本变化，请先重新预览。')
        if (p.mode === 'installed' && p.scope !== 'off')
          validate(
            cmd.local_run_only === p.local_run_only,
            '请明确确认预览中的本机运行或允许复制选项。',
          )
        validate(!check || check(), '任务已发生变化，未发布。')
        atomic(() => {
          if (p.mode === 'installed') published.commit(p)
          else put('INSERT OR REPLACE INTO scopes VALUES(?,?,?)', cmd.skill, p.scope, p.until)
          put(
            'INSERT INTO changes(time,skill,scope,until_ms) VALUES(?,?,?,?)',
            now(),
            cmd.skill,
            p.scope,
            p.until,
          )
          // The Relay atomically replaces the full directory. Refuse oversized
          // changes before committing so an invalid addition cannot block sync.
          directory()
        })
        jobs?.recheck()
        try {
          await connect(true)
        } catch {
          online = false
          throw new ClientError(
            '本机已保存变更，未能确认中转同步。YunGuo 将重试，请先查看状态，不要重复发布。',
            503,
          )
        }
        return allGrants().find((s) => s.id === cmd.skill)
      }
      case 'request':
        return submit(cmd)
      case 'respond':
        return update(cmd, check)
      case 'inspect':
        return view(await request(cmd.id))
      case 'list': {
        const { requests } = await api('requests')
        return requests
          .filter(
            (r) =>
              (!cmd.peer || r.from === cmd.peer || r.to === cmd.peer) &&
              (!cmd.status || r.status === cmd.status) &&
              (!cmd.direction || (cmd.direction === 'in' ? r.to === me : r.from === me)),
          )
          .slice(0, 100)
          .map((r) => ({
            id: r.id,
            version: r.version,
            from: r.from,
            to: r.to,
            skill: r.skill,
            text: r.text.slice(0, 180),
            status: r.status,
            expiresAt: r.expiresAt,
            local: local(r.id),
          }))
      }
      default:
        throw new ClientError('未知的协作操作。')
    }
  }
  // A local stop must not wait behind a network round trip which could
  // deliver a result before its local follow-up can be cancelled.
  const call = (cmd, check) => {
    if (!stopped && cmd?.op === 'stop') return invoke(cmd, check)
    if (cmd?.op === 'learn') return exclusive(() => connect()).then(() => copies.learn(cmd, check))
    return exclusive(() => invoke(cmd, check))
  }
  const chat = conversation({ pending, mark, call, ask, known })
  function start() {
    if (timer || stopped) return
    const tick = async () => {
      let phase = 'online'
      try {
        await call({ op: 'sync' })
      } catch (e) {
        online = false
        phase = [401, 403].includes(e.status) ? 'expired' : 'offline'
      }
      if (stopped) return
      onConnection?.(phase)
      timer = setTimeout(tick, online ? 2500 : 10000)
    }
    timer = setTimeout(tick, 0)
  }
  async function close() {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    ctrl.abort()
    await chain
    await copies.close()
    await jobs?.close()
    sql.close()
  }
  return { call, start, close, chat, notifications, busy: () => !!jobs?.busy() }
}
