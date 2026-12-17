import { formatPlayTime, sizeFormate, httpFetchJson, sleep } from './helpers.mjs'
import { eapi } from './wy-crypto.mjs'

function getSinger(singers) {
  return (singers || []).map((s) => s.name).filter(Boolean).join('、')
}

function handleResult(rawList) {
  if (!Array.isArray(rawList)) return []
  return rawList.map((item) => {
    const song = item.baseInfo?.simpleSongData ?? item
    if (!song) return null
    const types = []
    const _types = {}
    let size
    if (song.privilege?.maxBrLevel === 'hires') {
      size = song.hr ? sizeFormate(song.hr.size) : null
      types.push({ type: 'flac24bit', size })
      _types.flac24bit = { size }
    }
    switch (song.privilege?.maxbr) {
      case 999000:
        size = song.sq ? sizeFormate(song.sq.size) : null
        types.push({ type: 'flac', size })
        _types.flac = { size }
      // falls through
      case 320000:
        size = song.h ? sizeFormate(song.h.size) : null
        types.push({ type: '320k', size })
        _types['320k'] = { size }
      // falls through
      case 192000:
      case 128000:
        size = song.l ? sizeFormate(song.l.size) : null
        types.push({ type: '128k', size })
        _types['128k'] = { size }
    }
    types.reverse()
    return {
      singer: getSinger(song.ar),
      name: song.name,
      albumName: song.al?.name ?? '',
      albumId: song.al?.id ?? '',
      source: 'wy',
      interval: formatPlayTime((song.dt || 0) / 1000),
      songmid: song.id,
      img: song.al?.picUrl ?? null,
      lrc: null,
      types,
      _types,
      typeUrl: {},
    }
  }).filter(Boolean)
}

export async function searchWy(str, page = 1, limit = 30, { timeout = 8000, cookie = '' } = {}) {
  const url = '/api/search/song/list/page'
  const form = eapi(url, {
    keyword: str,
    needCorrect: '1',
    channel: 'typing',
    offset: limit * (page - 1),
    scene: 'normal',
    total: page === 1,
    limit,
  })
  const headers = {
    'User-Agent':
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/60.0.3112.90 Safari/537.36',
    origin: 'https://music.163.com',
  }
  if (cookie) headers.cookie = cookie
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { json } = await httpFetchJson('http://interface.music.163.com/eapi/batch', {
        method: 'POST',
        headers,
        form,
        timeout,
      })
      if (json && json.code === 200) {
        const list = handleResult(json.data?.resources || [])
        const total = json.data?.totalCount || 0
        return { list, total, allPage: Math.ceil(total / limit), limit, source: 'wy' }
      }
    } catch {
      // 继续尝试旧版接口
    }
    await sleep(150)
  }

  // eapi 接口失效时退回网页版 cloudsearch 接口
  const params = new URLSearchParams({
    s: str,
    type: '1',
    offset: String(limit * (page - 1)),
    limit: String(limit),
  })
  const webHeaders = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
    Referer: 'https://music.163.com/',
    Cookie: cookie || 'os=pc; appver=2.9.7',
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { json } = await httpFetchJson(`https://music.163.com/api/cloudsearch/pc?${params}`, {
        headers: webHeaders,
        timeout,
      })
      if (!json || json.code !== 200) throw new Error('网易云搜索失败')
      const songs = json.result?.songs || []
      const list = handleResult(songs)
      const total = json.result?.songCount || 0
      return { list, total, allPage: Math.ceil(total / limit), limit, source: 'wy' }
    } catch (err) {
      if (attempt >= 1) throw err
      await sleep(150)
    }
  }
  throw new Error('网易云搜索失败')
}
