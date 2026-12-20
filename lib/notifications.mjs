import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { barkConfig, needsFallback, preview, pushBark } from './bark.mjs'
import { hash, validate } from './relay-client.mjs'
import { replyText } from './weixin.mjs'
import { sessionKey } from './store.mjs'

// The profile and journal are scoped to the verified relay + member. The key
// never travels through the relay, MCP, the WeChat account or the journal.
function profile(dir, owner) {
  const path = join(dir, 'notifications-' + hash([owner.url, owner.member]) + '.json')
  function read() {
    if (!existsSync(path)) return
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || stat.mode & 0o077)
      return
    const { origin, key, includeBody } = JSON.parse(readFileSync(path, 'utf8'))
    const result = barkConfig({ address: origin + '/' + key, includeBody })
    if (result.origin === origin && result.key === key) return result
  }
  function write(config) {
    if (!config) return rmSync(path, { force: true })
    const tmp = path + '.' + randomUUID()
    try {
      writeFileSync(tmp, JSON.stringify(config), { mode: 0o600, flag: 'wx', flush: true })
      renameSync(tmp, path)
    } finally {
      rmSync(tmp, { force: true })
    }
  }
  return { read, write }
}

export function ownerNotifications({
  dir,
  config,
  sql,
  signal,
  now = Date.now,
  wechat,
  push = pushBark,
}) {
  const file = profile(dir, config)
  let bark,
    settings = new AbortController()
  try {
    bark = file.read()
  } catch {
    // A broken optional destination must not disable collaboration or login.
  }
  sql.exec(`CREATE TABLE IF NOT EXISTS owner_notifications(
    key TEXT PRIMARY KEY, text TEXT NOT NULL, created INTEGER NOT NULL,
    wechat TEXT NOT NULL, bark TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 0)`)
  const run = (q, ...args) => sql.prepare(q).run(...args)
  const scope = () => AbortSignal.any([signal, settings.signal])
  function configure(next) {
    signal.throwIfAborted()
    file.write(next)
    settings.abort()
    settings = new AbortController()
    bark = next || undefined
    if (!bark || bark.includeBody) run('UPDATE owner_notifications SET pending=0 WHERE pending=1')
  }

  // A matching key is reserved before the first I/O. Unknown is a terminal
  // receipt across a crash. Never retry an indeterminate push on restart.
  async function deliver(text, { key, check, count } = {}) {
    const target = bark
    const cancel = scope()
    const allowed = () => !cancel.aborted && (!check || check())
    validate(allowed(), '这次授权已结束。')
    if (key) {
      const old = sql
        .prepare('SELECT text,wechat,bark FROM owner_notifications WHERE key=?')
        .get(key)
      if (old) {
        validate(old.text === text, '同一个通知编号不能用于不同的内容。')
        return { wechat: old.wechat, bark: old.bark, duplicate: true }
      }
      run(
        `INSERT INTO owner_notifications(key,text,created,wechat,bark)
        VALUES(?,?,?,'unknown','skipped')`,
        key,
        text,
        now(),
      )
    }
    const receipt = { wechat: 'missing', bark: 'skipped', duplicate: false }
    const send = wechat?.(!!check)
    if (send) {
      try {
        await send(text, cancel)
        receipt.wechat = 'accepted'
      } catch (e) {
        receipt.wechat = e.wx ? 'rejected' : 'unknown'
      }
    }
    if (needsFallback(receipt.wechat) && allowed()) {
      receipt.bark = target ? 'unknown' : 'disabled'
      if (target) {
        if (key)
          run(
            "UPDATE owner_notifications SET wechat=?,bark='unknown' WHERE key=?",
            receipt.wechat,
            key,
          )
        const body = count
          ? '有 ' + count + ' 项协作更新。回微信发任意一条消息唤醒我，或问工作 Agent 查看待办。'
          : target.includeBody
            ? preview(text, '完整通知请向工作 Agent 查询。')
            : '有一条新通知。回微信发任意一条消息唤醒我，或直接问工作 Agent 查看通知。'
        try {
          const result = await push(
            target,
            count ? 'WANDS · 协作更新' : 'WANDS · 工作助手',
            body,
            cancel,
          )
          if (!cancel.aborted) receipt.bark = result
        } catch {
          // A missing receipt cannot establish rejection.
        }
      }
    }
    if (key) {
      const pending = allowed() && receipt.wechat !== 'accepted' && target && !target.includeBody
      run(
        'UPDATE owner_notifications SET wechat=?,bark=?,pending=? WHERE key=?',
        receipt.wechat,
        receipt.bark,
        pending ? 1 : 0,
        key,
      )
    }
    return receipt
  }
  function call(cmd, check) {
    validate(!signal.aborted && (!check || check()), '这次授权已结束。')
    if (cmd.op === 'notify') {
      validate(
        Object.keys(cmd).length === 3 &&
          typeof cmd.key === 'string' &&
          /^[A-Za-z0-9._-]{8,128}$/.test(cmd.key) &&
          typeof cmd.text === 'string' &&
          cmd.text.trim() &&
          cmd.text.length <= 2000,
        '请提供有效的通知编号和正文。',
      )
      return deliver(cmd.text, { key: cmd.key, check })
    }
    validate(Object.keys(cmd).length === 1, '查询本人通知无需额外参数。')
    if (cmd.op === 'notificationStatus')
      return { wechat: !!wechat?.(!!check), bark: !!bark, includeBody: !!bark?.includeBody }
    validate(cmd.op === 'notifications', '未知的通知操作。')
    return sql
      .prepare(
        'SELECT text,created,wechat,bark FROM owner_notifications ORDER BY rowid DESC LIMIT 20',
      )
      .all()
  }
  return {
    call,
    configure,
    get bark() {
      return bark
    },
    get signal() {
      return scope()
    },
    async alert(count) {
      const result = await deliver('有 ' + count + ' 项协作更新。可以直接问我有哪些待办。', {
        count,
      })
      return result.wechat === 'accepted' ? 'accepted' : result.bark
    },
    pending: () =>
      signal.aborted
        ? []
        : sql
            .prepare(
              'SELECT key,text AS answer FROM owner_notifications WHERE pending=1 ORDER BY rowid LIMIT 8',
            )
            .all(),
    dismiss(rows) {
      if (signal.aborted) return
      for (const row of rows) run('UPDATE owner_notifications SET pending=0 WHERE key=?', row.key)
    },
  }
}

