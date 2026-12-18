import { createDecipheriv, createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { writeFile, rename, rm } from 'node:fs/promises'
import { getBytes, trustedURL } from './weixin.mjs'
import { isSilk, decode } from 'silk-wasm'

const cap = 100 * 1024 * 1024
export function decrypt(bytes, source, type) {
  const hex = source.key
  if (!hex && !source.media.aes_key && type === 'image') return bytes
  let key = hex ? Buffer.from(hex, 'hex') : Buffer.from(source.media.aes_key || '', 'base64')
  if (key.length === 32 && /^[0-9a-f]{32}$/i.test(key.toString()))
    key = Buffer.from(key.toString(), 'hex')
  if (key.length !== 16) throw Error('key')
  const cipher = createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(bytes), cipher.final()])
}
function format(buf) {
  const h = buf.subarray(0, 16).toString('hex')
  if (h.startsWith('ffd8ff')) return ['image/jpeg', 'jpg']
  if (h.startsWith('89504e470d0a1a0a')) return ['image/png', 'png']
  if (h.startsWith('47494638')) return ['image/gif', 'gif']
  if (h.slice(16, 24) === '57454250') return ['image/webp', 'webp']
  if (h.slice(16, 24) === '57415645') return ['audio/wav', 'wav']
  if (h.startsWith('4f676753')) return ['audio/ogg', 'ogg']
  if (h.startsWith('494433') || /^ff(f|e)/.test(h)) return ['audio/mpeg', 'mp3']
  if (h.slice(8, 16) === '66747970') return ['video/mp4', 'mp4']
  if (isSilk(buf)) return ['application/octet-stream', 'silk']
  return ['application/octet-stream', 'bin']
}
async function wav(bytes) {
  const { data } = await decode(bytes, 24000)
  if (!data.byteLength) throw Error('empty')
  const header = Buffer.alloc(44)
  header.write('RIFF')
  header.writeUInt32LE(36 + data.byteLength, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(24000, 24)
  header.writeUInt32LE(48000, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.byteLength, 40)
  return Buffer.concat([header, Buffer.from(data)])
}
async function store(path, data) {
  const tmp = path + '.' + randomUUID()
  try {
    await writeFile(tmp, data, { mode: 0o600, flag: 'wx' })
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true })
  }
}
export async function download(db, { id, n, part }, signal, fetcher = getBytes) {
  const { source, type } = part
  const m = source.media
  const url = trustedURL(
    m.full_url ||
      'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=' +
        encodeURIComponent(m.encrypt_query_param),
  )
  const raw = await fetcher(url, { signal, timeout: 90000, limit: cap + 16, cdn: true })
  const bytes = decrypt(raw, source, type)
  if (!bytes.length || bytes.length > cap) throw Error('size')
  if (
    /^[a-f0-9]{32}$/i.test(source.md5) &&
    createHash('md5').update(bytes).digest('hex') !== source.md5.toLowerCase()
  )
    throw Error('checksum')
  const [mime, ext] = format(bytes)
  const base = join(db.dir, id + '-' + n)
  await store(base + '.raw', bytes)
  const result = {
    source: undefined,
    mime,
    size: bytes.length,
    status: 'ready',
    name: part.name || type + '-' + id + '-' + n + '.' + ext,
  }
  if (type === 'voice' && ext === 'silk' && bytes.length <= 5 * 1024 * 1024) {
    try {
      await store(base + '.wav', await wav(bytes))
      result.wav = true
    } catch {
      /* keep original */
    }
  }
  return result
}
export function worker(db, signal, changed) {
  let busy = false
  return async function run() {
    if (busy || signal.aborted) return
    busy = true
    try {
      while (!signal.aborted) {
        const job = db.pending()
        if (!job) return
        let patch
        try {
          patch = await download(db, job, signal)
        } catch {
          patch = { status: 'failed' }
        }
        if (signal.aborted) return
        db.patch(job.id, job.n, patch)
        changed()
      }
    } finally {
      busy = false
    }
  }
}
