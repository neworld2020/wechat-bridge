import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { validate } from './weixin.mjs'

export const root = join(homedir(), 'Library/Application Support/YunGuo')
const credential = join(root, 'account.json')
export function load() {
  return existsSync(credential) ? validate(JSON.parse(readFileSync(credential, 'utf8'))) : null
}
export function save(a) {
  const tmp = credential + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify(validate(a)), { mode: 0o600, flag: 'wx' })
  renameSync(tmp, credential)
  if (load().token !== a.token) throw Error('保存失败')
}
const digest = (x) => createHash('sha256').update(x).digest('hex')
export const sessionKey = (a) => digest(JSON.stringify([a.botID, a.userID, a.token]))
const types = ['unknown', 'text', 'image', 'voice', 'file', 'video']
function item(i) {
  const type = types[i.type] || 'unknown'
  const body = i[type + '_item'] || {}
  const media = body.media || body.thumb_media
  const ref = i.ref_msg?.message_item
  const quote =
    (typeof i.ref_msg?.partial_text === 'string'
      ? i.ref_msg.partial_text
      : i.ref_msg?.partial_text?.text) ||
    ref?.text_item?.text ||
    ref?.voice_item?.text ||
    i.ref_msg?.title
  const result = {
    type,
    text: body.text || '',
    quote,
    referenced: i.ref_msg ? true : undefined,
    name: body.file_name,
    duration: body.playtime,
  }
  if (!['text', 'unknown'].includes(type)) {
    if (media?.full_url || media?.encrypt_query_param) {
      result.source = { media, key: body.aeskey, md5: body.md5 || body.video_md5 }
      result.status = 'pending'
    } else result.status = 'unavailable'
  }
  return result
}
export function chatText(items) {
  return items
    .filter((p) => ['text', 'voice'].includes(p.type) && typeof p.text === 'string')
    .map((p) => p.text.trim())
    .filter(Boolean)
    .join('\n')
}
export class Inbox {
  // The receiver supplies the local YunGuo destination for its lifetime.
  barkFor = () => undefined

