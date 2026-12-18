const $ = (id) => document.getElementById(id)
function el(tag, cls = '', text = '') {
  const e = document.createElement(tag)
  e.className = cls
  e.textContent = text
  return e
}
const paths = {
  text: 'M21 14a4 4 0 0 1-4 4H9l-6 4V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3zM7 8h10M7 12h6',
  image:
    'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2M3 17l5-5 4 4 4-5 5 5M15 7h.01',
  file: 'M5 3h9l5 5v13H5zM14 3v6h5M9 13h6M9 17h4',
  voice: 'M3 10v4M7 6v12M12 2v20M17 6v12M21 10v4',
  video: 'M3 5h13v14H3zM16 10l5-4v12l-5-4',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
  scan: 'M3 9V4h5m8 0h5v5M3 15v5h5m8 0h5v-5M3 12h18',
  bell: 'M6 9a6 6 0 1 1 12 0v4l2 4H4l2-4zM10 20a2.5 2.5 0 0 0 4 0',
  members:
    'M15 20v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M12 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0M16 4a3.5 3.5 0 0 1 0 6.5M17 14a4 4 0 0 1 5 4v2',
  close: 'M5 5l14 14M5 19L19 5',
  pause: 'M8 5v14m8-14v14',
  play: 'M6 4l13 8-13 8z',
  laptop: 'M4 17V5h16v12M2 19h20',
  shield: 'M12 2l8 3v6c0 6-5 9-8 11-3-2-8-5-8-11V5zM8 12l3 3 5-6',
  copy: 'M8 8h12v13H8zM4 16V4h12',
  check: 'M4 12l5 5 11-11',
  inbox: 'M3 14l4-10h10l4 10v6H3zM3 14h5l2 3h4l2-3h5',
}
function icon(k, size = 17) {
  const i = el('i')
  i.innerHTML =
    '<svg aria-hidden="true" width="' +
    size +
    '" height="' +
    size +
    '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="' +
    (paths[k] || paths.file) +
    '"/></svg>'
  return i
}
document.querySelectorAll('[data-icon]').forEach((x) => x.replaceWith(icon(x.dataset.icon)))
const labels = {
  all: '全部',
  text: '文字',
  image: '图片',
  voice: '语音',
  file: '文件',
  video: '视频',
  unknown: '其他',
}
let state = {},
  messages = [],
  filter = 'all',
  limit = 60,
  lastRev = -1,
  dialogPhase = '',
  requestId = 0
