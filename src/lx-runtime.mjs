import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import zlib from 'node:zlib'
import { randomBytes, createCipheriv, createHash, publicEncrypt, constants } from 'node:crypto'
import { URL, URLSearchParams } from 'node:url'

const SOURCE_IDS = ['kw', 'kg', 'tx', 'wy', 'mg']
const QUALITY_IDS = ['128k', '320k', 'flac', 'flac24bit']
const EVENT_NAMES = { request: 'request', inited: 'inited', updateAlert: 'updateAlert' }

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/69.0.3497.100 Safari/537.36'

function parseMeta(script) {
  const head = script.slice(0, 4000)
  const pick = (key) => {
    const m = head.match(new RegExp(`@${key}\\s+([^\\r\\n*]+)`))
    return m ? m[1].trim() : ''
  }
  return {
    name: pick('name'),
    description: pick('description'),
    version: pick('version'),
    author: pick('author'),
    homepage: pick('homepage'),
    rawScript: script,
  }
}

function decodeBody(buf, encoding) {
  const enc = String(encoding || '').toLowerCase()
  if (!buf || buf.length === 0) return buf
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(buf)
    if (enc.includes('deflate')) {
      try {
        return zlib.inflateSync(buf)
      } catch {
        return zlib.inflateRawSync(buf)
      }
    }
    if (enc.includes('br')) return zlib.brotliDecompressSync(buf)
  } catch {
    // 解压失败就按原样返回
  }
  return buf
}

function buildMultipart(formData) {
  const boundary = `----lxbridge${randomBytes(8).toString('hex')}`
  const parts = []
  for (const [key, value] of Object.entries(formData || {})) {
    const values = Array.isArray(value) ? value : [value]
    for (const v of values) {
      if (v && typeof v === 'object' && (v.buffer || v instanceof Uint8Array)) {
        const buf = Buffer.from(v.buffer || v)
        parts.push(
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${key}"; filename="blob"\r\nContent-Type: application/octet-stream\r\n\r\n`,
          ),
        )
        parts.push(buf)
        parts.push(Buffer.from('\r\n'))
      } else {
        parts.push(
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${String(v ?? '')}\r\n`,
          ),
        )
      }
    }
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`))
  return { boundary, body: Buffer.concat(parts) }
}

function normalizeRequestOptions(options = {}) {
  const opts = { ...options }
  const method = String(opts.method || 'get').toUpperCase()
  const headers = {}
  for (const [k, v] of Object.entries(opts.headers || {})) {
    if (v !== undefined && v !== null) headers[k] = v
  }
  let body = null
  if (opts.formData && typeof opts.formData === 'object') {
    const mp = buildMultipart(opts.formData)
    body = mp.body
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = `multipart/form-data; boundary=${mp.boundary}`
    }
  } else if (opts.form && typeof opts.form === 'object') {
    body = Buffer.from(new URLSearchParams(opts.form).toString())
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
    }
  } else if (opts.body !== undefined && opts.body !== null) {
    const b = opts.body
    if (Buffer.isBuffer(b) || b instanceof Uint8Array) {
      body = Buffer.from(b)
    } else if (typeof b === 'string') {
      body = Buffer.from(b)
    } else {
      body = Buffer.from(JSON.stringify(b))
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/json'
      }
    }
  }
  if (body && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
    headers['Content-Length'] = String(body.length)
  }
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent')) {
    headers['User-Agent'] = DEFAULT_UA
  }
  const timeout = Math.min(Math.max(Number(opts.timeout) || 60000, 1), 60000)
  return { method, headers, body, timeout }
}

/**
 * 按 LX Music 预加载脚本的行为实现 lx.request。
 * 返回取消函数，取消函数带 .abort 方法。
 */
