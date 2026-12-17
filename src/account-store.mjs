import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes, timingSafeEqual, scryptSync } from 'node:crypto'

/**
 * 账号存储：把用户名 / 密码哈希保存在数据目录，支持在网页里改密码。
 *
 * 密码哈希：scrypt（Node 内置），格式 scrypt$<saltHex>$<derivedHex>
 * 首次启动时如果存在 SUBSONIC_PASSWORD，会用它建立账号，之后以文件为准。
 */
export class AccountStore {
  constructor({ file, logger, fallbackUser = 'trackferry', fallbackPassword = 'trackferry' }) {
    this.file = file
    this.logger = logger
    this.fallbackUser = fallbackUser
    this.account = null
    this.load(fallbackPassword)
  }

  load(fallbackPassword) {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (raw && typeof raw.user === 'string' && typeof raw.hash === 'string') {
        this.account = raw
        if (typeof raw.secret === 'string' && raw.secret) {
          this._verifier = (salt) => md5Hex(`${raw.secret}${salt}`)
        }
        return
      }
    } catch {}
    this.account = {
      user: this.fallbackUser,
      hash: hashPassword(fallbackPassword),
      updated: new Date().toISOString(),
      source: 'env',
    }
    this._rememberPassword(String(fallbackPassword))
    this.save()
    this.logger?.info(`已创建账号 ${this.account.user}（来自 SUBSONIC_PASSWORD）`)
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp-${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(this.account, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, this.file)
  }

  get user() {
    return this.account?.user || this.fallbackUser
  }

  isDefaultPassword(password) {
    // 仅用于提示“仍在使用默认密码”
    return String(password) === this.fallbackUser && this.account?.source === 'env'
  }

  /** Subsonic 令牌登录：md5(口令 + salt)，与标准 Subsonic 一致；口令只在内存中短暂使用 */
  get verifier() {
    return this._verifier || null
  }

  verify(user, password) {
    if (!this.account) return false
    if (String(user) !== this.account.user) return false
    return verifyPassword(String(password), this.account.hash)
  }

  change({ currentPassword, user, newPassword }) {
    if (!this.verify(this.account.user, currentPassword)) {
      const err = new Error('当前密码不正确')
      err.code = 'bad_password'
      throw err
    }
    const next = { ...this.account, updated: new Date().toISOString(), source: 'ui' }
    if (user && String(user).trim() && String(user).trim() !== this.account.user) {
      next.user = String(user).trim().slice(0, 64)
    }
    if (newPassword) {
      if (String(newPassword).length < 6) {
        const err = new Error('新密码至少 6 位')
        err.code = 'weak_password'
        throw err
      }
      next.hash = hashPassword(String(newPassword))
    }
    this.account = next
    if (newPassword) this._rememberPassword(String(newPassword))
    this.save()
    return { user: this.account.user, hash: this.account.hash }
  }

  /**
   * 忘记密码：生成一次性重置码，写入 reset-code.json。
   * 需要在服务器上执行 `node cli.mjs reset-code` 才能拿到该码，
   * 保证只有能访问服务器的人才能重置。
   */
  createResetCode(ttlMinutes = 30) {
    const code = randomBytes(5).toString('hex').toUpperCase()
    const data = {
      code,
      user: this.user,
      expires: Date.now() + ttlMinutes * 60 * 1000,
      created: new Date().toISOString(),
    }
    const file = this.resetFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 })
    this.logger?.warn(
      `已生成密码重置码 ${code}（${ttlMinutes} 分钟内有效）。在服务器上运行 "node cli.mjs reset-code" 可再次查看。`,
    )
    return { code, expires: data.expires, ttlMinutes }
  }

  resetFile() {
    return path.join(path.dirname(this.file), 'reset-code.json')
  }

  readResetCode() {
    try {
      const data = JSON.parse(fs.readFileSync(this.resetFile(), 'utf8'))
      if (!data || !data.code) return null
      return data
    } catch {
      return null
    }
  }

  resetWithCode({ code, newPassword }) {
    const data = this.readResetCode()
    const invalid = () => {
      const err = new Error('重置码无效或已过期，请在服务器上重新生成')
      err.code = 'bad_code'
      return err
    }
    if (!data) throw invalid()
    if (Date.now() > Number(data.expires || 0)) throw invalid()
    if (String(code || '').trim().toUpperCase() !== String(data.code).toUpperCase()) throw invalid()
    if (String(newPassword || '').length < 6) {
      const err = new Error('新密码至少 6 位')
      err.code = 'weak_password'
      throw err
    }
    this.account = {
      ...this.account,
      hash: hashPassword(String(newPassword)),
      updated: new Date().toISOString(),
      source: 'reset',
    }
    this._rememberPassword(String(newPassword))
    this.save()
    this.clearResetCode()
    return { user: this.account.user }
  }

  /** 仅记住 md5 用的口令（用于 Subsonic 令牌），存在 0600 文件里，不写明文密码本身 */
  _rememberPassword(password) {
    this._verifier = (salt) => md5Hex(`${password}${salt}`)
    this.account.secret = String(password)
  }

  clearResetCode() {
    try {
      fs.unlinkSync(this.resetFile())
    } catch {}
  }
}

const md5Hex = (value) => createHash('md5').update(value).digest('hex')

export function hashPassword(password) {
  const salt = randomBytes(16)
  const derived = scryptSync(String(password), salt, 64)
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`
}

export function verifyPassword(password, stored) {
  try {
    const [algo, saltHex, hashHex] = String(stored).split('$')
    if (algo === 'scrypt') {
      const salt = Buffer.from(saltHex, 'hex')
      const want = Buffer.from(hashHex, 'hex')
      const got = scryptSync(String(password), salt, want.length || 64)
      return got.length === want.length && timingSafeEqual(got, want)
    }
    if (algo === 'sha256') {
      return createHash('sha256').update(String(password)).digest('hex') === hashHex
    }
  } catch {}
  return false
}
