// Only the live native request owns this machine. History is for display, never replay.
const edges = {
  preparing: ['pending', 'unsupported'],
  pending: ['interpreting', 'expired'],
  interpreting: ['answering', 'revised', 'redirected', 'approved', 'denied', 'invalid', 'expired'],
  answering: ['pending', 'expired'],
}
const stops = ['interrupted', 'withdrawn', 'unavailable']
export function transition(c, next) {
  if (!edges[c.state] || !(edges[c.state].includes(next) || stops.includes(next)))
    throw Error('Invalid approval transition: ' + c.state + ' -> ' + next)
  c.state = next
}

export const grantText = {
  publication: '收到，你同意按刚才的范围发布。生效后，范围内成员可直接调用。',
  once: '收到，你同意了这一步，只限这一次。',
  turn: '收到，这些权限只在当前任务的这一轮生效。',
  session: '收到，你选择了本次会话授权。',
  rule: '收到，你同意保存刚才展示的规则，后续匹配的操作也在授权范围内。',
}

export function outcomeText({ state, grant, notified, label }, answer) {
  if (state === 'approved') {
    const result =
      answer?.trim() || '还没拿到执行结果，无法确认是否完成。请先核对结果再决定是否重试。'
    return notified ? result : grantText[grant] + '\n\n' + result
  }
  const step = label ? '「' + label + '」' : '这一步'
  const replies = {
    denied: '好，' + step + '就不做了。',
    revised: step + '先不执行。我按你改过的要求重新处理。',
    redirected: step + '先不做了。我会按你新发的要求处理，需要许可时再问你。',
    expired:
      step + '的确认时间已过。5 分钟内没有收到明确同意，我没继续这一步。需要时再告诉我就好。',
    invalid: '这条回复无法对应到当前申请，我没有放行。想继续的话，请再说一下要做什么。',
    unavailable: '刚才没能确认审批消息是否送达，这一步先不做。需要时可以重新发起。',
    withdrawn: 'Codex 已收回这次申请，你不用再确认了。',
    interrupted: '这次确认中断了，原申请已经关闭。需要时请重新发起。',
    unsupported: step + '无法通过微信单次授权。请在 Codex 客户端重新发起并处理。',
  }
  const note = replies[state]
  if (!note) return answer
  // Keep a substantive final report (e.g. steps completed before the permission request).
  const report = answer
    ?.split(/\n/)
    .filter((line) => !/未获批准|未批准|用户拒绝|用户取消|未获授权|没有获得批准/.test(line))
    .join('\n')
    .trim()
  return report ? note + '\n\n' + report : note
}