function createRequest() {
  return function request(url, options, callback) {
    let parsed
    try {
      parsed = new URL(String(url))
    } catch (err) {
      queueMicrotask(() => callback && callback.call(undefined, err, null, null))
      return () => {}
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      const err = new Error(`Unsupported protocol: ${parsed.protocol}`)
      queueMicrotask(() => callback && callback.call(undefined, err, null, null))
      return () => {}
    }

    let aborted = false
    let finished = false
    let currentReq = null
    let currentRes = null
    const normalized = normalizeRequestOptions(options)
    const timeout = normalized.timeout

    const cancel = () => {
      if (aborted) return
      aborted = true
      try {
        currentRes?.destroy()
      } catch {}
      try {
        currentReq?.destroy()
      } catch {}
    }
    cancel.abort = cancel

    const fail = (err) => {
      if (finished) return
      finished = true
      if (callback) {
        try {
          callback.call(undefined, err, null, null)
        } catch {}
      }
    }

    const go = (target, redirects, method, headers, body) => {
      if (aborted) return
      const isHttps = target.protocol === 'https:'
      const mod = isHttps ? https : http
      const reqHeaders = { ...headers }
      if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'host')) {
        reqHeaders.Host = target.host
      }
      const req = mod.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (isHttps ? 443 : 80),
          path: target.pathname + target.search,
          method,
          headers: reqHeaders,
        },
        (res) => {
          currentRes = res
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('error', (err) => fail(err))
          res.on('end', () => {
            if (finished) return
            const rawBuf = decodeBody(Buffer.concat(chunks), res.headers['content-encoding'])
            const status = res.statusCode || 0
            if (
              redirects < 5 &&
              [301, 302, 303, 307, 308].includes(status) &&
              res.headers.location
            ) {
              let nextUrl
              try {
                nextUrl = new URL(res.headers.location, target)
              } catch {
                nextUrl = null
              }
              if (nextUrl) {
                let nextMethod = method
                let nextBody = body
                if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
                  nextMethod = 'GET'
                  nextBody = null
                }
                const nextHeaders = { ...headers }
                if (nextBody === null) {
                  delete nextHeaders['Content-Length']
                  delete nextHeaders['content-length']
                  delete nextHeaders['Content-Type']
                  delete nextHeaders['content-type']
                }
                go(nextUrl, redirects + 1, nextMethod, nextHeaders, nextBody)
                return
              }
            }
            finished = true
            const raw = rawBuf
            let text = raw.toString()
            let parsedBody = text
            try {
              parsedBody = JSON.parse(text)
            } catch {}
            const resp = {
              statusCode: status,
              statusMessage: res.statusMessage || '',
              headers: res.headers,
              bytes: raw.length,
              raw,
              body: parsedBody,
            }
            if (callback) {
              try {
                callback.call(undefined, null, resp, parsedBody)
              } catch {}
            }
          })
        },
      )
      currentReq = req
      req.setTimeout(timeout, () => {
        const err = new Error('ESOCKETTIMEDOUT')
        err.code = 'ETIMEDOUT'
        try {
          req.destroy(err)
        } catch {}
        fail(err)
      })
      req.on('error', (err) => {
        if (!finished) fail(err)
      })
      if (body) req.write(body)
      req.end()
    }

    go(parsed, 0, normalized.method, normalized.headers, normalized.body)
    return cancel  }
}

function makeUtils() {
  return {
    crypto: {
      aesEncrypt(buffer, mode, key, iv) {
        const cipher = createCipheriv(mode, key, iv)
        return Buffer.concat([cipher.update(buffer), cipher.final()])
      },
      rsaEncrypt(buffer, key) {
        const buf = Buffer.concat([Buffer.alloc(Math.max(0, 128 - buffer.length)), buffer])
        return publicEncrypt({ key, padding: constants.RSA_NO_PADDING }, buf)
      },
      randomBytes(size) {
        return randomBytes(size)
      },
      md5(str) {
        return createHash('md5').update(str).digest('hex')
      },
    },
    buffer: {
      from(...args) {
        return Buffer.from(...args)
      },
      bufToString(buf, format) {
        return Buffer.from(buf, 'binary').toString(format)
      },
    },
    zlib: {
      inflate(buf) {
        return new Promise((resolve, reject) => {
          zlib.inflate(buf, (err, data) => (err ? reject(new Error(err.message)) : resolve(data)))
        })
      },
      deflate(data) {
        return new Promise((resolve, reject) => {
          zlib.deflate(data, (err, buf) => (err ? reject(new Error(err.message)) : resolve(buf)))
        })
      },
    },
  }
}

