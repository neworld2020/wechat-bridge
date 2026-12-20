import { createServer } from 'node:http'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { resolve, dirname } from 'node:path'
import { serveMobile } from './mobile-assets.mjs'
import { deviceGrants } from './device.mjs'
import { identities } from './auth.mjs'
import { audience, check, Problem } from './flow.mjs'
import { RelayStore } from './store.mjs'

const bodyLimit = 65536
function validate(value, depth = 0) {
  check(depth <= 16, 'excessive_nesting')
  if (typeof value === 'number') check(Number.isFinite(value), 'invalid_number')
  if (typeof value !== 'object' || value === null) return
  for (const key of Object.keys(value)) {
    check(!['__proto__', 'prototype', 'constructor'].includes(key), 'invalid_field')
    validate(value[key], depth + 1)
  }
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    check(size <= bodyLimit, 'body_too_large', 413)
    chunks.push(chunk)
  }
  let value
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Problem(400, 'invalid_json')
  }
  validate(value)
  return value
}

function dispatch(store, member, method, url, key, body) {
  const now = store.now()
  store.sweep(now)
  const path = url.pathname
  const actor = member.id
  if (method === 'GET') {
    if (path === '/v1/me') return { id: member.id, name: member.name, groups: member.groups }
    if (path === '/v1/members')
      return {
        members: [...store.members.values()].map(({ id, name, aliases }) => ({
          id,
          name,
          aliases,
        })),
      }
    if (path === '/v1/capabilities') return store.discover(member)
    if (path === '/v1/audience') {
      const scopes = url.searchParams.getAll('scope')
      check(scopes.length === 1, 'invalid_scope')
      return audience(member, scopes[0], store.members)
    }
    if (path === '/v1/requests') return store.list(actor)
    if (path === '/v1/device/events') {
      const cursor = url.searchParams.get('after') ?? '0'
      check(/^\d+$/.test(cursor), 'invalid_cursor')
      return store.events(actor, Number(cursor))
    }
    const one = /^\/v1\/requests\/([^/]+)$/.exec(path)
    if (one) return store.read(actor, one[1])
  }
  if (method === 'PUT' && path === '/v1/capabilities') return store.publish(member, body)
  if (method === 'POST') {
    const to = /^\/v1\/inboxes\/([^/]+)\/requests$/.exec(path)
    if (to) {
      let id
      try {
        id = decodeURIComponent(to[1])
      } catch {
        throw new Problem(400, 'invalid_recipient')
      }
      return store.mutate(actor, key, { to: id }, body, now)
    }
    const update = /^\/v1\/requests\/([^/]+)\/updates$/.exec(path)
    if (update) return store.mutate(actor, key, { id: update[1] }, body, now)
  }
  throw new Problem(404, 'not_found')
}

export function createRelay(options) {
  const identity = identities(options)
  const { directory, authenticate } = identity
  const store = new RelayStore(
    options.dbPath ?? ':memory:',
    directory,
    options.now ?? Date.now,
    options.retentionDays,
  )
  const devices = identity.directoryMember && deviceGrants(store, identity)
  const server = createServer(
    { requestTimeout: 15000, headersTimeout: 10000 },
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      try {
        const url = new URL(req.url, 'http://localhost')
        if (devices && serveMobile(req, res, url.pathname)) return
        if (devices && req.method === 'POST' && url.pathname.startsWith('/v1/device/')) {
          check(
            !req.headers.origin || req.headers.origin === 'https://app.wands.hk',
            'invalid_origin',
            403,
          )
          check(
            /^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''),
            'invalid_type',
            415,
          )
          const body = await readBody(req)
          const data = await devices.call(
            url.pathname.slice('/v1/device/'.length),
            body,
            req.headers.authorization,
          )
          res.end(JSON.stringify(data))
          return
        }
        check(req.headers.authorization, 'unauthorized', 401)
        const mutating = ['POST', 'PUT'].includes(req.method)
        const body = mutating ? await readBody(req) : undefined
        // Authorize after reading the body so a slow transfer cannot hold
        // an old membership snapshot across a revocation.
        const member = await (devices?.actor ?? authenticate)(req.headers.authorization, mutating)
        const data = dispatch(store, member, req.method, url, req.headers['idempotency-key'], body)
        res.statusCode =
          req.method === 'POST' && url.pathname.startsWith('/v1/inboxes/') ? 201 : 200
        res.end(JSON.stringify(data))
      } catch (error) {
        const known = error instanceof Problem
        res.statusCode = known ? error.status : 500
        res.end(JSON.stringify({ error: known ? error.message : 'relay_unavailable' }))
      }
    },
  )
  server.once('close', () => store.db.close())
  return server
}

function run(path) {
  if (!path) throw new Problem(400, 'usage: node relay/server.mjs <config.json>')
  process.umask(0o077)
  const config = JSON.parse(readFileSync(path, 'utf8'))
  const { port = 17327, host = '127.0.0.1' } = config
  check(
    Number.isInteger(port) && port >= 0 && port <= 65535 && typeof host === 'string' && host.trim(),
    'invalid_listen_address',
  )
  const dbPath = resolve(dirname(path), config.dbPath ?? 'relay.sqlite')
  const server = createRelay({ ...config, dbPath, now: Date.now, fetchImpl: fetch })
  server.once('error', (error) => {
    console.error('Relay 启动失败', error.code)
    process.exitCode = 1
  })
  server.listen(port, host, () => console.log('WANDS Relay', host, server.address().port))
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close())
}
// systemd starts the entry point via a symlink to the current release.
if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  try {
    run(process.argv[2])
  } catch (error) {
    console.error(error instanceof Problem ? error.message : 'Relay 配置或数据库不可用')
    process.exitCode = 1
  }
}
