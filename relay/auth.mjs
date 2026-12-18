import { createHash } from 'node:crypto'
import { check, idOk, Problem } from './flow.mjs'
import { readWands, wandsIdentities, wandsUrl } from './wands.mjs'

const hash = (token) => createHash('sha256').update(token).digest('hex')

// Verify an explicitly invited personal WANDS identity. The caller cannot
// choose a different actor by setting a header or adding a body field.
export function identities(options) {
  if (options.wandsDirectoryUrl !== undefined) return wandsIdentities(options)
  check(options.wandsExcludeIds === undefined, 'wands_directory_required')
  const { members, wandsVerifyUrl, fetchImpl = fetch } = options
  const directory = new Map(),
    device = new Map(),
    wands = new Map()
  const authority = wandsVerifyUrl && wandsUrl(wandsVerifyUrl)
  check(Array.isArray(members) && members.length > 0, 'members_required')
  for (const { id, name, aliases = [], groups = [], token, tokenHash, wandsId } of members) {
    check(idOk(id) && id !== 'relay' && !directory.has(id), 'invalid_member_id')
    check(
      typeof name === 'string' &&
        name.trim() &&
        Array.isArray(aliases) &&
        aliases.every((a) => typeof a === 'string' && a.trim()) &&
        Array.isArray(groups) &&
        groups.every((g) => typeof g === 'string' && g.trim()),
      'invalid_member',
    )
    const member = { id, name, aliases: [...aliases], groups: [...groups] }
    directory.set(id, member)
    if (token !== undefined || tokenHash !== undefined) {
      check(
        token === undefined ||
          (typeof token === 'string' && /^\S+$/.test(token) && tokenHash === undefined),
        'invalid_token',
      )
      const digest = token === undefined ? tokenHash : hash(token)
      check(
        typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest) && !device.has(digest),
        'invalid_token_hash',
      )
      device.set(digest, member)
    }
    if (wandsId !== undefined) {
      check(authority && idOk(wandsId) && !wands.has(wandsId), 'invalid_wands_id')
      wands.set(wandsId, member)
    }
    check(token || tokenHash || wandsId, 'identity_required')
  }

  async function authenticate(header) {
    const token = /^Bearer ([^\s,]+)$/i.exec(header ?? '')?.[1]
    check(token, 'unauthorized', 401)
    const actor = device.get(hash(token))
    if (actor) return actor
    if (!authority || !wands.size) throw new Problem(401, 'unauthorized')
    const verified = await readWands(authority, fetchImpl, token)
    const member = wands.get(verified?.id)
    check(member && verified.status === 'active' && verified.role, 'not_invited', 403)
    return member
  }
  return { directory, authenticate }
}
