import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const HTML_PATH = new URL('./debug-ui.html', import.meta.url)
const HTML = fs.readFileSync(HTML_PATH, 'utf8')
const MAX_SOURCE_BYTES = 2 * 1024 * 1024
const MAX_BODY_BYTES = 5 * 1024 * 1024

const md5 = (s) => createHash('md5').update(s).digest('hex')

function safeEqual(a, b) {
  const ha = createHash('sha256').update(String(a)).digest()
  const hb = createHash('sha256').update(String(b)).digest()
  return timingSafeEqual(ha, hb)
}

function checkBasicAuth(req, config) {
  const header = req.headers.authorization || ''
  if (!header.startsWith('Basic ')) return false
  try {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8')
    const idx = decoded.indexOf(':')
    if (idx < 0) return false
    const user = decoded.slice(0, idx)
    const pass = decoded.slice(idx + 1)
    if (config.account) return config.account.verify(user, pass)
    return safeEqual(user, config.user) && safeEqual(pass, config.password)
  } catch {
    return false
  }
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function httpError(status, message, code = '') {
  const err = new Error(message)
  err.status = status
  err.code = code
  return err
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) throw httpError(413, '请求体过大')
    chunks.push(chunk)
  }
  if (!size) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw httpError(400, '请求体不是合法 JSON')
  }
}

function isInside(parent, file) {
  const rel = path.relative(path.resolve(parent), path.resolve(file))
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function sanitizeScriptName(name, fallback = 'source.js') {
  let base = path.basename(String(name || '').trim() || fallback)
  base = base
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
  if (!base) base = fallback
  if (!/\.js$/i.test(base)) base += '.js'
  if (base.length > 120) base = base.slice(0, 117) + '.js'
  return base
}

function describeScripts(service, config) {
  return service.runtime.instances.map((i) => {
    let size = 0
    let mtime = null
    try {
      const st = fs.statSync(i.file)
      size = st.size
      mtime = st.mtimeMs
    } catch {}
    const base = path.basename(i.file)
    const managed = isInside(config.sourceDir, i.file)
    return {
      name: i.label,
      version: i.meta.version,
      file: managed ? base : `${path.basename(path.dirname(i.file))}/${base}`,
      baseFile: base,
      managed,
      inited: i.inited,
      error: i.initError,
      sources: Object.keys(i.sources),
      qualities: Object.fromEntries(
        Object.entries(i.sources).map(([id, src]) => [id, src.qualitys]),
      ),
      size,
      mtime,
    }
  })
}

async function fetchScriptFromUrl(rawUrl) {
  let u
  try {
    u = new URL(String(rawUrl || '').trim())
  } catch {
    throw httpError(400, '链接格式不正确')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw httpError(400, '只支持 http:// 或 https:// 链接')
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const resp = await fetch(u, {
      headers: { 'User-Agent': 'lx-subsonic-bridge/1.0' },
      redirect: 'follow',
      signal: controller.signal,
    })
    if (!resp.ok) throw httpError(400, `下载脚本失败：HTTP ${resp.status}`)
    const len = Number(resp.headers.get('content-length') || 0)
    if (len && len > MAX_SOURCE_BYTES) throw httpError(400, '脚本超过 2MB 限制')
    const text = await resp.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_SOURCE_BYTES) {
      throw httpError(400, '脚本超过 2MB 限制')
    }
    const trimmed = text.trim()
    if (!trimmed) throw httpError(400, '链接返回空内容')
    if (/^<(!doctype|html|\?xml)/i.test(trimmed)) {
      throw httpError(400, '链接返回的不是 JavaScript 脚本')
    }
    const urlName = path.basename(u.pathname)
    return { content: text, filename: urlName || '' }
  } catch (err) {
    if (err.status) throw err
    throw httpError(400, `下载脚本失败：${err.name === 'AbortError' ? '超时' : err.message}`)
  } finally {
    clearTimeout(timer)
  }
}