export class LxRuntime {
  constructor({ logger, requestTimeoutMs = 60000, resolveTimeoutMs = 20000, initTimeoutMs = 10000, bridgeBase = '' }) {
    this.logger = logger
    this.requestTimeoutMs = requestTimeoutMs
    this.resolveTimeoutMs = resolveTimeoutMs
    this.initTimeoutMs = initTimeoutMs
    this.bridgeBase = bridgeBase
    this.instances = []
    this.sources = new Map() // source -> { qualitys:Set, instances:[inst] }
    this.alerts = []
    this.alertSeq = 0
    this.cooldown = new Map() // `${script}|${source}` -> 恢复时间戳
    this.failureStats = new Map() // `${script}|${source}|${quality}` -> { count, last, reason, at }
  }

  listScriptFiles() {
    return []
  }

  async loadFiles(files) {
    for (const file of files) {
      try {
        await this.loadFile(file)
      } catch (err) {
        this.logger.error(`音源脚本加载失败 ${file}:`, err.message)
      }
    }
    this.rebuildCapabilities()
    return this.capabilities()
  }

  async loadFile(file) {
    const script = fs.readFileSync(file, 'utf8')
    const meta = parseMeta(script)
    const label = meta.name || path.basename(file)
    const instance = {
      file,
      label,
      meta,
      sources: {},
      requestHandler: null,
      inited: false,
      initError: null,
      sandbox: null,
    }

    const request = createRequest()
    const utils = makeUtils()
    const initedPromise = new Promise((resolve) => {
      instance.resolveInit = resolve
    })

    const lx = {
      EVENT_NAMES,
      request,
      utils,
      currentScriptInfo: meta,
      version: '2.0.0',
      env: 'desktop',
      send: (eventName, data) => {
        if (!Object.values(EVENT_NAMES).includes(eventName)) {
          return Promise.reject(new Error(`The event is not supported: ${eventName}`))
        }
        if (eventName === EVENT_NAMES.inited) {
          if (instance.inited) return Promise.reject(new Error('Script is inited'))
          instance.inited = true
          try {
            if (!data || typeof data !== 'object') throw new Error('Missing required parameter init info')
            if (data.status === false) throw new Error(String(data.message || 'init failed'))
            const sources = {}
            for (const id of SOURCE_IDS) {
              const s = data.sources?.[id]
              if (!s || s.type !== 'music') continue
              if (!Array.isArray(s.actions) || !s.actions.includes('musicUrl')) continue
              const qualitys = Array.isArray(s.qualitys)
                ? QUALITY_IDS.filter((q) => s.qualitys.includes(q))
                : []
              if (!qualitys.length) continue
              sources[id] = {
                id,
                name: typeof s.name === 'string' && s.name.trim() ? s.name.trim() : id,
                qualitys,
              }
            }
            instance.sources = sources
            instance.resolveInit({ ok: true })
          } catch (err) {
            instance.initError = err.message
            instance.resolveInit({ ok: false, error: err.message })
          }
          return Promise.resolve()
        }
        if (eventName === EVENT_NAMES.updateAlert) {
          const log = typeof data?.log === 'string' ? data.log.slice(0, 1024) : ''
          const rawUrl = typeof data?.updateUrl === 'string' ? data.updateUrl.trim() : ''
          const updateUrl =
            /^https?:\/\/[^\s]+$/i.test(rawUrl) && rawUrl.length <= 1024 ? rawUrl : ''
          const now = new Date()
          const key = createHash('sha1')
            .update(`${label}|${log}|${updateUrl}`)
            .digest('hex')
            .slice(0, 12)
          const alert = {
            id: `a${++this.alertSeq}`,
            key,
            time: now.toISOString(),
            local: this.logger.localTime ? this.logger.localTime(now) : now.toISOString(),
            script: label,
            file: path.basename(instance.file),
            version: instance.meta?.version || '',
            log,
            updateUrl,
          }
          this.alerts.push(alert)
          if (this.alerts.length > 50) this.alerts.splice(0, this.alerts.length - 50)
          this.logger.info(`[${label}] 音源提示: ${log.replace(/\n/g, ' ')}`)
          return Promise.resolve()
        }
        return Promise.resolve()
      },
      on: (eventName, handler) => {
        if (eventName === EVENT_NAMES.request) {
          instance.requestHandler = handler
          return Promise.resolve()
        }
        return Promise.reject(new Error(`The event is not supported: ${eventName}`))
      },
    }

    const consoleProxy = {
      log: (...args) => this.logger.debug(`[${label}]`, ...args),
      info: (...args) => this.logger.debug(`[${label}]`, ...args),
      warn: (...args) => this.logger.debug(`[${label}]`, ...args),
      error: (...args) => this.logger.debug(`[${label}]`, ...args),
    }

    const sandbox = {
      console: consoleProxy,
      Buffer,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      atob: globalThis.atob,
      btoa: globalThis.btoa,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      lx,
      __BRIDGE_BASE__: this.bridgeBase,
    }
    sandbox.globalThis = sandbox
    sandbox.window = sandbox
    sandbox.self = sandbox
    instance.sandbox = sandbox

    const context = vm.createContext(sandbox, { name: `lx-source:${label}` })
    try {
      vm.runInContext(script, context, { filename: file, timeout: 10000 })
    } catch (err) {
      instance.initError = err.message
      instance.resolveInit({ ok: false, error: err.message })
    }

    let timer
    const result = await Promise.race([
      initedPromise,
      new Promise((resolve) => {
        timer = setTimeout(
          () => resolve({ ok: false, error: `初始化超时（${this.initTimeoutMs}ms）` }),
          this.initTimeoutMs,
        )
      }),
    ])
    clearTimeout(timer)

    if (!result.ok) {
      instance.initError = instance.initError || result.error
      this.logger.error(`音源脚本 ${label} 初始化失败: ${instance.initError}`)
    } else {
      const names = Object.entries(instance.sources)
        .map(([id, s]) => `${id}(${s.qualitys.join('/')})`)
        .join(', ')
      this.logger.info(`音源脚本 ${label} v${meta.version || '?'} 已加载: ${names || '无可用平台'}`)
    }
    this.instances.push(instance)
    return instance
  }

