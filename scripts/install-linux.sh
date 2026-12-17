#!/usr/bin/env bash
# lx-subsonic-bridge Linux 一键部署脚本（systemd）
#
#   sudo bash scripts/install-linux.sh
#
# 可覆盖的环境变量：
#   INSTALL_DIR  安装目录          默认 /opt/lx-subsonic-bridge
#   DATA_DIR     数据/音源目录      默认 $INSTALL_DIR/sources
#   PORT         服务端口          默认 4533
#   RUN_USER     运行用户          默认 lxbridge（自动创建）
#   REPO_URL     仓库地址          默认 GitHub
#   DRY_RUN=1    只打印不执行
set -Eeuo pipefail

INSTALL_DIR="${INSTALL_DIR:-/opt/lx-subsonic-bridge}"
DATA_DIR="${DATA_DIR:-$INSTALL_DIR/sources}"
PORT="${PORT:-4533}"
RUN_USER="${RUN_USER:-lxbridge}"
REPO_URL="${REPO_URL:-https://github.com/NoJx98/lx-subsonic-bridge.git}"
SERVICE_NAME="lx-subsonic-bridge"
DRY_RUN="${DRY_RUN:-0}"

log()  { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[!]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[x]\033[0m %s\n' "$*" >&2; exit 1; }
run()  { if [ "$DRY_RUN" = 1 ]; then printf '    [dry-run] %s\n' "$*"; else eval "$@"; fi; }

# DRY_RUN 模式不需要 root
if [ "$DRY_RUN" != 1 ]; then
  [ "$(id -u)" -eq 0 ] || die "请用 root 运行：sudo bash scripts/install-linux.sh"
fi

# ---------- 1. 检查 Node.js ----------
log "检查 Node.js"
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  warn "没有找到 node，尝试用 NodeSource 安装 Node.js 22"
  if command -v apt-get >/dev/null; then
    run "curl -fsSL https://deb.nodesource.com/setup_22.x | bash -"
    run "apt-get install -y nodejs"
  elif command -v dnf >/dev/null; then
    run "dnf install -y nodejs:22/nodistro/nodejs"
  elif command -v apk >/dev/null; then
    run "apk add --no-cache nodejs"
  else
    die "无法自动安装 Node.js，请手动安装 Node.js 18+ 后重试"
  fi
  NODE_BIN="$(command -v node || true)"
  [ -n "$NODE_BIN" ] || die "Node.js 安装失败"
fi
NODE_VER="$("$NODE_BIN" -p 'process.versions.node')"
NODE_MAJOR="${NODE_VER%%.*}"
[ "$NODE_MAJOR" -ge 18 ] || die "Node.js 版本过低（$NODE_VER），需要 18 或更高"
log "Node.js $NODE_VER（$(command -v node)）"

# ---------- 2. 运行用户 ----------
log "准备运行用户 $RUN_USER"
if ! id -u "$RUN_USER" >/dev/null 2>&1; then
  run "useradd --system --home '$INSTALL_DIR' --shell /usr/sbin/nologin '$RUN_USER' 2>/dev/null || useradd --system --home '$INSTALL_DIR' --shell /sbin/nologin '$RUN_USER'"
fi

# ---------- 3. 拉代码 ----------
log "安装到 $INSTALL_DIR"
if [ -d "$INSTALL_DIR/.git" ]; then
  log "已有仓库，执行 git pull"
  run "git -C '$INSTALL_DIR' fetch --all --prune && git -C '$INSTALL_DIR' reset --hard origin/main"
else
  command -v git >/dev/null || die "需要 git，请先安装：apt install git / dnf install git"
  run "mkdir -p '$INSTALL_DIR'"
  run "git clone --depth 1 '$REPO_URL' '$INSTALL_DIR'"
fi

# ---------- 4. 数据目录 ----------
log "准备数据目录 $DATA_DIR"
run "mkdir -p '$DATA_DIR'"
run "chown -R '$RUN_USER:$RUN_USER' '$INSTALL_DIR'"
[ "$DRY_RUN" = 1 ] && run "echo '# 放你的落雪音源 .js 在这里' > '$DATA_DIR/README.txt'"

# ---------- 5. systemd 单元 ----------
UNIT_PATH="/etc/systemd/system/${SERVICE_NAME}.service"
log "写入 systemd 单元 $UNIT_PATH"
if [ "$DRY_RUN" = 1 ]; then
  echo "    [dry-run] 生成 $UNIT_PATH:"
  cat <<UNIT | sed 's/^/      /'
[Unit]
Description=lx-subsonic-bridge - LX 音源转 Subsonic 服务
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
Group=$RUN_USER
WorkingDirectory=$INSTALL_DIR
Environment=HOST=0.0.0.0
Environment=PORT=$PORT
Environment=LX_SOURCE_DIR=$DATA_DIR
Environment=LOG_LEVEL=info
Environment=TZ=Asia/Shanghai
Environment=DEBUG_UI=1
ExecStart=$(command -v node) server.mjs
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$DATA_DIR

[Install]
WantedBy=multi-user.target
UNIT
else
  cat > "$UNIT_PATH" <<UNIT
[Unit]
Description=lx-subsonic-bridge - LX 音源转 Subsonic 服务
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
Group=$RUN_USER
WorkingDirectory=$INSTALL_DIR
Environment=HOST=0.0.0.0
Environment=PORT=$PORT
Environment=LX_SOURCE_DIR=$DATA_DIR
Environment=LOG_LEVEL=info
Environment=TZ=Asia/Shanghai
Environment=DEBUG_UI=1
ExecStart=$(command -v node) server.mjs
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$DATA_DIR

[Install]
WantedBy=multi-user.target
UNIT
  chmod 644 "$UNIT_PATH"
fi

# ---------- 6. 启动 ----------
log "启用并启动服务"
run "systemctl daemon-reload"
run "systemctl enable --now '$SERVICE_NAME'"
if [ "$DRY_RUN" != 1 ]; then
  sleep 1
  systemctl --no-pager --lines=0 status "$SERVICE_NAME" || true
fi

# ---------- 7. 端口提示 ----------
if command -v firewall-cmd >/dev/null 2>&1; then
  log "检测到 firewalld，放行 $PORT/tcp"
  run "firewall-cmd --permanent --add-port=$PORT/tcp && firewall-cmd --reload"
elif command -v ufw >/dev/null 2>&1; then
  log "检测到 ufw，放行 $PORT/tcp"
  run "ufw allow $PORT/tcp || true"
fi

cat <<EOF

$(log "安装完成")

  调试台    http://<本机IP>:$PORT/debug
  健康检查  curl http://127.0.0.1:$PORT/health
  数据目录  $DATA_DIR
  音源脚本  把落雪 .js 放进 $DATA_DIR 后：
              sudo systemctl restart $SERVICE_NAME

常用命令：

  sudo systemctl status  $SERVICE_NAME
  sudo systemctl restart $SERVICE_NAME
  sudo journalctl -u $SERVICE_NAME -f

  首次启动后到调试台「账号与安全」修改默认密码。
  忘记密码：cd $INSTALL_DIR && sudo -u $RUN_USER node cli.mjs reset-code

EOF
