> 把落雪（LX Music）音源脚本桥接成 Subsonic 兼容服务，供 TrackFerry 等客户端当作在线音源使用。

# lx-subsonic-bridge

把**落雪（LX Music）音源脚本**桥接成 **Subsonic 兼容服务**，让 TrackFerry 可以把它当作「设置 → 找歌 → Subsonic 服务器」里的一个在线音源使用。

- 零 npm 依赖，只需要 Node.js 18+（推荐 20/22）或 Docker
- 加载你自行提供的落雪音源 `.js`，按 LX Music 自定义源 API 运行（`globalThis.lx`）
- 对外提供 TrackFerry 需要的 Subsonic 接口：`ping`、`search3`、`getAlbum`、`getArtist`、`getSong`、`stream`、`getCoverArt` 等
- 搜索由桥接服务内置的 LX 平台搜索实现完成（酷我 / 酷狗 / QQ 音乐 / 网易云 / 咪咕），取链交给落雪音源脚本
- 音频流由桥接服务代理转发，支持 Range，方便音箱、浏览器和 TrackFerry 的探测

> 本仓库**不包含任何落雪音源脚本**。请使用你有权使用的音源，并遵守相关平台条款与版权法律。

---

## 工作原理

```
TrackFerry
  │  Subsonic API (search3 / stream / getCoverArt ...)
  ▼
lx-subsonic-bridge
  ├── 平台搜索：酷我 / 酷狗 / QQ / 网易云 / 咪咕（移植自 LX Music 内置搜索）
  ├── 调用落雪音源脚本：on('request') -> musicUrl -> 返回音频直链
  └── 代理音频流 / 封面，转换成 Subsonic 的歌曲、专辑、歌手对象
```

为什么还需要内置搜索？  
LX Music 的自定义音源脚本只负责 `musicUrl`（把已有的歌曲信息换成可播放 URL），它本身不提供搜索接口。所以桥接服务用 LX Music 同款的平台搜索拿到歌曲元数据，再把元数据交给音源脚本取链。

---

## 快速开始