const time = (t) => new Date(t).toLocaleTimeString('zh-CN', { hour12: false })
const day = (t) => new Date(t).toLocaleDateString('zh-CN')
function size(n) {
  return n > 1048576
    ? (n / 1048576).toFixed(1) + ' MB'
    : n > 1024
      ? Math.ceil(n / 1024) + ' KB'
      : n + ' B'
}
async function api(name, body) {
  const res = await fetch(
    '/api/' + name,
    body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'X-Bridge': '1', 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
  )
  if (res.status === 403 && name === 'state') {
    // When the local process restarts the HTTP-only session cookie changes.
    await fetch('/', { cache: 'no-store' })
    const again = await fetch('/api/state')
    if (again.ok) {
      lastRev = -1
      return again.json()
    }
  }
  if (!res.ok) throw Error('请求失败，请刷新后再试。')
  return res.json()
}
function showError(text) {
  $('warning').hidden = !text
  $('warning').textContent = text || ''
}
function offline() {
  $('topStatus').classList.remove('online')
  $('state').textContent = '服务离线'
  showError('无法连接本机服务，请重新启动收件箱。')
}
async function act(action, body = {}) {
  try {
    const result = await api(action, body)
    if (result?.ok === false) throw Error(result.error)
    await sync()
  } catch (e) {
    showError(e.message)
  }
}
function attachment(item, m, n, p) {
  const base = '/media/' + m.id + '/' + n + '/'
  const link = el('a', '', '下载原件')
  link.href = base + 'raw'
  link.download = p.name || ''
  if (p.type === 'image' && p.mime.startsWith('image/')) {
    const img = el('img')
    img.src = base + 'view'
    img.loading = 'lazy'
    img.alt = '微信图片'
    const a = el('a')
    a.href = img.src
    a.target = '_blank'
    a.rel = 'noopener'
    a.append(img)
    item.append(a)
  }
  if (
    (p.type === 'voice' && (p.wav || p.mime.startsWith('audio/'))) ||
    (p.type === 'video' && p.mime === 'video/mp4')
  ) {
    const player = el(p.type === 'voice' ? 'audio' : 'video')
    player.controls = true
    player.preload = 'metadata'
    player.src = base + (p.wav ? 'wav' : 'view')
    item.append(player)
  }
  const meta = el('div', 'attachment')
  meta.append(el('span', '', p.name), el('span', 'note', size(p.size)), link)
  item.append(meta)
}
function message(m) {
  const part = m.items.find((p) => p.type !== 'text') || m.items[0]
  const article = el('article'),
    head = el('div', 'messageHead'),
    badge = el('span', 'badge'),
    tools = el('div', 'tools')
  badge.append(icon(part.type))
  const clock = el('time', '', time(m.sent))
  clock.title = '本机接收于 ' + new Date(m.received).toLocaleString('zh-CN')
  head.append(badge, el('strong', '', labels[part.type]), clock, tools)
  const text = m.items
    .map((i) => i.text)
    .filter(Boolean)
    .join('\n')
  if (text) {
    const btn = el('button', 'bare')
    btn.append(icon('copy', 15), '复制')
    btn.title = '复制消息文字'
    btn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(text)
        btn.replaceChildren(icon('check', 15), '已复制')
      } catch {
        btn.textContent = '请手动复制'
      }
      setTimeout(() => btn.replaceChildren(icon('copy', 15), '复制'), 1700)
    }
    tools.append(btn)
  }
  const content = el('div', 'content')
  m.items.forEach((p, n) => {
    const item = el('div', 'part')
    if (p.quote) item.append(el('blockquote', '', p.quote))
    if (p.status === 'ready') attachment(item, m, n, p)
    else if (p.status) {
      const note = el(
        'div',
        'note',
        { pending: '正在接收附件…', unavailable: '微信未提供原始附件', failed: '附件下载失败' }[
          p.status
        ],
      )
      if (p.status === 'failed') {
        const retry = el('button', 'bare', '重试')
        retry.onclick = () => act('retry', { id: m.id, n })
        retry.disabled = state.phase === 'paused'
        note.append(retry)
      }
      item.append(note)
    }
    if (p.type === 'voice' && p.text) item.append(el('div', 'note', '微信转写'))
    if (p.text) item.append(el('div', 'body', p.text))
    if (p.type === 'unknown') item.append(el('div', 'note', '暂不支持此消息类型'))
    content.append(item)
  })
  article.append(head, content)
  return article
}
function updateAnswer(card, job) {
  if (!job) return
  let box = card.querySelector('.answer')
  if (!box) {
    box = el('section', 'answer')
    box.setAttribute('aria-live', 'polite')
    card.querySelector('.content').append(box)
  }
  const dialogue = job.dialogue || []
  const timeline = job.timeline || []
  const latest = timeline.at(-1)
  const key = JSON.stringify([
    job.status,
    job.delivery,
    job.bark,
    job.offer,
    job.approval,
    timeline.length,
    dialogue.map((x) => [x.kind, x.delivery, x.created]),
  ])
  if (box.dataset.key === key) return
  box.dataset.key = key
  box.dataset.status = job.status
  const legacy = job.status === 'approval' && job.answer === '等待进一步确认。'
  const caption = {
    approval: legacy ? '审批期间的追问' : '审批答复',
    queued: '等待处理',
    running: '正在回答…',
    interrupted: '处理已中断，未自动重发',
    failed: '处理失败',
    done:
      {
        waiting: '等待回传微信',
        sending: '正在回传微信…',
        accepted: '微信接口已接收',
        rejected: '微信拒绝回复（' + job.code + '）',
        unknown: '发送结果未知，未重发',
        missing: '缺少微信回复凭据，未发送',
        skipped: '配对已变更，未发送',
      }[job.delivery] || '已回答 · 仅本机',
  }
  box.dataset.delivery = job.delivery || ''
  const header = el('div', 'answerHead')
  const label = {
    preparing: '正在发送确认请求',
    pending: '等你在微信确认',
    interpreting: '正在理解你的回复',
    answering: '正在回答追问，原申请保留',
    approved: '已同意',
    interrupted: '确认中断，未自动重试',
    withdrawn: 'Codex 收回了申请',
    revised: '已改用新方案',
    redirected: '已切换任务',
    invalid: '回复未匹配到申请',
    unavailable: '审批消息发送失败',
    unsupported: '需在客户端处理',
    expired: timeline.length ? '等待确认超时' : '确认已失效',
    denied: '已拒绝',
    cancelled: '原申请已关闭',
    writing: '正在创建',
    created: '已创建',
    failed: '创建失败',
    unknown: '结果未知',
  }
  const scope = {
    publication: '同意持续共享',
    once: '仅这一步',
    turn: '仅当前轮次',
    session: '本次会话',
    rule: '同意保存规则',
  }
  const describe = (event) => {
    const text = label[event.state] || event.state
    if (event.grantType) return text + ' · ' + scope[event.grantType]
    return text
  }
  let status = caption[job.status]
  if (job.status === 'running' && label[job.approval]) {
    status = latest ? describe(latest) : label[job.approval]
    if (latest?.expires) status += ' · 截至 ' + time(latest.expires)
    if (job.approval === 'approved') status += ' · 正在等结果'
  } else if (job.status === 'done' && label[job.approval]) {
    status = (latest ? describe(latest) : label[job.approval]) + ' · ' + status
  }
  header.append(
    el('strong', '', job.status === 'approval' ? 'Bridge' : 'Codex'),
    el('span', '', status),
  )
  const expanded = box.querySelector('details')?.open
  box.replaceChildren()
  const kind = {
    request: '许可申请',
    explain: '追问回复',
    lookup: '只读查询',
    constraint: '新增条件，原方案暂停',
    progress: '已确认，正在处理',
    clarify: '澄清问题',
    details: '申请详情',
  }
  const delivery = {
    sending: '发送中…',
    accepted: '微信接口已接收',
    unknown: '发送结果未知',
    rejected: '微信拒绝回复',
  }
  for (const entry of dialogue) {
    const title = el('div', 'answerHead')
    title.append(
      el('strong', '', kind[entry.kind] || '审批'),
      el('span', '', time(entry.created) + ' · ' + delivery[entry.delivery]),
    )
    const block = el('div', 'dialogue')
    block.append(title, el('div', 'body', entry.body))
    box.append(block)
  }
  if (job.status !== 'approval' || job.answer || job.error || !dialogue.length) box.append(header)
  if (job.bark) {
    const results = {
      sending: '正在发送…',
      accepted: '接口已接收',
      rejected: '接口拒绝',
      unknown: '结果未知，未重发',
    }
    box.append(
      el(
        'div',
        'barkResult ' + job.bark.result,
        (job.bark.kind === 'approval' ? 'Bark 审批提醒' : 'Bark 备用通知') +
          ' · ' +
          results[job.bark.result],
      ),
    )
  }
  if (legacy)
    box.append(el('div', 'note', '旧版只保存了等待状态，没有保存当时发往微信的回复原文。'))
  else if (job.answer || job.error) box.append(el('div', 'body', job.answer || job.error))
  if (job.offer) {
    const block = el('div', 'dialogue')
    const head = el('div', 'answerHead')
    head.append(el('strong', '', '待查看回复摘要'), el('span', '', delivery[job.offer.delivery]))
    block.append(head, el('div', 'body', job.offer.body))
    box.append(block)
  }
  if (timeline.length) {
    const log = el('details', 'approvalHistory')
    log.open = Boolean(expanded)
    log.append(el('summary', '', '查看确认过程'))
    for (const event of timeline) log.append(el('div', '', time(event.at) + '  ' + describe(event)))
    box.append(log)
  } else if (job.approval === 'cancelled' && job.answer?.includes('未获批准')) {
    box.append(
      el(
        'div',
        'note',
        '这是旧版的原始回复。收到新要求时，旧版会关闭原申请，并不表示你拒绝了操作。',
      ),
    )
  }
}
function render() {
  const query = $('search').value.trim().toLowerCase()
  const found = messages.filter(
    (m) =>
      !query ||
      m.codex?.answer?.toLowerCase().includes(query) ||
      m.codex?.dialogue?.some((entry) => entry.body.toLowerCase().includes(query)) ||
      m.items.some((p) => [p.text, p.name, p.quote].some((x) => x?.toLowerCase().includes(query))),
  )
  const match = (m, key) => key === 'all' || m.items.some((p) => p.type === key)
  const tabs = ['all', 'text', 'image', 'voice', 'file', 'video']
  $('filters').replaceChildren(
    ...tabs.map((key) => {
      const b = el('button', '', labels[key])
      b.setAttribute('aria-pressed', filter === key)
      const n = found.filter((m) => match(m, key)).length
      if (n) b.append(el('small', '', n))
      b.onclick = () => {
        filter = key
        limit = 60
        render()
      }
      return b
    }),
  )
  const list = found.filter((m) => match(m, filter))
  const nodes = []
  let last = ''
  const now = new Date(),
    yesterday = new Date()
  yesterday.setDate(now.getDate() - 1)
  for (const m of list.slice(0, limit)) {
    const date = day(m.sent)
    if (last !== date) {
      last = date
      const label = date === day(now) ? '今天' : date === day(yesterday) ? '昨天' : ''
      const heading = el('div', 'day', label || date)
      if (label) heading.append(el('span', '', date))
      nodes.push(heading)
    }
    const key =
      state.bot +
      ':' +
      m.id +
      ':' +
      m.received +
      ':' +
      m.items.map((i) => i.status).join() +
      ':' +
      (state.phase === 'paused')
    const old = document.getElementById('m' + m.id)
    const card = old?.dataset.key === key ? old : message(m)
    updateAnswer(card, m.codex)
    card.id = 'm' + m.id
    card.dataset.key = key
    nodes.push(card)
  }
  if (!list.length) {
    const empty = el('div', 'empty')
    const tips =
      query || filter !== 'all'
        ? ['没有匹配的消息', '换个关键词或查看全部消息。']
        : !state.bot
          ? ['连接你的微信', '点击「连接微信」并扫码配对。']
          : ['等待微信消息', '在手机上给已配对的 ClawBot 发一条消息。']
    empty.append(icon('inbox', 42), el('strong', '', tips[0]), tips[1])
    nodes.push(empty)
  }
  // Keep existing media elements attached so arriving messages don't pause playback.
  const keep = new Set(nodes),
    feed = $('feed')
  for (const old of Array.from(feed.children)) if (!keep.has(old)) old.remove()
  nodes.forEach((node, i) => {
    if (feed.children[i] !== node) feed.insertBefore(node, feed.children[i] || null)
  })
  $('more').hidden = list.length <= limit
  $('total').textContent = messages.length + ' 条'
}
function pairing(s) {
  const p = s.phase
  if (p === 'idle') {
    if ($('pairing').open) $('pairing').close()
    dialogPhase = ''
    return
  }
  if ($('backup').open) $('backup').close()
  if (wandsDialog.open) wandsDialog.close()
  if (!$('pairing').open) $('pairing').showModal()
  $('pairTitle').textContent = {
    qr: '连接微信',
    pin: '验证配对码',
    checking: '正在验证',
    error: '连接未完成',
    loading: '正在生成二维码',
    scanned: '已扫码',
    expired: '二维码已过期',
  }[p]
  $('pairText').textContent =
    s.message ||
    {
      qr: '用微信「扫一扫」扫描下方二维码。',
      pin: s.wrong ? '数字不匹配，请重新输入。' : '请输入手机微信显示的数字。',
      checking: '请稍候…',
      scanned: '请在手机上确认连接。',
      loading: '正在向微信申请配对。',
      expired: '请重新生成并扫描新的二维码。',
    }[p]
  $('qr').hidden = p !== 'qr'
  if (p === 'qr' && $('qr').getAttribute('src') !== s.image) $('qr').src = s.image
  if (p !== 'qr') $('qr').removeAttribute('src')
  $('verify').hidden = p !== 'pin'
  if (p === 'pin' && dialogPhase !== p) {
    $('pin').value = ''
    $('pin').focus()
  }
  $('refresh').hidden = ['loading', 'checking', 'scanned', 'pin'].includes(p)
  $('refresh').textContent = p === 'qr' ? '刷新二维码' : '重新生成'
  dialogPhase = p
}
function update() {
  const p = state.phase
  const label = {
    unpaired: '未配对',
    connecting: '正在同步',
    online: '正在接收',
    retry: '重连中',
    paused: '已暂停',
    expired: '登录失效',
    error: '接收中断',
  }[p]
  $('topStatus').classList.toggle('online', p === 'online')
  $('state').textContent = label
  $('sync').textContent = state.lastOK ? time(state.lastOK) : '—'
  $('bot').textContent = state.bot ? 'ClawBot · ' + state.bot : '尚未连接'
  $('pair').querySelector('span').textContent = state.bot ? '重新配对' : '连接微信'
  $('backupSettings').hidden = !state.bot
  $('backupStatus').textContent = state.bark?.enabled
    ? state.bark.includeBody
      ? '附正文'
      : '仅提醒'
    : '未启用'
  $('backupStatus').classList.toggle('enabled', !!state.bark?.enabled)
  const pause = ['online', 'retry', 'connecting'].includes(p)
  $('toggle').replaceChildren(icon(pause ? 'pause' : 'play'), pause ? '暂停接收' : '恢复接收')
  $('toggle').hidden = !state.bot || p === 'expired'
  $('toggle').onclick = () => act(pause ? 'pause' : 'resume')
  showError(state.error)
  pairing(state.login)
  updateWands()
}
async function sync() {
  const current = ++requestId
  try {
    const s = await api('state')
    if (current !== requestId) return
    const fresh = lastRev !== s.version || s.bot !== state.bot
    if (fresh) {
      const list = await api('messages')
      if (current !== requestId) return
      messages = list
      lastRev = s.version
    }
    state = s
    update()
    if (fresh) render()
    if (
      (location.hash === '#wands' || location.search === '?settings=wands') &&
      s.wands &&
      s.login.phase === 'idle' &&
      !backup.open
    ) {
      history.replaceState(null, '', '/')
      openWands()
    } else if (location.search === '?settings=bark' && s.login.phase === 'idle') {
      history.replaceState(null, '', '/')
      openBackup(!s.bot)
    }
  } catch (e) {
    offline()
  }
}

