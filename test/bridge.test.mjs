import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 4600 + Math.floor(Math.random() * 300)
const USER = 'testuser'
const PASSWORD = 'testpass'
const BASE = `http://127.0.0.1:${PORT}`
const SOURCE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-bridge-src-'))

const md5 = (s) => createHash('md5').update(s).digest('hex')
const salt = 'abcdef0123456789'
const token = md5(`${PASSWORD}${salt}`)

function apiUrl(method, params = {}) {
  const u = new URL(`/rest/${method}.view`, BASE)
  u.searchParams.set('u', USER)
  u.searchParams.set('t', token)
  u.searchParams.set('s', salt)
  u.searchParams.set('v', '1.16.1')
  u.searchParams.set('c', 'TrackFerry')
  u.searchParams.set('f', 'json')
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) u.searchParams.set(k, String(v))
  }
  return u.toString()
}

async function waitForHealth(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/health`)
      if (r.ok) return await r.json()
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('bridge did not start in time')
}

async function call(method, params) {
  const r = await fetch(apiUrl(method, params))
  const j = await r.json()
  return { status: r.status, body: j['subsonic-response'] }
}

const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: '127.0.0.1',
    SUBSONIC_USER: USER,
    SUBSONIC_PASSWORD: PASSWORD,
    LX_SOURCE_FILE: path.join(ROOT, 'test/fixtures/mock-source.js'),
    LX_SOURCE_DIR: SOURCE_DIR,
    BRIDGE_MOCK_SEARCH: '1',
    LOG_LEVEL: 'info',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let logs = ''
child.stdout.on('data', (d) => (logs += d))
child.stderr.on('data', (d) => (logs += d))

function stop() {
  if (!child.killed) child.kill('SIGTERM')
}
process.on('exit', stop)

try {
  const health = await waitForHealth()
  assert.equal(health.ok, true)
  assert.equal(health.enabledSources.length, 5)
  console.log('✓ health', health.enabledSources.join(','))

  // 鉴权失败
  const bad = await fetch(
    `${BASE}/rest/ping.view?u=${USER}&t=deadbeef&s=${salt}&v=1.16.1&c=TrackFerry&f=json`,
  ).then((r) => r.json())
  assert.equal(bad['subsonic-response'].status, 'failed')
  assert.equal(bad['subsonic-response'].error.code, 40)
  console.log('✓ auth failure -> code 40')

  const ping = await call('ping')
  assert.equal(ping.body.status, 'ok')
  assert.equal(ping.body.type, 'lxbridge')
  console.log('✓ ping')

  const search = await call('search3', { query: '晴天', songCount: 5, songOffset: 0, artistCount: 0, albumCount: 0 })
  assert.equal(search.body.status, 'ok')
  const songs = search.body.searchResult3.song
  assert.equal(songs.length, 5)
  assert.ok(songs[0].id && songs[0].title.includes('晴天'))
  assert.ok(songs.every((s) => s.id.length <= 160), 'song IDs must stay short for TrackFerry online keys')
  assert.equal(songs[0].isDir, false)
  assert.equal(songs[0].isLocal, false)
  assert.ok(songs[0].path.startsWith('kw/') || songs[0].path.startsWith('wy/'))
  assert.ok(songs[0].coverArt)
  console.log('✓ search3 songs', songs[0].title, '->', songs[0].id.slice(0, 32) + '…')

  const albums = await call('search3', { query: '晴天', songCount: 0, albumCount: 5, artistCount: 0 })
  assert.ok(albums.body.searchResult3.album.length > 0)
  const albumId = albums.body.searchResult3.album[0].id
  console.log('✓ search3 albums', albums.body.searchResult3.album.length)

  const artists = await call('search3', { query: '晴天', songCount: 0, albumCount: 0, artistCount: 5 })
  assert.ok(artists.body.searchResult3.artist.length > 0)
  const artistId = artists.body.searchResult3.artist[0].id
  console.log('✓ search3 artists', artists.body.searchResult3.artist.length)

  const album = await call('getAlbum', { id: albumId })
  assert.equal(album.body.status, 'ok')
  assert.ok(album.body.album.song.length > 0)
  console.log('✓ getAlbum songs', album.body.album.song.length)

  const artist = await call('getArtist', { id: artistId })
  assert.equal(artist.body.status, 'ok')
  assert.ok(artist.body.artist.album.length > 0)
  console.log('✓ getArtist albums', artist.body.artist.album.length)

  const song = await call('getSong', { id: songs[0].id })
  assert.equal(song.body.song.id, songs[0].id)
  console.log('✓ getSong')

  // stream (TrackFerry 会先要 320k MP3)
  const streamUrl = apiUrl('stream', { id: songs[0].id, format: 'mp3', maxBitRate: 320, estimateContentLength: 'true' })
  const streamResp = await fetch(streamUrl)
  assert.equal(streamResp.status, 200)
  const audioBuf = Buffer.from(await streamResp.arrayBuffer())
  assert.equal(streamResp.headers.get('content-type'), 'audio/wav')
  assert.ok(audioBuf.length > 1000)
  assert.equal(audioBuf.subarray(0, 4).toString(), 'RIFF')
  console.log('✓ stream 200', audioBuf.length, 'bytes')

  // raw + Range（TrackFerry Trust 探测）
  const rawResp = await fetch(apiUrl('stream', { id: songs[0].id, format: 'raw', maxBitRate: 0 }), {
    headers: { Range: 'bytes=0-3' },
  })
  assert.equal(rawResp.status, 206)
  const rawHead = Buffer.from(await rawResp.arrayBuffer())
  assert.equal(rawHead.toString(), 'RIFF')
  console.log('✓ stream raw Range 206')

  const coverResp = await fetch(apiUrl('getCoverArt', { id: songs[0].coverArt, size: 100 }))
  assert.equal(coverResp.status, 200)
  assert.equal(coverResp.headers.get('content-type'), 'image/png')
  console.log('✓ getCoverArt')

  const lyrics = await call('getLyricsBySongId', { id: songs[0].id })
  assert.equal(lyrics.body.status, 'ok')
  console.log('✓ getLyricsBySongId')

  // ---------- 调试 Web ----------
  const debugUnauth = await fetch(`${BASE}/debug`)
  assert.equal(debugUnauth.status, 401)
  assert.ok((debugUnauth.headers.get('www-authenticate') || '').startsWith('Basic'))
  console.log('✓ /debug requires Basic auth')

  const basic = 'Basic ' + Buffer.from(`${USER}:${PASSWORD}`).toString('base64')
  const debugWrong = await fetch(`${BASE}/debug`, {
    headers: { Authorization: 'Basic ' + Buffer.from(`${USER}:wrong`).toString('base64') },
  })
  assert.equal(debugWrong.status, 401)

  const debugPage = await fetch(`${BASE}/debug`, { headers: { Authorization: basic } })
  assert.equal(debugPage.status, 200)
  const html = await debugPage.text()
  assert.ok(html.includes('LX → Subsonic 调试台'))
  assert.ok(html.includes('id="search-form"'))
  assert.ok(html.includes('id="audio"'))
  console.log('✓ /debug page served')

  const sessionResp = await fetch(`${BASE}/debug/api/session`, { headers: { Authorization: basic } })
  assert.equal(sessionResp.status, 200)
  const session = await sessionResp.json()
  assert.equal(session.ok, true)
  assert.equal(session.auth.u, USER)
  assert.ok(session.auth.t && session.auth.s)
  assert.equal(session.enabledSources.length, 5)
  assert.ok(Array.isArray(session.alerts) && session.alerts.length > 0)
  assert.ok(session.alerts[0].updateUrl === 'https://example.com/mock-source')

  const pingUrl = new URL('/rest/ping.view', BASE)
  for (const [k, v] of Object.entries(session.auth)) pingUrl.searchParams.set(k, v)
  pingUrl.searchParams.set('f', 'json')
  const ping2 = await fetch(pingUrl).then((r) => r.json())
  assert.equal(ping2['subsonic-response'].status, 'ok')
  console.log('✓ /debug/api/session token works')

  const alertsResp = await fetch(`${BASE}/debug/api/alerts?limit=20`, { headers: { Authorization: basic } })
  assert.equal(alertsResp.status, 200)
  const alertsData = await alertsResp.json()
  assert.equal(alertsData.ok, true)
  assert.ok(alertsData.alerts.some((a) => a.script === 'Mock Source' && a.log.includes('Mock Source v2.0.0') && a.updateUrl === 'https://example.com/mock-source'))
  assert.ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(alertsData.alerts[0].local || ''))
  console.log('✓ /debug/api/alerts', alertsData.alerts.length, 'alert(s)')

  const logsResp = await fetch(`${BASE}/debug/api/logs?limit=50`, { headers: { Authorization: basic } })
  assert.equal(logsResp.status, 200)
  const logsData = await logsResp.json()
  assert.ok(Array.isArray(logsData.entries) && logsData.entries.length > 0)
  assert.ok(logsData.entries.some((e) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(e.local || '')))
  console.log('✓ /debug/api/logs', logsData.entries.length, 'entries', logsData.entries.at(-1).local)

  const warnOnly = await fetch(`${BASE}/debug/api/logs?level=warn`, { headers: { Authorization: basic } }).then((r) => r.json())
  assert.ok(warnOnly.entries.every((e) => ['warn', 'error'].includes(e.level)))
  const onlyMock = await fetch(`${BASE}/debug/api/logs?q=mock`, { headers: { Authorization: basic } }).then((r) => r.json())
  assert.ok(onlyMock.entries.every((e) => e.message.toLowerCase().includes('mock')))
  assert.ok(Array.isArray(onlyMock.failureSummary))
  console.log('✓ /debug/api/logs filters (level/q)')

  const clearResp = await fetch(`${BASE}/debug/api/clear-cache`, {
    method: 'POST',
    headers: { Authorization: basic },
  })
  const cleared = await clearResp.json()
  assert.equal(cleared.ok, true)
  assert.ok(cleared.cleared && typeof cleared.cleared.urls === 'number')
  console.log('✓ /debug/api/clear-cache', JSON.stringify(cleared.cleared))

  // ---------- 调试 Web 音源管理 ----------
  const fixtureContent = fs.readFileSync(path.join(ROOT, 'test/fixtures/mock-source.js'), 'utf8')
  const postJson = async (pathname, body) => {
    const resp = await fetch(`${BASE}${pathname}`, {
      method: 'POST',
      headers: { Authorization: basic, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = await resp.json().catch(() => ({}))
    return { status: resp.status, data }
  }

  // 粘贴 JS 内容添加
  const addPaste = await postJson('/debug/api/sources/add', {
    filename: 'pasted-test.js',
    content: fixtureContent,
  })
  assert.equal(addPaste.status, 200)
  assert.equal(addPaste.data.ok, true)
  assert.equal(addPaste.data.script.file, 'pasted-test.js')
  assert.equal(addPaste.data.script.managed, true)
  assert.equal(addPaste.data.script.inited, true)
  assert.equal(addPaste.data.scripts.length, 2)
  assert.ok(fs.existsSync(path.join(SOURCE_DIR, 'pasted-test.js')))
  console.log('✓ sources/add via JS content')

  // 同名且未勾选覆盖 -> 409
  const addDup = await postJson('/debug/api/sources/add', {
    filename: 'pasted-test.js',
    content: fixtureContent,
  })
  assert.equal(addDup.status, 409)
  assert.equal(addDup.data.error, 'exists')

  // 同名覆盖
  const addOverwrite = await postJson('/debug/api/sources/add', {
    filename: 'pasted-test.js',
    content: fixtureContent,
    overwrite: true,
  })
  assert.equal(addOverwrite.status, 200)
  assert.equal(addOverwrite.data.scripts.length, 2)
  console.log('✓ sources/add duplicate 409 + overwrite')

  // 链接添加（使用桥接自带的测试脚本）
  const addUrl = await postJson('/debug/api/sources/add', {
    url: `${BASE}/mock/source.js`,
    filename: 'url-test.js',
  })
  assert.equal(addUrl.status, 200)
  assert.equal(addUrl.data.ok, true)
  assert.equal(addUrl.data.script.file, 'url-test.js')
  assert.equal(addUrl.data.script.inited, true)
  assert.ok(addUrl.data.script.sources.includes('kw'))
  assert.equal(addUrl.data.scripts.length, 3)
  console.log('✓ sources/add via URL')

  // 坏脚本：初始化失败应回滚，不留下文件
  const addBroken = await postJson('/debug/api/sources/add', {
    filename: 'broken.js',
    content: 'throw new Error("boom")',
  })
  assert.equal(addBroken.status, 400)
  assert.equal(addBroken.data.ok, false)
  assert.ok(!fs.existsSync(path.join(SOURCE_DIR, 'broken.js')))
  console.log('✓ sources/add broken script rolled back')

  // 路径穿越文件名应被清理到源目录内
  const addTrav = await postJson('/debug/api/sources/add', {
    filename: '../evil.js',
    content: fixtureContent,
  })
  assert.equal(addTrav.status, 200)
  assert.ok(fs.existsSync(path.join(SOURCE_DIR, 'evil.js')))
  assert.ok(!fs.existsSync(path.resolve(SOURCE_DIR, '..', 'evil.js')))
  console.log('✓ sources/add filename sanitized')

  // 列表接口
  const sourcesResp = await fetch(`${BASE}/debug/api/sources`, { headers: { Authorization: basic } })
  const sourcesData = await sourcesResp.json()
  assert.equal(sourcesData.ok, true)
  assert.equal(sourcesData.scripts.length, 4)
  console.log('✓ /debug/api/sources', sourcesData.scripts.map((s) => s.file).join(', '))

  // 删除
  for (const file of ['pasted-test.js', 'url-test.js', 'evil.js']) {
    const del = await postJson('/debug/api/sources/delete', { file })
    assert.equal(del.status, 200)
    assert.equal(del.data.ok, true)
    assert.ok(!fs.existsSync(path.join(SOURCE_DIR, file)))
  }
  const afterDelete = await fetch(`${BASE}/debug/api/sources`, { headers: { Authorization: basic } }).then((r) => r.json())
  assert.equal(afterDelete.scripts.length, 1)
  console.log('✓ sources/delete')

  // ---------- 账号：改密码 / 重置码 ----------
  const acct = await fetch(`${BASE}/debug/api/account`, { headers: { Authorization: basic } }).then((r) => r.json())
  assert.equal(acct.ok, true)
  assert.equal(acct.user, USER)
  console.log('✓ /debug/api/account', acct.user)

  const badChange = await fetch(`${BASE}/debug/api/account/password`, {
    method: 'POST',
    headers: { Authorization: basic, 'Content-Type': 'application/json' },
    body: JSON.stringify({ currentPassword: 'wrong', newPassword: 'whatever123' }),
  })
  assert.equal(badChange.status, 400)

  const newPass = '{{A2A_e7228f9b8fb8a2cf3f8c76f6db9c1aef}}'
  const changed = await fetch(`${BASE}/debug/api/account/password`, {
    method: 'POST',
    headers: { Authorization: basic, 'Content-Type': 'application/json' },
    body: JSON.stringify({ currentPassword: PASSWORD, newPassword: newPass }),
  }).then((r) => r.json())
  assert.equal(changed.ok, true)
  const basic2 = 'Basic ' + Buffer.from(`${USER}:${newPass}`).toString('base64')
  assert.equal((await fetch(`${BASE}/debug/api/account`, { headers: { Authorization: basic2 } })).status, 200)
  assert.equal((await fetch(`${BASE}/debug/api/account`, { headers: { Authorization: basic } })).status, 401)
  // 令牌也要用新密码
  const salt2 = 'feedfacecafebeef'
  const token2 = md5(`${newPass}${salt2}`)
  const pingNew = await fetch(`${BASE}/rest/ping.view?u=${USER}&t=${token2}&s=${salt2}&v=1.16.1&c=t&f=json`).then((r) => r.json())
  assert.equal(pingNew['subsonic-response'].status, 'ok')
  console.log('✓ 修改密码（Basic + Subsonic 令牌都跟着变）')

  const gen = await fetch(`${BASE}/debug/api/account/reset-code`, { method: 'POST', headers: { Authorization: basic2 } }).then((r) => r.json())
  assert.equal(gen.ok, true)
  const data = JSON.parse(fs.readFileSync(path.join(SOURCE_DIR, 'reset-code.json'), 'utf8'))
  const resetPass = 'reset1234'
  // 未登录即可用重置码重置
  const reset = await fetch(`${BASE}/debug/api/account/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: data.code, newPassword: resetPass }),
  }).then((r) => r.json())
  assert.equal(reset.ok, true)
  const basic3 = 'Basic ' + Buffer.from(`${USER}:${resetPass}`).toString('base64')
  assert.equal((await fetch(`${BASE}/debug/api/account`, { headers: { Authorization: basic3 } })).status, 200)
  assert.equal((await fetch(`${BASE}/debug/api/account`, { headers: { Authorization: basic2 } })).status, 401)
  // 重置码只能用一次
  const again = await fetch(`${BASE}/debug/api/account/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: data.code, newPassword: 'whatever123' }),
  })
  assert.equal(again.status, 400)
  console.log('✓ 忘记密码（重置码一次性，未登录可重置）')

  console.log('\nALL TESTS PASSED')
} catch (err) {
  console.error('\nTEST FAILED:', err)
  console.error('--- bridge logs ---\n' + logs)
  process.exitCode = 1
} finally {
  stop()
  try {
    fs.rmSync(SOURCE_DIR, { recursive: true, force: true })
  } catch {}
}
