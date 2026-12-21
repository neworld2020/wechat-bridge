import { randomUUID } from 'node:crypto'
import { validate } from './relay-client.mjs'

// A call may change another system. Only the winner of an atomic Relay claim
// may start Codex. Reconnection retries delivery, never an ambiguous side effect.
const edges = {
  queued: { reserve: 'claiming', skip: 'closed', missing: 'closed' },
  claiming: {
    won: 'running',
    lost: 'closed',
    uncertain: 'returning',
    retry: 'queued',
    missing: 'closed',
  },
  running: { settle: 'returning', uncertain: 'returning', missing: 'closed' },
  returning: { sent: 'delivered', superseded: 'closed', missing: 'closed' },
}
const uncertain = {
  action: 'fail',
  text: '执行回执不完整，无法确认是否已产生影响，请先核实，避免重复操作。',
}
const withdrawn = {
  action: 'fail',
  text: '发布范围、技能版本或有效期已改变，停止返回结果。已发生的操作无法自动撤销。',
}

export function skillInvocations({
  sql,
  now,
  signal,
  api,
  request,
  record,
  change,
  resolveCall,
  run,
  exclusive,
}) {
  sql.exec(`CREATE TABLE IF NOT EXISTS skill_calls(
    request TEXT NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL, receipt TEXT,
    updated INTEGER NOT NULL, PRIMARY KEY(request,version))`)
  const waiting = sql.prepare(
    "SELECT * FROM skill_calls WHERE state NOT IN ('closed','delivered') ORDER BY rowid",
  )
  const enqueue = sql.prepare("INSERT OR IGNORE INTO skill_calls VALUES(?,?,'queued',NULL,?)")
  const advance = sql.prepare(
    'UPDATE skill_calls SET state=?,receipt=?,updated=? WHERE request=? AND version=? AND state=?',
  )
  let active
  function step(row, event, receipt) {
    const next = edges[row.state]?.[event]
    validate(next, '调用状态已变化。')
    const body = receipt ? JSON.stringify(receipt) : null
    validate(
      advance.run(next, body, now(), row.request, row.version, row.state).changes === 1,
      '该次调用已处理。',
    )
    row.state = next
    row.receipt = body
  }
  function accept(r) {
    if (!resolveCall(r)) return false
    enqueue.run(r.id, r.version, now())
    record(r)
    return true
  }
  function resultOf(result, r) {
    const text = result?.text?.trim()
    if (!text || text.length > 12000 || Buffer.byteLength(JSON.stringify(text)) > 60000)
      return uncertain
    if (result.type === 'ask') {
      if (r.history.filter((h) => h.action === 'ask').length >= 2)
        return { action: 'fail', text: '提供的信息仍不够，请核对参数。' }
      return { action: 'ask', text }
    }
    if (result.type === 'completed') return { action: 'complete', text }
    if (result.type === 'failed') return { action: 'fail', text }
    return uncertain
  }
  function launch(row, r, context) {
    const abort = new AbortController()
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(180000, r.expiresAt - now())))
    const jobSignal = AbortSignal.any([abort.signal, signal, timeout])
    const task = { row, r, abort }
    active = task
    task.done = (async () => {
      let reply = uncertain
      try {
        jobSignal.throwIfAborted()
        const result = await run({ ...context, request: structuredClone(r), signal: jobSignal })
        if (!jobSignal.aborted) reply = resultOf(result, r)
      } catch {
        /* An absent receipt is never evidence that the operation was not run. */
      }
      if (signal.aborted) return
      step(row, 'settle', reply)
      active = undefined
      exclusive(pump).catch(() => {}) // persisted 'returning' is retried on the next poll
    })()
  }
  function recheck() {
    if (active && !resolveCall(active.r)) active.abort.abort()
  }
  // Membership changes don't advance the request version or emit events.
  // Re-read the relay projection on each poll, even for a busy worker.
  async function refreshActive() {
    const task = active
    if (!task || task.abort.signal.aborted) return
    let current
    try {
      current = await request(task.r.id)
    } catch (e) {
      if ([401, 403, 404].includes(e.status)) task.abort.abort()
      if (e.status !== 404) throw e
      return
    }
    if (task !== active) return
    if (
      current.status !== 'running' ||
      current.version !== task.r.version ||
      current.revision !== task.r.revision ||
      !resolveCall(current)
    )
      task.abort.abort()
    else task.r = current
  }
  const start = (row, key) =>
    api(
      'requests/' + encodeURIComponent(row.request) + '/updates',
      'POST',
      { action: 'start', version: row.version },
      key,
    )
  async function deliver(row, r) {
    if (r.status !== 'running' || r.version !== row.version + 1) {
      record(r)
      step(row, 'superseded')
      return
    }
    const reply = resolveCall(r) ? JSON.parse(row.receipt) : withdrawn
    try {
      await change(r, reply.action, reply.text)
    } catch (e) {
      if (e.status !== 409) throw e
      const current = await request(r.id)
      if (current.status === 'running' && current.version === r.version)
        await change(current, 'fail', withdrawn.text)
      else record(current)
    }
    step(row, 'sent')
  }
  async function claim(row, r) {
    const submitted = r.status === 'submitted' && r.version === row.version
    const key = JSON.parse(row.receipt)?.key
    // If a previous start lost its response, the persisted key can prove
    // who won. Another worker's claim returns 409. Never fail their run.
    const probe = key && r.status === 'running' && r.version === row.version + 1
    if (!submitted && !probe) {
      record(r)
      step(row, row.state === 'claiming' ? 'lost' : 'skip')
      return
    }
    if (submitted && !resolveCall(r)) {
      await change(r, 'fail', '该技能已暂停、版本已变化或当前不在授权范围内，未执行。')
      step(row, row.state === 'claiming' ? 'lost' : 'skip')
      return
    }
    const claimKey = key ?? randomUUID()
    if (row.state === 'claiming' && !key) step(row, 'retry')
    if (row.state === 'queued') step(row, 'reserve', { key: claimKey })
    try {
      r = await start(row, claimKey)
    } catch (e) {
      if (e.status !== 409) throw e
      const current = await request(row.request)
      if (current.status === 'submitted' && current.version === row.version && !current.authorized)
        await change(current, 'fail', '调用资格已失效，未执行。')
      else record(current)
      step(row, 'lost')
      return
    }
    record(r)
    if (r.status !== 'running' || r.version !== row.version + 1) {
      step(row, 'lost')
      return
    }
    // The first POST may also have reached the relay after our GET. A
    // replay receipt is evidence of the claim, never permission to launch.
    if (probe || (key && r.claimed === false)) {
      step(row, 'uncertain', uncertain)
      await deliver(row, r)
      return
    }
    if (r.claimed !== true) {
      step(row, 'lost')
      return
    }
    const context = resolveCall(r)
    if (!context) {
      step(row, 'uncertain', withdrawn)
      await deliver(row, r)
      return
    }
    step(row, 'won')
    launch(row, r, context)
    return true
  }
  async function pump() {
    await refreshActive()
    // A runner may settle while we await an unrelated row. Always skip
    // its snapshot here; the runner queues a fresh pump after settlement.
    const busy = active
    for (const row of waiting.all()) {
      if (busy?.row.request === row.request && busy.row.version === row.version) continue
      if (active && ['queued', 'claiming'].includes(row.state)) continue
      try {
        const r = await request(row.request)
        if (row.state === 'running') step(row, 'uncertain', uncertain)
        if (row.state === 'returning') await deliver(row, r)
        else if (await claim(row, r)) return
      } catch (e) {
        if (e.status !== 404) throw e
        // A relay reset may permanently remove one request. Preserve its
        // primary key so a stale event cannot enqueue the operation again.
        step(row, 'missing')
      }
    }
  }
  function status(id) {
    return sql
      .prepare(
        'SELECT state,version,updated FROM skill_calls WHERE request=? ORDER BY version DESC LIMIT 1',
      )
      .get(id)
  }
  return {
    busy: () => !!active,
    accept,
    pump,
    recheck,
    status,
    close: async () => {
      await active?.done
    },
  }
}