  rebuildCapabilities() {
    this.sources.clear()
    for (const inst of this.instances) {
      if (!inst.inited || inst.initError) continue
      for (const [id, src] of Object.entries(inst.sources)) {
        let entry = this.sources.get(id)
        if (!entry) {
          entry = { qualitys: new Set(), instances: [] }
          this.sources.set(id, entry)
        }
        entry.instances.push(inst)
        for (const q of src.qualitys) entry.qualitys.add(q)
      }
    }
  }

  reportFailure(inst, source, quality, err, slow, musicInfo) {
    const key = `${inst.label}|${source}|${quality}`
    const reason = this.summarizeError(err)
    const now = Date.now()
    const stat = this.failureStats.get(key) || { count: 0, reason, at: now, logged: 0, slow }
    stat.count += 1
    stat.reason = reason
    stat.at = now
    stat.slow = slow
    this.failureStats.set(key, stat)
    // 同一脚本 + 平台 + 音质，每 3 分钟内只记一条 warn，其余并入失败次数
    if (stat.count === 1 || now - stat.logged > 3 * 60 * 1000) {
      stat.logged = now
      const suffix = stat.count > 1 ? ` · 累计 ${stat.count} 次` : ''
      const title = String(musicInfo?.name || '').trim()
      const artist = String(musicInfo?.singer || '').trim()
      const who = [title, artist].filter(Boolean).join(' - ')
      this.logger.warn(
        `${who ? `取链失败 《${who}》` : '取链失败'} · ${source}·${quality} · ${inst.label} · ${reason}${suffix}`,
      )
    }
    if (this.failureStats.size > 200) {
      for (const [k, v] of this.failureStats) {
        if (now - v.at > 30 * 60 * 1000) this.failureStats.delete(k)
      }
    }
  }

