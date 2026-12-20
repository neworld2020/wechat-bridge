import { createApp, h, ref, Teleport } from './sdk/vue.js'
import { WandsLogin, WandsForgotPassword } from './sdk/ui/index.js'
import { createWandsAuthClient } from './sdk/client.js'

const auth = createWandsAuthClient({ baseUrl: '/api' })
const receipts = {
  loading: ['正在核对授权请求', '请稍候。'],
  approved: ['已提交授权', '正在等 Mac 上的 Bridge 接收授权，请稍候。'],
  claimed: ['Mac 已接收授权', '正在确认 Bridge 已连接 WANDS…'],
  completed: ['授权成功', '请回微信查看原请求的处理进度，无需再次发送。'],
  cancelled: ['已取消授权', '可以关闭此页。需要时再回微信发起授权。'],
  failed: ['未能完成授权', '请回微信查看进度，必要时再发起授权。'],
  expired: ['链接已失效', '请回微信重新发起授权。'],
  offline: ['暂时无法确认状态', '请检查网络后再查询，或回微信查看进度。'],
}

async function api(path, phone, access) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)
  try {
    const res = await fetch('/api/bridge/v1/' + path, {
      method: phone ? 'POST' : 'GET',
      headers: {
        ...(phone && { 'Content-Type': 'application/json' }),
        ...(access && { Authorization: 'Bearer ' + access }),
      },
      body: phone ? JSON.stringify({ phone }) : undefined,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal,
    })
    if (!res.ok) throw Object.assign(Error(), { status: res.status })
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

function card(title, detail, body) {
  return h('div', { class: ['wands-auth wands-auth--compact', !body && 'receipt'] }, [
    h(
      'div',
      { class: 'wands-auth__decor', 'aria-hidden': true },
      [1, 2, 3].map((i) => h('span', { class: 'wands-auth__ring wands-auth__ring--' + i })),
    ),
    h('div', { class: 'wands-auth__card' }, [
      h('section', { class: 'wands-auth__panel' }, [
        h('div', { class: 'wands-auth__inner' }, [
          h('img', {
            class: 'wands-auth__logo',
            src: './sdk/ui/assets/wands-logo.png',
            alt: 'WANDS',
          }),
          h('header', { class: 'wands-auth__heading', role: 'status' }, [
            h('h1', title),
            h('p', detail),
          ]),
          body,
        ]),
      ]),
    ]),
  ])
}

export function start(phone) {
  const screen = ref('loading')
  const busy = ref(false)
  const error = ref('')
  // Only the login form contacts WANDS with a password. Hold the access token
  // in this page's closure just until the explicit decision. Never keep a refresh token.
  let access, name, action, code, deadline, poll
  function leave(next) {
    access = name = undefined
    clearTimeout(poll)
    clearTimeout(deadline)
    screen.value = next
    if (next !== 'offline') phone = undefined
  }
  window.addEventListener('pagehide', () => leave('expired'), { once: true })

  // Re-check after ambiguous submission errors. Do not retry a decision.
  async function inspect() {
    if (!phone) return
    try {
      const state = await api('device/inspect', phone)
      if (!phone) return
      const { phase, expiresAt } = state
      if (['completed', 'failed', 'cancelled'].includes(phase)) return leave(phase)
      if (
        !['waiting', 'approved', 'claimed'].includes(phase) ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt <= Date.now()
      )
        return leave('expired')
      clearTimeout(deadline)
      deadline = setTimeout(() => leave('expired'), expiresAt - Date.now())
      if (phase === 'waiting') {
        if (!['login', 'approve'].includes(state.action) || !/^\d{6}$/.test(state.code))
          return leave('failed')
        action = state.action
        code = state.code
        screen.value = 'login'
      } else {
        screen.value = phase
        poll = setTimeout(inspect, 1200)
      }
    } catch (e) {
      if (phone) leave(e.status === 410 ? 'expired' : 'offline')
    }
  }
  async function signIn(email, password) {
    if (!phone || busy.value) return
    busy.value = true
    error.value = ''
    try {
      const { access_token } = await auth.signInWithPassword(email, password)
      if (!phone) return
      const member = await api('me', null, access_token)
      if (!phone) return
      if (!member.id || typeof member.name !== 'string' || !member.name.trim()) throw Error()
      access = access_token
      name = member.name
      screen.value = 'confirm'
    } catch (e) {
      const field = document.querySelector('input[autocomplete="current-password"]')
      if (field) {
        field.value = ''
        field.dispatchEvent(new Event('input', { bubbles: true }))
      }
      if (e.status === 401) throw Error('请检查 WANDS 邮箱和密码。')
      if (e.status === 403) throw Error('请用在组成员的个人 WANDS 账号登录。')
      throw Error('暂时无法登录，请稍后再试。')
    } finally {
      busy.value = false
    }
  }

  async function decide(approve) {
    if (!phone || busy.value || (approve && !access)) return
    busy.value = true
    error.value = ''
    try {
      const request = api(
        'device/' + (approve ? 'approve' : 'decline'),
        phone,
        approve ? access : null,
      )
      access = name = undefined
      const result = await request
      if (!phone) return
      if (result.phase === 'cancelled') return leave('cancelled')
      screen.value = 'loading'
      await inspect()
    } catch (e) {
      if (!phone) return
      if (e.status === 410) return leave('expired')
      error.value =
        e.status === 403
          ? '请使用与 Mac 上相同的 WANDS 账号。'
          : e.status === 401
            ? '登录已失效，请重新登录。'
            : '未能确认操作，请核对后重试。'
      screen.value = 'loading'
      await inspect()
    } finally {
      busy.value = false
    }
  }

  function render() {
    const phase = screen.value
    if (receipts[phase]) {
      const retry =
        phase === 'offline' &&
        h(
          'button',
          {
            class: 'wands-auth__submit',
            onClick: () => {
              screen.value = 'loading'
              inspect()
            },
          },
          '重新查询',
        )
      return card(...receipts[phase], retry)
    }
    const cancel = h(
      'button',
      {
        class: 'wands-auth__link cancel',
        disabled: busy.value,
        onClick: () => decide(false),
      },
      '取消授权',
    )
    const login = action === 'login'
    if (phase === 'confirm') {
      return card(login ? '授权这台 Mac' : '授权当前微信对话', 'WANDS 账号 · ' + name, [
        cancel,
        h('div', { class: 'verify' }, [
          '请核对微信消息中的数字',
          h('strong', code),
          h('small', '仅确认本人发起且核对码一致的请求。请勿转发链接。'),
        ]),
        h('div', { class: 'scope' }, [
          h('p', [
            h('b', login ? 'Mac 上的 Bridge ' : '当前微信对话'),
            '可用你的身份查看和发起委托、管理技能共享。',
            login && '协作登录凭据将保存在该 Mac 上，最长 30 天。',
          ]),
          h(
            'p',
            login
              ? '你在这台 Bridge 上的所有会话都会共用此账号，包括已配对的微信。重启后登录仍然有效。'
              : '仅授权当前对话，不延长 Mac 上的登录。重启 Bridge 或退出登录后授权失效。不会绑定微信。',
          ),
        ]),
        h(
          'button',
          { class: 'wands-auth__submit', disabled: busy.value, onClick: () => decide(true) },
          busy.value ? '正在提交…' : '核对一致，确认授权',
        ),
      ])
    }
    const forgot = phase === 'forgot'
    return [
      forgot
        ? h(WandsForgotPassword, {
            showLanguageSwitcher: false,
            requestPasswordReset: (email) =>
              auth.forgotPassword(email, 'https://finance.wands.hk/reset-password'),
            onBackToLogin: () => {
              screen.value = 'login'
            },
          })
        : h(WandsLogin, {
            showLanguageSwitcher: false,
            title: login ? '登录 WANDS Bridge' : '验证 WANDS 身份',
            subtitle: login
              ? '请用个人 WANDS 账号登录，下一步核对发起请求的 Mac。'
              : '请使用 Mac 已登录的账号，下一步仅授权当前微信对话。',
            messages: { 'login.submit': '下一步' },
            signIn,
            onForgotPassword: () => {
              screen.value = 'forgot'
            },
          }),
      h(Teleport, { key: phase, to: '.wands-auth__panel', defer: true }, cancel),
      error.value &&
        h(
          Teleport,
          { to: '.wands-auth__inner', defer: true },
          h(
            'p',
            { class: 'wands-auth__notice wands-auth__notice--error', role: 'alert' },
            error.value,
          ),
        ),
    ]
  }
  createApp({ render }).mount('#auth')
  if (/^[A-Za-z0-9_-]{43}$/.test(phone)) inspect()
  else leave('expired')
}
