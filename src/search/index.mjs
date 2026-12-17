import { searchKw } from './kw.mjs'
import { searchKg } from './kg.mjs'
import { searchTx } from './tx.mjs'
import { searchWy } from './wy.mjs'
import { searchMg } from './mg.mjs'

export const SEARCH_IMPLS = {
  kw: searchKw,
  kg: searchKg,
  tx: searchTx,
  wy: searchWy,
  mg: searchMg,
}

export const SOURCE_ORDER = ['kw', 'kg', 'tx', 'wy', 'mg']

function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 搜索超时`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function normKey(item) {
  return `${String(item.name || '').trim().toLowerCase()}|${String(item.singer || '').trim().toLowerCase()}`
}

function mockSongs(query, count, source, base) {
  const n = Math.max(count, 10)
  const out = []
  for (let i = 0; i < n; i++) {
    const suffix = i === 0 ? '' : ` ${i + 1}`
    out.push({
      name: `${query} 测试歌曲${suffix}`,
      singer: i % 3 === 0 ? '测试歌手' : `测试歌手${(i % 4) + 1}`,
      source,
      songmid: `mock-${source}-${i + 1}`,
      albumId: `mock-album-${(i % 5) + 1}`,
      albumName: `测试专辑 ${(i % 5) + 1}`,
      interval: '03:45',
      img: `${base}/mock/cover?source=${source}&id=${i + 1}`,
      lrc: null,
      otherSource: null,
      hash: source === 'kg' ? `mockhash-${i + 1}` : undefined,
      copyrightId: source === 'mg' ? `mockcr-${i + 1}` : undefined,
      types: [
        { type: '128k', size: '3.00 MiB' },
        { type: '320k', size: '8.00 MiB' },
        { type: 'flac', size: '25.00 MiB' },
      ],
      _types: {
        '128k': { size: '3.00 MiB' },
        '320k': { size: '8.00 MiB' },
        flac: { size: '25.00 MiB' },
      },
      typeUrl: {},
    })
  }
  return out
}

export class SearchProvider {
  constructor({ sources, config, logger }) {
    this.config = config
    this.logger = logger
    this.sources = sources.filter((s) => SEARCH_IMPLS[s])
    this.cache = new Map() // query -> { expires, promise }
    this.pageCache = new Map() // key -> { expires, promise }
  }

  async searchPlatform(source, query, page, limit) {
    const impl = SEARCH_IMPLS[source]
    if (!impl) throw new Error(`没有 ${source} 的搜索实现`)
    if (this.config.mockSearch) {
      const base = `http://127.0.0.1:${this.config.port}`
      const all = mockSongs(String(query || '').trim(), 100, source, base)
      const start = (Math.max(1, page) - 1) * limit
      const list = all.slice(start, start + limit)
      return { list, total: all.length, allPage: Math.ceil(all.length / limit), limit, source }
    }
    const key = `${source}|${query}|${page}|${limit}`
    const now = Date.now()
    const hit = this.pageCache.get(key)
    if (hit && hit.expires > now) return hit.promise
    const timeout = Math.min(this.config.requestTimeoutMs, this.config.searchTimeoutMs)
    const opts = { timeout, cookie: this.config.neteaseCookie }
    const promise = withTimeout(Promise.resolve().then(() => impl(query, page, limit, opts)), timeout, source)
    this.pageCache.set(key, { expires: now + this.config.searchCacheTtlMs, promise })
    promise.catch(() => {
      // 失败的结果不留在缓存里，下次重试
      const cur = this.pageCache.get(key)
      if (cur && cur.promise === promise) this.pageCache.delete(key)
    })
    if (this.pageCache.size > 500) {
      for (const [k, v] of this.pageCache) {
        if (v.expires <= now || this.pageCache.size > 400) this.pageCache.delete(k)
      }
    }
    return promise
  }

  async searchAll(query, needed = 30) {
    const q = String(query || '').trim()
    if (!q) return { songs: [], errors: [] }
    const now = Date.now()
    const hit = this.cache.get(q)
    if (hit && hit.expires > now) return hit.promise
    const promise = this._doSearchAll(q, needed)
    this.cache.set(q, { expires: now + this.config.searchCacheTtlMs, promise })
    promise.catch(() => {
      const cur = this.cache.get(q)
      if (cur && cur.promise === promise) this.cache.delete(q)
    })
    if (this.cache.size > 200) {
      for (const [k, v] of this.cache) {
        if (v.expires <= now || this.cache.size > 150) this.cache.delete(k)
      }
    }
    return promise
  }

  async _doSearchAll(query, needed) {
    const pageSize = 50
    const pages = Math.max(1, Math.min(3, Math.ceil(needed / pageSize)))
    const errors = []
    const tasks = this.sources.map(async (source) => {
      const items = []
      for (let page = 1; page <= pages; page++) {
        try {
          const res = await this.searchPlatform(source, query, page, pageSize)
          items.push(...(res.list || []))
          if (!res.allPage || page >= res.allPage) break
        } catch (err) {
          errors.push(`${source}: ${err.message}`)
          this.logger.debug(`搜索 ${source} 失败: ${err.message}`)
          break
        }
      }
      return { source, items }
    })
    const results = await Promise.all(tasks)
    // 按来源轮流合并，保证第一页能看到多个平台的结果
    const merged = []
    const seen = new Set()
    const maxLen = Math.max(0, ...results.map((r) => r.items.length))
    for (let i = 0; i < maxLen; i++) {
      for (const r of results) {
        const item = r.items[i]
        if (!item) continue
        const key = normKey(item)
        if (seen.has(key)) continue
        seen.add(key)
        merged.push(item)
      }
    }
    if (errors.length) this.logger.warn(`部分平台搜索失败: ${errors.join('; ')}`)
    return { songs: merged, errors }
  }
}