  summarizeError(err) {
    const raw = String(err?.message || err || '').trim()
    if (!raw) return '未知错误'
    if (/超时|timeout/i.test(raw)) return '超时'
    // 取第一条具体原因，去掉渠道前缀，截断过长内容
    const first = raw
      .replace(/^当前歌曲未找到可播链接：/, '')
      .split('；')[0]
      .replace(/^[a-z0-9-]+:[0-9a-z]+:\s*/i, '')
    if (/HTTP 410/.test(raw) && /无可用|没有找到/.test(first)) return '接口无版权'
    return first.slice(0, 80)
  }

  failureSummary() {
    const now = Date.now()
    const out = []
    for (const [key, stat] of this.failureStats) {
      if (now - stat.at > 30 * 60 * 1000) continue
      const [script, source, quality] = key.split('|')
      out.push({ script, source, quality, count: stat.count, reason: stat.reason, last: stat.at })
    }
    out.sort((a, b) => b.count - a.count)
    return out.slice(0, 20)
  }

  getAlerts(limit = 20) {
    const n = Math.max(1, Math.min(Number(limit) || 20, 50))
    return this.alerts.slice(-n)
  }

  removeFile(file) {
    const abs = path.resolve(file)
    const before = this.instances.length
    this.instances = this.instances.filter((inst) => path.resolve(inst.file) !== abs)
    this.rebuildCapabilities()
    return before !== this.instances.length
  }

  capabilities() {
    const out = {}
    for (const [id, entry] of this.sources.entries()) {
      out[id] = {
        qualitys: QUALITY_IDS.filter((q) => entry.qualitys.has(q)),
        scripts: entry.instances.map((i) => i.label),
      }
    }
    return out
  }

  supports(source) {
    return this.sources.has(source)
  }

  qualities(source) {
    const entry = this.sources.get(source)
    return entry ? QUALITY_IDS.filter((q) => entry.qualitys.has(q)) : []
  }

