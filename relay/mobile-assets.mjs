import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'

// One manifest for serving and staging. A deployed relay is self-contained.
// During development resolve just the installed SDK's browser entry points.
const root = new URL('./mobile/', import.meta.url)
const packaged = existsSync(new URL('sdk/', root))
const files = [
  ['index.html', 'text/html'],
  ['app.js', 'text/javascript'],
  ['style.css', 'text/css'],
  ['mark.svg', 'image/svg+xml'],
  ['sdk/vue.js', 'text/javascript'],
  ['sdk/client.js', 'text/javascript'],
  ['sdk/ui/index.js', 'text/javascript'],
  ['sdk/ui/messages.js', 'text/javascript'],
  ['sdk/ui/style.css', 'text/css'],
  ['sdk/ui/assets/illustration.svg', 'image/svg+xml'],
  ['sdk/ui/assets/wands-logo.png', 'image/png'],
]

function source(file) {
  if (!packaged && file === 'mark.svg') return new URL('../web/mark.svg', import.meta.url)
  if (packaged || !file.startsWith('sdk/')) return new URL(file, root)
  const local =
    file === 'sdk/vue.js'
      ? 'vue/dist/vue.runtime.esm-browser.prod.js'
      : '@wands/auth/dist/' + file.slice('sdk/'.length)
  return new URL('../node_modules/' + local, import.meta.url)
}

export function mobileFiles() {
  return files.map(([file]) => [file, source(file)])
}

const routes = new Map(
  files.map(([file, type]) => [
    file === 'index.html' ? '/mobile/' : '/mobile/' + file,
    { url: source(file), type },
  ]),
)

export function serveMobile(req, res, path) {
  const asset = routes.get(path)
  if (req.method !== 'GET' || !asset) return false
  const bytes = readFileSync(asset.url)
  const nonce = asset.type === 'text/html' ? randomBytes(18).toString('base64') : null
  const scripts = nonce ? "'self' 'nonce-" + nonce + "'" : "'self'"
  res.setHeader('Content-Type', asset.type + (asset.type === 'image/png' ? '' : '; charset=utf-8'))
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; script-src " +
      scripts +
      "; connect-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
      "object-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
  )
  // Older WeChat webviews support modules but may ignore import maps.
  // Keep the vendored SDK unchanged on disk and use the same Vue URL as app.js.
  if (nonce) res.end(bytes.toString('utf8').replaceAll('__IMPORT_NONCE__', nonce))
  else if (path === '/mobile/sdk/ui/index.js')
    res.end(bytes.toString('utf8').replace("from 'vue';", "from '../vue.js';"))
  else res.end(bytes)
  return true
}
