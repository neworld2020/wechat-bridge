import { createApp, h, ref, Teleport } from 'vue'
import { WandsLogin, WandsForgotPassword } from '@wands/auth/ui'
import { api } from './api.js'

const settings = '/?settings=wands'
const agentId = new URLSearchParams(location.hash.slice(1)).get('agent')
// Opening a second request in the same tab must never reuse the first request's form.
window.addEventListener('hashchange', () => location.reload())
const labels = {
  'zh-CN': {
    title: '登录 WANDS Bridge',
    subtitle: '使用在组成员的个人 WANDS 账号登录。',
    expired: '登录已失效，请使用原来的个人账号重新登录。',
    bind: '绑定当前微信',
    back: '返回收件箱',
    failed: '暂时无法连接，请稍后重试。',
    invalid: 'WANDS 邮箱或密码不正确。',
    denied: '请使用在组成员的个人 WANDS 账号登录。',
    language: '语言',
    grant: '登录并授权',
    permission: '登录后，工作 Agent 可使用本机的 WANDS 协作功能。密码不会发给 Agent。',
    required: '要从微信继续，需绑定当前微信',
    confirm: '绑定并授权',
    cancel: '取消授权',
    bindTitle: '授权微信协作',
    bindIntro: '绑定后，你可以通过下方微信让工作 Agent 使用此 WANDS 账号进行协作。',
    result: {
      waiting: ['正在连接 WANDS', '正在确认协作连接，请稍候。'],
      authorized: ['已授权工作 Agent', '可以关闭此页，回到 Agent 继续。无需重复发送原来的请求。'],
      cancelled: ['已取消授权', '可以关闭此页。需要时再让 Agent 发起授权。'],
      expired: ['授权请求已过期', '请回到 Agent 重新发起授权。'],
      changed: ['授权请求已失效', '连接或账号已变化，请回到 Agent 重新发起授权。'],
      unbound: ['微信尚未绑定', '要通过微信继续，请让 Agent 重新发起绑定。'],
      offline: ['协作服务暂时离线', '请检查网络，稍后回到 Agent 查看连接状态。'],
      failed: ['未能确认授权', '请刷新页面重试，或回到 Agent 查看连接状态。'],
    },
  },
  'zh-HK': {
    title: '登入 WANDS Bridge',
    subtitle: '請使用在組成員的個人 WANDS 帳戶登入。',
    expired: '登入已失效，請使用原來的個人帳戶重新登入。',
    bind: '綁定目前的微信',
    back: '返回收件箱',
    failed: '暫時無法連線，請稍後重試。',
    invalid: 'WANDS 電郵或密碼不正確。',
    denied: '請使用在組成員的個人 WANDS 帳戶登入。',
    language: '語言',
    grant: '登入並授權',
    permission: '登入後，工作 Agent 可使用本機的 WANDS 協作功能。密碼不會傳給 Agent。',
    required: '要從微信繼續，需綁定目前的微信',
    confirm: '綁定並授權',
    cancel: '取消授權',
    bindTitle: '授權微信協作',
    bindIntro: '綁定後，你可以透過下方微信讓工作 Agent 使用此 WANDS 帳戶進行協作。',
    result: {
      waiting: ['正在連接 WANDS', '正在確認協作連線，請稍候。'],
      authorized: ['已授權工作 Agent', '可以關閉此頁，回到 Agent 繼續。無需重複傳送原來的請求。'],
      cancelled: ['已取消授權', '可以關閉此頁。需要時再讓 Agent 發起授權。'],
      expired: ['授權請求已過期', '請回到 Agent 重新發起授權。'],
      changed: ['授權請求已失效', '連線或帳戶已變更，請回到 Agent 重新發起授權。'],
      unbound: ['微信尚未綁定', '要透過微信繼續，請讓 Agent 重新發起綁定。'],
      offline: ['協作服務暫時離線', '請檢查網絡，稍後回到 Agent 查看連線狀態。'],
      failed: ['未能確認授權', '請重新整理頁面，或回到 Agent 查看連線狀態。'],
    },
  },
  en: {
    title: 'Sign in to WANDS Bridge',
    subtitle: 'Use your personal WANDS account as an active member.',
    expired: 'Your session expired. Sign in with your original account.',
    bind: 'Link this WeChat account',
    back: 'Back to inbox',
    failed: 'Unable to connect. Please try again later.',
    invalid: 'Incorrect WANDS email or password.',
    denied: 'Use an active personal WANDS account.',
    language: 'Language',
    grant: 'Sign in and authorize',
    permission:
      'Your work agent will be able to use WANDS collaboration on this Mac. Your password stays private.',
    required: 'Link WeChat to continue there',
    confirm: 'Link and authorize',
    cancel: 'Cancel authorization',
    bindTitle: 'Authorize WeChat',
    bindIntro:
      'Link the accounts below to let your work agent use WANDS collaboration from this WeChat account.',
    result: {
      waiting: ['Connecting to WANDS', 'Checking the collaboration connection. Please wait.'],
      authorized: [
        'Agent authorized',
        'You can close this page and return to your agent. No need to repeat your request.',
      ],
      cancelled: [
        'Authorization cancelled',
        'You can close this page and ask your agent to start again later.',
      ],
      expired: ['Request expired', 'Ask your agent to start a new authorization.'],
      changed: [
        'Request no longer valid',
        'Your connection or account changed. Ask your agent to start again.',
      ],
      unbound: ['WeChat not linked', 'Ask your agent to link WeChat to continue there.'],
      offline: [
        'WANDS is offline',
        'Check your network and ask your agent to check the connection later.',
      ],
      failed: [
        'Could not confirm access',
        'Reload this page or ask your agent to check the connection.',
      ],
    },
  },
}