const wandsDialog = $('wandsDialog')
const wandsLabels = {
  disconnected: '未登录',
  connecting: '连接中',
  online: '在线',
  offline: '离线',
  expired: '登录失效',
  custom: '本机配置',
}
let wandsRevision,
  wandsBusy = false
function updateWands() {
  const { phase, name } = state.wands ?? {}
  $('wandsSettings').hidden = !Object.hasOwn(wandsLabels, phase)
  if ($('wandsSettings').hidden) {
    if (wandsDialog.open) wandsDialog.close()
    return
  }
  $('wandsStatus').textContent = wandsLabels[phase]
  $('wandsStatus').classList.toggle('enabled', phase === 'online')
  $('wandsStatus').classList.toggle('failed', phase === 'expired')
  if (!wandsDialog.open) return
  const custom = phase === 'custom'
  const signingIn = phase === 'disconnected' || phase === 'expired'
  const bound = state.collaboration === 'bound'
  const bot = 'ClawBot · ' + state.bot
  const canBind = !custom && !signingIn && !bound && !!state.bot
  $('wandsPhase').textContent = wandsLabels[phase]
  $('wandsPhase').classList.toggle('enabled', phase === 'online')
  $('wandsIntro').textContent = {
    disconnected: '请用你的个人 WANDS 账号登录。仅限在组成员，Bridge 不保存密码。',
    expired: '登录已失效，请用原来的个人 WANDS 账号重新登录。',
    connecting: '正在连接 WANDS 中转服务。',
    online: '已连接中转服务。给同事留言、共享或调用技能都可以直接告诉工作 Agent。',
    offline: '暂时无法连接中转服务，Bridge 会自动重试。',
    custom: '此连接由本机配置文件管理。请在原配置中更改账号和微信绑定。',
  }[phase]
  $('wandsForm').hidden = !signingIn
  if (!signingIn) $('wandsPassword').value = ''
  $('wandsBindOption').hidden = !state.bot
  $('wandsBinding').textContent = '绑定当前微信（' + bot + '）'
  $('wandsAccount').hidden = phase === 'disconnected'
  $('wandsName').textContent = name || 'WANDS 账号'
  $('wandsWeChat').textContent = !state.bot
    ? '微信尚未配对'
    : bound
      ? '已绑定 ' + bot
      : '尚未绑定 ' + bot
  $('wandsExitNote').hidden = $('wandsLogout').hidden = custom || phase === 'disconnected'
  $('wandsBind').hidden = !canBind
  $('wandsLogin').hidden = !signingIn
  $('wandsLogin').textContent = phase === 'expired' ? '重新登录' : '登录'
  $('wandsDone').hidden = signingIn || canBind
}
function openWands() {
  if ($('wandsSettings').hidden || wandsDialog.open || wandsBusy) return
  wandsRevision = state.settingsRevision
  $('wandsForm').reset()
  $('wandsBindWeChat').checked =
    Boolean(state.bot) && (state.wands.phase === 'disconnected' || state.collaboration === 'bound')
  $('wandsFeedback').textContent = ''
  wandsDialog.showModal()
  updateWands()
  if (!$('wandsForm').hidden) $('wandsEmail').focus()
}
async function submitWands(action) {
  if (wandsBusy || !wandsDialog.open || state.wands.phase === 'custom') return
  const feedback = $('wandsFeedback')
  const isLogin = action === 'login'
  wandsBusy = true
  $('wandsSettings').disabled = true
  const fields = wandsDialog.querySelectorAll('input, button:not(.close)')
  for (const field of fields) field.disabled = true
  feedback.classList.remove('failed')
  feedback.textContent = isLogin ? '正在验证账号…' : '正在更新…'
  try {
    const pending = api('wands/' + action, {
      revision: wandsRevision,
      ...(isLogin && {
        email: $('wandsEmail').value.trim(),
        password: $('wandsPassword').value,
        bindWeChat: !!state.bot && $('wandsBindWeChat').checked,
      }),
    })
    $('wandsPassword').value = ''
    const result = await pending
    if (!result.ok) throw Error(result.error)
    feedback.textContent = ''
    $('wandsForm').reset()
    if (action === 'logout') wandsDialog.close()
    // SSE may supersede sync() before state has been updated. Use the
    // revision confirmed by this mutation, never a stale in-flight read.
    wandsRevision = result.revision
    await sync()
  } catch (e) {
    feedback.classList.add('failed')
    feedback.textContent = e.message
  } finally {
    wandsBusy = false
    $('wandsSettings').disabled = false
    for (const field of fields) field.disabled = false
  }
}
$('wandsSettings').onclick = openWands
$('wandsClose').onclick = $('wandsDone').onclick = () => wandsDialog.close()
wandsDialog.onclose = () => $('wandsForm').reset()
$('wandsForm').onsubmit = (e) => {
  e.preventDefault()
  submitWands('login')
}
$('wandsBind').onclick = () => submitWands('bind')
$('wandsLogout').onclick = () => submitWands('logout')
window.addEventListener('hashchange', sync)

