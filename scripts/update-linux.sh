#!/usr/bin/env bash
# 升级 lx-subsonic-bridge（systemd 部署）
#
#   sudo bash /opt/lx-subsonic-bridge/scripts/update-linux.sh
set -Eeuo pipefail
INSTALL_DIR="${INSTALL_DIR:-/opt/lx-subsonic-bridge}"
SERVICE_NAME="lx-subsonic-bridge"

[ "$(id -u)" -eq 0 ] || { echo "请用 root 运行：sudo bash $0" >&2; exit 1; }
[ -d "$INSTALL_DIR/.git" ] || { echo "$INSTALL_DIR 不是 git 仓库" >&2; exit 1; }

echo "==> 备份数据目录 $INSTALL_DIR/sources"
tar -czf "$INSTALL_DIR/sources-backup-$(date +%Y%m%d-%H%M%S).tar.gz" -C "$INSTALL_DIR" sources 2>/dev/null || true

echo "==> 拉取最新代码"
git -C "$INSTALL_DIR" fetch --all --prune
BEFORE="$(git -C "$INSTALL_DIR" rev-parse --short HEAD)"
git -C "$INSTALL_DIR" reset --hard origin/main
AFTER="$(git -C "$INSTALL_DIR" rev-parse --short HEAD)"
echo "    $BEFORE → $AFTER"
git -C "$INSTALL_DIR" log --oneline "$BEFORE..$AFTER" 2>/dev/null | head -10 || true

echo "==> 重启服务"
systemctl restart "$SERVICE_NAME"
sleep 1
systemctl --no-pager --lines=8 status "$SERVICE_NAME" || true