// Use the SDK's compact layout for the account confirmation and the receipt.
function agentCard(locale, t, title, detail, actions) {
  return h('div', { class: 'wands-auth wands-auth--compact' }, [
    h(
      'div',
      { class: 'wands-auth__decor', 'aria-hidden': true },
      [1, 2, 3].map((n) => h('span', { class: 'wands-auth__ring wands-auth__ring--' + n })),
    ),
    h('div', { class: 'wands-auth__card' }, [
      h('section', { class: 'wands-auth__panel' }, [
        h(
          'select',
          {
            class: 'wands-auth__language',
            'aria-label': t.language,
            value: locale.value,
            onChange: (e) => {
              locale.value = document.documentElement.lang = e.target.value
            },
          },
          [
            h('option', { value: 'zh-CN' }, '简体中文'),
            h('option', { value: 'zh-HK' }, '繁體中文'),
            h('option', { value: 'en' }, 'English'),
          ],
        ),
        h('div', { class: 'wands-auth__inner' }, [
          h('img', {
            class: 'wands-auth__logo',
            src: '/sdk/ui/assets/wands-logo.png',
            alt: 'WANDS',
          }),
          h('header', { class: 'wands-auth__heading', role: 'status' }, [
            h('h1', title),
            h('p', detail),
          ]),
          actions,
        ]),
      ]),
    ]),
  ])
}

