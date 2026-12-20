# 安全说明

## 报告问题

发现安全问题时请不要公开提 Issue，直接通过仓库的 Security Advisories 私下报告。

## 为什么推荐 Docker

本项目会**执行你放进去的音源脚本**。这是设计使然——音源脚本本来就是一段要在运行时执行的 JavaScript。问题在于：无论用什么方式隔离，脚本终究跑在同一个 Node 进程里。

### `node:vm` 挡不住逃逸（已实测）

桥接用 `vm.createContext()` 给脚本一个沙箱，但 Node 官方文档明确写着：

> The `node:vm` module is not a security mechanism. **Do not use it to run untrusted code.**

我写了一个测试脚本放进真实进程，验证结果：

```js
// 脚本里的这三行就能拿到宿主的 process 对象
const F = this.constructor.constructor
const proc = F('return process')()
console.log(proc.env.SUBSONIC_PASSWORD)   // 输出：<你的密码明文>
```

实测逃逸结果：

```json
{
  "escaped": true,
  "uid": 1000,
  "cwd": "/opt/lx-subsonic-bridge",
  "envCount": 65,
  "sensitiveEnvKeys": ["SUBSONIC_PASSWORD"],
  "envValues": { "SUBSONIC_PASSWORD": "……" }
}
```

拿到 `process` 之后，脚本还能读环境变量、读文件、起子进程、访问内网。**沙箱只是"防手滑"，不是安全边界。**

### 裸跑 `node server.mjs` 的后果

逃逸成功后，脚本拿到的就是你运行进程那个用户的**完整权限**：

- 读写该用户能碰到的所有文件（你的音乐、SSH key、其他配置）
- 起子进程，做任何该用户能做的事
- 读走 `/proc` 里其他进程的信息

### 容器能挡住什么

`docker-compose.yml` 里的加固：

```yaml
user: node                    # 非 root，逃逸后也没有 root 权限
read_only: true               # 根文件系统只读，删不了系统文件
cap_drop: [ALL]               # 丢掉所有 Linux capability
security_opt: [no-new-privileges:true]
mem_limit: 512m
volumes:
  - ./sources:/app/sources    # 只有这一个目录可写
```

即使脚本逃逸成功，它能做的也被限制在：

| 逃逸后能力 | 裸跑 | Docker |
|---|---|---|
| 读环境变量 | ✅ | ⚠️ 能读，但容器内只有传进去的那几个 |
| 写宿主机文件 | ✅ 全盘 | ❌ 只有 `sources/` 可写 |
| 起子进程 | ✅ | ✅ 但被 capability 限制 |
| 读取宿主机其他进程 | ✅ | ❌ 看不到 |
| 修改系统配置 | ✅ | ❌ 根文件系统只读 |
| 提权到 root | ✅ 若宿主用户有 sudo | ❌ 已是非 root，无 capability |

**结论：容器把"整个机器沦陷"降级为"容器内沦陷"，这是目前成本最低、收益最大的一层防护。**

### 进一步收紧

如果连"容器内沦陷"都不想接受：

1. **只使用可信的音源脚本**——这是根本，脚本作者决定了风险上限
2. **不要在环境变量里传密码**：首次启动后从 compose 里删掉 `SUBSONIC_PASSWORD`，密码已存到 `.lxbridge-account.json`
3. **关掉调试台的"链接添加"**：那是"下载并执行任意 URL 的 JS"的入口
4. **给容器单独的用户/网络**：`network_mode` 用独立的 bridge，别用 host
5. **生产环境降到只读**：`sources/` 用 `:ro` 挂载，改音源时临时放开

---

## 部署建议

- **优先 Docker 部署**：见上一节。裸跑 `node server.mjs` 时，音源脚本一旦逃出 `node:vm` 就拥有你的完整用户权限。
- **只在局域网使用**：本服务没有为公网设计。需要外网访问请走 VPN（如 Tailscale / WireGuard / EasyTier）或带认证的 HTTPS 反向代理。
- **改掉默认密码**：首次启动后立刻在调试台「账号与安全」里修改，或设置 `SUBSONIC_PASSWORD` 环境变量。
- **音源脚本是第三方代码**：脚本在服务进程内以 JavaScript 运行，拥有完整的网络访问能力。
  `node:vm` 不是安全边界，请只使用你信任的脚本。
- **容器安全**：推荐的 `docker-compose.yml` 使用非 root 用户、只读根文件系统、`cap_drop: ALL`。
- **调试台**：`/debug` 需要登录，且重置密码的重置码只能在服务器上生成，浏览器拿不到。

## 数据存放

运行数据都在 `sources/` 目录（或 `LX_SOURCE_DIR` 指定的目录），已在 `.gitignore` 中排除：

| 文件 | 内容 |
|---|---|
| `.lxbridge-account.json` | 用户名 + scrypt 密码哈希（0600） |
| `.lxbridge-ids.json` | 在线歌曲 ID → 歌曲信息 |
| `reset-code.json` | 密码重置码（用后即删） |

迁移或备份时整目录拷贝即可。

## 已知限制

- 账号体系只有一个管理员身份，没有多用户。
- 重置码只校验“能访问服务器”这一前提，请妥善保管服务器权限。
- 本服务不转码，音质取决于音源脚本返回的内容。
