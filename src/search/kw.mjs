import { decodeName, formatPlayTime, formatSinger, httpFetchJson, sleep } from './helpers.mjs'

const MINFO_RE = /level:(\w+),bitrate:(\d+),format:(\w+),size:([\w.]+)/

function handleResult(rawData) {
  const result = []
  if (!Array.isArray(rawData)) return result
  for (const info of rawData) {
    if (!info || !info.N_MINFO) continue
    const songId = String(info.MUSICRID || '').replace('MUSIC_', '')
    if (!songId) continue
    const types = []
    const _types = {}
    for (let part of String(info.N_MINFO).split(';')) {
      const m = part.match(MINFO_RE)
      if (!m) continue
      const size = m[4]
      switch (m[2]) {
        case '4000':
          types.push({ type: 'flac24bit', size })
          _types.flac24bit = { size: String(size).toUpperCase() }
          break
        case '2000':
          types.push({ type: 'flac', size })
          _types.flac = { size: String(size).toUpperCase() }
          break
        case '320':
          types.push({ type: '320k', size })
          _types['320k'] = { size: String(size).toUpperCase() }
          break
        case '128':
          types.push({ type: '128k', size })
          _types['128k'] = { size: String(size).toUpperCase() }
          break
      }
    }
    types.reverse()
    const interval = parseInt(info.DURATION, 10)
    result.push({
      name: decodeName(info.SONGNAME),
      singer: formatSinger(decodeName(info.ARTIST)),
      source: 'kw',
      songmid: songId,
      albumId: decodeName(info.ALBUMID || ''),
      interval: Number.isNaN(interval) ? 0 : formatPlayTime(interval),
      albumName: info.ALBUM ? decodeName(info.ALBUM) : '',
      lrc: null,
      img: null,
      otherSource: null,
      types,
      _types,
      typeUrl: {},
    })
  }
  return result
}

export async function searchKw(str, page = 1, limit = 30, { timeout = 8000 } = {}) {
  const url =
    `http://search.kuwo.cn/r.s?client=kt&all=${encodeURIComponent(str)}&pn=${page - 1}` +
    `&rn=${limit}&uid=794762570&ver=kwplayer_ar_9.2.2.1&vipver=1&show_copyright_off=1` +
    `&newver=1&ft=music&cluster=0&strategy=2012&encoding=utf8&rformat=json&vermerge=1&mobi=1&issubtitle=1`
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { json } = await httpFetchJson(url, { timeout })
      if (!json) throw new Error('酷我返回空响应')
      if (json.TOTAL === '0' || json.SHOW === '0') {
        if (attempt < 2) {
          await sleep(200)
          continue
        }
      }
      const list = handleResult(json.abslist)
      const total = parseInt(json.TOTAL, 10) || 0
      return { list, total, allPage: Math.ceil(total / limit), limit, source: 'kw' }
    } catch (err) {
      if (attempt >= 2) throw err
      await sleep(200)
    }
  }
  throw new Error('酷我搜索失败')
}
