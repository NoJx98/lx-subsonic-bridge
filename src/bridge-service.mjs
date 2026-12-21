import path from 'node:path'
import { SearchProvider, SEARCH_IMPLS, SOURCE_ORDER } from './search/index.mjs'
import { SongStore } from './song-store.mjs'
import { fetchLyrics } from './lyrics.mjs'

const QUALITY_BEST_TO_WORST = ['flac24bit', 'flac', '320k', '128k']

export class NotFoundError extends Error {
  constructor(message = '服务器上没有它') {
    super(message)
    this.code = 70
  }
}

const b64u = (value) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
const unb64u = (str) => JSON.parse(Buffer.from(String(str), 'base64url').toString('utf8'))

const safeName = (s) =>
  String(s || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .trim()
    .slice(0, 120) || 'unknown'

export function parseDuration(info) {
  if (typeof info?._interval === 'number' && info._interval > 0) return Math.round(info._interval)
  const m = String(info?.interval || '').match(/^(\d+):(\d{1,2})$/)
  if (m) return Number(m[1]) * 60 + Number(m[2])
  return 0
}

export function encodeAlbumId(source, albumName, artist) {
  return `alb_${source}_${b64u({ n: albumName, a: artist || '' })}`
}

export function decodeAlbumId(id) {
  const s = String(id || '')
  if (!s.startsWith('alb_')) throw new NotFoundError('专辑 ID 无效')
  const rest = s.slice(4)
  const idx = rest.indexOf('_')
  if (idx <= 0) throw new NotFoundError('专辑 ID 无效')
  const source = rest.slice(0, idx)
  if (!SOURCE_ORDER.includes(source)) throw new NotFoundError('专辑 ID 来源无效')
  try {
    const data = unb64u(rest.slice(idx + 1))
    if (!data || typeof data.n !== 'string') throw new Error('bad')
    return { source, albumName: data.n, artist: data.a || '' }
  } catch {
    throw new NotFoundError('专辑 ID 无效')
  }
}

export function encodeArtistId(source, artist) {
  return `art_${source}_${b64u({ a: artist || '' })}`
}

export function decodeArtistId(id) {
  const s = String(id || '')
  if (!s.startsWith('art_')) throw new NotFoundError('歌手 ID 无效')
  const rest = s.slice(4)
  const idx = rest.indexOf('_')
  if (idx <= 0) throw new NotFoundError('歌手 ID 无效')
  const source = rest.slice(0, idx)
  if (!SOURCE_ORDER.includes(source)) throw new NotFoundError('歌手 ID 来源无效')
  try {
    const data = unb64u(rest.slice(idx + 1))
    if (!data || typeof data.a !== 'string') throw new Error('bad')
    return { source, artist: data.a }
  } catch {
    throw new NotFoundError('歌手 ID 无效')
  }
}

export function encodeCoverId(url) {
  return `lxcover_${b64u({ u: String(url) })}`
}

export function decodeCoverId(id) {
  const s = String(id || '')
  if (!s.startsWith('lxcover_')) return ''
  try {
    const data = unb64u(s.slice(8))
    return typeof data.u === 'string' ? data.u : ''
  } catch {
    return ''
  }
}

const norm = (s) => String(s || '').trim().toLowerCase()

export class BridgeService {
  constructor({ runtime, config, logger }) {
    this.runtime = runtime
    this.config = config
    this.logger = logger
    this.enabledSources = []
    this.albumCache = new Map()
    this.artistCache = new Map()
    this.urlCache = new Map()
    this.urlInflight = new Map()
    this.coverCache = new Map()
    this.lyricCache = new Map()
    this.songStore = new SongStore({
      file: path.join(config.sourceDir, '.lxbridge-ids.json'),
      logger,
    })
    this.search = new SearchProvider({ sources: [], config, logger })
    this.refreshSources()
    if (config.mockSearch) {
      this.logger.warn('当前处于 BRIDGE_MOCK_SEARCH=1 测试模式，搜索结果为模拟数据')
    }
  }

  refreshSources() {
    const caps = this.runtime.capabilities()
    const configured = this.config.enabledSources.length ? this.config.enabledSources : SOURCE_ORDER
    this.enabledSources = SOURCE_ORDER.filter(
      (id) => configured.includes(id) && caps[id] && caps[id].qualitys.length,
    )
    this.search.sources = this.enabledSources.filter((id) => SEARCH_IMPLS[id])
    this.clearCaches()
    this.logger.info(`启用的平台: ${this.enabledSources.join(', ') || '（无）'}`)
    return this.enabledSources
  }

  encodeSongId(source, musicInfo) {
    return this.songStore.put(source, musicInfo)
  }

  decodeSongId(id) {
    const s = String(id || '')
    const idx = s.indexOf('_')
    if (idx <= 0) throw new NotFoundError('歌曲 ID 无效')
    const source = s.slice(0, idx)
    if (!SOURCE_ORDER.includes(source)) throw new NotFoundError('歌曲 ID 来源无效')
    const stored = this.songStore.get(s)
    if (stored) return { source, musicInfo: stored }
    // 兼容旧版本返回的完整 musicInfo base64url ID
    try {
      const musicInfo = unb64u(s.slice(idx + 1))
      if (!musicInfo || typeof musicInfo !== 'object') throw new Error('bad')
      if (!musicInfo.source) musicInfo.source = source
      return { source, musicInfo }
    } catch {
      throw new NotFoundError('歌曲 ID 无效或已过期，请重新搜索')
    }
  }

  /**
   * 歌曲声明给客户端的技术规格。
   * 在线音源同时可能有 MP3 与 FLAC：这里声明歌曲「最好能到什么」，
   * 具体一次请求给什么由 stream 的 format/maxBitRate 决定（见 desiredQuality）。
   */
  qualityMeta(info) {
    const q = this.config.maxQuality
    const hasLossless =
      q === 'flac' ||
      q === 'flac24bit' ||
      (Array.isArray(info?.types) && info.types.some((t) => t?.type === 'flac' || t?.type === 'flac24bit'))
    if (hasLossless) {
      return { suffix: 'flac', contentType: 'audio/flac', bitRate: 1000, format: 'flac' }
    }
    return {
      suffix: 'mp3',
      contentType: 'audio/mpeg',
      bitRate: q === '128k' ? 128 : 320,
      format: 'mp3',
    }
  }

  toSong(info) {
    const source = info.source
    const artist = String(info.singer || '').trim()
    const album = String(info.albumName || '').trim()
    const title = String(info.name || '').trim()
    const qm = this.qualityMeta(info)
    const coverArt = info.img ? encodeCoverId(info.img) : undefined
    const artistId = artist ? encodeArtistId(source, artist) : undefined
    const albumId = album ? encodeAlbumId(source, album, artist) : undefined
    const song = {
      id: this.encodeSongId(source, info),
      parent: albumId,
      isDir: false,
      title,
      album: album || undefined,
      artist: artist || undefined,
      displayArtist: artist || undefined,
      artists: artist ? [{ id: artistId, name: artist }] : undefined,
      albumId,
      artistId,
      track: 0,
      year: 0,
      coverArt,
      size: 0,
      contentType: qm.contentType,
      suffix: qm.suffix,
      duration: parseDuration(info),
      bitRate: qm.bitRate,
      path: `${source}/${safeName(artist)} - ${safeName(title)}.${qm.suffix}`,
      isVideo: false,
      type: 'music',
      isLocal: false,
      mediaType: 'song',
    }
    for (const k of Object.keys(song)) {
      if (song[k] === undefined) delete song[k]
    }
    return song
  }

  groupAlbums(songs) {
    const map = new Map()
    for (const info of songs) {
      const source = info.source
      const album = String(info.albumName || '').trim()
      if (!album) continue
      const artist = String(info.singer || '').trim()
      const key = `${source}|${norm(album)}|${norm(artist)}`
      let entry = map.get(key)
      if (!entry) {
        entry = { source, albumName: album, artist, songs: [] }
        map.set(key, entry)
      }
      entry.songs.push(info)
    }
    const out = []
    for (const entry of map.values()) {
      const songObjs = entry.songs.map((s) => this.toSong(s))
      const id = encodeAlbumId(entry.source, entry.albumName, entry.artist)
      const album = {
        id,
        name: entry.albumName,
        artist: entry.artist || undefined,
        artistId: entry.artist ? encodeArtistId(entry.source, entry.artist) : undefined,
        coverArt: songObjs.find((s) => s.coverArt)?.coverArt,
        songCount: songObjs.length,
        duration: songObjs.reduce((a, s) => a + (s.duration || 0), 0),
        year: 0,
        song: songObjs,
      }
      for (const k of Object.keys(album)) if (album[k] === undefined) delete album[k]
      out.push(album)
      this.cacheSet(this.albumCache, id, album)
    }
    return out
  }

  groupArtists(songs) {
    const map = new Map()
    for (const info of songs) {
      const source = info.source
      const artist = String(info.singer || '').trim()
      if (!artist) continue
      const key = `${source}|${norm(artist)}`
      let entry = map.get(key)
      if (!entry) {
        entry = { source, artist, songs: [] }
        map.set(key, entry)
      }
      entry.songs.push(info)
    }
    const out = []
    for (const entry of map.values()) {
      const songObjs = entry.songs.map((s) => this.toSong(s))
      const id = encodeArtistId(entry.source, entry.artist)
      const albumGroups = this.groupAlbums(entry.songs)
      const albums = albumGroups.map((a) => {
        const copy = { ...a }
        delete copy.song
        return copy
      })
      const artist = {
        id,
        name: entry.artist,
        coverArt: songObjs.find((s) => s.coverArt)?.coverArt,
        albumCount: albums.length,
        album: albums,
      }
      for (const k of Object.keys(artist)) if (artist[k] === undefined) delete artist[k]
      this.cacheSet(this.artistCache, id, artist)
      out.push(artist)
    }
    return out
  }

  stripSongs(items) {
    return items.map((item) => {
      const copy = { ...item }
      delete copy.song
      return copy
    })
  }

  cacheSet(map, key, value) {
    map.set(key, { expires: Date.now() + this.config.searchCacheTtlMs, value })
    if (map.size > 300) {
      const now = Date.now()
      for (const [k, v] of map) {
        if (v.expires <= now || map.size > 250) map.delete(k)
      }
    }
  }

  cacheGet(map, key) {
    const hit = map.get(key)
    if (!hit) return null
    if (hit.expires <= Date.now()) {
      map.delete(key)
      return null
    }
    return hit.value
  }

  async searchSongs(query, count, offset) {
    const n = Math.max(0, Number(count) || 0)
    const off = Math.max(0, Number(offset) || 0)
    if (!n) return []
    const { songs } = await this.search.searchAll(query, off + n)
    return songs.slice(off, off + n).map((s) => this.toSong(s))
  }

  async searchAlbums(query, count, offset) {
    const n = Math.max(0, Number(count) || 0)
    const off = Math.max(0, Number(offset) || 0)
    if (!n) return []
    const { songs } = await this.search.searchAll(query, Math.min(off + n, 100) * 3)
    const albums = this.groupAlbums(songs)
    return this.stripSongs(albums.slice(off, off + n))
  }

  async searchArtists(query, count, offset) {
    const n = Math.max(0, Number(count) || 0)
    const off = Math.max(0, Number(offset) || 0)
    if (!n) return []
    const { songs } = await this.search.searchAll(query, Math.min(off + n, 100) * 3)
    const artists = this.groupArtists(songs)
    return artists.slice(off, off + n)
  }

  async getAlbum(id) {
    const cached = this.cacheGet(this.albumCache, id)
    if (cached) return cached
    const { source, albumName, artist } = decodeAlbumId(id)
    if (!this.enabledSources.includes(source)) throw new NotFoundError('这个平台没有启用')
    const queries = [`${albumName} ${artist}`.trim(), albumName]
    for (const query of queries) {
      let res
      try {
        res = await this.search.searchPlatform(source, query, 1, 50)
      } catch (err) {
        this.logger.debug(`getAlbum 搜索失败 ${source}: ${err.message}`)
        continue
      }
      const matched = (res.list || []).filter((info) => {
        if (norm(info.albumName) !== norm(albumName)) return false
        if (artist && norm(info.singer) && !norm(info.singer).includes(norm(artist))) return false
        return true
      })
      if (matched.length) {
        const songObjs = matched.map((s) => this.toSong(s))
        const album = {
          id,
          name: albumName,
          artist: artist || undefined,
          artistId: artist ? encodeArtistId(source, artist) : undefined,
          coverArt: songObjs.find((s) => s.coverArt)?.coverArt,
          songCount: songObjs.length,
          duration: songObjs.reduce((a, s) => a + (s.duration || 0), 0),
          year: 0,
          song: songObjs,
        }
        for (const k of Object.keys(album)) if (album[k] === undefined) delete album[k]
        this.cacheSet(this.albumCache, id, album)
        return album
      }
    }
    throw new NotFoundError('没有找到这张专辑')
  }

  async getArtist(id) {
    const cached = this.cacheGet(this.artistCache, id)
    if (cached) return cached
    const { source, artist } = decodeArtistId(id)
    if (!this.enabledSources.includes(source)) throw new NotFoundError('这个平台没有启用')
    let res
    try {
      res = await this.search.searchPlatform(source, artist, 1, 50)
    } catch (err) {
      throw new NotFoundError(`搜索歌手失败: ${err.message}`)
    }
    const matched = (res.list || []).filter((info) => {
      const singer = norm(info.singer)
      const target = norm(artist)
      return singer && (singer.includes(target) || target.includes(singer))
    })
    if (!matched.length) throw new NotFoundError('没有找到这位歌手')
    const albumGroups = this.groupAlbums(matched)
    const albums = albumGroups.map((a) => {
      const copy = { ...a }
      delete copy.song
      return copy
    })
    const songObjs = matched.map((s) => this.toSong(s))
    const artistObj = {
      id,
      name: artist,
      coverArt: songObjs.find((s) => s.coverArt)?.coverArt,
      albumCount: albums.length,
      album: albums,
    }
    for (const k of Object.keys(artistObj)) if (artistObj[k] === undefined) delete artistObj[k]
    this.cacheSet(this.artistCache, id, artistObj)
    return artistObj
  }

  async getSong(id) {
    const { musicInfo } = this.decodeSongId(id)
    return this.toSong(musicInfo)
  }

  qualityCandidates(source, musicInfo, desired) {
    const supported = this.runtime.qualities(source)
    if (!supported.length) throw new Error(`平台 ${source} 没有可用音质`)
    const fromTypes = Array.isArray(musicInfo.types)
      ? [...new Set(musicInfo.types.map((t) => t?.type).filter((q) => supported.includes(q)))]
      : []
    const available = [...new Set(fromTypes.length ? fromTypes : supported)]
    const rank = { '128k': 1, '320k': 2, flac: 3, flac24bit: 4 }
    const dr = rank[desired] ?? 2
    // 要 128k/320k 的 MP3 时不再尝试无损音质，避免把时间耗在无损取链上
    let usable = available.filter((q) => !(dr <= 2 && (rank[q] ?? 0) >= 3))
    if (!usable.length) usable = available
    // 优先目标音质，其次低一档的，再其次更高的
    const pref = (q) => {
      const r = rank[q] ?? 0
      return r <= dr ? dr - r : 100 + (r - dr)
    }
    return usable.sort((a, b) => pref(a) - pref(b))
  }

  desiredQuality(params) {
    const format = String(params.format || '').toLowerCase()
    const maxBitRate = Number(params.maxBitRate || 0)
    const cap = this.config.maxQuality
    // 明确要原始文件或无损容器（TrackFerry 的「无损原文件」用 format=flac）
    if (format === 'raw' || format === 'flac' || format === 'alac' || format === 'wav' || maxBitRate === 0) {
      return cap
    }
    if (maxBitRate > 0 && maxBitRate <= 128) return '128k'
    if (maxBitRate > 320) return cap
    return '320k'
  }

  async resolveStreamUrl(id, desired, { bypassCache = false } = {}) {
    const { source, musicInfo } = this.decodeSongId(id)
    if (!this.enabledSources.includes(source)) throw new NotFoundError('这个平台没有启用')
    if (!this.runtime.supports(source)) throw new NotFoundError('音源脚本不支持这个平台')
    const candidates = this.qualityCandidates(source, musicInfo, desired)
    if (!bypassCache) {
      for (const quality of candidates) {
        const hit = this.urlCache.get(`${id}|${quality}`)
        if (hit && hit.expires > Date.now()) return hit.url
      }
    }
    const inflightKey = `${id}|${desired}|${bypassCache ? Date.now() : 'shared'}`
    if (this.urlInflight.has(inflightKey)) return this.urlInflight.get(inflightKey)
    const budgetMs = Math.max(this.config.resolveTimeoutMs * 2, 2000)
    const promise = (async () => {
      let lastErr = null
      for (const quality of candidates) {
        try {
          const url = await Promise.race([
            this.runtime.resolveUrl(source, musicInfo, quality),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error(`音质 ${quality} 取链超过 ${budgetMs}ms`)), budgetMs),
            ),
          ])
          this.urlCache.set(`${id}|${quality}`, { url, expires: Date.now() + this.config.urlCacheTtlMs })
          if (this.urlCache.size > 500) {
            const now = Date.now()
            for (const [k, v] of this.urlCache) {
              if (v.expires <= now || this.urlCache.size > 400) this.urlCache.delete(k)
            }
          }
          return url
        } catch (err) {
          lastErr = err
          // 具体原因已由 lx-runtime 统一记录，这里只保留 debug 细节
          this.logger.debug(`[${source}] ${quality} 取链失败: ${err.message}`)
        }
      }
      throw lastErr || new Error('没有可用音质')
    })()
    this.urlInflight.set(inflightKey, promise)
    try {
      return await promise
    } finally {
      this.urlInflight.delete(inflightKey)
    }
  }

  invalidateStreamUrl(id) {
    for (const k of this.urlCache.keys()) {
      if (k.startsWith(`${id}|`)) this.urlCache.delete(k)
    }
  }

  clearCaches() {
    const cleared = {
      albums: this.albumCache.size,
      artists: this.artistCache.size,
      urls: this.urlCache.size,
      covers: this.coverCache.size,
      searchQueries: this.search.cache.size,
      searchPages: this.search.pageCache.size,
    }
    this.albumCache.clear()
    this.artistCache.clear()
    this.urlCache.clear()
    this.urlInflight.clear()
    this.coverCache.clear()
    this.search.cache.clear()
    this.search.pageCache.clear()
    return cleared
  }

  flush() {
    this.songStore.flush()
  }

  async getCoverArt(id) {
    const url = decodeCoverId(id)
    if (!url) throw new NotFoundError('封面 ID 无效')
    if (!/^https?:\/\//i.test(url)) throw new NotFoundError('封面地址无效')
    const hit = this.coverCache.get(url)
    if (hit && hit.expires > Date.now()) return hit.value
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8000)
    try {
      const resp = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'image/*,*/*;q=0.8' },
        redirect: 'follow',
        signal: controller.signal,
      })
      if (!resp.ok) throw new NotFoundError(`封面下载失败 HTTP ${resp.status}`)
      const buf = Buffer.from(await resp.arrayBuffer())
      if (buf.length > 10 * 1024 * 1024) throw new NotFoundError('封面太大')
      const value = {
        buffer: buf,
        contentType: resp.headers.get('content-type') || 'image/jpeg',
      }
      this.coverCache.set(url, { value, expires: Date.now() + 10 * 60 * 1000 })
      if (this.coverCache.size > 100) {
        const first = this.coverCache.keys().next().value
        this.coverCache.delete(first)
      }
      return value
    } catch (err) {
      if (err instanceof NotFoundError) throw err
      throw new NotFoundError(`封面下载失败: ${err.message}`)
    } finally {
      clearTimeout(timer)
    }
  }

  /** 歌词状态：有 / 无 / 待查（还没抓过） */
  lyricStatus(id) {
    const hit = this.lyricCache.get(`lyr|${id}`)
    if (!hit) return '查中'
    return hit.value?.lrc ? '有' : '无'
  }

  async getLyrics(id) {
    const { musicInfo } = this.decodeSongId(id)
    const cacheKey = `lyr|${id}`
    const hit = this.lyricCache.get(cacheKey)
    if (hit && hit.expires > Date.now()) return hit.value
    let result = { lrc: '', via: '' }
    try {
      result = await fetchLyrics(musicInfo, this.logger)
    } catch (err) {
      this.logger.debug(`歌词抓取失败: ${err.message}`)
    }
    if (result.lrc) {
      const lines = result.lrc.split(/\r?\n/).filter((v) => v.trim()).length
      const who = [musicInfo?.name, musicInfo?.singer].filter(Boolean).join(' - ')
      this.logger.info(`歌词命中 《${who || '未知曲目'}》 · ${result.via} · ${lines} 行`)
    }
    // 有歌词缓存 1 小时，没找到缓存 10 分钟（避免每次都重新搜）
    this.lyricCache.set(cacheKey, {
      value: result,
      expires: Date.now() + (result.lrc ? 3600_000 : 600_000),
    })
    if (this.lyricCache.size > 500) {
      const now = Date.now()
      for (const [k, v] of this.lyricCache) {
        if (v.expires <= now || this.lyricCache.size > 400) this.lyricCache.delete(k)
      }
    }
    return result
  }
}
