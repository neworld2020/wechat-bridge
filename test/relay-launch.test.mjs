import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

test('a relay launched via the release symlink accepts authenticated requests', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-launch-'))
  const link = join(dir, 'current')
  symlinkSync(fileURLToPath(new URL('../relay/', import.meta.url)), link)
  const path = join(dir, 'config.json')
  writeFileSync(
    path,
    JSON.stringify({ port: 0, members: [{ id: 'simulated', name: 'Test', token: 'fixture' }] }),
    { mode: 0o600 },
  )
  const proc = spawn(process.execPath, [join(link, 'server.mjs'), path], { timeout: 8000 })
  const ended = once(proc, 'exit')
  t.after(async () => {
    proc.kill()
    await ended
    rmSync(dir, { recursive: true, force: true })
  })
  const log = await Promise.race([
    once(proc.stdout, 'data').then(([s]) => String(s)),
    ended.then(() => ''),
  ])
  const match = /YunGuo Relay 127\.0\.0\.1 (\d+)/.exec(log)
  assert.ok(match)
  const res = await fetch('http://127.0.0.1:' + match[1] + '/v1/me', {
    headers: { Authorization: 'Bearer fixture' },
  })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).id, 'simulated')
})
