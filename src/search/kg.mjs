import { decodeName, formatPlayTime, formatSingerName, sizeFormate, httpFetchJson, sleep } from './helpers.mjs'

function isPayOnly(rawData) {
  // Privilege / PayType 非 0 时常为付费或只能试听
  const pay = Number(rawData.PayType ?? rawData.Privilege ?? 0)
  const buy = Number(rawData.Price ?? 0)
  return pay > 0 && buy > 0
}

function filterData(rawData) {
  const types = []
  const _types = {}
  const add = (type, size, hash) => {
    const s = sizeFormate(size)
    types.push({ type, size: s, hash })
    _types[type] = { size: s, hash }
  }
  if (rawData.FileSize !== 0) add('128k', rawData.FileSize, rawData.FileHash)
  if (rawData.HQFileSize !== 0) add('320k', rawData.HQFileSize, rawData.HQFileHash)
  if (rawData.SQFileSize !== 0) add('flac', rawData.SQFileSize, rawData.SQFileHash)
  if (rawData.ResFileSize !== 0) add('flac24bit', rawData.ResFileSize, rawData.ResFileHash)
  return {
    singer: decodeName(formatSingerName(rawData.Singers, 'name')),
    name: decodeName(`${rawData.OriSongName}${rawData.Suffix ? ` ${rawData.Suffix}` : ''}`),
    albumName: decodeName(rawData.AlbumName),
    albumId: rawData.AlbumID,
    songmid: rawData.Audioid,
    albumAudioId: rawData.MixSongID,
    source: 'kg',
    interval: formatPlayTime(rawData.Duration),
    _interval: rawData.Duration,
    img: null,
    lrc: null,
    otherSource: null,
    hash: rawData.FileHash,
    types,
    _types,
    typeUrl: {},
  }
}

function handleResult(rawData) {
  const ids = new Set()
  const list = []
  const push = (item) => {
    const key = `${item.Audioid}${item.FileHash}`
    if (!key.trim() || ids.has(key)) return
    ids.add(key)
    const song = filterData(item)
    // 没有任何可用音质（只剩付费或试听）的条目直接丢掉，免得音箱只能放几秒
    if (!song.types.length) return
    if (isPayOnly(item) && !song.types.some((t) => t.type === '320k' || t.type === 'flac')) {
      song.note = '付费/仅试听'
    }
    list.push(song)
  }
  for (const item of rawData || []) {
    push(item)
    for (const child of item.Grp || []) push(child)
  }
  return list
}

export async function searchKg(str, page = 1, limit = 30, { timeout = 8000 } = {}) {
  const url =
    `http://songsearch.kugou.com/song_search_v2?platform=AndroidFilter&iscorrection=1` +
    `&keyword=${encodeURIComponent(str)}&hifiquality=0&pagesize=${limit}` +
    `&PrivilegeFilter=0&page=${page}`
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { json } = await httpFetchJson(url, { timeout })
      if (!json || json.error_code !== 0) throw new Error('酷狗搜索失败')
      const list = handleResult(json.data?.lists)
      const total = json.data?.total || 0
      return { list, total, allPage: Math.ceil(total / limit), limit, source: 'kg' }
    } catch (err) {
      if (attempt >= 2) throw err
      await sleep(200)
    }
  }
  throw new Error('酷狗搜索失败')
}
