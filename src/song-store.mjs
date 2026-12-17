import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

const KEY_FIELDS = [
  'songmid',
  'hash',
  'copyrightId',
  'strMediaMid',
  'songId',
  'albumMid',
  'albumId',
  'rid',
  'mid',
  'id',
  'name',
  'singer',
  'albumName',
]

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function keyPayload(source, info) {
  const out = { source }
  for (const field of KEY_FIELDS) {
    const value = info?.[field]
    if (value !== undefined && value !== null && value !== '') out[field] = String(value)
  }
  return JSON.stringify(out)
}

/**
 * 在线歌曲 ID 注册表。
 *
 * TrackFerry 对在线歌曲 key 有 200 字符上限（前缀 "subsonic-<id>:" 已占十几字符），
 * 不能把整段 musicInfo 塞进 ID。这里用短哈希作为 ID，把完整 musicInfo 存在本地 JSON，
 * 重启后仍能解析之前返回过的 ID。
 */
export class SongStore {
  constructor({ file, logger, max = 20000 }) {
    this.file = file
    this.logger = logger
    this.max = max
    this.map = new Map()
    this.timer = null
    this.dirty = false
    this.warned = false
    this.load()
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (raw && typeof raw === 'object') {
        for (const [id, info] of Object.entries(raw)) {
          if (typeof id === 'string' && info && typeof info === 'object') {
            this.map.set(id, info)
          }
        }
      }
    } catch {
      // 文件不存在或损坏时从空表开始
    }
  }

  key(source, info) {
    const hash = createHash('sha1').update(keyPayload(source, info)).digest('base64url').slice(0, 12)
    return `${source}_${hash}`
  }

  put(source, info) {
    const id = this.key(source, info)
    if (!this.map.has(id)) {
      this.map.set(id, clone(info))
      this.trim()
      this.scheduleSave()
    }
    return id
  }

  get(id) {
    const info = this.map.get(id)
    return info ? clone(info) : null
  }

  has(id) {
    return this.map.has(id)
  }

  trim() {
    if (this.map.size <= this.max) return
    const target = Math.floor(this.max * 0.9)
    while (this.map.size > target) {
      const first = this.map.keys().next().value
      this.map.delete(first)
    }
  }

  scheduleSave() {
    this.dirty = true
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, 300)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  flush() {
    if (!this.dirty && fs.existsSync(this.file)) return
    this.dirty = false
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp-${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.map)), 'utf8')
      fs.renameSync(tmp, this.file)
      this.warned = false
    } catch (err) {
      if (!this.warned) {
        this.warned = true
        this.logger?.warn(`保存歌曲 ID 映射失败 ${this.file}: ${err.message}`)
      }
    }
  }
}