// Only the current receiver can supply a route. The last accepted, authorized
// reply is held in memory and is invalid as soon as another message arrives.
export function wechatChannel({
  db,
  account,
  signal,
  authorized,
  ready,
  active,
  send = replyText,
}) {
  const session = sessionKey(account)
  const latest = db.sql.prepare('SELECT max(id) AS id FROM messages')
  const current = db.sql.prepare(`SELECT context FROM replies JOIN codex_jobs USING(id)
    WHERE id=? AND session=? AND owner=? AND status='running' AND delivery='waiting'`)
  const blocked = db.sql
    .prepare(`SELECT 1 FROM native_requests WHERE state IN ('preparing','pending','interpreting','answering')
    UNION ALL SELECT 1 FROM missed_replies JOIN replies USING(id) WHERE state='offered' AND session=? LIMIT 1`)
  const unfinished = db.sql.prepare(`SELECT 1 FROM codex_jobs JOIN replies USING(id)
    WHERE session=? AND status IN ('running','queued','wake') LIMIT 1`)
  let last
  signal.addEventListener(
    'abort',
    () => {
      last = undefined
    },
    { once: true },
  )
  function eligible(interactive) {
    if (signal.aborted || !ready() || sessionKey(account) !== session || blocked.get(session))
      return
    const route = interactive ? active() : last
    if (!route || !authorized(route.topic) || latest.get().id !== route.id) return
    const context = interactive
      ? current.get(route.id, session, db.owner(account.userID))?.context
      : route.context
    if (context) return { route, context }
  }
  function select(interactive = false) {
    const selected = eligible(interactive)
    if (!selected) return
    const { route, context } = selected
    return async (answer, cancel) => {
      const fresh = eligible(interactive)
      if (
        fresh?.context !== context ||
        fresh.route.id !== route.id ||
        fresh.route.topic !== route.topic
      )
        throw Error('微信对话已变化。')
      try {
        await send(
          account,
          { context, client: randomUUID(), answer },
          AbortSignal.any([cancel, signal]),
        )
      } catch (e) {
        if (last === route) last = undefined
        throw e
      }
    }
  }
  return {
    select,
    forget() {
      last = undefined
    },
    presenting: false,
    busy() {
      return !signal.aborted && (this.presenting || !!unfinished.get(session))
    },
    remember(reply, topic) {
      last =
        !signal.aborted && reply.context && authorized(topic)
          ? { id: reply.id, context: reply.context, topic }
          : undefined
    },
  }
}