async function start() {
  const state = await api('state')
  const phase = state.wands?.phase
  const agent = agentId !== null
  if (!agent && (!['disconnected', 'expired'].includes(phase) || state.login.phase !== 'idle')) {
    location.replace(state.login.phase === 'idle' ? settings : '/')
    return
  }
  const locale = ref('zh-CN')
  const forgot = ref(false)
  const pending = ref(false)
  const authorization = ref(null)
  const error = ref('')
  const copy = () => labels[locale.value]

  async function status(cancel = false) {
    const result = await api('wands/authorization', {
      id: agentId,
      ...(cancel && { cancel: true }),
    })
    if (!result.ok || !Object.hasOwn(copy().result, result.phase)) throw Error(copy().failed)
    if (
      result.phase === 'waiting' &&
      !result.submitted &&
      (!['login', 'bind'].includes(result.action) || (result.wechat && !state.bot))
    )
      return { phase: 'changed' }
    return result
  }

  if (agent) {
    authorization.value = await status().catch(() => ({ phase: 'failed' }))
    // Only the Bridge can confirm that the agent now has access. A successful
    // form submission may still be waiting for the relay to come online.
    async function poll() {
      const previous = authorization.value
      if (previous.phase !== 'waiting') return
      if (!pending.value) {
        const result = await status().catch(() =>
          Date.now() >= previous.expiresAt ? { phase: 'failed' } : null,
        )
        if (result && !pending.value && authorization.value === previous)
          authorization.value = result
      }
      setTimeout(poll, 1200)
    }
    setTimeout(poll, 1200)
  }
  const required = Boolean(authorization.value?.wechat)
  const bind = ref(
    Boolean(state.bot) &&
      (required || (!agent && phase === 'disconnected') || state.collaboration === 'bound'),
  )

  async function submit(action, fields) {
    const authorize = agent && action !== 'forgot'
    pending.value = true
    try {
      const result = await api('wands/' + action, {
        revision: state.settingsRevision,
        ...(authorize && { authorization: agentId }),
        ...fields,
      }).catch(() => {
        throw Error(copy().failed)
      })
      if (!result.ok) {
        const t = copy()
        const failure = { 401: t.invalid, 403: t.denied, 503: t.failed }[result.status]
        throw Error(failure || result.error || t.failed)
      }
      if (authorize) {
        authorization.value = { ...authorization.value, submitted: true }
        authorization.value = await status().catch(() => authorization.value)
      }
    } finally {
      pending.value = false
    }
  }
  async function signIn(email, password) {
    // WandsLogin clears a successful submission. Also clear a rejected secret
    // in both the DOM and Vue's input model, retaining the email for correction.
    try {
      await submit('login', { email, password, bindWeChat: required || bind.value })
    } catch (e) {
      const field = document.querySelector('input[autocomplete="current-password"]')
      if (field) {
        field.value = ''
        field.dispatchEvent(new Event('input', { bubbles: true }))
      }
      throw e
    }
  }

  async function decide(cancel) {
    error.value = ''
    pending.value = true
    try {
      if (cancel) authorization.value = await status(true)
      else await submit('bind')
    } catch (e) {
      error.value = cancel ? copy().failed : e.message
    } finally {
      pending.value = false
    }
  }

  createApp({
    setup() {
      return () => {
        const t = copy()
        const grant = authorization.value
        if (grant && (grant.phase !== 'waiting' || grant.submitted)) {
          return h('div', { id: 'authorizationResult', 'data-phase': grant.phase }, [
            agentCard(locale, t, ...t.result[grant.phase]),
          ])
        }
        const cancel =
          agent &&
          h(
            'button',
            {
              type: 'button',
              id: 'cancelAuthorization',
              class: 'back',
              disabled: pending.value,
              onClick: () => decide(true),
            },
            t.cancel,
          )
        const failure =
          error.value &&
          h(
            'p',
            { class: 'wands-auth__notice wands-auth__notice--error', role: 'alert' },
            error.value,
          )
        if (grant?.action === 'bind') {
          return agentCard(locale, t, t.bindTitle, t.bindIntro, [
            cancel,
            h('div', { class: 'wands-auth__notice' }, [
              h('strong', grant.name || state.wands.name),
              h('div', 'ClawBot · ' + state.bot),
            ]),
            failure,
            h(
              'button',
              {
                class: 'wands-auth__submit',
                id: 'authorizeWeChat',
                disabled: pending.value,
                onClick: () => decide(false),
              },
              t.confirm,
            ),
          ])
        }
        const subtitle = phase === 'expired' ? t.expired : t.subtitle
        const common = {
          locale: locale.value,
          'onUpdate:locale': (value) => {
            locale.value = value
            document.documentElement.lang = value
          },
        }
        // The SDK owns the login and recovery forms. Mount the two Bridge
        // controls into their layout without modifying the package or its assets.
        return [
          forgot.value
            ? h(WandsForgotPassword, {
                ...common,
                requestPasswordReset: (email) => submit('forgot', { email }),
                onBackToLogin: () => {
                  forgot.value = false
                },
              })
            : h(WandsLogin, {
                ...common,
                title: t.title,
                subtitle: agent ? subtitle + ' ' + t.permission : subtitle,
                ...(agent && { messages: { 'login.submit': t.grant } }),
                signIn,
                onSuccess: () => {
                  if (!agent) location.replace(settings)
                },
                onForgotPassword: () => {
                  forgot.value = true
                },
              }),
          h(
            Teleport,
            {
              key: forgot.value ? 'back-forgot' : 'back-login',
              to: '.wands-auth__panel',
              defer: true,
            },
            cancel ||
              h('a', { class: 'back', href: phase === 'expired' ? settings : '/' }, ['‹ ', t.back]),
          ),
          failure
            ? h(
                Teleport,
                {
                  to: '.wands-auth__inner',
                  defer: true,
                  key: forgot.value ? 'forgot-error' : 'login-error',
                },
                failure,
              )
            : null,
          !forgot.value && state.bot
            ? h(
                Teleport,
                { to: '.wands-auth__form', defer: true },
                h('label', { class: 'binding' }, [
                  h('input', {
                    id: 'wandsBindWeChat',
                    type: 'checkbox',
                    checked: bind.value,
                    disabled: required || pending.value,
                    onChange: (e) => {
                      bind.value = e.target.checked
                    },
                  }),
                  h('span', (required ? t.required : t.bind) + ' · ' + state.bot),
                ]),
              )
            : null,
        ]
      }
    },
  }).mount('#auth')
}
start().catch(() => {
  const text = document.getElementById('loadingText')
  if (text) text.textContent = '无法连接本机 Bridge，请刷新后重试。'
})
