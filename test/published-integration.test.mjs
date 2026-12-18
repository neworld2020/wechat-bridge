import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createRelay } from '../relay/server.mjs'
import { createCollaboration } from '../lib/collaboration.mjs'
import { skillSources } from '../lib/skill-sources.mjs'

// The source, member identities, network endpoint, state and side effects are
// disposable. Exercise the real publisher, relay, stores and invoker. Only the
// final model/tool execution is replaced with a deterministic local action.
const skill = 'fixture-action'
const description = '处理测试输入'
const sync = (c) => c.call({ op: 'sync' })
const discover = (c) => c.call({ op: 'discover', owner: 'owner' })
const notices = (c) => c.call({ op: 'notices' })
const inspect = (c, r) => c.call({ op: 'inspect', id: r.id })
const preview = (c, opts = {}) => c.call({ op: 'preview', skill, scope: 'group:lab', ...opts })
const commit = (c, p, opts = {}) =>
  c.call({
    op: 'publish',
    skill,
    scope: p.scope,
    until: p.until,
    permissions: p.permissions,
    description: p.description,
    confirmation: p.confirmation,
    ...opts,
  })
const publish = async (c, opts) => commit(c, await preview(c, opts))
const ask = (c, s, key, extra = {}) =>
  c.call({
    op: 'request',
    skill: s.id,
    revision: s.revision,
    key,
    to: 'owner',
    text: '请处理这条输入',
    args: { value: key },
    allowContact: false,
    ...extra,
  })

async function fixture(t, action) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-pub-')))
  const root = join(dir, 'installed')
  const folder = join(root, skill)
  mkdirSync(folder, { recursive: true })
  const change = (body) =>
    writeFileSync(
      join(folder, 'SKILL.md'),
      '---\nname: ' + skill + '\ndescription: ' + description + '\n---\n' + body + '\n',
    )
  change('private-test-only source text')
  const members = ['owner', 'peer', 'other'].map((id) => ({
    id,
    name: id,
    token: 'fixture-' + id,
    groups: id === 'other' ? [] : ['lab'],
  }))
  let clock = Date.now()
  const now = () => clock
  const relay = createRelay({ members, now, dbPath: join(dir, 'relay.sqlite') })
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const url = 'http://127.0.0.1:' + relay.address().port
  const clients = [],
    calls = []
  function open(member) {
    const c = createCollaboration({
      dir: join(dir, member),
      config: { url, member, token: 'fixture-' + member },
      now,
      sources: skillSources(member === 'owner' ? [root] : []),
      async runSkill(ctx) {
        calls.push(ctx)
        if (action) return action(ctx)
        const { request, workspace } = ctx
        mkdirSync(workspace, { recursive: true })
        writeFileSync(join(workspace, 'output.txt'), request.args.value, { flag: 'wx' })
        return { type: 'completed', text: '已处理 ' + request.args.value }
      },
    })
    clients.push(c)
    return c
  }
  t.after(async () => {
    await Promise.all(clients.map((c) => c.close()))
    relay.closeAllConnections()
    await new Promise((resolve) => relay.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  })
  const [owner, peer, other] = members.map((m) => open(m.id))
  return {
    owner,
    peer,
    other,
    open,
    calls,
    change,
    dir,
    relay,
    now,
    advance: (ms) => (clock += ms),
  }
}

// Drop just the selected response after the real Relay has committed the update.
function loseReceipt(relay, request, status) {
  let lost
  relay.prependListener('request', (req, res) => {
    if (lost || req.method !== 'POST' || req.url !== '/v1/requests/' + request.id + '/updates')
      return
    const end = res.end.bind(res)
    res.end = (body, ...args) => {
      const response = JSON.parse(body)
      if (response.status !== status) return end(body, ...args)
      lost = response
      res.destroy()
      return res
    }
  })
  return () => lost
}

// The runner finishes asynchronously and queues its receipt on the same local
// serial dispatcher. Poll only these loopback clients, with a bounded deadline.
async function wait(owner, peer, r, status = 'completed') {
  const deadline = Date.now() + 3000
  let current
  do {
    await sync(owner)
    current = await inspect(peer, r)
    if (current.status === status) return current
    if (!['submitted', 'running'].includes(current.status)) break
    await delay(5)
  } while (Date.now() < deadline)
  assert.equal(current.status, status, JSON.stringify(current))
}

