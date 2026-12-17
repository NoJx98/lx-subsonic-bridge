#!/usr/bin/env bash
# 卸载 lx-subsonic-bridge（systemd 部署）
#
#   sudo bash scripts/uninstall-linux.sh            # 保留数据目录
#   sudo bash scripts/uninstall-linux.sh --purge    # 连数据目录一起删除
set -Eeuo pipefail
INSTALL_DIR="${INSTALL_DIR:-/opt/lx-subsonic-bridge}"
DATA_DIR="${DATA_DIR:-$INSTALL_DIR/sources}"
SERVICE_NAME="lx-subsonic-bridge"
RUN_USER="${RUN_USER:-lxbridge}"
PURGE=0
[ "${1:-}" = "--purge" ] && PURGE=1

[ "$(id -u)" -eq 0 ] || { echo "请用 root 运行：sudo bash $0" >&2; exit 1; }

echo "==> 停止并禁用服务"
systemctl disable --now "$SERVICE_NAME" 2>/dev/null || true
rm -f "/etc/systemd/system/${SERVICE_NAME}.service"
systemctl daemon-reload

if [ "$PURGE" = 1 ]; then
  echo "==> 删除安装目录与数据 $INSTALL_DIR"
  rm -rf "$INSTALL_DIR"
  id -u "$RUN_USER" >/dev/null 2>&1 && userdel "$RUN_USER" 2>/dev/null || true
else
  echo "==> 已保留数据目录：$DATA_DIR"
  echo "    如需彻底删除：sudo bash $0 --purge"
fi
echo "完成。"
