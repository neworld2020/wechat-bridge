// Optional browser smoke test, separate from npm test. Run with Playwright and
// WebKit installed: node test/mobile-browser.mjs. All traffic stays on loopback.
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { createRelay } from '../relay/server.mjs'
import { phoneLogin, revokeDevice } from '../lib/phone-login.mjs'
import { once } from 'node:events'
const { webkit } = createRequire(import.meta.url)('playwright')
const alice = {
  name: '测试成员',
  id: 'e9f5f7db-c2fd-4fc0-82a0-134f0df8f576',
  role: 'student',
  status: 'active',
}
const server = createRelay({
  wandsVerifyUrl: 'http://127.0.0.1/auth/verify',
  wandsDirectoryUrl: 'http://127.0.0.1/users',
  fetchImpl: async (url, opts) => {
    assert.equal(url.origin, 'http://127.0.0.1')
    if (url.pathname === '/users') return Response.json([alice])
    assert.equal(url.pathname, '/auth/verify')
    return opts.headers.Authorization === 'Bearer fixture-access'
      ? Response.json(alice)
      : Response.json({}, { status: 401 })
  },
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const loop = 'http://127.0.0.1:' + server.address().port
const route = async (url, init) => {
  const u = new URL(url)
  assert.equal(u.origin, 'https://app.wands.hk')
  assert.ok(u.pathname.startsWith('/api/bridge/'))
  return fetch(loop + u.pathname.slice('/api/bridge'.length), { ...init, redirect: 'error' })
}
const browser = await webkit.launch({ headless: true, proxy: { server: 'http://127.0.0.1:9' } })
try {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 774 },
    isMobile: true,
    serviceWorkers: 'block',
  })
  const page = await ctx.newPage(),
    errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(7000)
  await ctx.route('**/*', async (r) => {
    const req = r.request(),
      u = new URL(req.url())
    if (u.origin !== 'https://app.wands.hk') {
      errors.push('external request blocked')
      return r.abort()
    }
    if (u.pathname === '/api/auth/login')
      return r.fulfill({
        json: { access_token: 'fixture-access', refresh_token: 'fixture-refresh' },
      })
    const { authorization, origin } = req.headers()
    const res = await route(req.url(), {
      method: req.method(),
      headers: {
        ...(authorization && { authorization }),
        ...(origin && { origin }),
        'Content-Type': 'application/json',
      },
      body: req.postData(),
    })
    const headers = Object.fromEntries(res.headers)
    for (const h of ['content-length', 'transfer-encoding', 'connection', 'keep-alive'])
      delete headers[h]
    await r.fulfill({ status: res.status, headers, body: Buffer.from(await res.arrayBuffer()) })
  })
  for (const action of ['login', 'approve', 'cancel']) {
    const grant = await phoneLogin(
      {
        action: action === 'cancel' ? 'login' : action,
        member: action === 'approve' ? alice.id : undefined,
      },
      AbortSignal.timeout(20000),
      { fetchImpl: route, interval: 100 },
    )
    const wait = grant.wait().catch((e) => ({ error: e.message }))
    await page.goto(grant.link)
    await page.locator('.cancel').waitFor()
    assert.equal(new URL(page.url()).hash, '')
    if (action === 'cancel') {
      await page.getByText('取消授权').click()
      await page.getByText('已取消授权').waitFor()
      assert.equal((await wait).phase, 'cancelled')
    } else {
      await page.locator('[autocomplete=email]').fill('member@fixture.invalid')
      await page.locator('[autocomplete=current-password]').fill('fixture-password')
      await page.getByRole('button', { name: '下一步' }).click()
      await page.getByText(grant.code).waitFor()
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
      )
      await page.getByText('核对一致，确认授权').click()
      const receipt = await wait
      assert.equal(receipt.phase, 'approved')
      assert.equal(receipt.config?.member ?? receipt.member, alice.id)
      if (action === 'login') assert.ok(receipt.config.token.startsWith('wb1_'))
      if (action === 'approve') assert.equal(receipt.config, undefined)
      await page.getByText('Mac 已接收授权').waitFor()
      assert.equal(await page.getByText('授权成功').count(), 0)
      await grant.finish(true)
      await page.getByText('授权成功').waitFor()
      if (receipt.config) await revokeDevice(receipt.config, route)
    }
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0)
    assert.deepEqual(errors, [])
    console.log('WebKit + loopback Relay + phoneLogin: ' + action + ' passed')
  }
} finally {
  await browser.close()
  server.closeAllConnections()
  server.close()
}