  constructor(bot, folder = root) {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    chmodSync(folder, 0o700)
    this.dir = join(folder, digest(bot).slice(0, 28))
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    this.sql = new DatabaseSync(join(this.dir, 'inbox.sqlite'))
    this.sql.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, msgid TEXT UNIQUE, sent INTEGER, received INTEGER, items TEXT);
      CREATE TABLE IF NOT EXISTS codex_jobs(
        id INTEGER PRIMARY KEY REFERENCES messages(id), owner TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
        threadId TEXT, turnId TEXT, answer TEXT, error TEXT);
      CREATE TABLE IF NOT EXISTS replies(
        id INTEGER PRIMARY KEY REFERENCES codex_jobs(id), session TEXT NOT NULL,
        context TEXT, client TEXT UNIQUE, delivery TEXT NOT NULL, receipts TEXT, code INTEGER);
      CREATE TABLE IF NOT EXISTS bark_deliveries(
        id INTEGER PRIMARY KEY REFERENCES replies(id),kind TEXT NOT NULL,result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS catchup_offers(
        id INTEGER PRIMARY KEY REFERENCES replies(id),body TEXT NOT NULL,delivery TEXT NOT NULL,after_id INTEGER);
      CREATE TABLE IF NOT EXISTS missed_replies(
        id INTEGER PRIMARY KEY REFERENCES replies(id),after_id INTEGER NOT NULL,state TEXT NOT NULL,
        offer INTEGER REFERENCES catchup_offers(id),expansion INTEGER REFERENCES replies(id),
        requires_owner INTEGER NOT NULL DEFAULT 1);
      CREATE INDEX IF NOT EXISTS missed_state ON missed_replies(state,id);
      CREATE TABLE IF NOT EXISTS file_requests(
        id INTEGER PRIMARY KEY REFERENCES codex_jobs(id),state TEXT NOT NULL,response INTEGER);
      CREATE TABLE IF NOT EXISTS native_requests(
        seq INTEGER PRIMARY KEY, job INTEGER REFERENCES codex_jobs(id),state TEXT NOT NULL,method TEXT NOT NULL,
        created INTEGER NOT NULL,response INTEGER);
      CREATE TABLE IF NOT EXISTS approval_events(
        id INTEGER PRIMARY KEY, request INTEGER NOT NULL REFERENCES native_requests(seq),
        state TEXT NOT NULL, at INTEGER NOT NULL, expires INTEGER, grantType TEXT);
      CREATE INDEX IF NOT EXISTS approval_timeline ON approval_events(request,id);
      CREATE TABLE IF NOT EXISTS approval_messages(
        id INTEGER PRIMARY KEY, request INTEGER NOT NULL REFERENCES native_requests(seq),
        source INTEGER NOT NULL REFERENCES messages(id), kind TEXT NOT NULL, body TEXT NOT NULL,
        delivery TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS dialogue_source ON approval_messages(source,id);
      CREATE INDEX IF NOT EXISTS requests_by_job ON native_requests(job,seq);
      CREATE INDEX IF NOT EXISTS timeline ON messages(sent DESC,id DESC);`)
    // Before local Bark, every remembered reply required WANDS authorization.
    if (
      !this.sql
        .prepare("SELECT 1 FROM pragma_table_info('missed_replies') WHERE name='requires_owner'")
        .get()
    )
      this.sql.exec(
        'ALTER TABLE missed_replies ADD COLUMN requires_owner INTEGER NOT NULL DEFAULT 1',
      )
  }
  owner(userID) {
    return digest(userID || '')
  }
  isPaused() {
    return !!this.sql.prepare("SELECT 1 FROM meta WHERE k='paused'").get()
  }
  setPaused(paused) {
    if (paused) this.sql.prepare("INSERT OR REPLACE INTO meta VALUES('paused','1')").run()
    else this.sql.prepare("DELETE FROM meta WHERE k='paused'").run()
  }
  cursor() {
    return this.sql.prepare("select v from meta where k='cursor'").get()?.v || ''
  }
  commit(data, account) {
    let inserted = 0
    // WeChat may return a backlog on a new pairing, especially after local
    // reset. Never enqueue an earlier private message as a new instruction.
    // pairedAt is in seconds since the Apple epoch, iLink uses Unix ms.
    const paired = Number.isFinite(account.pairedAt)
      ? Math.floor(account.pairedAt + 978307200) * 1000
      : 0
    this.sql.exec('BEGIN IMMEDIATE')
    try {
      for (const m of data.msgs || []) {
        if (paired && Number(m.create_time_ms) > 0 && Number(m.create_time_ms) < paired) continue
        if (m.message_type === 2 || m.from_user_id === account.botID || m.group_id) continue
        if (account.userID && m.from_user_id !== account.userID) continue
        const id = String(
          m.message_id ||
            m.client_id ||
            digest(JSON.stringify([m.from_user_id, m.seq, m.create_time_ms, m.item_list])),
        )
        const items = (m.item_list || []).map(item)
        if (!items.length) continue
        if (
          items.length === 1 &&
          ['text', 'voice'].includes(items[0].type) &&
          !m.item_list[0].ref_msg &&
          Number.isSafeInteger(Number(m.create_time_ms)) &&
          m.create_time_ms > 0
        )
          items[0].directReply = true
        const sent = Number(m.create_time_ms) || Date.now()
        const result = this.sql
          .prepare('INSERT OR IGNORE INTO messages(msgid,sent,received,items) VALUES(?,?,?,?)')
          .run(id, sent, Date.now(), JSON.stringify(items))
        if (!result.changes) continue
        inserted++
        if (account.userID && m.from_user_id === account.userID && m.message_type === 1) {
          const context =
            typeof m.context_token === 'string' && m.context_token.trim() ? m.context_token : null
          const hasText = Boolean(chatText(items))
          // A non-text wake-up only gets a local acknowledgement. Never send it to
          // Codex or let it answer a live approval request.
          const bark = !hasText && this.barkFor()
          if (
            !hasText &&
            !(
              bark &&
              !bark.includeBody &&
              context &&
              (this.hasNotification?.() ||
                this.sql
                  .prepare(
                    `SELECT 1 FROM missed_replies m
            JOIN replies r USING(id) WHERE m.state='pending' AND r.session=? LIMIT 1`,
                  )
                  .get(sessionKey(account)))
            )
          )
            continue
          this.sql
            .prepare('INSERT INTO codex_jobs(id,owner,status) VALUES(?,?,?)')
            .run(result.lastInsertRowid, digest(account.userID), hasText ? 'queued' : 'wake')
          this.sql
            .prepare('INSERT INTO replies(id,session,context,client,delivery) VALUES(?,?,?,?,?)')
            .run(result.lastInsertRowid, sessionKey(account), context, randomUUID(), 'waiting')
        }
      }
      if (data.get_updates_buf)
        this.sql.prepare("INSERT OR REPLACE INTO meta VALUES('cursor',?)").run(data.get_updates_buf)
      this.sql.exec('COMMIT')
      return inserted
    } catch (e) {
      this.sql.exec('ROLLBACK')
      throw e
    }
  }
  list() {
    const timeline = new Map()
    for (const { job, ...event } of this.sql
      .prepare(
        'SELECT job,request,e.state,at,expires,grantType FROM approval_events e JOIN native_requests n ON n.seq=e.request ORDER BY e.id',
      )
      .iterate()) {
      if (!timeline.has(job)) timeline.set(job, [])
      timeline.get(job).push(event)
    }
    const dialogue = new Map()
    for (const { source, ...entry } of this.sql
      .prepare(
        'SELECT request,source,kind,body,delivery,created FROM approval_messages ORDER BY id',
      )
      .iterate()) {
      if (!dialogue.has(source)) dialogue.set(source, [])
      dialogue.get(source).push(entry)
    }
    return this.sql
      .prepare(
        `SELECT id,sent,received,items,status,answer,error,replies.delivery,code,b.kind AS barkKind,b.result AS barkResult,o.body AS offerBody,o.delivery AS offerDelivery,COALESCE((SELECT state FROM native_requests WHERE job=messages.id ORDER BY seq DESC LIMIT 1),fr.state) AS approval FROM messages
        LEFT JOIN codex_jobs USING(id) LEFT JOIN replies USING(id) LEFT JOIN file_requests fr USING(id) LEFT JOIN bark_deliveries b USING(id) LEFT JOIN catchup_offers o USING(id) ORDER BY sent DESC,id DESC`,
      )
      .all()
      .map(
        ({
          status,
          answer,
          error,
          delivery,
          code,
          approval,
          barkKind,
          barkResult,
          offerBody,
          offerDelivery,
          ...row
        }) => ({
          ...row,
          codex: status
            ? {
                status,
                answer,
                error,
                delivery,
                code,
                approval,
                offer: offerBody ? { body: offerBody, delivery: offerDelivery } : undefined,
                bark: barkResult ? { kind: barkKind, result: barkResult } : undefined,
                timeline: timeline.get(row.id),
                dialogue: dialogue.get(row.id),
              }
            : undefined,
          items: JSON.parse(row.items).map(
            ({ source, directText, directReply, referenced, ...x }) => x,
          ),
        }),
      )
  }
  replies(account) {
    const session = sessionKey(account),
      owner = digest(account.userID || ''),
      sql = this.sql
    const cleanup = () => {
      // A request may already have reached WeChat. Never replay it after a crash.
      sql
        .prepare("UPDATE replies SET delivery='unknown',context=NULL WHERE delivery='sending'")
        .run()
      sql
        .prepare(
          `UPDATE replies SET delivery='skipped',context=NULL WHERE delivery='waiting'
         AND (session<>? OR id IN (SELECT id FROM codex_jobs WHERE status IN ('failed','interrupted')))`,
        )
        .run(session)
    }
    sql.exec(
      "UPDATE replies SET delivery='skipped',context=NULL WHERE delivery='waiting' AND id IN (SELECT id FROM file_requests WHERE state='expired')",
    )
    cleanup()
    return {
      cleanup,
      take: () => {
        if (!account.userID) return
        const item = sql
          .prepare(
            `UPDATE replies SET delivery='sending' WHERE id=(
          SELECT id FROM replies JOIN codex_jobs USING(id) WHERE owner=? AND session=? AND status='done'
          AND delivery='waiting' ORDER BY id LIMIT 1)
          RETURNING id, context, client`,
          )
          .get(owner, session)
        if (!item) return
        const { answer } = sql.prepare('SELECT answer FROM codex_jobs WHERE id=?').get(item.id)
        return { ...item, answer }
      },
      finish: (id, delivery, receipts, code) => {
        sql
          .prepare(
            `UPDATE replies SET delivery=?,context=NULL,receipts=?,code=?
           WHERE id=? AND session=? AND delivery='sending'`,
          )
          .run(delivery, JSON.stringify(receipts), code, id, session)
      },
    }
  }
  queue(userID) {
    const sql = this.sql,
      owner = digest(userID || '')
    const interrupt = () =>
      sql
        .prepare("UPDATE codex_jobs SET status='interrupted' WHERE owner=? AND status='running'")
        .run(owner)
    interrupt()
    return {
      interrupt,
      take: () => {
        if (!userID) return
        const row = sql
          .prepare(
            `UPDATE codex_jobs SET status='running' WHERE id=(
          SELECT id FROM codex_jobs WHERE owner=? AND status IN ('queued','wake') ORDER BY id LIMIT 1) RETURNING id`,
          )
          .get(owner)
        if (!row) return
        const saved = sql
          .prepare(
            'SELECT threadId,turnId FROM codex_jobs WHERE owner=? AND turnId IS NOT NULL ORDER BY id DESC LIMIT 1',
          )
          .get(owner)
        return {
          id: row.id,
          text: chatText(this.parts(row.id)),
          threadId: saved?.threadId,
          lastTurnId: saved?.turnId,
        }
      },
      started: (id, threadId, turnId) =>
        sql
          .prepare('UPDATE codex_jobs SET threadId=?,turnId=? WHERE id=?')
          .run(threadId, turnId, id),
      finish: (id, answer, error) =>
        sql
          .prepare('UPDATE codex_jobs SET status=?,answer=?,error=? WHERE id=?')
          .run(error ? 'failed' : 'done', answer, error, id),
    }
  }
  parts(id) {
    return JSON.parse(
      this.sql.prepare('select items from messages where id=?').get(id)?.items || '[]',
    )
  }
  patch(id, n, values) {
    const items = this.parts(id)
    if (!items[n]) return
    Object.assign(items[n], values)
    this.sql.prepare('UPDATE messages SET items=? WHERE id=?').run(JSON.stringify(items), id)
  }
  pending() {
    for (const row of this.sql
      .prepare(
        'SELECT id,items FROM messages WHERE items LIKE \'%"status":"pending"%\' ORDER BY id',
      )
      .iterate()) {
      const items = JSON.parse(row.items),
        n = items.findIndex((p) => p.status === 'pending')
      if (n >= 0) return { id: row.id, n, part: items[n] }
    }
  }
}
