/**
 * 歌词抓取：桥接服务内置多个公开歌词接口，按平台/歌曲信息自动匹配。
 *
 * 音源脚本大多只返回「直链」，不返回歌词（只有咪咕带 lrcUrl），
 * 所以这里自己按「歌名 + 歌手」去各平台公开歌词接口找。
 *
 * 返回统一的 LRC 文本（带 [mm:ss.xx] 时间轴），失败返回空字符串。
 */

import { searchTx } from './search/tx.mjs'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36'
const TIMEOUT = 6000

async function fetchJson(url, headers = {}) {
  const resp = await fetch(url, {
    headers: { 'User-Agent': UA, ...headers },
    redirect: 'follow',
    signal: AbortSignal.timeout(TIMEOUT),
  })
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
  const text = await resp.text()
  try {
    return JSON.parse(text)
  } catch {
    // 有些接口返回 JSONP
    const m = text.match(/^\s*[\w$]+\((.*)\)\s*;?\s*$/s)
    if (m) return JSON.parse(m[1])
    throw new Error('不是 JSON')
  }
}

/** 规范化：去掉括号内容、空格，用于歌名/歌手比较 */
function norm(v) {
  return String(v || '')
    .toLowerCase()
    .replace(/[（(\[【][^）)\]】]*[）)\]】]/g, '')
    .replace(/[\s·、,.，&'"\-_]+/g, '')
}

function hasTimeTag(lrc) {
  return /\[\d{1,2}:\d{2}[.:]\d{1,3}\]/.test(lrc)
}

/** 网易云：按 id 取歌词（需要先搜索拿到 id） */
async function netease(id) {
  const j = await fetchJson(`https://music.163.com/api/song/lyric?id=${id}&lv=1&kv=1&tv=-1`, {
    Referer: 'https://music.163.com/',
  })
  const lrc = j?.lrc?.lyric || ''
  return hasTimeTag(lrc) ? lrc : ''
}

async function neteaseSearch(title, artist) {
  const q = `${title} ${artist}`.trim()
  const j = await fetchJson(
    `https://music.163.com/api/search/get/web?csrf_token=&s=${encodeURIComponent(q)}&type=1&offset=0&total=true&limit=5`,
    { Referer: 'https://music.163.com/' },
  )
  const songs = j?.result?.songs || []
  const wantTitle = norm(title)
  const wantArtist = norm(artist)
  for (const s of songs) {
    if (norm(s.name) !== wantTitle) continue
    const singers = (s.artists || s.ar || []).map((a) => norm(a.name)).join('|')
    if (wantArtist && singers && !singers.includes(wantArtist) && !wantArtist.includes(singers.split('|')[0])) continue
    return s.id
  }
  return null
}

/** QQ 音乐：按 songmid 取歌词 */
async function qq(songmid) {
  const j = await fetchJson(
    `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(songmid)}&format=json&nobase64=1`,
    { Referer: 'https://y.qq.com/' },
  )
  const lrc = j?.lyric || ''
  return hasTimeTag(lrc) ? lrc : ''
}

/** 酷狗：hash → krcs 搜索 → download 拿 base64 的 LRC */
async function kugou(hash) {
  const s = await fetchJson(
    `https://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword=&duration=&hash=${encodeURIComponent(hash)}`,
  )
  const cand = s?.candidates?.[0]
  if (!cand?.id || !cand?.accesskey) return ''
  const d = await fetchJson(
    `https://lyrics.kugou.com/download?ver=1&client=pc&id=${cand.id}&accesskey=${encodeURIComponent(cand.accesskey)}&fmt=lrc&charset=utf8`,
  )
  if (!d?.content) return ''
  try {
    const lrc = Buffer.from(d.content, 'base64').toString('utf8')
    return hasTimeTag(lrc) ? lrc : ''
  } catch {
    return ''
  }
}

/**
 * 兼容把歌词塞进歌曲元数据的脚本（如咪咕的 lrcUrl）。
 */
async function fromUrl(url) {
  if (!url || !/^https?:\/\//i.test(url)) return ''
  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': UA },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT),
    })
    if (!resp.ok) return ''
    const text = await resp.text()
    if (text.length > 200000) return ''
    return hasTimeTag(text) || text.trim().length > 20 ? text : ''
  } catch {
    return ''
  }
}

