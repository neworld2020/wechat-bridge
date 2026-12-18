// Request state lives on the relay. Local work and presentation have independent
// lifecycles: an accepted message is never evidence of a successful file update.
export const terminal = new Set(['completed', 'failed', 'declined', 'cancelled', 'expired'])
const graphs = {
  continuation: {
    waiting: { cancel: 'stopped', obsolete: 'stopped', arrive: 'applying' },
    applying: { applied: 'applied', conflict: 'conflict', failed: 'failed' },
  },
  notice: {
    new: { offer: 'presented', read: 'seen', replace: 'obsolete' },
    presented: { read: 'seen', replace: 'obsolete' },
    seen: { replace: 'obsolete' },
  },
  creation: { queued: { accepted: 'linked', invalid: 'failed' } },
}
export function transition(machine, state, event) {
  const next = graphs[machine]?.[state]?.[event]
  if (typeof next !== 'string')
    throw Error('Invalid ' + machine + ' transition: ' + state + ' -> ' + event)
  return next
}
export function permits(scope, groups) {
  return (
    scope === 'all' ||
    (typeof scope === 'string' &&
      scope.startsWith('group:') &&
      groups?.includes(scope.slice(6)) === true)
  )
}
// A reply to a private question never upgrades into automatic execution.
// Only registered read-only handlers are callable, never arbitrary commands.
export function routeIncoming(r, scope, known) {
  if (r.status !== 'submitted') return 'none'
  const canRun = known && r.authorized && permits(scope, r.fromGroups)
  if (canRun && !r.history.some((h) => h.action === 'hold')) return 'execute'
  return r.allowContact === true ? 'hold' : 'fail'
}
export function noticeKind(r, me) {
  if (r.to === me) return r.status === 'waiting_owner' ? 'decision' : null
  if (r.from !== me) return null
  if (r.status === 'waiting_sender') return 'question'
  if (terminal.has(r.status) && r.status !== 'cancelled') return 'result'
  return null
}

export const skillsText = {
  'experiment.status': '实验进度',
  'experiment.p90': '定位误差 P90',
  'wands.availability': '空闲时段',
  'wands.publications': '公开论文',
  message: '留言',
}
