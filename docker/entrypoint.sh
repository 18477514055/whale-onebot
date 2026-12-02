#!/usr/bin/env bash
set -euo pipefail

export WHALE_RUNTIME=linux
export WHALE_HOME="${WHALE_HOME:-/data}"
export WHALE_HOST="${WHALE_HOST:-0.0.0.0}"
export WHALE_PORT="${WHALE_PORT:-41909}"
export WHALE_P2P_PORT="${WHALE_P2P_PORT:-41988}"
export WHALE_AUTO_INSTALL_QQ="${WHALE_AUTO_INSTALL_QQ:-1}"

mkdir -p "$WHALE_HOME"

# 若容器内尚未存在官方 QQ 运行时，且开启自动拉取，则免 root 下载/解包至持久化卷 $WHALE_HOME/qq-client
# 遵循 D293/P4-2：镜像本身绝不内置任何腾讯二进制文件。
if [ "$WHALE_AUTO_INSTALL_QQ" = "1" ] && \
   [ ! -f "$WHALE_HOME/qq-client/opt/QQ/resources/app/wrapper.node" ] && \
   [ ! -f "/opt/QQ/resources/app/wrapper.node" ]; then
  if [ -n "${WHALE_QQ_DEB:-}" ] && [ -f "$WHALE_QQ_DEB" ]; then
    echo "[whale-docker] 从本地挂载 .deb 解包 QQ 运行时：$WHALE_QQ_DEB"
    /opt/whale-onebot/bin/whale qq-install --deb "$WHALE_QQ_DEB" || echo "[whale-docker] WARN: 本地 .deb 解包失败，稍后可在控制台或 CLI 手动安装"
  else
    echo "[whale-docker] 首次启动：按架构从腾讯官方源拉取并免 root 解包 QQ 运行时..."
    /opt/whale-onebot/bin/whale qq-install || echo "[whale-docker] WARN: 官方 QQ 自动拉取失败，请检查网络或通过 WHALE_QQ_DEB 挂载本地 .deb"
  fi
fi

if [ "$#" -gt 0 ]; then
  exec /opt/whale-onebot/bin/whale "$@"
fi

exec /opt/whale-onebot/bin/whale daemon \
  --host "$WHALE_HOST" \
  --port "$WHALE_PORT" \
  --p2p-port "$WHALE_P2P_PORT" \
  --home "$WHALE_HOME"
