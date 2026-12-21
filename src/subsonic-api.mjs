import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { NotFoundError } from './bridge-service.mjs'

const API_VERSION = '1.16.1'
const SERVER_VERSION = '1.0.0'

const md5 = (s) => createHash('md5').update(s).digest('hex')

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function subsonicOk(res, fields = {}) {
  sendJson(res, 200, {
    'subsonic-response': {
      status: 'ok',
      version: API_VERSION,
      type: 'lxbridge',
      serverVersion: SERVER_VERSION,
      openSubsonic: true,
      ...fields,
    },
  })
}

function subsonicFail(res, code, message, httpStatus = 200) {
  sendJson(res, httpStatus, {
    'subsonic-response': {
      status: 'failed',
      version: API_VERSION,
      type: 'lxbridge',
      serverVersion: SERVER_VERSION,
      openSubsonic: true,
      error: { code, message },
    },
  })
}

function verifyAuth(params, config) {
  const u = params.get('u')
  if (!u) return false
  const t = params.get('t')
  const s = params.get('s')
  const p = params.get('p')
  let password = ''
  if (t && s) {
    // 客户端用令牌登录：直接用账号存储里的哈希重算
    const account = config.account
    const expected = account?.verifier ? account.verifier(s) : md5(`${config.password}${s}`)
    if (String(t).toLowerCase() !== expected) return false
    return u === config.user
  }
  if (!p) return false
  if (p.startsWith('enc:')) {
    try {
      password = Buffer.from(p.slice(4), 'hex').toString('utf8')
    } catch {
      return false
    }
  } else {
    password = p
  }
  if (config.account) return config.account.verify(u, password)
  return u === config.user && password === config.password
}

// 生成一个 1 秒 440Hz 的 WAV，用于自测链路
function makeMockWav(seconds = 1) {
  // 44.1kHz 立体声 16bit ≈ 176KB/s，接近真实整首的大小
  const sampleRate = 44100
  const samples = sampleRate * seconds
  const dataSize = samples * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  for (let i = 0; i < samples; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8000)
    buf.writeInt16LE(v, 44 + i * 2)
  }
  return buf
}

const MOCK_WAV = makeMockWav()
const MOCK_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

function serveBuffer(req, res, buf, contentType) {
  const range = req.headers.range
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (m) {
      const start = m[1] ? Number(m[1]) : 0
      const end = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1
      if (start <= end && start < buf.length) {
        const chunk = buf.subarray(start, end + 1)
        res.writeHead(206, {
          'Content-Type': contentType,
          'Content-Length': chunk.length,
          'Content-Range': `bytes ${start}-${end}/${buf.length}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        })
        res.end(req.method === 'HEAD' ? undefined : chunk)
        return
      }
      res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` })
      res.end()
      return
    }
  }
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': buf.length,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  })
  res.end(req.method === 'HEAD' ? undefined : buf)
}

/**
 * 试听片段判定：按 320kbps 计，完整歌曲至少 = 时长 × 40KB。
 * 例如 4 分钟的歌 ≈ 9.6MB；只有 2～3MB 多半是前奏试听或提示音。
 */
function totalBytesOf(upstream) {
  if (!upstream) return 0
  const range = upstream.headers.get('content-range') || ''
  const m = /\/(\d+)\s*$/.exec(range)
  if (m) return Number(m[1]) || 0
  const len = Number(upstream.headers.get('content-length') || 0)
  return len > 0 ? len : 0
}

/** 请求方标识：优先 X-Forwarded-For（反代时），再用直连 IP；附带 Subsonic 的 c 参数 */
function clientOf(req) {
  let ip = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '')
  const xff = req.headers['x-forwarded-for']
  if (typeof xff === 'string' && xff.split(',')[0].trim()) ip = xff.split(',')[0].trim()
  let name = ''
  try {
    name = new URL(req.url || '/', 'http://x').searchParams.get('c') || ''
  } catch {}
  return name ? `${name} @ ${ip || '?'}` : ip || '?'
}

function parseIntervalSeconds(interval) {
  const m = String(interval || '').match(/^(\d+):(\d{1,2})$/)
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0
}

function looksLikePreview(bytes, durationSec) {
  // 只在“明显短于整首”时判定：低于按 128kbps 估算的 65%
  // 这样 320k 完整曲目、较低码率音频都不会被误判
  if (!bytes || !durationSec || durationSec < 60) return false
  const minAt128k = durationSec * 16 * 1024
  return bytes < minAt128k * 0.65
}

