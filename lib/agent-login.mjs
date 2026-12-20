import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { sessionKey } from './store.mjs'
import { replyText } from './weixin.mjs'
import { validate } from './relay-client.mjs'

const launch = (url) => promisify(execFile)('/usr/bin/open', [url], { timeout: 5000 })
const reasons = {
  disconnected: '尚未登录 WANDS。',
  consent: '当前对话尚未获得 WANDS 协作授权。',
  expired: '登录或本次授权已失效。',
  changed: '本次连接已变化，请重新核对当前账号。',
  busy: '正在配对或处理另一项授权，请稍后再试。',
  offline: '暂时无法连接协作中转，请稍后查看状态。',
  failed: '没有完成授权，请检查 Bridge 和登录页的连接。',
  cancelled: '本次授权已取消。',
  custom: '协作由本机配置文件管理。',
}
function result(phase, name) {
  const authorized = phase === 'authorized'
  return {
    phase,
    authorized,
    ...(authorized && name ? { name } : {}),
    ...(reasons[phase] ? { message: reasons[phase] } : {}),
  }
}

// Single foreground sign-in. The browser knows a random request ID, not the
// caller's turn reference. Neither identifier is a WANDS session credential.
// waiting -> applying (commit point) -> connecting -> [confirming] -> authorized | offline
// waiting -> cancelled | expired | changed | failed. No queue of deferred actions.
export function agentLogin({
  origin,
  collaboration,
  current,
  launchPage = launch,
  notify = replyText,
  mobile,
  acceptDevice,
  now = Date.now,
  ttl = 180000,
}) {
  let pending, last, active

  function valid(turn) {
    if (!turn) return true
    const { account, db } = current()
    return (
      active === turn &&
      !turn.signal.aborted &&
      account &&
      db &&
      sessionKey(account) === turn.session &&
      !!db.sql
        .prepare(
          `SELECT 1 FROM replies JOIN codex_jobs USING(id) WHERE id=? AND session=?
         AND owner=? AND status='running' AND delivery='waiting'`,
        )
        .get(turn.job, turn.session, db.owner(account.userID))
    )
  }
  // Scope is selected by the local session manager, never by a tool argument.
  // A new receiver lifetime or a different signed-in service starts empty.
  const grants = new WeakMap()
  function allows(signal, topic) {
    const entry = grants.get(signal)
    return (
      !signal.aborted &&
      !!entry &&
      entry.service === collaboration.service &&
      entry.topics.has(topic)
    )
  }
  function allow(turn) {
    let entry = grants.get(turn.signal)
    if (entry?.service !== collaboration.service) {
      entry = { service: collaboration.service, topics: new Set() }
      grants.set(turn.signal, entry)
    }
    entry.topics.add(turn.topic)
  }
  function access(turn) {
    const { phase, name } = collaboration.view()
    if (!valid(turn)) return result('changed')
    if ((turn && current().pairing) || collaboration.busy) return result('busy')
    if (phase !== 'online' && phase !== 'custom') return result(phase)
    if (!collaboration.service) return result(phase === 'custom' ? 'custom' : 'disconnected')
    if (turn && !allows(turn.signal, turn.topic)) return result('consent')
    return phase === 'custom' ? { ...result(phase), authorized: true } : result('authorized', name)
  }
  function finish(p, phase) {
    if (pending !== p) return
    if (phase === 'authorized' && p.turn) allow(p.turn)
    clearInterval(p.timer)
    p.scope.abort()
    if (p.phone && phase !== 'authorized') void p.phone.finish(false).catch(() => {})
    pending = undefined
    last = { id: p.id, phase, revision: p.revision }
    p.done.resolve(result(phase, collaboration.view().name))
  }
  function authorize(p) {
    if (!p.phone) return finish(p, 'authorized')
    p.step = 'confirming'
    const service = collaboration.service
    void p.phone
      .finish(true)
      .then(() => {
        check()
        if (pending !== p) return
        const state = access(p.turn)
        finish(
          p,
          service === collaboration.service && (state.authorized || state.phase === 'consent')
            ? 'authorized'
            : 'changed',
        )
      })
      .catch(() => finish(p, 'failed'))
  }
  function check() {
    const p = pending
    if (!p) return
    const { revision, pairing } = current()
    if (!valid(p.turn) || (p.turn && pairing) || p.revision !== revision)
      return finish(p, 'changed')
    if (p.step === 'connecting') {
      const state = access(p.turn)
      if (state.authorized || state.phase === 'consent') return authorize(p)
      if (!['connecting', 'busy'].includes(state.phase) || now() >= p.expiresAt)
        return finish(p, 'offline')
    } else if ((p.step === 'waiting' || p.step === 'confirming') && now() >= p.expiresAt)
      finish(p, 'expired')
  }
  function inspect(id, { cancel, approve } = {}) {
    check()
    const p = pending
    if (p && p.id === id && !p.phone) {
      if (cancel === true && p.step === 'waiting') finish(p, 'cancelled')
      else if (approve === true && p.step === 'waiting' && p.action === 'approve') {
        const state = access(p.turn)
        if (state.phase === 'consent' && p.service === collaboration.service)
          finish(p, 'authorized')
        else finish(p, state.phase === 'offline' ? 'offline' : 'changed')
      } else
        return {
          ok: true,
          phase: 'waiting',
          action: p.action,
          scoped: !!p.turn,
          expiresAt: p.expiresAt,
          submitted: p.step !== 'waiting',
          ...(p.action === 'approve' ? { name: collaboration.view().name } : {}),
        }
    }
    return {
      ok: true,
      phase:
        last && id === last.id && last.revision === current().revision ? last.phase : 'changed',
    }
  }
  // Validate before talking to WANDS, and again just before writing anything.
  // A wrong password leaves the same browser request available for retry.
  function permit(action, args) {
    check()
    const p = pending
    validate(
      p &&
        !p.phone &&
        p.id === args.authorization &&
        p.action === 'login' &&
        action === 'login' &&
        p.step === 'waiting',
      '授权已失效，请回到工作 Agent。',
    )
    return p
  }
  function committing(p) {
    check()
    validate(pending === p && p.step === 'waiting', '授权已失效，请回到工作 Agent。')
    p.step = 'applying'
  }
  function committed(p) {
    if (pending !== p) return
    p.step = 'connecting'
    p.revision = current().revision
    check()
  }
  function failed(p) {
    if (p?.step === 'applying') finish(p, 'failed')
  }
  async function receivePhone(p) {
    try {
      const result = await p.phone.wait()
      check()
      if (pending !== p || p.step !== 'waiting') return
      if (result.phase !== 'approved')
        return finish(p, result.phase === 'cancelled' ? 'cancelled' : 'expired')
      if (p.action === 'approve') {
        if (
          result.member !== collaboration.member ||
          p.service !== collaboration.service ||
          access(p.turn).phase !== 'consent'
        )
          return finish(p, 'changed')
        return authorize(p)
      }
      await acceptDevice(p, result.config)
    } catch {
      finish(p, 'failed')
    }
  }
  async function offerPhone(p) {
    if (!mobile || !p.turn || !valid(p.turn)) return false
    const { account, db } = current()
    const { context } = db.sql.prepare('SELECT context FROM replies WHERE id=?').get(p.turn.job)
    if (!context || (p.action === 'approve' && !collaboration.member)) return false
    try {
      p.phone = await mobile({ action: p.action, member: collaboration.member }, p.scope.signal)
      check()
      if (pending !== p) {
        void p.phone.finish(false).catch(() => {})
        return true
      }
      const intro =
        p.action === 'login'
          ? '这一步需要登录 WANDS。'
          : '这一步需要为当前对话授权，请用同一个 WANDS 账号确认。'
      const answer =
        intro +
        '请在 3 分钟内打开链接，核对数字 ' +
        p.phone.code +
        ' 后确认。我会接着处理刚才的请求。请勿转发链接或在聊天里发送密码。\n' +
        p.phone.link
      await notify(
        account,
        { context, client: randomUUID(), answer },
        AbortSignal.any([p.scope.signal, p.turn.signal]),
      )
      check()
      if (pending === p) void receivePhone(p)
      return true
    } catch {
      if (p.phone) void p.phone.finish(false).catch(() => {})
      p.phone = undefined
      check()
      return pending !== p
    }
  }
  async function begin(turn, signal) {
    const revision = current().revision
    let state = access(turn)
    // Give a stored rotating session a chance to reconnect before asking for a password.
    for (let i = 0; state.phase === 'connecting' && i < 75; i++) {
      await delay(200, null, { signal })
      if (revision !== current().revision) return result('changed')
      state = access(turn)
    }
    if (!['disconnected', 'expired', 'consent'].includes(state.phase)) return state
    check()
    if (pending) return pending.turn === turn ? pending.done.promise : result('busy')
    if (turn?.outcome) return turn.outcome.authorized ? state : turn.outcome
    const p = (pending = {
      id: randomUUID(),
      scope: new AbortController(),
      revision,
      turn,
      action: state.phase === 'consent' ? 'approve' : 'login',
      service: collaboration.service,
      expiresAt: now() + ttl,
      step: 'waiting',
      done: Promise.withResolvers(),
    })
    p.timer = setInterval(check, 250)
    p.timer.unref()
    const cancel = () => {
      if (p.step === 'waiting') finish(p, 'cancelled')
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      if (!turn || !mobile || !(await offerPhone(p))) {
        try {
          await launchPage(origin + '/wands/login#agent=' + p.id)
        } catch {
          finish(p, 'failed')
        }
        check()
        if (turn && pending === p && p.step === 'waiting') {
          const { account, db } = current()
          const { context } = db.sql.prepare('SELECT context FROM replies WHERE id=?').get(turn.job)
          const action =
            p.action === 'approve' ? '授权当前对话' : '用个人 WANDS 账号登录并授权当前对话'
          const answer =
            '已在运行 Bridge 的 Mac 上打开 WANDS 授权页。请在 3 分钟内' +
            action +
            '，我会接着处理刚才的请求。请勿在微信里发送密码。'
          void notify(account, { context, client: randomUUID(), answer }, turn.signal).catch(
            () => {},
          )
        }
      }
      const outcome = await p.done.promise
      if (turn) turn.outcome = outcome
      return outcome
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  async function call(command, ref, signal) {
    const turn = ref === undefined ? undefined : active
    validate(
      ref === undefined || (turn && ref === turn.ref && valid(turn)),
      '当前微信任务已结束或配对已变更。',
    )
    if (command?.op === 'access' || command?.op === 'login') {
      validate(Object.keys(command).length === 1, '授权操作不接收账号、密码或其他参数。')
      return command.op === 'access' ? access(turn) : begin(turn, signal)
    }
    // Only the currently running owner turn can use this path. In particular,
    // a desktop sign-in alone never grants access to a conversation.
    validate(turn && access(turn).authorized, '请先通过 wands_login 为当前对话授权。')
    const service = collaboration.service
    return service.call(
      command,
      () => valid(turn) && service === collaboration.service && access(turn).authorized,
    )
  }

  async function withTurn(job, signal, run) {
    const { account } = current()
    const turn = {
      ref: randomUUID(),
      job: job.id,
      topic: job.topic ?? job.id,
      session: sessionKey(account),
      signal,
    }
    active = turn
    try {
      if (valid(turn)) job.collaboration = { turn: turn.ref }
      return await run()
    } finally {
      if (active === turn) active = undefined
      check()
    }
  }
  return {
    call,
    withTurn,
    allows,
    activeTopic: () => active?.topic,
    activeJob: () => active?.job,
    inspect,
    permit,
    committing,
    committed,
    failed,
    check,
    close() {
      if (pending) finish(pending, 'changed')
    },
  }
}
