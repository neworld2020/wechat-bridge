import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { mobileFiles } from '../relay/mobile-assets.mjs'

if (process.argv.length !== 3 || !process.argv[2].trim()) {
  console.error('用法：node bin/stage-relay.mjs <新建或空的发布目录>')
  process.exit(1)
}

const dest = resolve(process.argv[2])
// Only distributable files go into a release. The dynamic service user
// needs read access even when the staging shell has a private umask.
process.umask(0o022)
mkdirSync(dest, { recursive: true })
if (!lstatSync(dest).isDirectory() || readdirSync(dest).length) {
  console.error('发布目标必须是空目录，不能是符号链接。')
  process.exit(1)
}

const relay = new URL('../relay/', import.meta.url)
const files = readdirSync(relay, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs'))
  .map(({ name }) => [name, new URL(name, relay)])
for (const [file, source] of mobileFiles()) files.push(['mobile/' + file, source])

const output = join(dest, 'relay')
mkdirSync(output)
for (const [file, source] of files) {
  const path = join(output, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, readFileSync(source), { flag: 'wx', mode: 0o644 })
}
console.log('Relay 发布目录已就绪', output)
