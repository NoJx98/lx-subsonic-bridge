const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 }
const MAX_ENTRIES = 400

function localFormatter(timeZone) {
  try {
    const fmt = new Intl.DateTimeFormat('sv-SE', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
    return (date) => fmt.format(date)
  } catch {
    return (date) => date.toLocaleString('sv-SE', { hour12: false })
  }
}

export function createLogger(level = 'info', timeZone = 'Asia/Shanghai') {
  const threshold = LEVELS[level] ?? LEVELS.info
  const entries = []
  const formatLocal = localFormatter(timeZone)

  const write = (name, args) => {
    if (LEVELS[name] < threshold) return
    const message = args
      .map((v) => {
        if (typeof v === 'string') return v
        if (v instanceof Error) return v.stack || v.message
        try {
          return JSON.stringify(v)
        } catch {
          return String(v)
        }
      })
      .join(' ')
      .slice(0, 4000)
    const now = new Date()
    const stamp = formatLocal(now)
    entries.push({ time: now.toISOString(), local: stamp, level: name, message })
    if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES)
    const out = name === 'error' || name === 'warn' ? console.error : console.log
    out(`[${stamp}] [${name}] ${message}`)
  }

  return {
    debug: (...args) => write('debug', args),
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
    getEntries(limit = 200) {
      const n = Math.max(1, Math.min(Number(limit) || 200, MAX_ENTRIES))
      return entries.slice(-n)
    },
    localTime(date = new Date()) {
      return formatLocal(date)
    },
    clearEntries() {
      entries.length = 0
    },
  }
}