/**
 * 依次尝试各来源，返回第一个拿到时间轴歌词的 LRC。
 * 顺序：歌曲自带 URL → 同平台 id → 网易云搜索 → QQ 搜索 → 咪咕（部分带 URL）
 */
export async function fetchLyrics(musicInfo, logger) {
  const title = String(musicInfo?.name || '').trim()
  const artist = String(musicInfo?.singer || '').trim()
  const source = String(musicInfo?.source || '')
  const attempts = []

  // 1. 脚本直接给了歌词地址（咪咕常见）
  for (const key of ['lrcUrl', 'mrcUrl', 'trcUrl']) {
    const lrc = await fromUrl(musicInfo?.[key])
    if (lrc) {
      logger?.debug?.(`歌词命中 ${source} ${key}`)
      return { lrc, via: `${source} ${key}` }
    }
    if (musicInfo?.[key]) attempts.push(`${key} 失败`)
  }

  // 2. 同平台：网易云 / QQ / 酷狗
  try {
    if (source === 'wy' && musicInfo?.songmid) {
      const lrc = await netease(musicInfo.songmid)
      if (lrc) return { lrc, via: '网易云 id' }
      attempts.push('网易云 id 无歌词')
    }
    if (source === 'tx' && musicInfo?.songmid) {
      const lrc = await qq(musicInfo.songmid)
      if (lrc) return { lrc, via: 'QQ songmid' }
      attempts.push('QQ songmid 无歌词')
    }
    if (source === 'kg' && musicInfo?.hash) {
      const lrc = await kugou(musicInfo.hash)
      if (lrc) return { lrc, via: '酷狗 hash' }
      attempts.push('酷狗 hash 无歌词')
    }
  } catch (err) {
    attempts.push(`同平台失败: ${err.message}`)
  }

  // 3. 跨平台兜底：搜网易云（覆盖率最高）
  if (title) {
    try {
      const id = await neteaseSearch(title, artist)
      if (id) {
        const lrc = await netease(id)
        if (lrc) return { lrc, via: `网易云搜索(id ${id})` }
      }
      attempts.push('网易云搜索无匹配')
    } catch (err) {
      attempts.push(`网易云搜索失败: ${err.message}`)
    }
  }

  // 4. 再用 QQ 音乐搜索兜底（QQ 版权曲库覆盖广，能补上网易云没有的版本）
  // QQ 搜索接口偶发限流，这里做 2 次重试
  if (title && source !== 'tx') {
    let r = null
    let lastErr = null
    for (let i = 0; i < 2 && !r; i++) {
      try {
        r = await searchTx(`${title} ${artist}`.trim(), 1, 10, { timeout: TIMEOUT })
      } catch (err) {
        lastErr = err
        if (i === 0) await new Promise((res) => setTimeout(res, 600))
      }
    }
    if (r) {
      try {
        const wantTitle = norm(title)
        const wantArtist = norm(artist)
        const list = r.list || []
        // 匹配优先级：歌名完全一致且歌手一致 > 歌名一致且歌手空 > 歌名包含且歌手一致
        const exact = list.filter((x) => norm(x.name) === wantTitle)
        const match =
          exact.find((x) => wantArtist && norm(x.singer).includes(wantArtist)) ||
          exact.find((x) => !norm(x.singer)) ||
          exact[0] ||
          list.find((x) => norm(x.name).includes(wantTitle) && wantArtist && norm(x.singer).includes(wantArtist))
        if (match?.songmid) {
          const lrc = await qq(match.songmid)
          if (lrc) return { lrc, via: `QQ搜索(${match.singer} - ${match.name})` }
        }
        attempts.push('QQ搜索无匹配')
      } catch (err) {
        attempts.push(`QQ歌词失败: ${err.message}`)
      }
    } else {
      attempts.push(`QQ搜索失败: ${lastErr?.message || '未知'}`)
    }
  }

  if (attempts.length) logger?.debug?.(`歌词未找到 ${title} - ${artist}：${attempts.join('；')}`)
  return { lrc: '', via: '' }
}
