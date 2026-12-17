#!/usr/bin/env node
// 命令行工具：管理账号与密码重置码。
//
//   node cli.mjs reset-code          生成密码重置码（30 分钟有效）
//   node cli.mjs show-reset          查看当前重置码
//   node cli.mjs set-password 新密码  直接在服务器上改密码
//   node cli.mjs user                查看当前用户名
//   node cli.mjs clear-reset         作废当前重置码

import path from 'node:path'
import { loadConfig } from './src/config.mjs'
import { createLogger } from './src/logger.mjs'
import { AccountStore } from './src/account-store.mjs'

const config = loadConfig()
const logger = createLogger('warn', config.timezone)
const store = new AccountStore({
  file: path.join(config.sourceDir, '.lxbridge-account.json'),
  logger,
  fallbackUser: config.user,
  fallbackPassword: config.password,
})

const [cmd, arg] = process.argv.slice(2)

function printReset(data) {
  if (!data) {
    console.log('当前没有有效的重置码。运行： node cli.mjs reset-code')
    return
  }
  const left = Math.max(0, Math.round((Number(data.expires) - Date.now()) / 1000))
  const status = left > 0 ? `剩余 ${Math.floor(left / 60)} 分 ${left % 60} 秒` : '已过期'
  console.log(`用户名：${data.user}`)
  console.log(`重置码：${data.code}`)
  console.log(`状态：${status}`)
}

switch (cmd) {
  case 'reset-code': {
    const r = store.createResetCode()
    printReset(store.readResetCode())
    console.log('\n在调试台 http://<本机IP>:4533/debug 的「账号与安全」里输入上面的重置码和新密码即可完成重置。')
    break
  }
  case 'show-reset':
    printReset(store.readResetCode())
    break
  case 'clear-reset':
    store.clearResetCode()
    console.log('已作废当前重置码。')
    break
  case 'user':
    console.log(store.user)
    break
  case 'set-password': {
    if (!arg || arg.length < 6) {
      console.error('用法： node cli.mjs set-password 新密码（至少 6 位）')
      process.exit(1)
    }
    // 直接改哈希，不需要旧密码（能进入服务器就视为有权限）
    const { hashPassword } = await import('./src/account-store.mjs')
    store.account = { ...store.account, hash: hashPassword(arg), updated: new Date().toISOString(), source: 'cli' }
    store._rememberPassword(arg)
    store.save()
    console.log(`已将 ${store.user} 的密码改为新密码。`)
    break
  }
  default:
    console.log(`用法：
  node cli.mjs reset-code            生成密码重置码（30 分钟有效）
  node cli.mjs show-reset            查看当前重置码
  node cli.mjs clear-reset           作废当前重置码
  node cli.mjs set-password 新密码   直接在服务器上改密码
  node cli.mjs user                  查看当前用户名`)
    process.exit(cmd ? 1 : 0)
}