test('one local publication serves multiple authorized calls, no owner prompts or duplicate effects', async (t) => {
  const { owner, peer, other, calls, open, dir } = await fixture(t)
  const installed = await owner.call({ op: 'installed', query: skill })
  assert.equal(installed.length, 1)
  assert.equal(installed[0].state, 'unpublished')
  assert.deepEqual(await peer.call({ op: 'installed' }), [])
  assert.deepEqual(await discover(peer), [])
  const p = await preview(owner)
  assert.deepEqual(p.audience, ['peer'])
  assert.deepEqual(p.permissions, { network: false, writeRoots: [] })
  assert.ok(p.impact.length)
  assert.deepEqual(await discover(peer), [])
  await assert.rejects(commit(owner, p, { permissions: { network: true, writeRoots: [] } }))
  await assert.rejects(commit(owner, p, { scope: 'all' }))
  const grant = await commit(owner, p)
  assert.equal(grant.state, 'active')
  await assert.rejects(commit(owner, p))
  const [s] = await discover(peer)
  assert.equal(s.id, skill)
  assert.equal(s.revision, grant.revision)
  assert.equal(s.description, description)
  assert.deepEqual(await discover(other), [])
  assert(!JSON.stringify(s).includes(dir))
  assert.doesNotMatch(JSON.stringify(s), /private-test-only|writeRoots|sourceRevision/)
  const first = await ask(peer, s, 'sample-01', { allowContact: true })
  const second = await ask(peer, s, 'sample-02')
  const again = await ask(peer, s, 'sample-01', { allowContact: true })
  assert.equal(first.id, again.id)
  const answers = await Promise.all([wait(owner, peer, first), wait(owner, peer, second)])
  for (const r of answers) {
    assert.deepEqual(
      r.history.map((h) => h.action),
      ['submit', 'start', 'complete'],
    )
    assert.equal(r.history.at(-1).text, '已处理 ' + r.args.value)
    assert.doesNotMatch(JSON.stringify(r), /private-test-only|writeRoots|sourceRevision/)
  }
  assert.equal(calls.length, 2)
  assert.notEqual(calls[0].workspace, calls[1].workspace)
  for (const { source, workspace, request, permissions } of calls) {
    assert.equal(request.from, 'peer')
    assert.equal(request.revision, grant.revision)
    assert.equal(source.revision, grant.sourceRevision)
    assert.match(source.instructions, /private-test-only/)
    assert.deepEqual(permissions, p.permissions)
    assert.equal(readFileSync(join(workspace, 'output.txt'), 'utf8'), request.args.value)
  }
  assert.equal(owner.chat.hasPending(), false)
  assert.deepEqual(await notices(owner), [])
  await owner.close()
  const next = open('owner')
  await sync(next)
  assert.equal((await discover(peer))[0].revision, grant.revision)
  const third = await ask(peer, s, 'sample-03')
  await wait(next, peer, third)
  assert.equal(calls.length, 3)
  assert.deepEqual(await notices(next), [])
})

test('excluded and pre-publication requests cannot run after an audience expansion', async (t) => {
  const { owner, peer, other, calls } = await fixture(t)
  const early = await ask(peer, { id: skill }, 'before-grant')
  await publish(owner)
  const [s] = await discover(peer)
  const excluded = await ask(other, s, 'wrong-group')
  const held = await ask(other, s, 'manual-ask', { allowContact: true })
  await publish(owner, { scope: 'all' })
  await wait(owner, peer, early, 'failed')
  await wait(owner, other, excluded, 'failed')
  const pending = await wait(owner, other, held, 'waiting_owner')
  await assert.rejects(
    owner.call({ op: 'respond', id: held.id, version: pending.version, action: 'allow' }),
  )
  const manual = await owner.call({
    op: 'respond',
    id: held.id,
    version: pending.version,
    action: 'complete',
    text: '收到。',
  })
  assert.equal(manual.history.at(-1).text, '收到。')
  assert.equal(calls.length, 0)
  const [current] = await discover(other)
  const fresh = await ask(other, current, 'fresh-all')
  await wait(owner, other, fresh)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].request.from, 'other')
})

