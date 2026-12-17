import crypto from 'node:crypto'
import { formatPlayTime, formatSingerName, sizeFormate, httpFetchJson, sleep } from './helpers.mjs'

const toMD5 = (str) => crypto.createHash('md5').update(str).digest('hex')

export function createSignature(time, str) {
  const deviceId = '963B7AA0D21511ED807EE5846EC87D20'
  const signatureMd5 = '6cdc72a439cef99a3418d2a78aa28c73'
  const sign = toMD5(`${str}${signatureMd5}yyapp2d16148780a1dcc7408e06336b98cfd50${deviceId}${time}`)
  return { sign, deviceId }
}

function filterData(rawData) {
  const list = []
  const ids = new Set()
  for (const group of rawData || []) {
    for (const data of group || []) {
      if (!data.songId || !data.copyrightId || ids.has(data.copyrightId)) continue
      ids.add(data.copyrightId)
      const types = []
      const _types = {}
      for (const format of data.audioFormats || []) {
        const size = sizeFormate(format.asize ?? format.isize)
        let type
        switch (format.formatType) {
          case 'PQ':
            type = '128k'
            break
          case 'HQ':
            type = '320k'
            break
          case 'SQ':
            type = 'flac'
            break
          case 'ZQ24':
            type = 'flac24bit'
            break
        }
        if (!type) continue
        types.push({ type, size })
        _types[type] = { size }
      }
      let img = data.img3 || data.img2 || data.img1 || null
      if (img && !/https?:/.test(data.img3 || '')) img = `http://d.musicapp.migu.cn${img}`
      list.push({
        singer: formatSingerName(data.singerList),
        name: data.name,
        albumName: data.album,
        albumId: data.albumId,
        songmid: data.songId,
        copyrightId: data.copyrightId,
        source: 'mg',
        interval: formatPlayTime(data.duration),
        img,
        lrc: null,
        lrcUrl: data.lrcUrl,
        mrcUrl: data.mrcurl,
        trcUrl: data.trcUrl,
        types,
        _types,
        typeUrl: {},
      })
    }
  }
  return list
}

export async function searchMg(str, page = 1, limit = 30, { timeout = 8000 } = {}) {
  const time = Date.now().toString()
  const { sign, deviceId } = createSignature(time, str)
  const url =
    `https://jadeite.migu.cn/music_search/v3/search/searchAll?isCorrect=0&isCopyright=1` +
    `&searchSwitch=%7B%22song%22%3A1%2C%22album%22%3A0%2C%22singer%22%3A0%2C%22tagSong%22%3A1%2C` +
    `%22mvSong%22%3A0%2C%22bestShow%22%3A1%2C%22songlist%22%3A0%2C%22lyricSong%22%3A0%7D` +
    `&pageSize=${limit}&text=${encodeURIComponent(str)}&pageNo=${page}&sort=0&sid=USS`
  const headers = {
    uiVersion: 'A_music_3.6.1',
    deviceId,
    timestamp: time,
    sign,
    channel: '0146921',
    'User-Agent':
      'Mozilla/5.0 (Linux; U; Android 11.0.0; zh-cn; MI 11 Build/OPR1.170623.032) AppleWebKit/534.30 (KHTML, like Gecko) Version/4.0 Mobile Safari/534.30',
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { json } = await httpFetchJson(url, { headers, timeout })
      if (!json || json.code !== '000000') {
        throw new Error(json?.info ? `咪咕搜索失败: ${json.info}` : '咪咕搜索失败')
      }
      const songResultData = json.songResultData || { resultList: [], totalCount: 0 }
      const list = filterData(songResultData.resultList)
      const total = parseInt(songResultData.totalCount, 10) || 0
      return { list, total, allPage: Math.ceil(total / limit), limit, source: 'mg' }
    } catch (err) {
      if (attempt >= 2) throw err
      await sleep(200)
    }
  }
  throw new Error('咪咕搜索失败')
}
