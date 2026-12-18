import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { getBytes } from './weixin.mjs'

// The local skill catalog defines the only available actions. It contains no
// credentials, local paths or policy. The caller checks audience and approval.
const experiments = [
  { id: 'experiment.status', description: '按 runId 查实验状态和完成时间。可指定 version。' },
  {
    id: 'experiment.p90',
    description: '按 runId 查已完成实验的定位误差 P90（米）。可指定 version。',
  },
]
const wands = [
  {
    id: 'wands.availability',
    description:
      '查 WANDS 排期是否空闲。香港时间，date 为 YYYY-MM-DD，start 和 end 为 HH:MM。仅查同日，不预约。',
  },
  {
    id: 'wands.publications',
    description: '按 query 检索 WANDS 公开论文的标题、作者、会议或期刊。',
  },
]

function apiBase(value) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return
    if (!url.pathname.endsWith('/')) url.pathname += '/'
    return url
  } catch {
    return
  }
}

export function catalog(config) {
  const out = []
  if (typeof config.experimentsFile === 'string' && isAbsolute(config.experimentsFile))
    out.push(...experiments)
  if (apiBase(config.wandsURL)) out.push(...wands)
  return out.map((entry) => ({ ...entry }))
}

const completed = (text, data) => ({ type: 'completed', text, data })
const ask = (text) => ({ type: 'ask', text })
const failed = (text) => ({ type: 'failed', text })
const validCode = (value) =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(value)
const states = new Map([
  ['queued', '已排队'],
  ['running', '运行中'],
  ['completed', '已完成'],
  ['failed', '失败'],
  ['cancelled', '已取消'],
])

function validDate(date) {
  return (
    typeof date === 'string' &&
    /^\d{4}-\d\d-\d\d$/.test(date) &&
    Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().startsWith(date)
  )
}

function validTimestamp(value) {
  return (
    typeof value === 'string' &&
    validDate(value.slice(0, 10)) &&
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(
      value,
    ) &&
    Number.isFinite(Date.parse(value))
  )
}

// Used both by the provider and by the requester. Never interpolate remote
// message text, additional fields, or an arbitrary unit into a local report.
export function experimentResult(id, data, expected) {
  const { runId, version } = data
  if (
    !validCode(runId) ||
    runId !== expected.runId ||
    !validCode(version) ||
    (expected.version !== undefined && version !== expected.version)
  )
    throw Error('实验版本不匹配')
  if (id === 'experiment.status') {
    const { status, finishedAt = null } = data
    if (
      !states.has(status) ||
      (finishedAt !== null && !validTimestamp(finishedAt)) ||
      (finishedAt && ['queued', 'running'].includes(status)) ||
      (status === 'completed' && !finishedAt)
    )
      throw Error('缺少实验状态')
    const stamp = finishedAt ? '，结束于 ' + finishedAt : ''
    return completed('实验 ' + runId + '（' + version + '）' + states.get(status) + stamp + '。', {
      runId,
      version,
      status,
      finishedAt,
    })
  }
  if (id !== 'experiment.p90' || data.unit !== 'm' || !Number.isFinite(data.p90) || data.p90 < 0)
    throw Error('实验指标无效')
  return completed('实验 ' + runId + '（' + version + '）的定位误差 P90 为 ' + data.p90 + ' 米。', {
    runId,
    version,
    p90: data.p90,
    unit: 'm',
  })
}

function experiment(file, id, args) {
  if (!validCode(args.runId)) return ask('请提供实验编号 runId。')
  if (args.version !== undefined && !validCode(args.version)) return ask('请提供有效的实验版本号。')
  // Remote input is only a filter for this single locally configured file.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let rows
  try {
    const meta = fstatSync(fd)
    if (!meta.isFile() || meta.size > 4 * 1024 * 1024) throw Error('数据源异常')
    rows = JSON.parse(readFileSync(fd, 'utf8'))
  } finally {
    closeSync(fd)
  }
  const matches = rows.filter(
    (r) => r.runId === args.runId && (args.version === undefined || r.version === args.version),
  )
  if (!matches.length) return ask('没有找到对应的实验记录，请核对实验编号和版本。')
  if (matches.length > 1)
    return args.version === undefined
      ? ask('有多个实验记录，请补充实验版本。')
      : failed('该实验版本存在重复记录，暂时无法核实。')
  const row = matches[0]
  if (id === 'experiment.p90' && (row.status !== 'completed' || !Number.isFinite(row.p90)))
    return failed('该实验尚无可核实的 P90。')
  return experimentResult(id, row, args)
}