  async hostReachable(host) {
    const now = Date.now()
    const hit = this.dnsCache?.get(host)
    if (hit && hit.until > now) return hit.ok
    if (!this.dnsCache) this.dnsCache = new Map()
    const ok = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 3000)
      dns.lookup(host, (err) => {
        clearTimeout(timer)
        resolve(!err)
      })
    })
    this.dnsCache.set(host, { ok, until: now + (ok ? 10 * 60 * 1000 : 60 * 1000) })
    if (this.dnsCache.size > 500) this.dnsCache.clear()
    return ok
  }

  async callInstance(inst, source, musicInfo, quality) {
    let timer
    try {
      const handlerPromise = Promise.resolve(
        inst.requestHandler.call(inst.sandbox, {
          source,
          action: 'musicUrl',
          info: { type: quality, musicInfo },
        }),
      )
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`取链超时（${this.resolveTimeoutMs}ms）`)),
          this.resolveTimeoutMs,
        )
      })
      const url = await Promise.race([handlerPromise, timeoutPromise])
      if (typeof url !== 'string' || !/^https?:\/\//.test(url) || url.length > 2048) {
        throw new Error('音源脚本返回的链接无效')
      }
      // 直链域名解析不了时立刻判失败，让它进入冷却并换下一个脚本
      const host = new URL(url).hostname
      const reachable = await this.hostReachable(host)
      if (!reachable) {
        const err = new Error(`域名解析失败（${host}）`)
        err.kind = 'dns'
        throw err
      }
      return url
    } finally {
      clearTimeout(timer)
    }
  }

  async resolveUrl(source, musicInfo, quality) {
    const entry = this.sources.get(source)
    if (!entry) throw new Error(`音源脚本不支持平台: ${source}`)
    const now = Date.now()
    const usable = entry.instances.filter(
      (inst) =>
        typeof inst.requestHandler === 'function' &&
        inst.sources?.[source]?.qualitys?.includes(quality),
    )
    if (!usable.length) throw new Error(`没有支持 ${source} ${quality} 的音源脚本`)
    // 刚刚超时/出错的脚本短暂冷却，避免每次请求都先等它超时
    const candidates = usable.filter((inst) => (this.cooldown.get(`${inst.label}|${source}`) || 0) <= now)
    if (!candidates.length) candidates.push(...usable)

    // 多个脚本时并行/对冲：第一个脚本 1.2 秒没结果就启动下一个，
    // 任一脚本成功即返回，避免慢脚本把整首歌拖到超时。
    return new Promise((resolve, reject) => {
      let next = 0
      let active = 0
      let settled = false
      let lastErr = null
      const timers = []
      const cleanup = () => {
        for (const t of timers) clearTimeout(t)
        timers.length = 0
      }
      const done = (err, url) => {
        if (settled) return
        settled = true
        cleanup()
        if (err) reject(err)
        else resolve(url)
      }
      const check = () => {
        if (!settled && next >= candidates.length && active === 0) {
          done(lastErr || new Error('没有可用的音源脚本处理器'))
        }
      }
      const launch = () => {
        if (settled || next >= candidates.length) return
        const inst = candidates[next++]
        active++
        const hedgeMs = active === 1 ? 1200 : 800
        const timer = setTimeout(() => {
          if (!settled) launch()
        }, hedgeMs)
        timers.push(timer)
        const attemptStart = Date.now()
        this.callInstance(inst, source, musicInfo, quality).then(
          (url) => {
            active--
            const cost = Date.now() - attemptStart
            this.cooldown.delete(`${inst.label}|${source}`)
            let host = '?'
            try {
              host = new URL(url).host
            } catch {}
            const title = String(musicInfo?.name || '').trim()
            const artist = String(musicInfo?.singer || '').trim()
            const who = [title, artist].filter(Boolean).join(' - ')
            const rawVer = String(inst.meta?.version || '').trim()
            const ver = rawVer ? (rawVer.toLowerCase().startsWith('v') ? ` ${rawVer}` : ` v${rawVer}`) : ''
            // 对冲时可能有多个脚本同时在跑，只有最终采用的那个才记录为「采用」
            const adopted = !settled
            if (adopted) {
              this.lastResolve = { source, script: inst.label, scriptVersion: inst.meta?.version || '', quality, host, cost, at: Date.now() }
            }
            this.logger.info(
              `${adopted ? '取链成功' : '取链成功（未采用）'} 《${who || '未知曲目'}》` +
                ` · ${source}·${quality} · ${inst.label}${ver} → ${host}（${cost}ms）`,
            )
            done(null, url)
          },
          (err) => {
            active--
            lastErr = err
            const key = `${inst.label}|${source}`
            const slow = /超时|timeout/i.test(String(err?.message || ''))
            this.cooldown.set(key, Date.now() + (slow ? 60000 : 15000))
            this.reportFailure(inst, source, quality, err, slow, musicInfo)
            if (!settled) launch()
            check()
          },
        )
      }
      launch()
    })
  }
}

export async function discoverSourceFiles(config, logger) {
  const files = []
  const seen = new Set()
  const add = (file) => {
    const abs = path.resolve(file)
    if (seen.has(abs)) return
    seen.add(abs)
    files.push(abs)
  }

  if (config.sourceFile) {
    const p = path.resolve(config.root, config.sourceFile)
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      add(p)
    } else {
      logger.warn(`LX_SOURCE_FILE 不存在: ${p}`)
    }
  }

  // 即使设置了 LX_SOURCE_FILE，也继续加载 LX_SOURCE_DIR 里的脚本，
  // 这样通过调试台添加的脚本在重启后仍然生效。
  try {
    if (fs.existsSync(config.sourceDir)) {
      const entries = fs
        .readdirSync(config.sourceDir)
        .filter((f) => f.toLowerCase().endsWith('.js'))
        .sort()
      for (const f of entries) add(path.join(config.sourceDir, f))
    }
  } catch (err) {
    logger.warn(`读取 LX_SOURCE_DIR 失败: ${err.message}`)
  }
  return files
}