const backup = $('backup')
let editing = null
function updateButtons() {
  const filled = !!$('barkKey').value.trim()
  const pair = editing.pair
  $('skipBark').hidden = !pair || !filled
  $('testBark').disabled = !filled && !editing.saved
  $('saveBark').disabled = !pair && !editing.saved && !filled
  $('saveBark').textContent = pair
    ? filled
      ? '配对并启用通知'
      : '跳过，生成二维码'
    : editing.saved
      ? '保存设置'
      : '保存并启用'
  $('backupFeedback').textContent = ''
}
function openBackup(pair) {
  const saved = !pair && state.bark?.enabled
  editing = { pair, saved, revision: state.settingsRevision }
  $('backupForm').reset()
  $('backupIntro').textContent = pair
    ? (state.bot ? '配对成功后将替换当前微信连接。' : '') +
      '微信回复发送异常时，Bark 会提醒你。你也可以先跳过，配对后再设置。' +
      (state.bark?.enabled ? '跳过时，只有原账号重新连接会保留已有设置。' : '')
    : '只有微信回复发送失败或结果未知时，Bridge 才会通过 Bark 提醒你。'
  $('barkKey').placeholder = saved ? '留空沿用已保存的密钥' : 'https://api.day.app/你的密钥'
  $('keyHint').textContent = saved
    ? '当前服务为 ' + state.bark.host + '，密钥仅保存在本机。'
    : '可粘贴 Bark 首页的示例链接。只填密钥时使用 api.day.app。'
  $('includeBody').checked = saved && state.bark.includeBody
  $('disableBark').hidden = !saved
  for (const field of $('backupForm').elements) field.disabled = false
  updateButtons()
  backup.showModal()
}
async function submitBackup(action) {
  const draft = editing
  const { pair, revision } = draft
  const test = action === 'test'
  const skip = action === 'skip' || (pair && !test && !$('barkKey').value.trim())
  const disable = action === 'disable'
  const args =
    skip || disable
      ? { revision, skip, disable }
      : { revision, address: $('barkKey').value, includeBody: $('includeBody').checked }
  for (const field of $('backupForm').elements) field.disabled = true
  const feedback = $('backupFeedback')
  feedback.classList.remove('failed')
  feedback.textContent = test ? '正在发送测试通知…' : '正在提交…'
  try {
    const result = await api(test ? 'bark/test' : pair ? 'pair' : 'bark', args)
    if (editing !== draft) return
    if (!result.ok) throw Error(result.error)
    if (test) feedback.textContent = 'Bark 已接收测试通知，请在手机上查看。设置尚未更改。'
    else {
      backup.close()
      await sync()
    }
  } catch (e) {
    if (editing !== draft) return
    feedback.classList.add('failed')
    feedback.textContent = e.message
  } finally {
    if (editing === draft) {
      for (const field of $('backupForm').elements) field.disabled = false
    }
  }
}
$('pair').onclick = () => openBackup(true)
$('backupSettings').onclick = () => openBackup(false)
$('barkKey').oninput = updateButtons
$('backupClose').onclick = () => backup.close()
backup.onclose = () => {
  editing = null
  $('backupForm').reset()
  $('backupFeedback').textContent = ''
}
$('testBark').onclick = () => submitBackup('test')
$('disableBark').onclick = () => submitBackup('disable')
$('skipBark').onclick = () => submitBackup('skip')
$('backupForm').onsubmit = (e) => {
  e.preventDefault()
  submitBackup('save')
}
$('close').onclick = () => $('pairing').close()
$('pairing').onclose = () => {
  dialogPhase = ''
  $('pin').value = ''
  $('qr').removeAttribute('src')
  if (state.login?.phase !== 'idle') act('cancel')
}
$('refresh').onclick = () => act('pair', { refresh: true, revision: state.settingsRevision })
$('verify').onsubmit = (e) => {
  e.preventDefault()
  const pin = $('pin').value
  $('pin').value = ''
  act('pin', { pin })
}
$('search').oninput = () => {
  limit = 60
  render()
}
$('more').onclick = () => {
  limit += 60
  render()
}
const events = new EventSource('/api/events')
events.onmessage = sync
events.onerror = offline
setInterval(sync, 10000)
sync()