function seconds(value) {
  const match =
    typeof value === 'string' &&
    /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d(?:\.\d{1,6})?))?$/.exec(value)
  if (!match) return NaN
  return +match[1] * 3600 + +match[2] * 60 + Number(match[3] || 0)
}

async function availability(get, { date, start, end }) {
  const from = seconds(start),
    to = seconds(end)
  if (!validDate(date) || !(from < to) || start.length !== 5 || end.length !== 5)
    return ask('请补充香港时间的同一天日期、开始和结束时间，例如 2026-12-23 15:00 至 16:00。')
  const [regular, bookings] = await Promise.all([
    get('recurring-events'),
    get('bookings?from=' + date),
  ])
  const weekday = new Date(date).getUTCDay() || 7
  // WANDS ScheduleService._find_conflicts compares both tables with half-open
  // intervals. It does not exempt events with a different room label.
  function overlaps(row) {
    const a = seconds(row.start_time),
      b = seconds(row.end_time)
    if (!(a < b)) throw Error('排期异常')
    return from < b && to > a
  }
  if (
    regular.some((row) => !Number.isInteger(row.weekday) || row.weekday < 1 || row.weekday > 7) ||
    bookings.some((row) => !validDate(row.event_date))
  )
    throw Error('排期异常')
  const busy =
    regular.some((row) => row.weekday === weekday && overlaps(row)) ||
    bookings.some((row) => row.event_date === date && overlaps(row))
  return completed(
    'WANDS 排期（香港时间）' +
      date +
      ' ' +
      start +
      '–' +
      end +
      (busy ? ' 有冲突。' : ' 目前空闲，尚未预约。'),
    { date, start, end, timeZone: 'Asia/Hong_Kong', available: !busy },
  )
}

const clean = (text, n) =>
  typeof text === 'string'
    ? Array.from(text.replace(/[\p{C}\s]+/gu, ' ').trim())
        .slice(0, n)
        .join('')
    : ''
async function publications(get, { query }) {
  const key = clean(query, 121).toLowerCase()
  if (!key || Array.from(key).length > 120)
    return ask('请提供要搜索的论文题名、作者或会议期刊关键词。')
  const rows = await get('publications'),
    hits = []
  for (const row of rows) {
    const title = clean(row.title, 240),
      venue = clean(row.org_abbr, 64)
    const authors = (row.authors || []).map((author) => clean(author.name, 80)).filter(Boolean)
    if (!title || ![title, venue, ...authors].some((item) => item.toLowerCase().includes(key)))
      continue
    hits.push({
      title,
      venue,
      publishedAt: validDate(row.published_at) ? row.published_at : null,
      authors: authors.slice(0, 8),
    })
    if (hits.length === 5) break
  }
  const text = hits
    .map((r) => [r.title, r.venue, r.publishedAt].filter(Boolean).join(' · '))
    .join('\n')
  return completed(text ? 'WANDS 公开论文目录\n' + text : 'WANDS 公开论文目录中没有匹配的论文。', {
    papers: hits,
  })
}

export async function executeSkill(config, id, args, signal, request = getBytes) {
  signal?.throwIfAborted()
  if (!catalog(config).some((skill) => skill.id === id)) return failed('这个技能没有可用的数据源。')
  if (!args || typeof args !== 'object' || Array.isArray(args)) return ask('请补充查询条件。')
  try {
    if (id.startsWith('experiment.')) return experiment(config.experimentsFile, id, args)
    const base = apiBase(config.wandsURL)
    const get = async (path) => {
      const bytes = await request(new URL(path, base), {
        signal,
        timeout: 8000,
        limit: 4 * 1024 * 1024,
      })
      signal?.throwIfAborted()
      const rows = JSON.parse(bytes.toString())
      if (!Array.isArray(rows)) throw Error('无效响应')
      return rows
    }
    return await (id === 'wands.availability' ? availability(get, args) : publications(get, args))
  } catch {
    signal?.throwIfAborted()
    return failed('暂时无法核实数据，请稍后重试。')
  }
}