const UPSTREAM_CONNECT_MS = 6000
const UPSTREAM_IDLE_MS = 60000

/**
 * 必选音质都失败（例如某个平台的脚本整体超时）时，
 * 用同一首歌名/歌手换一个能放的平台，避免整首歌直接变成无法播放。
 */

const FALLBACK_PREFER = ['kg', 'mg', 'kw', 'wy', 'tx']

async function fallbackToSameSong(service, source, musicInfo, logger, excludeKeys = new Set()) {
  const title = String(musicInfo?.name || '').trim()
  const artist = String(musicInfo?.singer || '').trim()
  if (!title) return null
  const query = `${title}${artist ? ' ' + artist : ''}`.trim()
  const VERSION_WORDS = ['live', '现场', '演唱会', '伴奏', 'remix', 'dj', '纯音乐', '钢琴', '吉他', '3d', '环绕', '童声', '翻唱', 'demo']
  const norm = (v) =>
    String(v || '')
      .toLowerCase()
      .replace(/[（(\[【][^）)\]】]*[）)\]】]/g, '')
      .replace(/[\s·、,.，&'"]+/g, '')
  const versionOf = (v) => {
    const low = String(v || '').toLowerCase()
    return VERSION_WORDS.some((w) => low.includes(w))
  }
  const wantTitle = norm(title)
  const wantArtist = norm(artist)
  let songs = []
  try {
    ;({ songs } = await service.search.searchAll(query, 60))
  } catch {
    return null
  }
  const byScore = []
  for (const song of songs) {
    if (song.source === source) continue
    const name = norm(song.name)
    if (name !== wantTitle) continue
    // 同主唱优先；没有同主唱时接受完全同名的其它版本（换一家平台放，总比放不了好）
    const have = norm(song.singer)
    const sameArtist =
      wantArtist && (have.includes(wantArtist) || wantArtist.includes(have))
    const prefer = FALLBACK_PREFER.indexOf(song.source)
    const score =
      (sameArtist ? 0 : 100) +
      (versionOf(song.name) ? 20 : 0) +
      (prefer < 0 ? 99 : prefer)
    byScore.push({ song, score })
  }
  byScore.sort((a, b) => a.score - b.score)
  for (const { song } of byScore.slice(0, 6)) {
    const key = `${song.source}|${song.songmid || song.name}`
    if (excludeKeys.has(key)) continue
    excludeKeys.add(key)
    try {
      const id = service.encodeSongId(song.source, song)
      const url = await service.resolveStreamUrl(id, '320k')
      logger.info(
        `换源播放 《${[song.name, song.singer].filter(Boolean).join(' - ')}》 · ${source} → ${song.source} · 同名同主唱`,
      )
      return { url, id, source: song.source }
    } catch {
      // 换下一个
    }
  }
  return null
}

/**
 * 先取直链并确认拿到的是音频（不是 JSON 错误页/试听片段）。
 * 失败时按 同源重取 → 换平台 兜底。返回 { upstream } 或 null。
 */
async function openAudio(service, id, source, musicInfo, desired, req, logger) {
  const hostOf = (url) => {
    try {
      return new URL(url).host
    } catch {
      return '?'
    }
  }
  const fetchUpstream = async (target) => {
    const controller = new AbortController()
    const host = hostOf(target)
    const connectTimer = setTimeout(
      () => controller.abort(new Error(`连接上游超时（${host}）`)),
      UPSTREAM_CONNECT_MS,
    )
    const headers = { 'User-Agent': 'Mozilla/5.0' }
    if (req?.headers?.range) headers.Range = req.headers.range
    try {
      const upstream = await fetch(target, {
        method: req?.method === 'HEAD' ? 'HEAD' : 'GET',
        headers,
        redirect: 'follow',
        signal: controller.signal,
      })
      return upstream
    } finally {
      clearTimeout(connectTimer)
    }
  }
  const durationSec = Number(musicInfo?.duration) || parseIntervalSeconds(musicInfo?.interval)
  const usable = (upstream) => {
    if (!upstream) return false
    if (!(upstream.ok || upstream.status === 206)) return false
    const ct = upstream.headers.get('content-type') || ''
    if (/json|html|text\//i.test(ct)) return false
    const total = totalBytesOf(upstream)
    if (total && looksLikePreview(total, durationSec)) return false
    return true
  }
  const discard = async (upstream) => {
    try {
      await upstream?.body?.cancel()
    } catch {}
  }

  const triedKeys = new Set()
  let lastError = ''
  const attempts = []

  const tryUrl = async (url, label) => {
    if (!url) return null
    try {
      const upstream = await fetchUpstream(url)
      if (usable(upstream)) return upstream
      const total = totalBytesOf(upstream)
      lastError =
        upstream && total && looksLikePreview(total, durationSec)
          ? `只拿到试听片段（${(total / 1024 / 1024).toFixed(1)}MB，整首约 ${durationSec}s）`
          : `上游返回 HTTP ${upstream?.status ?? '?'}`
      attempts.push(`${label} ${lastError}`)
      await discard(upstream)
    } catch (err) {
      lastError = err.message
      attempts.push(`${label} ${err.message}`)
    }
    return null
  }

  const who = [musicInfo?.name, musicInfo?.singer].filter(Boolean).join(' - ')
  // 1) 正常取链
  try {
    const url = await service.resolveStreamUrl(id, desired)
    const got = await tryUrl(url, 'origin')
    if (got) {
      const r = service.runtime.lastResolve
      return {
        upstream: got,
        via: {
          stage: '正常',
          script: r?.script || '',
          scriptVersion: r?.scriptVersion || '',
          host: r?.host || '',
          quality: r?.quality || desired,
          cost: r?.cost || 0,
        },
      }
    }
  } catch (err) {
    lastError = err.message
    attempts.push(`origin ${err.message}`)
  }

  // 2) 同源重取
  try {
    service.invalidateStreamUrl(id)
    const url = await service.resolveStreamUrl(id, desired, { bypassCache: true })
    const got = await tryUrl(url, 'retry')
    if (got) {
      const r = service.runtime.lastResolve
      return {
        upstream: got,
        via: { stage: '同源重取', script: r?.script || '', host: r?.host || '', quality: r?.quality || desired, cost: r?.cost || 0 },
      }
    }
  } catch (err) {
    attempts.push(`retry ${err.message}`)
  }

  // 3) 换平台同一首歌
  const alt = await fallbackToSameSong(service, source, musicInfo, logger, triedKeys)
  if (alt) {
    const got = await tryUrl(alt.url, `fallback:${alt.source}`)
    if (got) {
      const r = service.runtime.lastResolve
      return {
        upstream: got,
        via: { stage: `换源（${source} → ${alt.source}）`, script: r?.script || '', host: r?.host || '', quality: r?.quality || desired, cost: r?.cost || 0 },
      }
    }
  }

  return { upstream: null, lastError, attempts }
}

async function proxyAudio(req, res, service, id, desired, logger) {
  let source = ''
  let musicInfo = null
  try {
    const decoded = service.decodeSongId(id)
    source = decoded.source
    musicInfo = decoded.musicInfo
  } catch (err) {
    return subsonicFail(res, 0, err.message || '歌曲 ID 无效', 404)
  }

  const streamStarted = Date.now()
  const opened = await openAudio(service, id, source, musicInfo, desired, req, logger)
  if (!opened.upstream) {
    const failWho = [musicInfo?.name, musicInfo?.singer].filter(Boolean).join(' - ') || '未知曲目'
    logger.warn(
      `播放失败 《${failWho}》 · ${source} · ${Date.now() - streamStarted}ms · ${opened.lastError || '没有可用链接'}` +
        (opened.attempts?.length ? `（${opened.attempts.join(' → ')}）` : '') +
        ` · 客户端 ${clientOf(req)}`,
    )
    return subsonicFail(res, 0, opened.lastError || '音源取流失败', 502)
  }

  const upstream = opened.upstream
  const whoLabel = [musicInfo?.name, musicInfo?.singer].filter(Boolean).join(' - ') || '未知曲目'
  const v = opened.via || {}
  const rawVer = String(v.scriptVersion || '').trim()
  const ver = rawVer ? (rawVer.toLowerCase().startsWith('v') ? ` ${rawVer}` : ` v${rawVer}`) : ''
  const stage = v.stage && v.stage !== '正常' ? ` · ${v.stage}` : ''
  // 歌词状态：缓存里有就直接标，没有则后台补一次（命中会另打「歌词命中」日志）
  if (!service.lyricCache.has(`lyr|${id}`)) service.getLyrics(id).catch(() => {})
  const lyricState = service.lyricStatus(id)
  logger.info(
    `播放 《${whoLabel}》 · ${source}·${v.quality || desired} · ${v.script || '?'}${ver} → ${v.host || '?'}${stage}` +
      ` · ${Date.now() - streamStarted}ms · 歌词 ${lyricState} · 客户端 ${clientOf(req)}`,
  )
  const outHeaders = {
    'Content-Type': upstream.headers.get('content-type') || 'audio/mpeg',
    'Cache-Control': 'no-store',
    'Accept-Ranges': upstream.headers.get('accept-ranges') || 'bytes',
  }
  const contentLength = upstream.headers.get('content-length')
  const contentRange = upstream.headers.get('content-range')
  if (contentLength) outHeaders['Content-Length'] = contentLength
  if (contentRange) outHeaders['Content-Range'] = contentRange

  res.writeHead(upstream.status, outHeaders)
  if (req.method === 'HEAD' || !upstream.body) {
    try {
      await upstream.body?.cancel()
    } catch {}
    res.end()
    return
  }

  const nodeStream = Readable.fromWeb(upstream.body)
  let idle = null
  const armIdle = () => {
    clearTimeout(idle)
    idle = setTimeout(() => {
      try {
        nodeStream.destroy(new Error('上游长时间没有数据'))
      } catch {}
    }, UPSTREAM_IDLE_MS)
  }
  armIdle()
  nodeStream.on('data', () => armIdle())
  nodeStream.on('end', () => clearTimeout(idle))
  nodeStream.on('error', () => {
    clearTimeout(idle)
    try {
      res.destroy()
    } catch {}
  })
  res.on('close', () => {
    clearTimeout(idle)
    if (!res.writableEnded) {
      try {
        nodeStream.destroy()
      } catch {}
    }
  })
  nodeStream.pipe(res)
}

/** 下载：先确认拿到音频，再带 Content-Disposition 推给浏览器 */
async function downloadAudio(req, res, service, id, desired, logger) {
  let source = ''
  let musicInfo = null
  try {
    const decoded = service.decodeSongId(id)
    source = decoded.source
    musicInfo = decoded.musicInfo
  } catch (err) {
    return subsonicFail(res, 0, err.message || '歌曲 ID 无效', 404)
  }

  const opened = await openAudio(service, id, source, musicInfo, desired, req, logger)
  if (!opened.upstream) {
    logger.warn(
      `下载失败 《${[musicInfo?.name, musicInfo?.singer].filter(Boolean).join(' - ') || '未知曲目'}》 · ${source} · ${opened.lastError || '没有可用链接'} · 客户端 ${clientOf(req)}`,
    )
    return subsonicFail(res, 0, opened.lastError || '音源取流失败', 502)
  }

  const upstream = opened.upstream
  const ctype = upstream.headers.get('content-type') || 'audio/mpeg'
  const ext = /flac/.test(ctype)
    ? 'flac'
    : /mp4|m4a/.test(ctype)
      ? 'm4a'
      : /wav/.test(ctype)
        ? 'wav'
        : /ogg/.test(ctype)
          ? 'ogg'
          : 'mp3'
  const clean = (v) => String(v || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
  const base = [clean(musicInfo?.singer), clean(musicInfo?.name)].filter(Boolean).join(' - ') || 'track'
  const filename = `${base.slice(0, 120)}.${ext}`

  const outHeaders = {
    'Content-Type': ctype,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'Cache-Control': 'no-store',
    'Accept-Ranges': upstream.headers.get('accept-ranges') || 'bytes',
  }
  const contentLength = upstream.headers.get('content-length')
  const contentRange = upstream.headers.get('content-range')
  if (contentLength) outHeaders['Content-Length'] = contentLength
  if (contentRange) outHeaders['Content-Range'] = contentRange

  res.writeHead(upstream.status, outHeaders)
  if (req.method === 'HEAD' || !upstream.body) {
    try {
      await upstream.body?.cancel()
    } catch {}
    res.end()
    return
  }
  const nodeStream = Readable.fromWeb(upstream.body)
  nodeStream.on('error', () => {
    try {
      res.destroy()
    } catch {}
  })
  res.on('close', () => {
    if (!res.writableEnded) {
      try {
        nodeStream.destroy()
      } catch {}
    }
  })
  nodeStream.pipe(res)
}

/**
 * LRC → OpenSubsonic structuredLyrics
 * 解析 [mm:ss.xx] 行，支持一行多时间戳；顺带识别译文（lang 推断不了，交给客户端）
 */
function parseLrc(text) {
  if (!text) return null
  const lines = []
  const timeRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
  for (const raw of String(text).split(/\r?\n/)) {
    const tags = [...raw.matchAll(timeRe)]
    if (!tags.length) {
      const plain = raw.replace(/\[[a-zA-Z]+:[^\]]*\]/g, '').trim()
      if (plain) lines.push({ start: null, value: plain })
      continue
    }
    const value = raw.replace(timeRe, '').replace(/\[[a-zA-Z]+:[^\]]*\]/g, '').trim()
    if (!value) continue
    for (const t of tags) {
      const min = Number(t[1]) || 0
      const sec = Number(t[2]) || 0
      const frac = t[3] ? Number(t[3].padEnd(3, '0')) : 0
      lines.push({ start: Math.round((min * 60 + sec) * 1000 + frac), value })
    }
  }
  if (!lines.length) return null
  const synced = lines.some((l) => l.start !== null)
  lines.sort((a, b) => (a.start ?? 0) - (b.start ?? 0))
  return { synced, line: lines.map((l) => (l.start === null ? { value: l.value } : { start: l.start, value: l.value })) }
}

export function createHandler({ service, config, logger, startedAt = Date.now() }) {
  return async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://localhost')
    const pathname = url.pathname

    try {
      if (pathname === '/health') {
        const caps = service.runtime.capabilities()
        return sendJson(res, 200, {
          ok: true,
          name: 'lx-subsonic-bridge',
          version: SERVER_VERSION,
          uptime_s: Math.round((Date.now() - startedAt) / 1000),
          enabledSources: service.enabledSources,
          capabilities: caps,
          scripts: service.runtime.instances.map((i) => ({
            name: i.label,
            version: i.meta.version,
            inited: i.inited,
            error: i.initError,
            sources: Object.keys(i.sources),
          })),
        })
      }

      if (pathname === '/') {
        return sendJson(res, 200, {
          name: 'lx-subsonic-bridge',
          version: SERVER_VERSION,
          subsonic: `http://<host>:${config.port}/rest`,
          health: '/health',
          debug: config.debugUi ? '/debug' : null,
        })
      }

      if (pathname === '/mock/audio') {
        // ?span=N 返回一秒 N 段，用来模拟正常长度的音频（默认 1 秒）
        const span = Math.max(1, Math.min(Number(url.searchParams.get('span') || 1), 120))
        return serveBuffer(req, res, span === 1 ? MOCK_WAV : makeMockWav(span), 'audio/wav')
      }
      if (pathname === '/mock/cover') {
        return serveBuffer(req, res, MOCK_PNG, 'image/png')
      }
      if (pathname === '/mock/source.js') {
        const js =
          `/**\n * @name Mock URL Source\n * @description 调试台链接添加测试用音源\n * @version 1.0.0\n */\n` +
          `const { EVENT_NAMES, on, send } = globalThis.lx\n` +
          `const base = globalThis.__BRIDGE_BASE__ || 'http://127.0.0.1:${config.port}'\n` +
          `on(EVENT_NAMES.request, ({ action }) => {\n` +
          `  if (action !== 'musicUrl') return Promise.reject(new Error('unsupported'))\n` +
          `  return Promise.resolve(base + '/mock/audio')\n` +
          `})\n` +
          `send(EVENT_NAMES.inited, { status: true, openDevTools: false, sources: {\n` +
          `  kw: { name: 'Mock URL', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k'] }\n` +
          `} })\n`
        const body = Buffer.from(js)
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        })
        res.end(req.method === 'HEAD' ? undefined : body)
        return
      }

      if (!pathname.startsWith('/rest/') && pathname !== '/rest') {
        return sendJson(res, 404, { error: 'not_found' })
      }

      const params = url.searchParams
      const rawMethod = pathname.replace(/^\/rest\/?/, '').split('/')[0]
      const method = rawMethod.replace(/\.view$/i, '')

      if (!verifyAuth(params, config)) {
        return subsonicFail(res, 40, 'Wrong username or password')
      }

      switch (method) {
        case 'ping':
          return subsonicOk(res)

        case 'getLicense':
          return subsonicOk(res, { license: { valid: true } })

        case 'getOpenSubsonicExtensions':
          return subsonicOk(res, { openSubsonicExtensions: [] })

        case 'getUser':
          return subsonicOk(res, {
            user: {
              username: config.user,
              scrobblingEnabled: false,
              adminRole: true,
              settingsRole: true,
              downloadRole: true,
              uploadRole: false,
              playlistRole: false,
              coverArtRole: true,
              commentRole: false,
              podcastRole: false,
              streamRole: true,
              jukeboxRole: false,
              shareRole: false,
              videoConversionRole: false,
            },
          })

        case 'getScanStatus':
          return subsonicOk(res, { scanStatus: { scanning: false, count: 0 } })

        case 'startScan':
          return subsonicOk(res)

        case 'getStarred2':
          return subsonicOk(res, { starred2: { song: [], album: [], artist: [] } })

        case 'getPlaylists':
          return subsonicOk(res, { playlists: { playlist: [] } })

        case 'search3': {
          const query = params.get('query') || ''
          const songCount = Number(params.get('songCount') || 0)
          const songOffset = Number(params.get('songOffset') || 0)
          const albumCount = Number(params.get('albumCount') || 0)
          const albumOffset = Number(params.get('albumOffset') || 0)
          const artistCount = Number(params.get('artistCount') || 0)
          const artistOffset = Number(params.get('artistOffset') || 0)
          const [song, album, artist] = await Promise.all([
            songCount > 0 ? service.searchSongs(query, songCount, songOffset) : [],
            albumCount > 0 ? service.searchAlbums(query, albumCount, albumOffset) : [],
            artistCount > 0 ? service.searchArtists(query, artistCount, artistOffset) : [],
          ])
          return subsonicOk(res, { searchResult3: { song, album, artist } })
        }

        case 'getSong': {
          const id = params.get('id') || ''
          const song = await service.getSong(id)
          return subsonicOk(res, { song })
        }

        case 'getAlbum': {
          const id = params.get('id') || ''
          const album = await service.getAlbum(id)
          return subsonicOk(res, { album })
        }

        case 'getArtist': {
          const id = params.get('id') || ''
          const artist = await service.getArtist(id)
          return subsonicOk(res, { artist })
        }

        case 'stream': {
          const id = params.get('id') || ''
          const desired = service.desiredQuality({
            format: params.get('format') || '',
            maxBitRate: params.get('maxBitRate') || '',
          })
          return await proxyAudio(req, res, service, id, desired, logger)
        }

        case 'download': {
          const id = params.get('id') || ''
          const desired = service.desiredQuality({
            format: params.get('format') || '',
            maxBitRate: params.get('maxBitRate') || '',
          })
          return await downloadAudio(req, res, service, id, desired, logger)
        }

        case 'getCoverArt': {
          const id = params.get('id') || ''
          try {
            const cover = await service.getCoverArt(id)
            res.writeHead(200, {
              'Content-Type': cover.contentType,
              'Content-Length': cover.buffer.length,
              'Cache-Control': 'public, max-age=600',
            })
            res.end(req.method === 'HEAD' ? undefined : cover.buffer)
          } catch (err) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
            res.end(err.message || 'not found')
          }
          return
        }

        case 'getLyricsBySongId': {
          const id = params.get('id') || ''
          let structuredLyrics = []
          try {
            const r = await service.getLyrics(id)
            const parsed = parseLrc(r?.lrc || '')
            if (parsed) {
              structuredLyrics = [{ synced: parsed.synced, lang: 'und', line: parsed.line }]
              logger.debug(`歌词 ${parsed.synced ? '同步' : '纯文本'} ${parsed.line.length} 行 ← ${r.via}`)
            }
          } catch (err) {
            logger.debug(`歌词接口失败: ${err.message}`)
          }
          return subsonicOk(res, { lyricsList: { structuredLyrics } })
        }

        case 'getLyrics': {
          const id = params.get('id') || ''
          let value = ''
          let artist = ''
          let title = ''
          try {
            const r = await service.getLyrics(id)
            value = r?.lrc || ''
            const decoded = service.decodeSongId(id)
            artist = String(decoded.musicInfo?.singer || '')
            title = String(decoded.musicInfo?.name || '')
          } catch {}
          return subsonicOk(res, {
            lyrics: { artist, title, value: value || undefined },
          })
        }

        default:
          return subsonicFail(res, 0, `不支持的 Subsonic 接口: ${method}`, 404)
      }
    } catch (err) {
      if (err instanceof NotFoundError || err?.code === 70) {
        return subsonicFail(res, 70, err.message || 'Not found')
      }
      logger.error(`请求处理失败 ${req.method} ${req.url}:`, err)
      if (!res.headersSent) {
        return subsonicFail(res, 0, err?.message || 'internal error', 500)
      }
      try {
        res.destroy()
      } catch {}
    }
  }
}