export function createDebugHandler({ config, service, logger, startedAt }) {
  async function addSource(req, res) {
    let body
    try {
      body = await readJsonBody(req)
    } catch (err) {
      return sendJson(res, err.status || 400, { ok: false, error: 'bad_request', message: err.message })
    }

    const overwrite = body.overwrite === true
    let content = ''
    let rawName = ''
    let sourceKind = 'content'

    try {
      if (typeof body.content === 'string' && body.content.trim()) {
        content = body.content
        rawName = typeof body.filename === 'string' ? body.filename : ''
        sourceKind = 'content'
      } else if (typeof body.url === 'string' && body.url.trim()) {
        const fetched = await fetchScriptFromUrl(body.url)
        content = fetched.content
        rawName = (typeof body.filename === 'string' && body.filename.trim()) || fetched.filename
        sourceKind = 'url'
      } else {
        throw httpError(400, '请提供 JS 内容或脚本链接')
      }

      if (Buffer.byteLength(content, 'utf8') > MAX_SOURCE_BYTES) {
        throw httpError(400, '脚本超过 2MB 限制')
      }
      if (!rawName) rawName = `${sourceKind === 'url' ? 'url' : 'pasted'}-${Date.now()}.js`
      const fileName = sanitizeScriptName(rawName, `${sourceKind === 'url' ? 'url' : 'pasted'}-${Date.now()}.js`)

      try {
        fs.mkdirSync(config.sourceDir, { recursive: true })
      } catch (err) {
        throw httpError(500, `无法创建音源目录：${err.message}`)
      }
      const target = path.join(config.sourceDir, fileName)
      if (!isInside(config.sourceDir, target)) throw httpError(400, '文件名不合法')

      let backup = null
      if (fs.existsSync(target)) {
        if (!overwrite) {
          throw httpError(409, `同名脚本 ${fileName} 已存在，请勾选“同名覆盖”或换一个文件名`, 'exists')
        }
        backup = fs.readFileSync(target, 'utf8')
        service.runtime.removeFile(target)
      }

      fs.writeFileSync(target, content, 'utf8')
      const inst = await service.runtime.loadFile(target)
      service.runtime.rebuildCapabilities()

      if (!inst.inited || inst.initError || Object.keys(inst.sources).length === 0) {
        const reason = inst.initError || '脚本没有声明任何可用的音乐平台'
        service.runtime.removeFile(target)
        if (backup !== null) {
          fs.writeFileSync(target, backup, 'utf8')
          const oldInst = await service.runtime.loadFile(target)
          service.runtime.rebuildCapabilities()
          if (oldInst.inited && !oldInst.initError) service.refreshSources()
        } else {
          try {
            fs.unlinkSync(target)
          } catch {}
        }
        return sendJson(res, 400, {
          ok: false,
          error: 'init_failed',
          message: `音源脚本初始化失败：${reason}`,
        })
      }

      service.refreshSources()
      const script = describeScripts(service, config).find((s) => s.file === fileName)
      logger.info(`调试台添加音源 ${fileName}（${Object.keys(inst.sources).join(', ')}）`)
      return sendJson(res, 200, {
        ok: true,
        script,
        scripts: describeScripts(service, config),
        enabledSources: service.enabledSources,
        capabilities: service.runtime.capabilities(),
      })
    } catch (err) {
      return sendJson(res, err.status || 500, {
        ok: false,
        error: err.code || 'add_failed',
        message: err.message || '添加音源失败',
      })
    }
  }

  async function deleteSource(req, res) {
    let body
    try {
      body = await readJsonBody(req)
    } catch (err) {
      return sendJson(res, err.status || 400, { ok: false, error: 'bad_request', message: err.message })
    }
    const fileName = path.basename(String(body.file || '').trim())
    if (!fileName || !/\.js$/i.test(fileName)) {
      return sendJson(res, 400, { ok: false, error: 'bad_request', message: '文件名不合法' })
    }
    const target = path.join(config.sourceDir, fileName)
    if (!isInside(config.sourceDir, target)) {
      return sendJson(res, 400, { ok: false, error: 'bad_request', message: '文件名不合法' })
    }
    if (!fs.existsSync(target)) {
      return sendJson(res, 404, { ok: false, error: 'not_found', message: '脚本不存在' })
    }
    try {
      service.runtime.removeFile(target)
      fs.unlinkSync(target)
      service.refreshSources()
      logger.info(`调试台删除音源 ${fileName}`)
      return sendJson(res, 200, {
        ok: true,
        deleted: fileName,
        scripts: describeScripts(service, config),
        enabledSources: service.enabledSources,
        capabilities: service.runtime.capabilities(),
      })
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: 'delete_failed', message: err.message })
    }
  }

  return async function handleDebug(req, res) {
    const url = new URL(req.url || '/debug', 'http://localhost')
    const pathname = url.pathname

    // 忘记密码：凭服务器上生成的重置码即可重置，不需要已登录
    if (pathname === '/debug/api/account/reset' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        return sendJson(res, err.status || 400, { ok: false, error: 'bad_request', message: err.message })
      }
      try {
        const r = config.account.resetWithCode({
          code: String(body.code || ''),
          newPassword: String(body.newPassword || ''),
        })
        config.user = r.user
        config.passwordIsDefault = false
        logger.warn(`通过重置码修改了 ${r.user} 的密码`)
        return sendJson(res, 200, { ok: true, user: r.user })
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.code || 'failed', message: err.message })
      }
    }

    if (!checkBasicAuth(req, config)) {
      res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="lx-subsonic-bridge debug", charset="UTF-8"',
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      res.end('需要登录：使用 SUBSONIC_USER / SUBSONIC_PASSWORD')
      return
    }

    if (pathname === '/debug' || pathname === '/debug/') {
      const body = Buffer.from(HTML)
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      })
      res.end(req.method === 'HEAD' ? undefined : body)
      return
    }

    if (pathname === '/debug/api/session') {
      const salt = randomBytes(8).toString('hex')
      const token = config.account?.verifier ? config.account.verifier(salt) : md5(config.password + salt)
      const caps = service.runtime.capabilities()
      return sendJson(res, 200, {
        ok: true,
        name: 'lx-subsonic-bridge',
        version: '1.0.0',
        uptime_s: Math.round((Date.now() - startedAt) / 1000),
        endpoint: '/rest',
        user: config.user,
        auth: { u: config.user, t: token, s: salt, v: '1.16.1', c: 'TrackFerry-Debug' },
        enabledSources: service.enabledSources,
        capabilities: caps,
        scripts: describeScripts(service, config),
        alerts: service.runtime.getAlerts(20),
        failures: service.runtime.failureSummary ? service.runtime.failureSummary() : [],
        settings: {
          maxQuality: config.maxQuality,
          searchTimeoutMs: config.searchTimeoutMs,
          urlCacheTtlMs: config.urlCacheTtlMs,
          mockSearch: config.mockSearch,
          logLevel: config.logLevel,
          defaultPassword: config.passwordIsDefault,
        },
      })
    }

    if (pathname === '/debug/api/sources' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        scripts: describeScripts(service, config),
        enabledSources: service.enabledSources,
        capabilities: service.runtime.capabilities(),
      })
    }

    if (pathname === '/debug/api/sources/add' && req.method === 'POST') {
      return addSource(req, res)
    }

    if (pathname === '/debug/api/sources/delete' && req.method === 'POST') {
      return deleteSource(req, res)
    }

    if (pathname === '/debug/api/account' && req.method === 'GET') {
      const reset = config.account?.readResetCode?.() || null
      return sendJson(res, 200, {
        ok: true,
        user: config.user,
        source: config.account?.account?.source || 'env',
        updated: config.account?.account?.updated || null,
        resetPending: !!reset && Date.now() < Number(reset.expires || 0),
        resetExpires: reset && Date.now() < Number(reset.expires || 0) ? reset.expires : null,
        defaultPassword: !!config.passwordIsDefault,
      })
    }

    if (pathname === '/debug/api/account/password' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        return sendJson(res, err.status || 400, { ok: false, error: 'bad_request', message: err.message })
      }
      try {
        const r = config.account.change({
          currentPassword: String(body.currentPassword || ''),
          user: typeof body.user === 'string' ? body.user : undefined,
          newPassword: typeof body.newPassword === 'string' ? body.newPassword : undefined,
        })
        config.user = r.user
        config.passwordIsDefault = false
        logger.info(`账号已更新：用户名 ${r.user}`)
        return sendJson(res, 200, { ok: true, user: r.user })
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.code || 'failed', message: err.message })
      }
    }

    if (pathname === '/debug/api/account/reset-code' && req.method === 'POST') {
      // 只生成，不把码返回给浏览器：必须在服务器上执行 cli 才能看到
      try {
        const r = config.account.createResetCode(30)
        return sendJson(res, 200, {
          ok: true,
          expires: r.expires,
          ttlMinutes: r.ttlMinutes,
          hint: '请在服务器上运行： node cli.mjs reset-code',
        })
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: 'failed', message: err.message })
      }
    }

    if (pathname === '/debug/api/alerts' && req.method === 'GET') {
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 20), 50))
      return sendJson(res, 200, { ok: true, alerts: service.runtime.getAlerts(limit) })
    }

    if (pathname === '/debug/api/logs') {
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 200), 400))
      const level = String(url.searchParams.get('level') || '').toLowerCase()
      const q = String(url.searchParams.get('q') || '').trim().toLowerCase()
      const order = { debug: 10, info: 20, warn: 30, error: 40 }
      let entries = logger.getEntries(400)
      if (level && order[level]) entries = entries.filter((e) => (order[e.level] || 0) >= order[level])
      if (q) entries = entries.filter((e) => e.message.toLowerCase().includes(q))
      entries = entries.slice(-limit)
      return sendJson(res, 200, {
        ok: true,
        entries,
        failureSummary: service.runtime.failureSummary ? service.runtime.failureSummary() : [],
      })
    }

    if (pathname === '/debug/api/clear-cache' && req.method === 'POST') {
      const cleared = service.clearCaches()
      logger.info('调试台清空缓存', cleared)
      return sendJson(res, 200, { ok: true, cleared })
    }

    return sendJson(res, 404, { ok: false, error: 'not_found' })
  }
}
