/**
 * @name Mock Source
 * @description 仅用于自测桥接链路的假音源
 * @version 1.0.0
 * @author lx-subsonic-bridge
 * @homepage http://localhost
 */

const { EVENT_NAMES, request, on, send } = globalThis.lx
const base = globalThis.__BRIDGE_BASE__ || 'http://127.0.0.1:4533'

const sources = {}
for (const id of ['kw', 'kg', 'tx', 'wy', 'mg']) {
  sources[id] = {
    name: `Mock ${id}`,
    type: 'music',
    actions: ['musicUrl'],
    qualitys: ['128k', '320k', 'flac'],
  }
}

on(EVENT_NAMES.request, ({ source, action, info }) => {
  if (action !== 'musicUrl') return Promise.reject(new Error(`unsupported action: ${action}`))
  return new Promise((resolve, reject) => {
    request(`${base}/mock/audio`, { method: 'get', timeout: 3000 }, (err, resp) => {
      if (err) return reject(err)
      if (resp.statusCode !== 200) return reject(new Error(`bad status: ${resp.statusCode}`))
      // span=210：返回约 3.4MB 音频，接近真实整首的大小，避免被“试听片段”判定拦截
      resolve(`${base}/mock/audio?span=210&source=${encodeURIComponent(source)}&quality=${encodeURIComponent(info.type)}`)
    })
  })
})

send(EVENT_NAMES.inited, {
  status: true,
  openDevTools: false,
  sources,
})

send(EVENT_NAMES.updateAlert, {
  log: 'Mock Source v2.0.0 已发布\n请更新后使用',
  updateUrl: 'https://example.com/mock-source',
})
