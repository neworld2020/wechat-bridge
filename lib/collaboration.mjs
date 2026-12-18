import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { hash, relayClient, validate, ClientError } from './relay-client.mjs'
import { noticeKind, routeIncoming, terminal, transition } from './collaboration-flow.mjs'
import { skillRegistry } from './skill-registry.mjs'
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
  notify,
  ask,
  now = Date.now,
  skills,
  continuation,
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
  const api = relayClient(config, signal)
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
    available.map(({ id, description }) => {
      const saved = get('SELECT scope,until_ms FROM scopes WHERE id=?', id)
      const until = saved?.until_ms
      let scope = until && until <= now() ? 'off' : (saved?.scope ?? config.scopes?.[id] ?? 'off')
      if (scope.startsWith('group:') && !identity?.groups.includes(scope.slice(6))) scope = 'off'
      return { id, description, scope, until }
    })
  const scopeOf = (id) => grants().find((s) => s.id === id)?.scope
  const latest = (id) => {
    const v = get('SELECT content FROM local_requests WHERE id=?', id)
    return v && parse(v.content)
  }
  const local = (id) =>
    get('SELECT local_state AS state,outcome,origin FROM submissions WHERE request=?', id)
  const view = (r) => ({ ...r, local: local(r.id) })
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
    const skills = grants()
      .filter((s) => s.scope !== 'off')
      .map(({ id, description, scope }) => ({ id, description, scope }))
    if (registered !== json(skills)) {
      try {
        await api('capabilities', 'PUT', { skills })
      } catch (e) {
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
    const body = { skill, args, text, allowContact, expiresAt }
    const fingerprint = hash([to, body, cmd.continue, origin])
    const prev = get('SELECT * FROM submissions WHERE key=?', key)
    if (prev) {
      validate(prev.input_hash === fingerprint, '同一提交键不能指向另一项委托。')
      validate(prev.state !== 'failed', '这项提交已被拒绝。')
      return view(prev.request ? await request(prev.request) : await flush(prev))
    }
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
      if (check) validate(check(), '消息已经更新。')
      if (local(id)?.state === 'waiting') advance(id, 'cancel', '已停止本地后续动作。')
    } else if (action === 'reply') {
      validate(
        sender && r.status === 'waiting_sender' && sendable(text) && (!args || plain(args)),
        '只能回答对方正在等待的问题。',
      )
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
    if (!notify || now() < nextAlert) return
    const waiting = pending().filter(
      (n) => n.state === 'new' && !n.alert && n.created <= now() - 15000,
    )
    if (!waiting.length) return
    nextAlert = now() + 60000
    for (const n of waiting)
      put("UPDATE notices SET alert='attempted' WHERE id=? AND version=?", n.id, n.version)
    let result
    try {
      result = await notify(waiting.length, signal)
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
    const { events, reset } = await api('device/events?after=' + (meta('cursor') || 0))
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
    lastSync = now()
    online = true
    await alerts()
    return { count: events.length }
  }
  async function preview(cmd) {
    const { skill, scope, until = null } = cmd
    validate(known(skill), '本机未配置这项技能。')
    validate(
      typeof scope === 'string' &&
        (scope === 'off' ||
          scope === 'all' ||
          (scope.startsWith('group:') && identity.groups.includes(scope.slice(6)))),
      '范围须为本人所在组、all 或 off。',
    )
    validate(until === null || (Number.isSafeInteger(until) && until > now()), '截止时间无效。')
    const previous = grants().find((s) => s.id === skill)
    const revision = get('SELECT max(seq) AS seq FROM changes').seq
    const audience = (await api('audience?scope=' + urlId(scope))).members.sort()
    return {
      previous,
      scope,
      until,
      audience,
      confirmation: hash([me, previous, revision, scope, until, audience]),
    }
  }
  async function invoke(cmd, check) {
    validate(plain(cmd), '缺少操作。')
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
      }
      case 'skills': {
        const skills = grants()
        if (cmd.peer) {
          const scopes = [...new Set(skills.map((s) => s.scope))]
          const allowed = new Set()
          for (const scope of scopes)
            if ((await api('audience?scope=' + urlId(scope))).members.includes(cmd.peer))
              allowed.add(scope)
          return skills.filter((s) => allowed.has(s.scope))
        }
        return {
          member: me,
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
        atomic(() => {
          put('INSERT OR REPLACE INTO scopes VALUES(?,?,?)', cmd.skill, p.scope, p.until)
          put(
            'INSERT INTO changes(time,skill,scope,until_ms) VALUES(?,?,?,?)',
            now(),
            cmd.skill,
            p.scope,
            p.until,
          )
        })
        await connect(true)
        return grants().find((s) => s.id === cmd.skill)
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
  const call = (cmd, check) =>
    !stopped && cmd?.op === 'stop' ? invoke(cmd, check) : exclusive(() => invoke(cmd, check))
  const chat = conversation({ pending, mark, call, ask, known })
  function start() {
    if (timer || stopped) return
    const tick = async () => {
      try {
        await call({ op: 'sync' })
      } catch {
        online = false
      }
      if (!stopped) timer = setTimeout(tick, online ? 2500 : 10000)
    }
    timer = setTimeout(tick, 0)
  }
  async function close() {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    ctrl.abort()
    await chain
    sql.close()
  }
  return { call, start, close, chat }
}