test('source updates invalidate the preview and pause old calls until republication', async (t) => {
  const { owner, peer, calls, change } = await fixture(t)
  const stale = await preview(owner)
  change('updated once')
  await assert.rejects(commit(owner, stale))
  assert.deepEqual(await discover(peer), [])
  await publish(owner)
  const [initial] = await discover(peer)
  const queued = await ask(peer, initial, 'old-source')
  change('updated twice')
  await wait(owner, peer, queued, 'failed')
  assert.deepEqual(await discover(peer), [])
  assert.equal((await owner.call({ op: 'skills' })).skills[0].state, 'changed')
  assert.equal(calls.length, 0)
  await publish(owner)
  const [latest] = await discover(peer)
  assert.notEqual(latest.revision, initial.revision)
  await wait(owner, peer, await ask(peer, initial, 'cached-old'), 'failed')
  assert.equal(calls.length, 0)
  await wait(owner, peer, await ask(peer, latest, 'current-source'))
  assert.equal(calls.length, 1)
  assert.match(calls[0].source.instructions, /updated twice/)
  await publish(owner, { scope: 'off' })
  assert.deepEqual(await discover(peer), [])
  await wait(owner, peer, await ask(peer, latest, 'after-off'), 'failed')
  await publish(owner)
  assert.notEqual((await discover(peer))[0].revision, latest.revision)
  assert.equal(calls.length, 1)
})

test('publication lifetime is enforced at the relay while the owner is offline', async (t) => {
  const { owner, peer, now, advance, calls } = await fixture(t)
  await publish(owner, { until: now() + 100 })
  const [s] = await discover(peer)
  const pending = await ask(peer, s, 'at-deadline')
  advance(100)
  assert.deepEqual(await discover(peer), [])
  await wait(owner, peer, pending, 'failed')
  assert.equal((await owner.call({ op: 'skills' })).skills[0].state, 'expired')
  assert.equal(calls.length, 0)
})

test('a catalog exceeding 64 KiB rolls back only the last publication and can still sync and run', async (t) => {
  const { owner, peer, dir, open, calls } = await fixture(t)
  const description = '测'.repeat(2000)
  const ids = Array.from({ length: 11 }, (_, i) => 'fixture-slot-' + String(i + 1).padStart(2, '0'))
  const accepted = ids.slice(0, 10)
  const overflow = ids.at(-1)
  for (const id of ids) {
    const folder = join(dir, 'installed', id)
    mkdirSync(folder)
    writeFileSync(
      join(folder, 'SKILL.md'),
      '---\nname: ' + id + '\ndescription: 测试目录\n---\n执行测试\n',
    )
    const p = await preview(owner, { skill: id, description })
    const publication = commit(owner, p, { skill: id })
    if (id === overflow) await assert.rejects(publication, /64 KiB/)
    else assert.equal((await publication).state, 'active')
  }
  const { skills, changes } = await owner.call({ op: 'skills' })
  assert.deepEqual(skills.map((s) => s.id).sort(), accepted)
  assert.deepEqual(changes.map((s) => s.skill).sort(), accepted)
  const [rejected] = await owner.call({ op: 'installed', query: overflow })
  assert.equal(rejected.state, 'unpublished')
  await sync(owner)
  await owner.close()
  const next = open('owner')
  await sync(next)
  const catalog = await discover(peer)
  assert.deepEqual(catalog.map((s) => s.id).sort(), accepted)
  for (const s of catalog) {
    assert.equal(s.description, description)
    await wait(next, peer, await ask(peer, s, s.id))
  }
  assert.deepEqual(calls.map((c) => c.request.skill).sort(), accepted)
})

