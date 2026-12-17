#!/usr/bin/env bash
# 构建 Debian 安装包（lx-subsonic-bridge_x.y.z_all.deb）
#
#   bash scripts/build-deb.sh
#
# 产物在 dist/ 目录，安装： sudo dpkg -i dist/lx-subsonic-bridge_*.deb
set -Eeuo pipefail
cd "$(dirname "$0")/.."

NAME="lx-subsonic-bridge"
VERSION="$(node -p "require('./package.json').version")"
DESC="$(node -p "require('./package.json').description")"
OUT="dist"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

command -v dpkg-deb >/dev/null || { echo "需要 dpkg-deb（apt install dpkg-dev）" >&2; exit 1; }

APP="$STAGE/usr/lib/$NAME"
mkdir -p "$APP" "$STAGE/usr/bin" "$STAGE/lib/systemd/system" "$STAGE/DEBIAN"
cp -r server.mjs cli.mjs package.json src "$APP/"

cat > "$STAGE/usr/bin/$NAME" <<'LAUNCHER'
#!/bin/sh
# lx-subsonic-bridge 启动器
INSTALL_DIR="${LX_SUBSONIC_DIR:-/usr/lib/lx-subsonic-bridge}"
DATA_DIR="${LX_SUBSONIC_DATA:-/var/lib/lx-subsonic-bridge}"
export HOST="${HOST:-0.0.0.0}"
export PORT="${PORT:-4533}"
export LX_SOURCE_DIR="$DATA_DIR"
exec node "$INSTALL_DIR/server.mjs" "$@"
LAUNCHER
chmod 755 "$STAGE/usr/bin/$NAME"

cat > "$STAGE/lib/systemd/system/$NAME.service" <<UNIT
[Unit]
Description=lx-subsonic-bridge - LX 音源转 Subsonic 服务
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=lxbridge
Group=lxbridge
WorkingDirectory=/usr/lib/$NAME
Environment=HOST=0.0.0.0
Environment=PORT=4533
Environment=LX_SOURCE_DIR=/var/lib/$NAME
Environment=LOG_LEVEL=info
Environment=TZ=Asia/Shanghai
Environment=DEBUG_UI=1
ExecStart=/usr/bin/$NAME
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/$NAME

[Install]
WantedBy=multi-user.target
UNIT

cat > "$STAGE/DEBIAN/control" <<CTRL
Package: $NAME
Version: $VERSION
Section: sound
Priority: optional
Architecture: all
Depends: nodejs (>= 18)
Maintainer: NoJx98
Description: $NAME
 $DESC
CTRL

cat > "$STAGE/DEBIAN/postinst" <<'POST'
#!/bin/sh
set -e
id -u lxbridge >/dev/null 2>&1 || \
  useradd --system --home /var/lib/lx-subsonic-bridge --shell /usr/sbin/nologin lxbridge 2>/dev/null || true
mkdir -p /var/lib/lx-subsonic-bridge
chown -R lxbridge:lxbridge /var/lib/lx-subsonic-bridge 2>/dev/null || true
if command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload 2>/dev/null || true
  systemctl enable lx-subsonic-bridge 2>/dev/null || true
fi
exit 0
POST

cat > "$STAGE/DEBIAN/prerm" <<'PRE'
#!/bin/sh
set -e
command -v systemctl >/dev/null 2>&1 && systemctl stop lx-subsonic-bridge 2>/dev/null || true
exit 0
PRE
chmod 755 "$STAGE/DEBIAN/postinst" "$STAGE/DEBIAN/prerm"

mkdir -p "$OUT"
DEB="$OUT/${NAME}_${VERSION}_all.deb"
dpkg-deb --build --root-owner-group "$STAGE" "$DEB" >/dev/null
echo "已生成 $DEB（$(du -h "$DEB" | cut -f1)）"
echo
echo "安装： sudo dpkg -i $DEB"
echo "固件自带 node 不够新时： sudo apt install -y nodejs（Node 18+）"
