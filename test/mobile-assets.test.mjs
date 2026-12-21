import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { serveMobile } from '../relay/mobile-assets.mjs'

function get(serve, path) {
  const headers = new Headers()
  let body
  const res = {
    setHeader: (name, value) => headers.set(name, value),
    end: (value) => {
      body = Buffer.from(value)
    },
  }
  assert.equal(serve({ method: 'GET' }, res, path), true)
  assert.ok(body.length > 0)
  assert.equal(headers.get('cache-control'), 'no-store')
  assert.equal(headers.get('referrer-policy'), 'no-referrer')
  assert.equal(headers.get('x-content-type-options'), 'nosniff')
  assert.equal(headers.get('cross-origin-resource-policy'), 'same-origin')
  assert.equal(headers.get('set-cookie'), null)
  return { headers, body }
}

test('only exact mobile resource paths on GET are public', () => {
  for (const path of [
    '/mobile',
    '/mobile/index.html',
    '/mobile/../server.mjs',
    '/mobile/%2e%2e/server.mjs',
    '/mobile/sdk/../app.js',
    '/mobile/sdk/ui/index.js.map',
    '/mobile/sdk/ui/assets/',
    '/mobile/sdk/package.json',
    '/mobile/config.json',
    '/v1/me',
    '/app.js',
  ])
    assert.equal(serveMobile({ method: 'GET' }, {}, path), false, path)
  for (const method of ['HEAD', 'POST', 'PUT', 'OPTIONS']) {
    assert.equal(serveMobile({ method }, {}, '/mobile/'), false)
    assert.equal(serveMobile({ method }, {}, '/mobile/sdk/client.js'), false)
  }
})

test('mobile pages use fresh CSP nonces and require no cookies or CDN', () => {
  const { headers, body } = get(serveMobile, '/mobile/')
  assert.match(headers.get('content-type'), /^text\/html/)
  const csp = headers.get('content-security-policy')
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|https?:|\*/)
  assert.match(csp, /frame-ancestors 'none'/)
  assert.match(csp, /form-action 'none'/)
  assert.match(csp, /base-uri 'none'/)
  assert.match(csp, /connect-src 'self'/)
  const nonce = csp.match(/'nonce-([^']+)'/)[1]
  const html = body.toString()
  assert.doesNotMatch(html, /__IMPORT_NONCE__|(?:src|href)=["']https?:/)
  const scripts = [...html.matchAll(/<script\b([^>]*)>/g)]
  assert.ok(scripts.length)
  for (const [, attrs] of scripts) {
    if (!attrs.includes('src=')) assert.ok(attrs.includes('nonce="' + nonce + '"'))
  }
  const next = get(serveMobile, '/mobile/')
  assert.ok(!next.headers.get('content-security-policy').includes(nonce))
  assert.ok(!next.body.toString().includes(nonce))
})

const stage = fileURLToPath(new URL('../bin/stage-relay.mjs', import.meta.url))
const pack = (dest) => spawnSync(process.execPath, [stage, dest], { encoding: 'utf8' })
function temporary(t) {
  const path = mkdtempSync(join(tmpdir(), 'yunguo-stage-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('a staged relay serves the pinned runtime and all mobile modules without node_modules', async (t) => {
  const base = temporary(t)
  const release = join(base, 'release')
  const result = pack(release)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(readdirSync(release), ['relay'])
  const root = join(release, 'relay')
  const expected = readdirSync(new URL('../relay/', import.meta.url))
    .filter((f) => f.endsWith('.mjs'))
    .concat('mobile')
    .sort()
  assert.deepEqual(readdirSync(root).sort(), expected)
  const browser = await import(pathToFileURL(join(root, 'mobile-assets.mjs')))
  const { body } = get(browser.serveMobile, '/mobile/')
  assert.doesNotMatch(body.toString(), /__IMPORT_NONCE__/)
  const sdk = import.meta.resolve('@wands/auth/ui')
  const files = new Map([
    ['mark.svg', new URL('../web/mark.svg', import.meta.url)],
    ['app.js', new URL('../relay/mobile/app.js', import.meta.url)],
    ['style.css', new URL('../relay/mobile/style.css', import.meta.url)],
    ['sdk/vue.js', new URL(import.meta.resolve('vue/dist/vue.runtime.esm-browser.prod.js'))],
    ['sdk/client.js', new URL('../client.js', sdk)],
    ...[
      'index.js',
      'messages.js',
      'style.css',
      'assets/wands-logo.png',
      'assets/illustration.svg',
    ].map((name) => ['sdk/ui/' + name, new URL(name, sdk)]),
  ])
  const formats = { js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png' }
  for (const [file, url] of files) {
    const original = readFileSync(url)
    assert.ok(original.equals(readFileSync(join(root, 'mobile', file))), file)
    const path = '/mobile/' + file
    const out = get(browser.serveMobile, path)
    assert.equal(out.headers.get('content-type').split(';')[0], formats[file.split('.').at(-1)])
    assert.ok(out.body.equals(get(serveMobile, path).body), file)
    if (file === 'sdk/ui/index.js') {
      assert.match(out.body.toString(), /from '\.\.\/vue.js'/)
      assert.doesNotMatch(out.body.toString(), /from 'vue'/)
    } else assert.ok(out.body.equals(original), file)
  }
  assert.deepEqual(readdirSync(join(root, 'mobile')).sort(), [
    'app.js',
    'index.html',
    'mark.svg',
    'sdk',
    'style.css',
  ])
  assert.notEqual(pack(release).status, 0)
})

test('staging rejects a symlink destination and accepts a pre-created empty directory', (t) => {
  const base = temporary(t)
  const target = join(base, 'empty')
  const link = join(base, 'link')
  mkdirSync(target)
  symlinkSync(target, link)
  assert.notEqual(pack(link).status, 0)
  assert.deepEqual(readdirSync(target), [])
  const ok = pack(target)
  assert.equal(ok.status, 0, ok.stderr)
})

test('the standalone staged YunGuo relay exposes only mobile assets before authentication', async (t) => {
  const release = temporary(t)
  const result = pack(release)
  assert.equal(result.status, 0, result.stderr)
  const { createRelay } = await import(pathToFileURL(join(release, 'relay/server.mjs')))
  let authCalls = 0
  const server = createRelay({
    wandsVerifyUrl: 'https://test.invalid/auth/verify',
    wandsDirectoryUrl: 'https://test.invalid/users',
    fetchImpl: async () => {
      authCalls++
      throw Error('External requests are disabled')
    },
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const local = 'http://127.0.0.1:' + server.address().port
  const page = await fetch(local + '/mobile/?from=wechat')
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
  const html = await page.text()
  assert.ok(html.includes('YunGuo（云果）'))
  assert.ok(html.includes('href="/api/bridge/mobile/mark.svg"'))
  assert.match(html, /\/api\/bridge\/mobile\/app\.js/)
  for (const path of ['/mobile/app.js', '/mobile/sdk/ui/index.js', '/mobile/sdk/vue.js']) {
    const js = await fetch(local + path)
    assert.equal(js.status, 200)
    assert.match(js.headers.get('content-type'), /^text\/javascript/)
    assert.ok((await js.text()).length > 0)
  }
  for (const path of ['/mobile/sdk/package.json', '/mobile/server.mjs', '/v1/me']) {
    const res = await fetch(local + path)
    assert.equal(res.status, 401)
    assert.deepEqual(await res.json(), { error: 'unauthorized' })
  }
  assert.equal(authCalls, 0)
})
