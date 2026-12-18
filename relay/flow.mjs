// A participant addresses a specific revision. Only the relay can expire it.
const receiver = {
  ask: 'waiting_sender',
  complete: 'completed',
  decline: 'declined',
  fail: 'failed',
}
export const transitions = {
  submitted: { to: { ...receiver, hold: 'waiting_owner' }, from: { cancel: 'cancelled' } },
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
    checkFields(item, ['id', 'description', 'scope'])
    check(idOk(item.id) && !seen.has(item.id), 'invalid_skill')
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
  checkFields(body, ['skill', 'text', 'args', 'allowContact', 'expiresAt'])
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
  return append(request, 'expired', { actor: 'relay', action: 'expire', text: '' })
}

export function update(request, actor, body, authorized) {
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
  // Re-check publication inside the same transaction as result delivery.
  // A human can still answer a private request via waiting_owner.
  check(
    action !== 'complete' || request.status === 'waiting_owner' || authorized,
    'scope_changed',
    409,
  )
  check(args === undefined || (action === 'reply' && isObject(args)), 'invalid_args')
  check(data === undefined || (action === 'complete' && isObject(data)), 'invalid_data')
  if (action === 'ask') check(text.trim().length > 0, 'empty_question')
  if (action === 'reply') {
    check(text.trim() || (args && Object.keys(args).length), 'empty_reply')
    if (args) request.args = { ...request.args, ...args }
  }
  return append(request, allowed[action], {
    actor,
    action,
    text,
    ...(data === undefined ? {} : { data }),
  })
}