> [!IMPORTANT]
> **推荐用 Docker 部署，不要直接用 `node server.mjs` 裸跑。**
>
> 原因是音源脚本在本服务进程内执行 JavaScript，而 `node:vm` **不是安全边界**：
> 脚本可以通过 `this.constructor.constructor('return process')()` 逃出沙箱，
> 拿到 `process` 对象和环境变量（包括 `SUBSONIC_PASSWORD`）。
>
> 容器能挡住这一层：非 root、只读根文件系统、`cap_drop: ALL`、无法写宿主机。
> 详见 [SECURITY.md](SECURITY.md#为什么推荐-docker)。

### Docker（推荐）

```bash
git clone https://github.com/NoJx98/lx-subsonic-bridge.git
cd lx-subsonic-bridge
mkdir -p sources                                  # 落雪音源 .js 放这里
cp .env.example .env                              # 改里面的 SUBSONIC_PASSWORD
docker compose up -d
docker compose logs -f                            # 看启动日志
```

打开 `http://<本机IP>:4533/debug` 进入调试台。

**首次启动后建议删除 `.env` 里的 `SUBSONIC_PASSWORD` 再 `docker compose up -d`**：
账号已写入 `sources/.lxbridge-account.json`，密码不必再留在环境变量里。

数据文件属主需与容器内 `node` 用户（uid 1000）一致：

```bash
sudo chown -R 1000:1000 sources
```

镜像特性：

- 基于 `node:22-alpine`，无第三方依赖，压缩后约 62MB
- 非 root 运行（`node` 用户），只读根文件系统，仅 `/app/sources` 可写
- 内置健康检查（`/health`），`restart: unless-stopped`
- 换机器部署：拷贝 `sources/` 目录即可（含脚本、账号、歌曲 ID 映射）

常用命令：

```bash
docker compose pull && docker compose up -d      # 升级镜像
docker exec -it lx-subsonic-bridge node cli.mjs reset-code   # 生成找回密码的重置码
docker exec -it lx-subsonic-bridge node cli.mjs user          # 查看当前用户名
```

### Linux（systemd 一键脚本）

> ⚠️ systemd 部署**没有容器隔离**。如果在意音源脚本的逃逸风险，请优先用上面的 Docker 方式。
> 详见 [SECURITY.md](SECURITY.md#为什么推荐-docker)。

```bash
git clone https://github.com/NoJx98/lx-subsonic-bridge.git
cd lx-subsonic-bridge
sudo bash scripts/install-linux.sh
```

脚本会自动完成：

- 检查 Node.js 版本（缺失时用 NodeSource / dnf / apk 安装 22）
- 创建系统用户 `lxbridge`
- 安装到 `/opt/lx-subsonic-bridge`，数据目录 `/opt/lx-subsonic-bridge/sources`
- 写入并启用 systemd 单元 `lx-subsonic-bridge.service`
- 检测 firewalld / ufw 并放行端口

可覆盖的变量：

```bash
sudo INSTALL_DIR=/srv/lxbridge DATA_DIR=/data/lxbridge PORT=4533 RUN_USER=lxbridge \
  bash scripts/install-linux.sh

# 只看会做什么，不实际执行
DRY_RUN=1 bash scripts/install-linux.sh
```

安装后：

```bash
sudo systemctl status lx-subsonic-bridge
sudo journalctl -u lx-subsonic-bridge -f
sudo systemctl restart lx-subsonic-bridge
```

升级 / 卸载：

```bash
sudo bash /opt/lx-subsonic-bridge/scripts/update-linux.sh    # 自动备份数据并拉最新代码
sudo bash /opt/lx-subsonic-bridge/scripts/uninstall-linux.sh          # 保留数据
sudo bash /opt/lx-subsonic-bridge/scripts/uninstall-linux.sh --purge  # 连数据一起删
```

### Debian / Ubuntu 安装包（.deb）

```bash
# 自己构建
bash scripts/build-deb.sh
sudo dpkg -i dist/lx-subsonic-bridge_1.1.0_all.deb

sudo systemctl start lx-subsonic-bridge
```

安装后的路径：

| 项目 | 路径 |
|---|---|
| 程序 | `/usr/lib/lx-subsonic-bridge` |
| 启动器 | `/usr/bin/lx-subsonic-bridge` |
| 数据/音源 | `/var/lib/lx-subsonic-bridge` |
| 服务 | `/lib/systemd/system/lx-subsonic-bridge.service` |

改了数据目录或端口可编辑 systemd 单元：

```bash
sudo systemctl edit lx-subsonic-bridge
# 在 [Service] 里加 Environment=PORT=4600 之类
```

卸载：`sudo dpkg -r lx-subsonic-bridge`（数据保留在 `/var/lib/lx-subsonic-bridge`）

### 直接运行 Node（任意系统）

> ⚠️ 裸跑时音源脚本逃出 `node:vm` 后可拿到你的完整用户权限。仅在信任所有音源脚本时使用。

```bash
LX_SOURCE_DIR=./sources SUBSONIC_PASSWORD=换成你的密码 PORT=4533 node server.mjs
```

健康检查：

```bash
curl http://127.0.0.1:4533/health
```

### 其他平台

| 系统 | 方式 |
|---|---|
| Windows | 用 Node 直接运行：`set LX_SOURCE_DIR=.\sources` 后 `node server.mjs`；或用 Docker Desktop |
| macOS | `brew install node` 后 `node server.mjs`；或用 Docker |
| 群晖 / 威联通 / 飞牛 | 优先用 Docker Compose；支持 systemd 的型号可用 Linux 脚本 |

### 目录说明

```
lx-subsonic-bridge/
├── server.mjs              服务入口
├── cli.mjs                 命令行：重置码 / 改密码 / 查看用户名
├── src/
│   ├── account-store.mjs   账号存储（scrypt 哈希）
│   ├── bridge-service.mjs  歌曲映射、缓存、取链
│   ├── subsonic-api.mjs    Subsonic 接口与音频代理
│   ├── debug-ui.mjs / .html 调试台
│   ├── lx-runtime.mjs      落雪音源脚本运行时
│   └── search/             平台搜索
├── scripts/                Linux 部署脚本
│   ├── install-linux.sh     一键安装（systemd）
│   ├── update-linux.sh      升级
│   ├── uninstall-linux.sh   卸载
│   └── build-deb.sh         构建 .deb
├── sources/                ← 音源脚本 + 账号 + ID 映射（务必备份）
└── test/                   端到端测试
```

`sources/` 里会自动生成三个文件，**迁移/备份时一起拷贝**：

| 文件 | 作用 |
|---|---|
| `.lxbridge-account.json` | 用户名与密码哈希（0600 权限） |
| `.lxbridge-ids.json` | 在线歌曲 ID → 完整歌曲信息 |
| `reset-code.json` | 当前的密码重置码（用完自动删除） |

### 在线歌曲 ID 与持久化

TrackFerry 对在线歌曲 key 有 **200 字符上限**（`/api/here/audio` 等路径会直接拒绝更长的 key，表现为“放不了/无法播放”）。
因此桥接服务返回的是短 ID（例如 `kw_MNNDDkHz8Vn_`），完整的 `musicInfo` 保存在 `.lxbridge-ids.json`。

- 服务重启后仍能解析之前返回过的 ID，**不要随意删除该文件**
- 从旧版（长 ID 版本）升级后，TrackFerry 里缓存的旧搜索结果仍是长 ID；请重新搜索一次

### 试听片段与付费曲目

- **试听片段识别**：拿到的音频明显短于整首（小于按 128kbps 估算的 65%，且时长 ≥ 60 秒）时判为试听片段，
  不再返回给音箱，继续尝试下一个来源；日志写「只拿到试听片段（x.xMB，整首约 Ns）」
- **域名预检**：音源脚本返回直链后先做 DNS 解析；解析失败立即判失败并冷却该脚本
- **酷狗过滤**：搜索结果里没有任何可用音质（只剩付费/试听）的条目直接丢弃

### 播放失败时的自动兜底

1. 缓存里现有的直链
2. 同源重新取链（跳过缓存）
3. 同源其它可用音质
4. 换平台放同一首歌（同名优先同主唱，优先 酷狗/咪咕/酷我）

上游连接 8 秒无响应即中止；拿到音频后 60 秒无数据也中止。

---

## 账号、改密码与找回密码

### 歌词（推送到 TrackFerry）

TrackFerry 取在线歌的歌词时会请求 Subsonic 的 `getLyricsBySongId`，桥接现在会真正返回**带时间轴的同步歌词**（`synced: true` + 毫秒级 `start`），不是纯文本。

抓取顺序（拿不到才走下一级）：

| 顺序 | 来源 | 说明 |
|---|---|---|
| 1 | 脚本自带歌词地址 | 咪咕的 `lrcUrl` |
| 2 | 同平台直取 | 网易云 id / QQ songmid / 酷狗 hash |
| 3 | 网易云搜索 | 先搜歌名+歌手，再取 id 歌词 |
| 4 | QQ 音乐搜索 | 版权曲库覆盖广，能补上其他平台没有的版本 |

实测覆盖率（两组各 8 首）：**15/16 = 94%**，全部为同步歌词。命中来源会打日志：

```
[info] 歌词命中 《后来 - 刘若英》 · 网易云搜索(id 254574) · 60 行
[info] 歌词命中 《晴天 - 蓝心羽》 · 酷狗 hash · 44 行
[info] 歌词命中 《后来 (Live) - 刘若英》 · mg lrcUrl · 47 行
```

歌词有缓存：命中缓存 1 小时，未命中缓存 10 分钟。调试台搜索日志里的 `歌词命中` 可以看到每首歌的来源。

兼容两个 Subsonic 歌词接口：

- `getLyricsBySongId` → `lyricsList.structuredLyrics`（OpenSubsonic 同步歌词，TrackFerry 优先用这个）
- `getLyrics` → `lyrics {artist, title, value}`（传统 LRC 文本，兜底）

---

### 解析日志（哪首歌走了哪个脚本）

所有业务日志统一为「**动作 《歌名 - 歌手》 · 字段 · 字段**」的单行格式，字段顺序固定：

```
[info] 取链成功 《后来 - 刘若英》 · kw·flac · 星澜聚合音源 (StellarWave) v4.0.2 → other-er.kuwo.cn（852ms）
[info] 播放 《后来 - 刘若英》 · kw·flac · 星澜聚合音源 (StellarWave) v4.0.2 → other-er.kuwo.cn · 939ms · 歌词 有 · 客户端 TrackFerry @ 192.168.31.98
[warn] 取链失败 《后来 (网友改编) - 张学友》 · kg·128k · fish_music · 超时 · 累计 2 次
[info] 换源播放 《后来 (万人合唱版) - 刘若英》 · tx → kg · 同名同主唱
[info] 歌词命中 《后来 - 刘若英》 · 网易云搜索(id 254574) · 60 行
[info] 接口 stream · 200 · 558ms ← 192.168.31.98
```

字段说明：

| 字段 | 含义 |
|---|---|
| 《歌名 - 歌手》 | 本次处理的曲目 |
| `kw·flac` | 平台 · 实际音质 |
| `星澜聚合音源 v4.0.2` | 命中的脚本与版本（对冲时只有被采用的记成功） |
| `→ other-er.kuwo.cn` | 音源直链域名 |
| `（852ms）` | 该脚本取链耗时 |
| `939ms` | 从收到请求到开始推送音频的总耗时 |
| `换源（tx → kg）` | 兜底阶段：正常 / 同源重取 / 换源 |
| `歌词 有/无/查中` | 歌词状态；`查中` 表示正在后台抓取，随后会打「歌词命中」 |
| `客户端 TrackFerry @ 192.168.31.98` | 谁在调用（Subsonic `c` 参数 + 来源 IP） |

> 真实来源 IP（如 TrackFerry 所在的 192.168.31.98）来自 `docker-compose.yml` 的 `network_mode: host`；
> 改回桥接网络后 IP 会变成 172.x 网关地址。反向代理部署时优先取 `X-Forwarded-For`。

对冲时多个脚本同时在跑，只有最终采用的记「取链成功」，其余记「取链成功（未采用）」。

调试台「运行日志」里搜 `取链成功` / `播放` / `换源` / `歌词命中` 就能筛出来。

---

### 实际格式显示与下载

调试台播放器在「整首可用」下方新增 **实际格式徽章**，读取音频文件头判断真实格式，不依赖 Content-Type：

| 徽章 | 含义 |
|---|---|
| `无损 FLAC 1392kbps · 42.5 MB`（绿色） | 真无损 |
| `有损 MP3 322kbps · 4.4 MB`（青色） | MP3 等有损格式 |

识别来源：`fLaC` / `RIFF+WAVE` / `ftyp`(M4A) / `OggS` / `0xFF Ex` 或 `ID3`(MP3)。

**下载**：

- 歌曲行右侧有「下载」按钮，播放器中也有「下载当前曲目」
- 音质下拉：无损优先（FLAC/原文件）/ MP3 320k / MP3 128k
- 后缀按真实格式自动命名：`.flac` / `.mp3` / `.m4a` / `.wav`
- 文件名 `歌手 - 歌名.后缀`，中文已做 `filename*=UTF-8''` 编码
- 下载同样走 同源重取 → 换平台 兜底，拿不到整首就报错，不会下到试听片段

也可以直接用接口：

```bash
# 下载原始文件（无损优先）
curl -OJ "http://<IP>:4533/rest/download.view?u=..&t=..&s=..&v=1.16.1&c=curl&id=<id>&format=flac"

# 下载 320k MP3
curl -OJ "http://<IP>:4533/rest/download.view?...&id=<id>&format=mp3&maxBitRate=320"
```

---

### 修改密码 / 用户名（网页）

调试台右上角 **🔑 账号与安全**：

- 填写当前密码 + 新密码（≥6 位）+ 可选新用户名，点「保存修改」
- 改完所有设备需要用新密码重新登录
- Subsonic 令牌登录会自动跟着新密码生效

密码用 **scrypt** 加盐哈希保存在 `sources/.lxbridge-account.json`，不保存明文。

### 忘记密码

安全设计：重置码**只能**在服务器上生成，浏览器拿不到，避免任何人远程重置。

1. 在服务器上生成重置码：

```bash
# 直接运行
node cli.mjs reset-code

# Docker
docker exec -it lx-subsonic-bridge node cli.mjs reset-code
```

   也可以在调试台点「我在服务器上生成好了」，它会生成码并提示你去服务器查看（网页不会显示码）。

2. 打开 `http://<本机IP>:4533/debug` → 🔑 账号与安全 → 填写重置码和新密码 → 「用重置码改密码」
3. 重置码 **30 分钟内有效且只能用一次**

其他命令：

```bash
node cli.mjs show-reset           # 查看当前重置码
node cli.mjs clear-reset          # 作废重置码
node cli.mjs set-password 新密码   # 直接在服务器上改密码（凭服务器权限）
node cli.mjs user                 # 查看当前用户名
```

### 首次启动的账号

- 第一次启动会用 `SUBSONIC_USER` / `SUBSONIC_PASSWORD` 建立账号并写入 `.lxbridge-account.json`
- 之后**以文件为准**，改环境变量不再覆盖已改过的密码
- 想彻底重置账号：删除 `sources/.lxbridge-account.json` 后重启

---

## 在 TrackFerry 里添加

1. 登录 TrackFerry，进入 **设置 → 找歌 → Subsonic 服务器**。
2. 填写：
   - **地址**：`http://<运行桥接的机器IP>:4533`（不要带 `/rest`）
   - **账号**：`SUBSONIC_USER`，默认 `trackferry`
   - **密码**：`SUBSONIC_PASSWORD`
3. 点 **试一下**，成功后点 **加入音源**。
4. 回到搜索页 → 选 **在线音源** 搜索即可。

TrackFerry 会把它排在酷我、酷狗、咪咕、网易云之前；曲库里没有的歌先问桥接服务。  
在 TrackFerry 的在线音源列表里，它的名字来自你填写的服务器名称。

---

## 配置项（环境变量）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `HOST` | `0.0.0.0` | 监听地址 |
| `PORT` | `4533` | 监听端口 |
| `SUBSONIC_USER` | `trackferry` | Subsonic 用户名 |
| `SUBSONIC_PASSWORD` | `trackferry` | Subsonic 密码，**请务必修改** |
| `LX_SOURCE_FILE` | 空 | 指定额外的音源脚本；设置后仍会继续加载 `LX_SOURCE_DIR` 里的脚本 |
| `LX_SOURCE_DIR` | `./sources` | 音源脚本目录，加载其中所有 `.js`；通过调试台添加的脚本也在这里 |
| `ENABLED_SOURCES` | 自动 | 逗号分隔，限定启用平台：`kw,kg,tx,wy,mg` |
| `MAX_QUALITY` | `320k` | 取链最高音质：`128k` / `320k` / `flac` / `flac24bit` |
| `SEARCH_TIMEOUT_MS` | `3500` | 单次搜索总预算（TrackFerry 对 Subsonic 搜索只等约 4.2 秒） |
| `REQUEST_TIMEOUT_MS` | `8000` | 单个平台搜索请求超时 |
| `RESOLVE_TIMEOUT_MS` | `3000` | 单个音源脚本取链超时（毫秒）；多个脚本会并行对冲 |
| `LX_INIT_TIMEOUT_MS` | `10000` | 音源脚本初始化超时 |
| `SEARCH_CACHE_TTL_MS` | `300000` | 搜索结果缓存时间 |
| `URL_CACHE_TTL_MS` | `120000` | 音频直链缓存时间（直链通常有时效，不宜过长） |
| `NETEASE_COOKIE` | 空 | 可选，网易云搜索使用的 Cookie |
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |
| `ACCOUNT_FILE` | 空（自动放 `LX_SOURCE_DIR`） | 账号文件路径 |
| `TZ` / `TIMEZONE` | `Asia/Shanghai` | 日志时间使用的时区（控制台与调试台都按本地时间显示） |
| `DEBUG_UI` | 开启 | 调试 Web（`/debug`）；设为 `0` 关闭 |
| `BRIDGE_MOCK_SEARCH` | 关闭 | 设为 `1` 时使用模拟搜索结果，仅用于自测 |

---

## 调试 Web

启动后访问：

```
http://<运行桥接的机器IP>:4533/debug
```

使用与 Subsonic 相同的用户名密码（`SUBSONIC_USER` / `SUBSONIC_PASSWORD`）进行 HTTP Basic 登录。

调试台提供：

- **服务状态**：Subsonic 地址、启用平台、音质设置、已加载音源脚本及其初始化状态
- **搜索测试**：直接调用 `search3`，查看歌曲 / 专辑 / 歌手，支持加载更多
- **播放器**：点歌即通过 `stream` 接口播放，可切换 320k / 128k / 原始音质，支持整张专辑连播
- **详情操作**：`getSong`、`getAlbum`、`getArtist`、`getCoverArt`、`getLyricsBySongId`
- **API 控制台**：选择接口、编辑参数 JSON，查看请求耗时与原始响应
- **运行日志**：结构化日志面板
  - 时间 / 级别 / 内容分列显示，warn 橙色、error 红色
  - 级别筛选（info 及以上 / warn 及以上 / error）与关键字搜索
  - 顶部汇总最近 30 分钟内的取链失败（脚本 · 平台 · 音质 · 次数 · 原因），同一脚本同一平台每 3 分钟只记一条
  - 「清屏」只清当前页面显示，服务端日志不受影响
- **清空缓存**：清理搜索、专辑、歌手、直链、封面缓存
- **音源管理**：在线添加落雪音源，支持三种方式：
  - **上传 JS 文件**：选择本地 `.js` 文件
  - **粘贴 JS 内容**：填写文件名并粘贴脚本内容
  - **链接添加**：填写 `http://` / `https://` 脚本链接，服务端下载后保存
  - 添加后立即加载并生效，无需重启；同名文件需勾选“同名覆盖”
  - 可删除通过调试台添加/保存在 `sources/` 目录里的脚本
- **音源更新提示**：音源脚本通过 `lx.send(lx.EVENT_NAMES.updateAlert, {log, updateUrl})` 发出的更新提示会显示在「音源管理」顶部
  - 显示脚本名、当前版本、提示内容与本地时间
  - 有 `updateUrl` 时提供「打开更新页」按钮
  - 点「知道了」只在当前页面隐藏，刷新后仍会提示（避免漏掉更新）

> 网页添加音源要求 `LX_SOURCE_DIR`（默认 `./sources`）可写。Docker Compose 中该目录已按可写方式挂载。单个脚本最大 2 MB；初始化失败会自动回滚，不会留下坏脚本。

调试台会把当前配置生成的 Subsonic 临时令牌返回给已登录的浏览器，因此请只在局域网使用，并确保密码足够强。不需要时可设置 `DEBUG_UI=0` 关闭。

---

## 音质说明：为什么通常只有 320k MP3

在线音源的音质由 **TrackFerry 侧的请求参数** 决定，不是桥接限制。看 TrackFerry 源码（`internal/online/online.go`）：

```go
// Quality is how good the online audio asked for is. Both are MP3: every speaker plays it.
type Quality string

const (
    Standard Quality = "standard" // about 128 kbps
    High     Quality = "high"     // 320 kbps where the platform has it
)
```

也就是说 TrackFerry 对「在线音源」（含自建的 Subsonic 服务器）只发两档，**两档都是 MP3**：

| 设置里选 | 实际请求 | 桥接返回 |
|---|---|---|
| 省流量 | `format=mp3&maxBitRate=128` | 128k MP3 |
| 要最高（默认） | `format=mp3&maxBitRate=320` | 320k MP3 |

桥接本身**支持 FLAC**，只要客户端请求 `format=flac` / `format=raw` / `maxBitRate=0`：

```bash
# 播放器支持无损时（浏览器、支持 FLAC 的音箱）
GET /rest/stream.view?id=<id>&format=flac

# 要原始文件
GET /rest/stream.view?id=<id>&format=raw&maxBitRate=0
```

实测同一首歌（`MAX_QUALITY=flac`）：

| 请求 | 返回 |
|---|---|
| `format=mp3&maxBitRate=320` | `audio/mpeg` 4.4MB（320k） |
| `format=flac` | `audio/mpeg` 4.4MB（源只有 MP3 时给原文件） |
| `format=flac`（QQ 音源） | `audio/mp4` 5.7MB（源返回 M4A） |

**结论**：源本身是 MP3 时拿不到 FLAC（没有转码，也不会无中生有）；源是无损时，只有客户端主动要 `format=flac` 才能拿到。

### 想让音箱放无损，可以

1. **曲库放无损**：把 FLAC 放进飞牛音乐 / Navidrome / 音乐文件夹，这些来源按原文件放
2. **改 TrackFerry 音箱设置**：支持无损的音箱在「音箱」页关掉「无损转 MP3」
3. **用桥接的调试台验证**：调试台播放器可切「原始 / 最高」音质，直接看拿到的是不是 FLAC

> 桥接不做转码：请求 FLAC 但源只有 MP3 时，返回的就是那个 MP3（`audio/mpeg`）。

---

## 支持的平台与音质

| 平台 key | 名称 |
|---|---|
| `kw` | 酷我音乐 |
| `kg` | 酷狗音乐 |
| `tx` | QQ 音乐 |
| `wy` | 网易云音乐 |
| `mg` | 咪咕音乐 |

实际启用哪些平台，取决于你放入的落雪音源脚本在 `inited` 里声明了哪些 `sources`，以及桥接服务内置搜索是否支持。  
音质取「音源脚本声明的音质」与「歌曲可用音质」的交集；请求 320k 但脚本只支持 128k 时会自动降到 128k。

> 说明：桥接服务不做转码。它向音源脚本请求目标音质，然后把上游返回的音频流原样转发。TrackFerry 请求 `format=mp3` 时会向脚本要 320k/128k；如果脚本返回的实际格式与请求不一致，仍以脚本返回的内容为准。

---

## 已实现的 Subsonic 接口

- `ping`、`getLicense`、`getUser`、`getOpenSubsonicExtensions`
- `getScanStatus`、`startScan`
- `search3`（歌曲 / 专辑 / 歌手）
- `getSong`、`getAlbum`、`getArtist`
- `stream`（支持 `format`、`maxBitRate`、`Range`、`HEAD`）、`download`
- `getCoverArt`
- `getLyricsBySongId`、`getLyrics`（目前仅在歌曲带有歌词 URL 时返回，如咪咕；其余返回空）
- `getStarred2`、`getPlaylists`（返回空，供客户端探测）

认证支持 Subsonic 标准的 `t + s`（MD5 令牌）和 `p=enc:...` 两种方式。

---

## 测试

```bash
npm test
```

测试使用一个本地 Mock 音源脚本和模拟搜索结果，覆盖：鉴权、`ping`、`search3`、`getAlbum`、`getArtist`、`getSong`、`stream`、Range、`getCoverArt`、歌词接口。

也可以用真实音源脚本手动测试：

```bash
LX_SOURCE_FILE=/path/to/source.js SUBSONIC_PASSWORD=secret node server.mjs
```

然后按 TrackFerry 的调用方式请求：

```bash
SALT=abcdef0123456789
TOKEN=$(node -e "console.log(require('crypto').createHash('md5').update('secret'+process.argv[1]).digest('hex'))" "$SALT")
curl "http://127.0.0.1:4533/rest/ping.view?u=trackferry&t=$TOKEN&s=$SALT&v=1.16.1&c=TrackFerry&f=json"
```

---

## 故障排查

| 现象 | 排查 |
|---|---|
| `/health` 里脚本 `inited: false` 或 `error` 非空 | 看启动日志里的报错；脚本可能要求较新的 LX 自定义源 API，或初始化时网络请求失败 |
| 搜不到歌 | 检查 `ENABLED_SOURCES`、平台搜索是否被网络拦截；`LOG_LEVEL=debug` 看各平台错误。网易云搜索接口经常变动，失败时其余平台仍可用 |
| TrackFerry 显示「服务器没有及时回答」 | 搜索超过约 4.2 秒；调小 `SEARCH_TIMEOUT_MS` 或检查到各音乐平台的网络延迟 |
| 能搜到但播放失败 | 音源脚本取链失败或返回的地址失效；看桥接日志里的 `取链失败`，换一个可用的音源脚本，或调大 `URL_CACHE_TTL_MS` 之外的超时 |
| 封面不显示 | 搜索结果的 `img` 为空，或图片地址无法从桥接机器访问 |
| TrackFerry 连不上 | 确认地址填的是 `http://IP:4533`、没有 `/rest` 后缀、账号密码一致、防火墙放行 4533 |

---

## 安全与合规提示

- 落雪音源脚本是**第三方 JavaScript**，会在桥接服务进程内运行，可发起任意网络请求。`node:vm` 不是安全边界。请只使用你信任的脚本，并尽量在 Docker 容器、非 root 用户、只读文件系统下运行。
- 服务只应暴露在局域网内，不要直接端口映射到公网；如需外网访问请走 VPN 或带认证的 HTTPS 反向代理。
- 许多落雪音源会抓取商业音乐平台的接口，可能违反平台条款和版权法律。请在合法授权范围内使用；本项目不提供、不推荐任何具体音源脚本。
- TrackFerry 官方文档也明确说明仅限合法自建与非商业自用。

---

## 目录结构

```
lx-subsonic-bridge/
├── server.mjs                 # 入口
├── src/
│   ├── config.mjs             # 环境变量配置
│   ├── logger.mjs
│   ├── lx-runtime.mjs         # 落雪音源脚本运行时（globalThis.lx）
│   ├── bridge-service.mjs     # 歌曲/专辑/歌手映射、缓存、取链
│   ├── subsonic-api.mjs       # Subsonic HTTP 接口与音频代理
│   ├── debug-ui.mjs           # 调试 Web 服务端（Basic 登录、会话、日志、清缓存）
│   ├── debug-ui.html          # 调试 Web 页面（单文件，无外部依赖）
│   └── search/                # 平台搜索（移植自 LX Music）
├── sources/                   # 放你自己的落雪音源 .js
├── test/                      # 端到端测试
├── Dockerfile
├── docker-compose.yml
└── NOTICE
```
