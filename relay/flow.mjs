import { contractError } from './skill-contract.mjs'

// A participant addresses a specific revision. Only the relay can expire it.
const receiver = {
  ask: 'waiting_sender',
  complete: 'completed',
  decline: 'declined',
  fail: 'failed',
}
export const transitions = {
  submitted: {
    to: { ...receiver, hold: 'waiting_owner', start: 'running' },
    from: { cancel: 'cancelled' },
  },
  running: { to: { complete: 'completed', ask: 'waiting_sender', fail: 'failed' }, from: {} },
  waiting_owner: { to: receiver, from: { cancel: 'cancelled' } },
  waiting_sender: {
    to: { decline: 'declined', fail: 'failed' },
    from: { reply: 'submitted', cancel: 'cancelled' },
  },
}

export class Problem extends Error {
  constructor(status, reason) {
    super(reason)
    this.status = status
  }
}

export function check(value, reason = 'invalid_body', status = 400) {
  if (!value) throw new Problem(status, reason)
}
export const idOk = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/.test(value)
export const revisionOk = (v) => typeof v === 'string' && /^[a-fA-F0-9]{64}$/.test(v)
const isObject = (value) => !!value && !Array.isArray(value) && typeof value === 'object'
const validText = (text) => typeof text === 'string' && text.length <= 16384
export function checkFields(data, fields) {
  check(isObject(data) && Object.keys(data).every((k) => fields.includes(k)))
}

export function scopeAllowed(skill, groups) {
  return (
    skill?.scope === 'all' ||
    (typeof skill?.scope === 'string' &&
      skill.scope.startsWith('group:') &&
      groups.includes(skill.scope.slice(6))) ||
    false
  )
}

export function audience(owner, scope, directory) {
  const proposed = { scope }
  check(typeof scope === 'string' && scope.length > 0, 'invalid_scope')
  check(scope === 'off' || scopeAllowed(proposed, owner.groups), 'invalid_scope', 403)
  const members = [...directory.values()]
    .filter((candidate) => candidate.id !== owner.id && scopeAllowed(proposed, candidate.groups))
    .map(({ id }) => id)
  return { members }
}

export function checkSkills({ groups }, body) {
  checkFields(body, ['skills'])
  check(Array.isArray(body.skills))
  const seen = new Set()
  for (const item of body.skills) {
    checkFields(item, [
      'id',
      'description',
      'caller_instructions',
      'input_schema',
      'scope',
      'revision',
      'until',
      'local_run_only',
      'packageHash',
    ])
    check(idOk(item.id) && item.id !== 'message' && !seen.has(item.id), 'invalid_skill')
    check(item.revision === undefined || revisionOk(item.revision), 'invalid_revision')
    // An older catalog has no consent to transfer code, even with a revision.
    check(
      item.local_run_only === undefined || typeof item.local_run_only === 'boolean',
      'invalid_copy_policy',
    )
    check(
      item.local_run_only === false
        ? item.revision &&
            typeof item.packageHash === 'string' &&
            /^[a-f0-9]{64}$/.test(item.packageHash)
        : item.packageHash === undefined,
      'invalid_package_hash',
    )
    check(
      item.until == null || (Number.isSafeInteger(item.until) && item.until >= 0),
      'invalid_until',
    )
    const invalid = contractError(item)
    check(!invalid, 'invalid_' + invalid)
    seen.add(item.id)
    check(validText(item.description) && !!item.description.trim(), 'invalid_description')
    check(
      typeof item.scope === 'string' && (item.scope === 'off' || scopeAllowed(item, groups)),
      'invalid_scope',
    )
  }
  return body.skills.filter((skill) => skill.scope !== 'off')
}

export function submit(id, from, to, body, now) {
  checkFields(body, ['skill', 'text', 'args', 'allowContact', 'expiresAt', 'revision'])
  check(body.revision === undefined || revisionOk(body.revision), 'invalid_revision')
  const { skill, text, args = {}, allowContact = false, expiresAt = now + 7 * 86400000 } = body
  check(from !== to, 'same_participant')
  check(idOk(skill) && validText(text) && isObject(args) && typeof allowContact === 'boolean')
  check(Number.isSafeInteger(expiresAt) && expiresAt > now, 'invalid_expiry')
  return {
    id,
    from,
    to,
    version: 1,
    status: 'submitted',
    skill,
    text,
    args,
    allowContact,
    expiresAt,
    history: [{ actor: from, action: 'submit', text, version: 1 }],
  }
}

function append(request, status, event) {
  request.status = status
  request.version++
  request.history.push({ ...event, version: request.version })
  return request
}

export function expire(request, now) {
  check(Object.hasOwn(transitions, request.status) && request.expiresAt <= now, 'not_due', 409)
  const running = request.status === 'running'
  if (running) request.outcomeUnknown = true
  return append(request, 'expired', {
    actor: 'relay',
    action: 'expire',
    text: running ? '委托在执行期间到期，结果未知，请先核实，勿重复提交。' : '',
  })
}

export function update(request, actor, body, { authorized, requiresClaim }) {
  const side = actor === request.from ? 'from' : 'to'
  check(actor === request[side], 'not_found', 404)
  checkFields(body, ['version', 'action', 'text', 'args', 'data'])
  const { version, action, text = '', args, data } = body
  check(Number.isSafeInteger(version) && typeof action === 'string' && validText(text))
  check(version === request.version, 'version_conflict', 409)
  check(Object.hasOwn(transitions, request.status), 'closed', 409)
  const allowed = transitions[request.status][side]
  if (!Object.hasOwn(allowed, action)) {
    const wrongActor = Object.values(transitions).some((edges) =>
      Object.hasOwn(edges[side === 'to' ? 'from' : 'to'], action),
    )
    throw new Problem(
      wrongActor ? 403 : 409,
      wrongActor ? 'wrong_participant' : 'invalid_transition',
    )
  }
  check(action !== 'hold' || request.allowContact, 'contact_disabled', 403)
  // Publication and grant checks share the transaction with the state change.
  // A reply to a human's question must never silently run the published skill.
  if (action === 'start') {
    check(authorized && request.revision, 'scope_changed', 409)
    check(!request.history.some((h) => h.action === 'hold'), 'manual_only', 409)
  }
  if (request.status === 'running' && action !== 'fail') {
    check(authorized, 'scope_changed', 409)
  }
  if (action === 'complete') {
    if (request.status === 'submitted') {
      check(authorized, 'scope_changed', 409)
      check(!requiresClaim, 'claim_required', 409)
    }
    if (request.status === 'waiting_owner' && requiresClaim) {
      check(data === undefined && text.trim(), 'manual_text_only', 409)
    }
  }
  check(args === undefined || (action === 'reply' && isObject(args)), 'invalid_args')
  check(data === undefined || (action === 'complete' && isObject(data)), 'invalid_data')
  if (action === 'ask') check(text.trim().length > 0, 'empty_question')
  if (action === 'reply') {
    check(text.trim() || (args && Object.keys(args).length), 'empty_reply')
    if (args) request.args = { ...request.args, ...args }
  }
  // Revocation may race a running external operation. Record failure without
  // exposing its result or claiming that the operation was rolled back.
  if (request.status === 'running' && action === 'fail' && !authorized) {
    request.outcomeUnknown = true
    return append(request, 'failed', {
      actor,
      action,
      text: '授权已变更，未返回执行结果。操作是否生效仍需核实，请勿重复提交。',
    })
  }
  return append(request, allowed[action], {
    actor,
    action,
    text,
    ...(data === undefined ? {} : { data }),
  })
}
