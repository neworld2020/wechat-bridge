import { randomUUID } from 'node:crypto'
import { check, checkFields, idOk, revisionOk } from './flow.mjs'

const lifetime = 120000
const chunkLength = 60000 // characters, allowing for the JSON envelope in a 64 KiB PUT
const maxBundle = 32 * 1024 * 1024
const maxBuffered = 2 * maxBundle

// Separate from executable requests and their durable event log.
// pending -> ready -> consumed, pending/ready -> declined. Expiry,
// withdrawal, membership changes and restart discard the entire transfer.
export function copyTransfers(store) {
  const transfers = new Map()
  let buffered = 0

  function release(row) {
    buffered -= row.offset
    row.offset = 0
    row.chunks = []
  }
  function remove(row) {
    clearTimeout(row.timer)
    release(row)
    transfers.delete(row.id)
  }
  function publication(request) {
    const { skill, visible } = store.publication(request)
    if (
      visible &&
      skill.local_run_only === false &&
      skill.packageHash &&
      skill.revision === request.revision
    )
      return skill
  }
  function current(row) {
    const skill = publication(row)
    if (
      skill &&
      row.expiresAt > store.now() &&
      row.packageHash === skill.packageHash &&
      row.scope === skill.scope &&
      row.until === skill.until
    )
      return true
    remove(row)
    return false
  }
  function prune(owner) {
    // A withdrawn version must not become available again when republished.
    for (const row of transfers.values()) {
      if (owner === row.to) current(row)
      else if (
        row.expiresAt <= store.now() ||
        !store.visible(row, store.members.get(row.from), store.members.get(row.to))
      )
        remove(row)
    }
  }
  function receipt({ id, phase, expiresAt }) {
    return { id, phase, expiresAt }
  }
  function start(from, body) {
    checkFields(body, ['owner', 'skill', 'revision'])
    const { owner: to, skill, revision } = body
    check(idOk(to) && idOk(skill) && revisionOk(revision) && from !== to, 'invalid_copy')
    const request = { from, to, skill, revision }
    const entry = publication(request)
    check(entry, 'not_found', 404)
    let issuing = 0,
      serving = 0
    for (const row of transfers.values()) {
      if (row.from === from && row.to === to && row.skill === skill && current(row))
        return receipt(row)
      if (row.from === from) issuing++
      if (row.to === to) serving++
    }
    check(transfers.size < 32 && issuing < 4 && serving < 8, 'busy', 429)
    const { scope, until, packageHash } = entry
    const row = {
      ...request,
      id: randomUUID(),
      scope,
      until,
      packageHash,
      phase: 'pending',
      offset: 0,
      chunks: [],
      expiresAt: Math.min(store.now() + lifetime, until ?? Infinity),
    }
    // Expire bytes even when both clients stop polling.
    row.timer = setTimeout(() => remove(row), row.expiresAt - store.now()).unref()
    transfers.set(row.id, row)
    return receipt(row)
  }
  function pending(owner) {
    const jobs = []
    for (const row of transfers.values()) {
      if (row.to !== owner || row.phase !== 'pending' || !current(row)) continue
      const { id, from, skill, revision, packageHash, offset } = row
      const fromGroups = store.members.get(from).groups
      jobs.push({ id, from, fromGroups, skill, revision, packageHash, offset })
    }
    return jobs
  }
  function upload(owner, id, body) {
    const row = transfers.get(id)
    check(row && row.to === owner && current(row), 'not_found', 404)
    if (body?.decline === true) {
      checkFields(body, ['decline'])
      release(row)
      row.phase = 'declined'
    } else {
      checkFields(body, ['offset', 'chunk', 'final'])
      const { offset, chunk, final } = body
      check(
        Number.isSafeInteger(offset) &&
          offset >= 0 &&
          typeof final === 'boolean' &&
          typeof chunk === 'string' &&
          chunk.length > 0 &&
          chunk.length <= chunkLength &&
          (final || (chunk.length === chunkLength && !chunk.includes('='))) &&
          Buffer.from(chunk, 'base64').toString('base64') === chunk,
        'invalid_chunk',
      )
      // An interrupted PUT may be repeated with identical bytes. Never
      // overwrite a previously accepted prefix or reopen a sealed bundle.
      if (offset !== row.offset) {
        check(
          offset + chunk.length === row.offset &&
            row.chunks.at(-1) === chunk &&
            (row.phase === 'ready') === final,
          'offset_conflict',
          409,
        )
      } else {
        check(row.phase === 'pending', 'closed', 409)
        check(offset + chunk.length <= maxBundle, 'bundle_too_large', 413)
        check(buffered + chunk.length <= maxBuffered, 'busy', 429)
        row.chunks.push(chunk)
        buffered += chunk.length
        row.offset += chunk.length
        if (final) row.phase = 'ready'
      }
    }
    return { phase: row.phase, offset: row.offset }
  }
  function read(from, id) {
    const row = transfers.get(id)
    check(row && row.from === from && current(row), 'not_found', 404)
    if (row.phase !== 'ready') return { phase: row.phase }
    const bundle = row.chunks.join('')
    remove(row)
    return { phase: 'ready', bundle, packageHash: row.packageHash }
  }
  function close() {
    for (const row of transfers.values()) remove(row)
  }
  return { start, pending, upload, read, prune, close }
}
