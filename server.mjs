import http from 'node:http'
import fs from 'node:fs'
import { loadConfig } from './src/config.mjs'
import { createLogger } from './src/logger.mjs'
import { LxRuntime, discoverSourceFiles } from './src/lx-runtime.mjs'
import { BridgeService } from './src/bridge-service.mjs'
import { createHandler } from './src/subsonic-api.mjs'
import { createDebugHandler } from './src/debug-ui.mjs'
import path from 'node:path'
import { AccountStore } from './src/account-store.mjs'

async function main() {
  const config = loadConfig()
  const logger = createLogger(config.logLevel, config.timezone)
  const startedAt = Date.now()
  const bridgeBase = `http://127.0.0.1:${config.port}`

  const runtime = new LxRuntime({
    logger,
    requestTimeoutMs: config.requestTimeoutMs,
    resolveTimeoutMs: config.resolveTimeoutMs,
    initTimeoutMs: config.initTimeoutMs,
    bridgeBase,
  })
  try {
    fs.mkdirSync(config.sourceDir, { recursive: true })
  } catch (err) {
    logger.warn(`无法创建音源目录 ${config.sourceDir}: ${err.message}`)
  }
  const files = await discoverSourceFiles(config, logger)
  if (!files.length) {
    logger.warn(
      `没有找到 LX 音源脚本。请把落雪音源 .js 放进 ${config.sourceDir}，或设置 LX_SOURCE_FILE=/path/to/source.js`,
    )
  } else {
    logger.info(`发现 ${files.length} 个音源脚本: ${files.map((f) => f.split('/').pop()).join(', ')}`)
    await runtime.loadFiles(files)
  }

  // 账号：优先读数据目录里的 .lxbridge-account.json，首次启动用 SUBSONIC_PASSWORD 建立
  const accountStore = new AccountStore({
    file: config.accountFile || path.join(config.sourceDir, '.lxbridge-account.json'),
    logger,
    fallbackUser: config.user,
    fallbackPassword: config.password,
  })
  config.account = accountStore
  config.user = accountStore.user
  config.passwordIsDefault = accountStore.account.source === 'env' && config.password === 'trackferry'

  const service = new BridgeService({ runtime, config, logger })
  const handler = createHandler({ service, config, logger, startedAt })
  const debugHandler = config.debugUi
    ? createDebugHandler({ config, service, logger, startedAt })
    : null
  const server = http.createServer((req, res) => {
    const start = Date.now()
    res.on('finish', () => {
      const ms = Date.now() - start
      const path = req.url?.split('?')[0] || ''
      const remote = (req.socket.remoteAddress || '').replace('::ffff:', '')
      const isSubsonic = path.startsWith('/rest/')
      if (config.logLevel === 'debug' || ms > 2000) {
        logger.debug(`${req.method} ${path} ${res.statusCode} ${ms}ms ${remote}`)
      } else if (isSubsonic && path !== '/rest/ping.view' && path !== '/rest/getCoverArt.view') {
        // 关键接口（搜索/取流/详情）无论如何记一条，方便定位外部调用方
        const level = res.statusCode >= 500 ? 'warn' : 'info'
        logger[level](`接口 ${path.replace('/rest/', '').replace('.view', '')} · ${res.statusCode} · ${ms}ms ← ${remote}`)
      }
    })
    const pathname = (req.url || '').split('?')[0]
    const run = async () => {
      if (debugHandler && (pathname === '/debug' || pathname.startsWith('/debug/'))) {
        return debugHandler(req, res)
      }
      return handler(req, res)
    }
    Promise.resolve(run()).catch((err) => {
      logger.error('未捕获的请求错误:', err)
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ 'subsonic-response': { status: 'failed', error: { code: 0, message: 'internal error' } } }))
      } else {
        try {
          res.destroy()
        } catch {}
      }
    })
  })

  server.keepAliveTimeout = 65000
  server.headersTimeout = 70000

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, resolve)
  })

  logger.info(`LX → Subsonic 桥接服务已启动: http://${config.host}:${config.port}`)
  logger.info(`Subsonic 地址: http://<本机IP>:${config.port}  (用户名 ${config.user})`)
  logger.info('修改密码 / 找回密码：调试台「账号与安全」；服务器上可用 node cli.mjs reset-code')
  if (config.debugUi) {
    logger.info(`调试台: http://<本机IP>:${config.port}/debug  (使用同一组用户名密码登录)`)
  }
  if (config.passwordIsDefault) {
    logger.warn('当前使用的是默认密码 trackferry，请通过 SUBSONIC_PASSWORD 修改')
  }

  const shutdown = (signal) => {
    logger.info(`收到 ${signal}，正在关闭…`)
    service.flush()
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 3000).unref()
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