test('clarification returns to the requester and uses the same revision without an owner prompt', async (t) => {
  const { owner, peer, calls } = await fixture(t, async ({ request }) =>
    request.args.answer
      ? { type: 'completed', text: request.args.answer }
      : { type: 'ask', text: '请补充说明。' },
  )
  await publish(owner)
  const [s] = await discover(peer)
  const submitted = await ask(peer, s, 'need-more')
  const question = await wait(owner, peer, submitted, 'waiting_sender')
  await sync(peer)
  assert.deepEqual(
    (await notices(peer)).map((n) => n.kind),
    ['question'],
  )
  assert.deepEqual(await notices(owner), [])
  await peer.call({
    op: 'respond',
    id: submitted.id,
    version: question.version,
    action: 'reply',
    args: { answer: '已补充' },
    text: '已补充',
  })
  const done = await wait(owner, peer, submitted)
  assert.deepEqual(
    done.history.map((h) => h.action),
    ['submit', 'start', 'ask', 'reply', 'start', 'complete'],
  )
  assert.equal(done.history.at(-1).text, '已补充')
  assert.deepEqual(
    calls.map((c) => c.request.revision),
    [s.revision, s.revision],
  )
  assert.deepEqual(await notices(owner), [])
})

const pendingAction = async ({ signal }) => {
  if (!signal.aborted) await once(AbortSignal.any([signal, AbortSignal.timeout(3000)]), 'abort')
  return { type: 'completed', text: 'WITHHELD-RESULT' }
}

test('revoking a running skill suppresses the late result and prevents a queued call', async (t) => {
  const { owner, peer, calls } = await fixture(t, pendingAction)
  await publish(owner)
  const [s] = await discover(peer)
  const r = await ask(peer, s, 'in-progress')
  const queued = await ask(peer, s, 'not-yet-started')
  const running = await wait(owner, peer, r, 'running')
  assert.equal(calls.length, 1)
  await assert.rejects(
    peer.call({ op: 'respond', id: r.id, version: running.version, action: 'cancel' }),
  )
  await publish(owner, { scope: 'off' })
  assert.equal(calls[0].signal.aborted, true)
  const failed = await wait(owner, peer, r, 'failed')
  assert.doesNotMatch(JSON.stringify(failed), /WITHHELD-RESULT/)
  assert.equal(failed.outcomeUnknown, true)
  await wait(owner, peer, queued, 'failed')
  assert.equal(calls.length, 1)
})

test('reopening after an interrupted execution reports uncertainty without invoking it twice', async (t) => {
  const { owner, peer, open, calls } = await fixture(t, pendingAction)
  await publish(owner)
  const [s] = await discover(peer)
  const r = await ask(peer, s, 'interrupted')
  await wait(owner, peer, r, 'running')
  await owner.close()
  const next = open('owner')
  const failed = await wait(next, peer, r, 'failed')
  assert.doesNotMatch(JSON.stringify(failed), /WITHHELD-RESULT/)
  assert.match(failed.history.at(-1).text, /核实|未知|确认/)
  await sync(next)
  assert.equal(calls.length, 1)
})

test('a committed start with a lost receipt cannot authorize a run or be claimed again', async (t) => {
  const { owner, peer, relay, open, calls } = await fixture(t)
  await publish(owner)
  const [s] = await discover(peer)
  const r = await ask(peer, s, 'lost-start')
  const lost = loseReceipt(relay, r, 'running')
  await assert.rejects(sync(owner))
  assert.equal(lost()?.claimed, true)
  assert.equal((await inspect(peer, r)).status, 'running')
  await owner.close()
  const next = open('owner')
  const failed = await wait(next, peer, r, 'failed')
  assert.match(failed.history.at(-1).text, /核实|未知|确认/)
  assert.deepEqual(
    failed.history.map((h) => h.action),
    ['submit', 'start', 'fail'],
  )
  await sync(next)
  assert.equal(calls.length, 0)
})

test('a lost completion receipt is reconciled without repeating the operation or its reply', async (t) => {
  const { owner, peer, relay, open, calls } = await fixture(t)
  await publish(owner)
  const [s] = await discover(peer)
  const r = await ask(peer, s, 'lost-complete')
  const lost = loseReceipt(relay, r, 'completed')
  await wait(owner, peer, r)
  assert.equal(lost()?.history.at(-1).text, '已处理 lost-complete')
  await owner.close()
  const next = open('owner')
  await sync(next)
  await sync(peer)
  const done = await inspect(peer, r)
  assert.deepEqual(
    done.history.map((h) => h.action),
    ['submit', 'start', 'complete'],
  )
  assert.deepEqual(
    (await notices(peer)).map((n) => n.kind),
    ['result'],
  )
  assert.equal(calls.length, 1)
})

