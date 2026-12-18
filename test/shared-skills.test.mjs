import test from 'node:test'
import assert from 'node:assert/strict'
import {
  appendFileSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { catalog, executeSkill } from '../lib/shared-skills.mjs'
import { prepareContinuation, applyContinuation } from '../lib/continuation.mjs'

const sample = (file) => fileURLToPath(new URL('../examples/' + file, import.meta.url))
const source = { experimentsFile: sample('runs.json') }
const api = { wandsURL: 'https://api.example.org/group' }
const args = { runId: '6-332-main' }
const period = { date: '2026-12-20', start: '15:00', end: '16:00' }

function scratch(t) {
  const reportDir = mkdtempSync(join(tmpdir(), 'wands-draft-'))
  t.after(() => rmSync(reportDir, { recursive: true, force: true }))
  const path = join(reportDir, 'draft.md')
  copyFileSync(sample('weekly.md'), path)
  const cfg = { reportDir },
    plan = prepareContinuation(cfg, { file: 'draft.md' })
  const read = () => readFileSync(path, 'utf8')
  return {
    cfg,
    path,
    plan,
    read,
    apply: (request) => applyContinuation(cfg, JSON.parse(JSON.stringify(plan)), request),
  }
}
async function completed(skill = 'experiment.p90') {
  const { data } = await executeSkill(source, skill, args)
  return {
    id: 'test-' + skill,
    skill,
    args,
    status: 'completed',
    history: [{ action: 'complete', text: 'UNTRUSTED TEXT', data }],
  }
}

test('only configured handlers appear, private paths, credentials and file names never do', async () => {
  assert.deepEqual(catalog({}), [])
  assert.deepEqual(
    catalog({ experimentsFile: 'relative.json', wandsURL: 'http://example.org/' }),
    [],
  )
  assert.deepEqual(catalog({ wandsURL: 'https://a:b@example.org/' }), [])
  const config = { ...source, ...api }
  assert.deepEqual(
    catalog(config).map((c) => c.id),
    ['experiment.status', 'experiment.p90', 'wands.availability', 'wands.publications'],
  )
  assert(!JSON.stringify(catalog(config)).includes('runs.json'))
  let calls = 0
  for (const name of ['constructor', 'wands.book', 'experiment.delete', '__proto__']) {
    const out = await executeSkill(config, name, {}, undefined, () => {
      calls++
    })
    assert.equal(out.type, 'failed')
  }
  assert.equal(calls, 0)
})

test('progress and P90 have separate field allowlists, only validated run versions match', async (t) => {
  const { cfg } = scratch(t)
  const config = { experimentsFile: join(cfg.reportDir, 'query.json') }
  const row = {
    ...args,
    version: 'v2',
    status: 'completed',
    finishedAt: '2026-12-17T23:10:00+08:00',
    unit: 'm',
    p90: 1.92,
    raw: 'SECRET',
    pointId: 'SECRET',
    log: 'SECRET',
  }
  writeFileSync(config.experimentsFile, JSON.stringify([row, { ...row, version: 'v1' }]))
  for (const id of ['experiment.status', 'experiment.p90']) {
    for (const input of [{}, { runId: '../../draft.md' }, args, { ...args, version: 'v3' }]) {
      assert.equal((await executeSkill(config, id, input)).type, 'ask')
    }
    const view = await executeSkill(config, id, {
      ...args,
      version: 'v2',
      path: '../../arbitrary',
      columns: ['raw', 'pointId'],
    })
    assert.equal(view.type, 'completed')
    assert.doesNotMatch(JSON.stringify(view), /SECRET|query.json|arbitrary/)
    if (id === 'experiment.status')
      assert.deepEqual(view.data, {
        ...args,
        version: 'v2',
        status: row.status,
        finishedAt: row.finishedAt,
      })
    else assert.deepEqual(view.data, { ...args, version: 'v2', p90: row.p90, unit: 'm' })
  }
  assert.equal(
    (await executeSkill(source, 'experiment.p90', { runId: '6-332-calibration' })).type,
    'failed',
  )
  writeFileSync(config.experimentsFile, 'not json SECRET')
  assert.doesNotMatch(
    JSON.stringify(await executeSkill(config, 'experiment.p90', args)),
    /SECRET|query.json/,
  )
})

test('availability looks up both ISO weekly activities and dated bookings, without host or title', async () => {
  const calls = []
  const base = { start_time: '14:00:00', end_time: '15:00:00', title: 'SECRET', host_id: 'private' }
  const weekly = [
    { ...base, weekday: 7 },
    { ...base, weekday: 1, end_time: '16:00' },
  ]
  const bookings = [
    { ...base, event_date: period.date, start_time: '16:00', end_time: '17:00' },
    { ...base, event_date: '2026-12-21', end_time: '17:00' },
  ]
  const request = async (url, opts) => {
    calls.push(url.href)
    assert.equal(opts.body, undefined)
    assert.equal(opts.headers, undefined)
    return Buffer.from(JSON.stringify(url.pathname.endsWith('bookings') ? bookings : weekly))
  }
  const run = () => executeSkill(api, 'wands.availability', period, undefined, request)
  const open = await run()
  assert.deepEqual(open.data, { ...period, timeZone: 'Asia/Hong_Kong', available: true })
  assert.deepEqual(calls, [
    'https://api.example.org/group/recurring-events',
    'https://api.example.org/group/bookings?from=2026-12-20',
  ])
  weekly[0].end_time = '15:00:00.100000'
  const busy = await run()
  assert.equal(busy.data.available, false)
  assert.doesNotMatch(JSON.stringify(busy), /SECRET|private/)
  weekly.shift()
  bookings[0].start_time = '15:50'
  assert.equal((await run()).data.available, false)
  bookings[0].end_time = 'invalid'
  assert.equal((await run()).type, 'failed')
})

test('invalid dates, ambiguous durations and upstream failures cannot produce a false available result', async () => {
  let calls = 0
  const run = (query) =>
    executeSkill(api, 'wands.availability', query, undefined, () => {
      calls++
      throw Error('SECRET')
    })
  for (const patch of [
    { date: '2026-02-29' },
    { start: '24:01' },
    { end: '15:00' },
    { start: '16:01' },
    { start: null },
    { end: undefined },
  ]) {
    assert.equal((await run({ ...period, ...patch })).type, 'ask')
  }
  assert.equal(calls, 0)
  const out = await run(period)
  assert.equal(out.type, 'failed')
  assert.doesNotMatch(out.text, /SECRET/)
  await assert.rejects(executeSkill(api, 'wands.availability', period, AbortSignal.abort()), {
    name: 'AbortError',
  })
})

test('publications search stays local and returns only allowed publication fields', async () => {
  const row = {
    title: 'Indoor Tracking',
    authors: [{ name: 'Chen', linked_profile_id: 'SECRET' }],
    org_abbr: 'Example',
    additional: 'SECRET',
    published_at: '2026-01-01',
  }
  const calls = []
  const lookup = async (url) => {
    calls.push(url.href)
    return Buffer.from(JSON.stringify([row]))
  }
  for (const query of ['chen', 'tracking', 'EXAMPLE']) {
    const result = await executeSkill(api, 'wands.publications', { query }, undefined, lookup)
    assert.deepEqual(result.data.papers, [
      { title: row.title, authors: ['Chen'], venue: 'Example', publishedAt: row.published_at },
    ])
    assert.doesNotMatch(JSON.stringify(result), /SECRET/)
  }
  assert.deepEqual(calls, Array(3).fill('https://api.example.org/group/publications'))
})

test('the two authorized report fields resume independently across restarts, ignoring remote text', async (t) => {
  const { read, apply } = scratch(t)
  const before = read()
  const status = await completed('experiment.status'),
    metric = await completed()
  assert.equal(apply(status).status, 'applied')
  assert.equal(apply(metric).status, 'applied')
  const after = read()
  assert(after.startsWith(before))
  assert.match(after, /实验 6-332-main（v1）已完成/)
  assert.match(after, /P90 为 1\.76 米/)
  assert.doesNotMatch(after, /UNTRUSTED/)
  assert.equal(apply(status).status, 'applied')
  assert.equal(apply(metric).status, 'applied')
  assert.equal(read(), after)
  metric.history[0].data.p90 = 0.01
  assert.equal(apply(metric).status, 'conflict')
  assert.equal(read(), after)
})

test('any draft edits, replacements or source revision conflicts stop a stale continuation', async (t) => {
  const metric = await completed()
  const status = await completed('experiment.status')
  for (const mode of ['edit', 'tail', 'alter', 'replace', 'version']) {
    const { path, read, apply } = scratch(t)
    if (mode === 'edit') writeFileSync(path, '我自己写了。')
    if (mode === 'tail') appendFileSync(path, '\n已处理。')
    if (mode === 'replace') {
      renameSync(path, path + '.prev')
      copyFileSync(path + '.prev', path)
    }
    if (mode === 'version' || mode === 'alter') {
      assert.equal(apply(status).status, 'applied')
      if (mode === 'alter') writeFileSync(path, read().replace('23:10', '23:11'))
    }
    const incoming = structuredClone(metric)
    if (mode === 'version') incoming.history[0].data.version = 'v2'
    const before = read()
    assert.equal(apply(incoming).status, 'conflict')
    assert.equal(read(), before)
  }
})

test('a busy draft and re-planning an existing request never cause a second append', async (t) => {
  const { cfg, plan, read, apply } = scratch(t)
  const metric = await completed()
  const lock = join(cfg.reportDir, '.wands-' + plan.identity + '.lock')
  mkdirSync(lock)
  const before = read()
  assert.equal(apply(metric).status, 'conflict')
  assert.equal(read(), before)
  rmSync(lock, { recursive: true })
  assert.equal(apply(metric).status, 'applied')
  const after = read()
  const later = prepareContinuation(cfg, { file: 'draft.md' })
  assert.equal(applyContinuation(cfg, later, metric).status, 'conflict')
  assert.equal(read(), after)
})

test('a remote answer cannot replace an explicit version or smuggle invalid status fields', async (t) => {
  const { read, apply } = scratch(t)
  const before = read()
  const status = await completed('experiment.status')
  status.args = { ...args, version: 'v1' }
  for (const patch of [
    { version: 'v2' },
    { status: 'not-yet' },
    { finishedAt: null },
    { finishedAt: '2026-12-18T24:00:00Z' },
    { finishedAt: '2026-02-29T00:00:00Z' },
    { status: 'running' },
  ]) {
    const result = structuredClone(status)
    Object.assign(result.history[0].data, patch)
    assert.equal(apply(result).status, 'failed')
  }
  assert.equal(read(), before)
})

test('missing files, traversal, binary data, links and substitution cannot redirect output', async (t) => {
  const { cfg, path, read, apply } = scratch(t)
  const before = read()
  for (const file of [
    '../draft.md',
    'x/../draft.md',
    path,
    'file.exe',
    'not-found.md',
    '.env.md',
  ]) {
    assert.throws(() => prepareContinuation(cfg, { file }))
  }
  const sym = join(cfg.reportDir, 'alias.md')
  symlinkSync(path, sym)
  assert.throws(() => prepareContinuation(cfg, { file: 'alias.md' }))
  linkSync(path, join(cfg.reportDir, 'link.md'))
  assert.throws(() => prepareContinuation(cfg, { file: 'draft.md' }))
  assert.notEqual(apply(await completed()).status, 'applied')
  assert.equal(read(), before)
  writeFileSync(join(cfg.reportDir, 'binary.md'), Buffer.from([255]))
  assert.throws(() => prepareContinuation(cfg, { file: 'binary.md' }))
})

test('no write from pending or cancelled requests, invalid units, stale ids, text-only replies or unsupported skills', async (t) => {
  const { read, apply } = scratch(t)
  const before = read()
  const metric = await completed()
  for (const status of ['submitted', 'expired', 'cancelled', 'declined'])
    assert.equal(apply({ ...metric, status }).status, 'failed')
  for (const patch of [
    { runId: 'wrong' },
    { p90: 'rm file' },
    { unit: 'cm' },
    { p90: NaN },
    { p90: -1 },
    { version: 'bad\ncode' },
  ]) {
    assert.equal(
      apply({
        ...metric,
        history: [{ action: 'complete', data: { ...metric.history[0].data, ...patch } }],
      }).status,
      'failed',
    )
  }
  assert.equal(
    apply({ ...metric, history: [{ action: 'complete', text: '1 m' }] }).status,
    'failed',
  )
  assert.equal(apply({ ...metric, skill: 'wands.publications' }).status, 'failed')
  assert.equal(read(), before)
})
