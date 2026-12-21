export async function api(name, body, onRestart) {
  const res = await fetch(
    '/api/' + name,
    body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'X-YunGuo': '1', 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
  )
  if (res.status === 403 && name === 'state') {
    // When the local process restarts the HTTP-only session cookie changes.
    await fetch('/', { cache: 'no-store' })
    const again = await fetch('/api/state')
    if (again.ok) {
      onRestart?.()
      return again.json()
    }
  }
  if (!res.ok) throw Error('请求失败，请刷新后再试。')
  return res.json()
}