test('the approved file and network profile travels only to the executor and any change requires fresh approval', async (t) => {
  // This fake never contacts the network. It writes only to its temporary root.
  const { owner, peer, calls, dir } = await fixture(t, async ({ permissions, request }) => {
    const [out] = permissions.writeRoots
    writeFileSync(join(out, 'result.txt'), request.text, { flag: 'wx' })
    return { type: 'completed', text: '已处理。' }
  })
  const target = join(dir, 'approved')
  mkdirSync(target)
  const permissions = { network: true, writeRoots: [target] }
  await assert.rejects(preview(owner, { permissions: { writeRoots: [join(dir, 'owner')] } }))
  await assert.rejects(preview(owner, { permissions: { writeRoots: [dir] } }))
  const p = await preview(owner, { permissions, description: '对外说明' })
  assert.deepEqual(p.permissions, permissions)
  await assert.rejects(commit(owner, p, { description: 'changed' }))
  await assert.rejects(commit(owner, p, { permissions: { network: false, writeRoots: [target] } }))
  await commit(owner, p)
  const [s] = await discover(peer)
  assert.equal(s.description, '对外说明')
  assert(!JSON.stringify(s).includes(target))
  const r = await ask(peer, s, 'client-args', {
    args: { permissions: { network: false, writeRoots: [dir] } },
  })
  await wait(owner, peer, r)
  assert.deepEqual(calls[0].permissions, permissions)
  assert.equal(readFileSync(join(target, 'result.txt'), 'utf8'), r.text)
  rmSync(target, { recursive: true, force: true })
  await wait(owner, peer, await ask(peer, s, 'lost-target'), 'failed')
  assert.deepEqual(await discover(peer), [])
  assert.equal(calls.length, 1)
})

test('default audience covers invited members only after publishing the reviewed options', async (t) => {
  const { owner, other, peer, calls } = await fixture(t)
  const p = await owner.call({ op: 'preview', skill })
  assert.equal(p.scope, 'all')
  assert.deepEqual(p.audience, ['other', 'peer'])
  assert.deepEqual(await discover(other), [])
  assert.deepEqual(await discover(peer), [])
  await assert.rejects(owner.call({ op: 'publish', skill }), /预览/)
  await owner.call({ op: 'publish', skill, confirmation: p.confirmation })
  assert.equal((await owner.call({ op: 'skills' })).directorySynced, true)
  for (const c of [peer, other]) {
    const [entry] = await discover(c)
    await wait(owner, c, await ask(c, entry, 'default-group'))
  }
  assert.equal(calls.length, 2)
  assert.deepEqual(await notices(owner), [])
})

test('directory acknowledgement loss is visible locally and sync preserves the approved revision', async (t) => {
  const { owner, peer, relay } = await fixture(t)
  const p = await preview(owner)
  let dropped = false
  relay.prependListener('request', (req, res) => {
    if (dropped || req.method !== 'PUT' || req.url !== '/v1/capabilities') return
    res.end = () => {
      dropped = true
      res.destroy()
      return res
    }
  })
  await assert.rejects(commit(owner, p), /本机已保存/)
  assert.equal(dropped, true)
  const pending = await owner.call({ op: 'skills' })
  assert.equal(pending.directorySynced, false)
  await assert.rejects(owner.call({ op: 'skills', peer: 'peer' }), /同步/)
  await sync(owner)
  const saved = await owner.call({ op: 'skills' })
  assert.equal(saved.directorySynced, true)
  assert.equal(saved.changes.length, 1)
  assert.equal((await discover(peer))[0].revision, pending.skills[0].revision)
})

test('publication preflight rejects reserved scratch roots and glob-like directory names', async (t) => {
  const { owner, dir } = await fixture(t)
  const ambiguous = join(dir, '[abc]')
  mkdirSync(ambiguous)
  for (const path of ['/tmp', tmpdir(), ambiguous]) {
    await assert.rejects(preview(owner, { permissions: { writeRoots: [path] } }), /工作目录/)
  }
})
