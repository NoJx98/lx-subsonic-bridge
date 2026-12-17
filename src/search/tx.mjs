import crypto from 'node:crypto'
import { formatPlayTime, formatSingerName, sizeFormate, httpFetchJson, sleep } from './helpers.mjs'

const PART_1_INDEXES = [23, 14, 6, 36, 16, 40, 7, 19]
const PART_2_INDEXES = [16, 1, 32, 12, 19, 27, 8, 5]
const SCRAMBLE_VALUES = [89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143, 161, 121, 179]

function pickHashByIdx(hash, indexes) {
  return indexes.map((idx) => hash[idx]).join('')
}

function base64Encode(data) {
  return Buffer.from(data)
    .toString('base64')
    .replace(/[\\/+=]/g, '')
}

export function zzcSign(text) {
  const hash = crypto.createHash('sha1').update(text).digest('hex')
  const part1 = pickHashByIdx(hash, PART_1_INDEXES)
  const part2 = pickHashByIdx(hash, PART_2_INDEXES)
  const part3 = SCRAMBLE_VALUES.map((value, i) => value ^ parseInt(hash.slice(i * 2, i * 2 + 2), 16))
  const b64Part = base64Encode(part3).replace(/[\\/+=]/g, '')
  return `zzc${part1}${b64Part}${part2}`.toLowerCase()
}

function getSearchId() {
  let guid = ''
  for (let i = 0; i < 32; i++) guid += Math.floor(Math.random() * 16).toString(16)
  return guid.toUpperCase() + String(Math.floor(Math.random() * 100000)).padStart(5, '0')
}

function handleResult(rawList) {
  if (!Array.isArray(rawList)) return []
  const list = []
  for (const item of rawList) {
    if (!item?.file?.media_mid) continue
    const file = item.file
    const types = []
    const _types = {}
    const add = (type, size) => {
      const s = sizeFormate(size)
      types.push({ type, size: s })
      _types[type] = { size: s }
    }
    if (file.size_128mp3 !== 0) add('128k', file.size_128mp3)
    if (file.size_320mp3 !== 0) add('320k', file.size_320mp3)
    if (file.size_flac !== 0) add('flac', file.size_flac)
    if (file.size_hires !== 0) add('flac24bit', file.size_hires)
    const albumId = item.album?.mid ?? ''
    const albumName = item.album?.name ?? ''
    list.push({
      singer: formatSingerName(item.singer, 'name'),
      name: item.title,
      albumName,
      albumId,
      source: 'tx',
      interval: item.interval ? formatPlayTime(item.interval) : null,
      songId: item.id,
      albumMid: item.album?.mid ?? '',
      strMediaMid: file.media_mid,
      songmid: item.mid,
      img:
        albumId === '' || albumId === '空'
          ? item.singer?.length
            ? `https://y.gtimg.cn/music/photo_new/T001R500x500M000${item.singer[0].mid}.jpg`
            : ''
          : `https://y.gtimg.cn/music/photo_new/T002R500x500M000${albumId}.jpg`,
      types,
      _types,
      typeUrl: {},
    })
  }
  return list
}

export async function searchTx(str, page = 1, limit = 30, { timeout = 8000 } = {}) {
  const data = {
    comm: {
      _channelid: '0',
      _os_version: '6.2.9200-2',
      ct: '19',
      cv: '2151',
      guid: '1F70E520B2EAA7D25E11760783C53CA9',
      patch: '118',
      psrf_access_token_expiresAt: 0,
      psrf_qqaccess_token: '',
      psrf_qqopenid: '',
      psrf_qqunionid: '',
      tmeAppID: 'qqmusic',
      tmeLoginType: 0,
      uin: '0',
      wid: '7223299733393904640',
    },
    'music.search.SearchCgiService': {
      module: 'music.search.SearchCgiService',
      method: 'DoSearchForQQMusicDesktop',
      param: {
        grp: 1,
        num_per_page: limit,
        page_num: page,
        query: str,
        remoteplace: 'txt.newclient.top',
        search_type: 0,
        searchid: getSearchId(),
      },
    },
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const text = JSON.stringify(data)
      const sign = zzcSign(text)
      const { json } = await httpFetchJson(`https://u.y.qq.com/cgi-bin/musics.fcg?sign=${sign}`, {
        method: 'POST',
        headers: { 'User-Agent': 'QQMusic 14090508(android 12)' },
        body: data,
        timeout,
      })
      const req = json?.['music.search.SearchCgiService'] ?? json?.req
      if (!json || json.code !== 0 || !req || req.code !== 0) throw new Error('QQ 音乐搜索失败')
      const raw = req.data?.song?.list ?? req.data?.body?.song?.list ?? []
      const list = handleResult(raw)
      const total = Number(req.data?.meta?.sum ?? req.data?.body?.meta?.sum ?? list.length) || list.length
      return { list, total, allPage: Math.ceil(total / limit), limit, source: 'tx' }
    } catch (err) {
      if (attempt >= 2) throw err
      await sleep(200)
    }
  }
  throw new Error('QQ 音乐搜索失败')
}
