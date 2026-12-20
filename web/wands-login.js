import { createApp, h, ref, Teleport } from 'vue'
import { WandsLogin, WandsForgotPassword } from '@wands/auth/ui'
import { api } from './api.js'

const settings = '/?settings=wands'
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
  },
}
async function start() {
  const state = await api('state')
  const phase = state.wands?.phase
  if (!['disconnected', 'expired'].includes(phase) || state.login.phase !== 'idle') {
    location.replace(state.login.phase === 'idle' ? settings : '/')
    return
  }
  const locale = ref('zh-CN')
  const forgot = ref(false)
  const pending = ref(false)
  const bind = ref(
    Boolean(state.bot) && (phase === 'disconnected' || state.collaboration === 'bound'),
  )
  const copy = () => labels[locale.value]

  async function submit(action, fields) {
    pending.value = true
    try {
      const result = await api('wands/' + action, {
        revision: state.settingsRevision,
        ...fields,
      }).catch(() => {
        throw Error(copy().failed)
      })
      if (!result.ok) {
        const t = copy()
        const failure = { 401: t.invalid, 403: t.denied, 503: t.failed }[result.status]
        throw Error(failure || result.error || t.failed)
      }
    } finally {
      pending.value = false
    }
  }
  async function signIn(email, password) {
    // WandsLogin clears a successful submission. Also clear a rejected secret
    // in both the DOM and Vue's input model, retaining the email for correction.
    try {
      await submit('login', { email, password, bindWeChat: bind.value })
    } catch (e) {
      const field = document.querySelector('input[autocomplete="current-password"]')
      if (field) {
        field.value = ''
        field.dispatchEvent(new Event('input', { bubbles: true }))
      }
      throw e
    }
  }

  createApp({
    setup() {
      return () => {
        const t = copy()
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
                subtitle: phase === 'expired' ? t.expired : t.subtitle,
                signIn,
                onSuccess: () => location.replace(settings),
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
            h('a', { class: 'back', href: phase === 'expired' ? settings : '/' }, ['‹ ', t.back]),
          ),
          !forgot.value && state.bot
            ? h(
                Teleport,
                { to: '.wands-auth__form', defer: true },
                h('label', { class: 'binding' }, [
                  h('input', {
                    id: 'wandsBindWeChat',
                    type: 'checkbox',
                    checked: bind.value,
                    disabled: pending.value,
                    onChange: (e) => {
                      bind.value = e.target.checked
                    },
                  }),
                  h('span', t.bind + ' · ' + state.bot),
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
