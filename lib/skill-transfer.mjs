import { setTimeout as delay } from 'node:timers/promises'
import { ClientError, validate } from './relay-client.mjs'
import { packSkill, readLearned, saveLearned } from './skill-copies.mjs'

const chunkSize = 60000
const validId = (s) => typeof s === 'string' && /^[A-Za-z0-9][\w.:@-]{0,127}$/.test(s)
const digest = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const stale = '该版本已撤回、失效或不再可见，请重新查看共享目录。'
const interrupted = '副本传输未完成，请确认发布者的 YunGuo 在线后再试。'

// Copies are never requests to execute. An upload is started only by a relay
// job for an explicitly copyable, locally verified, still active publication.
export function skillTransfer({ dir, url, me, api, signal, resolveCopy }) {
  const account = { dir, url, me }
  const uploads = new Map()
  const downloads = new Set()
  async function serve(job) {
    const path = 'copies/' + job.id
    const decline = () => api(path, 'PUT', { decline: true })
    let bundle
    try {
      const source = resolveCopy(job)
      if (!source) return decline()
      bundle = packSkill(source)
    } catch {
      return decline()
    }
    // A later sync can resume from the relay's acknowledged prefix. The source
    // is immutable for this revision. Re-read it before releasing the last block.
    let offset = job.offset
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset % chunkSize ||
      offset >= bundle.length
    )
      return decline()
    while (!signal.aborted) {
      const chunk = bundle.slice(offset, offset + chunkSize)
      const final = offset + chunk.length === bundle.length
      if (final && !resolveCopy(job)) return decline()
      const receipt = await api(path, 'PUT', { offset, chunk, final })
      if (final || receipt.offset !== offset + chunk.length || receipt.phase !== 'pending') return
      offset = receipt.offset
      await delay(50, null, { signal })
    }
  }
  function offer(jobs = []) {
    if (!Array.isArray(jobs) || !resolveCopy) return
    // Limit memory and keep polling, revocation, and ordinary calls responsive.
    for (const job of jobs) {
      if (signal.aborted || uploads.size) break
      if (
        !validId(job?.id) ||
        !validId(job.skill) ||
        !validId(job.from) ||
        !Array.isArray(job.fromGroups) ||
        !digest(job.packageHash) ||
        !digest(job.revision)
      )
        continue
      const task = serve(job)
        .catch(() => {})
        .finally(() => uploads.delete(job.id))
      uploads.set(job.id, task)
    }
  }
  async function receive(cmd, check) {
    const { owner, skill, revision } = cmd
    validate(
      Object.keys(cmd).every((k) => ['op', 'owner', 'skill', 'revision'].includes(k)) &&
        validId(owner) &&
        owner !== me &&
        validId(skill) &&
        digest(revision),
      '请指定对方、技能和当前发布版本。',
    )
    const guard = () => {
      signal.throwIfAborted()
      validate(!check || check(), '当前会话已结束，本次未保存副本。')
    }
    guard()
    const { skills } = await api('capabilities')
    const entry = skills.find((s) => s.owner === owner && s.id === skill)
    validate(entry && entry.revision === revision, stale)
    validate(
      entry.local_run_only === false && digest(entry.packageHash),
      '此技能仅限在发布者本机运行。可以委托对方执行，不能复制学习。',
    )
    guard()
    const ticket = await api('copies', 'POST', { owner, skill, revision })
    validate(validId(ticket.id), interrupted)
    const deadline = Date.now() + 120000
    for (let i = 0; Date.now() < deadline; i++) {
      guard()
      const state = await api('copies/' + ticket.id)
      if (state.phase === 'ready') {
        guard()
        validate(state.packageHash === entry.packageHash, stale)
        return saveLearned({
          ...account,
          owner,
          skill,
          revision,
          packageHash: state.packageHash,
          bundle: state.bundle,
        })
      }
      validate(state.phase === 'pending', '发布者的本机未提供此副本，请重新查看共享目录。')
      await delay(i < 4 ? 250 : 1000, null, { signal })
    }
    throw new ClientError(interrupted)
  }
  function learn(cmd, check) {
    // No SQL lock or serial dispatcher is held while waiting for a peer.
    // Two YunGuo instances can therefore request each other's packages simultaneously.
    const task = receive(cmd, check)
      .catch((e) => {
        if (e.status === 404) throw new ClientError(stale + ' 也可能是传输已超时。')
        throw e
      })
      .finally(() => downloads.delete(task))
    downloads.add(task)
    return task
  }
  function learned({ owner, skill, revision, file, offset }) {
    return readLearned({ ...account, owner, skill, revision, file, offset })
  }
  return {
    offer,
    learn,
    learned,
    close: () => Promise.allSettled([...uploads.values(), ...downloads]),
  }
}
