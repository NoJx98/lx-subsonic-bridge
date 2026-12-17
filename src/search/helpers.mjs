const ENTITY_MAP = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '©',
  reg: '®',
  trade: '™',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
}

export function decodeName(str = '') {
  if (!str) return ''
  return String(str)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITY_MAP[name.toLowerCase()] ?? m)
}

export function formatPlayTime(time) {
  const t = Number(time) || 0
  const m = Math.trunc(t / 60)
  const s = Math.trunc(t % 60)
  if (m === 0 && s === 0) return '--/--'
  const fix = (n) => (n < 10 ? `0${n}` : String(n))
  return `${fix(m)}:${fix(s)}`
}

export function sizeFormate(size) {
  if (!size) return '0 B'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  const n = Math.floor(Math.log(size) / Math.log(1024))
  return `${(size / 1024 ** n).toFixed(2)} ${units[n]}`
}

export function formatSingerName(singers, nameKey = 'name', join = '、') {
  if (Array.isArray(singers)) {
    const names = []
    for (const item of singers) {
      const name = item?.[nameKey]
      if (name) names.push(name)
    }
    return decodeName(names.join(join))
  }
  return decodeName(String(singers ?? ''))
}

export function formatSinger(raw) {
  return String(raw ?? '').replace(/&/g, '、')
}

export const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/69.0.3497.100 Safari/537.36'

export async function httpFetchJson(url, options = {}) {
  const { method = 'GET', headers = {}, body, form, timeout = 8000 } = options
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const reqHeaders = { 'User-Agent': DEFAULT_UA, ...headers }
    let payload
    if (form) {
      payload = new URLSearchParams(form).toString()
      if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        reqHeaders['Content-Type'] = 'application/x-www-form-urlencoded'
      }
    } else if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body)
      if (typeof body !== 'string' && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        reqHeaders['Content-Type'] = 'application/json'
      }
    }
    const resp = await fetch(url, {
      method,
      headers: reqHeaders,
      body: payload,
      redirect: 'follow',
      signal: controller.signal,
    })
    const text = await resp.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {}
    return { status: resp.status, ok: resp.ok, text, json, headers: resp.headers }
  } finally {
    clearTimeout(timer)
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
