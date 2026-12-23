#!/usr/bin/env bash
set -euo pipefail

export WHALE_RUNTIME=linux
export WHALE_HOME="${WHALE_HOME:-/data}"
export WHALE_HOST="${WHALE_HOST:-0.0.0.0}"
export WHALE_PORT="${WHALE_PORT:-41909}"
export WHALE_P2P_PORT="${WHALE_P2P_PORT:-41988}"
export WHALE_AUTO_INSTALL_QQ="${WHALE_AUTO_INSTALL_QQ:-1}"

mkdir -p "$WHALE_HOME"
QQ_ERR_FILE="$WHALE_HOME/.qq-install-error.json"

# 若容器内尚未存在官方 QQ 运行时，且开启自动拉取，则免 root 下载/解包至持久化卷 $WHALE_HOME/qq-client
# 遵循 D293/P4-2：镜像本身绝不内置任何腾讯二进制文件。
if [ "$WHALE_AUTO_INSTALL_QQ" = "1" ] && \
   [ ! -f "$WHALE_HOME/qq-client/opt/QQ/resources/app/wrapper.node" ] && \
   [ ! -f "/opt/QQ/resources/app/wrapper.node" ]; then
  if [ -n "${WHALE_QQ_DEB:-}" ] && [ -f "$WHALE_QQ_DEB" ]; then
    echo "[whale-docker] 从本地挂载 .deb 解包 QQ 运行时：$WHALE_QQ_DEB"
    if /opt/whale-onebot/bin/whale qq-install --deb "$WHALE_QQ_DEB"; then
      rm -f "$QQ_ERR_FILE"
    else
      echo "[whale-docker] WARN: 本地 .deb 解包失败，稍后可在控制台或 CLI 手动安装"
      printf '{"at":%s,"source":"local-deb","message":"本地挂载的 QQ .deb 解包失败，请检查文件完整性或重新挂载 WHALE_QQ_DEB"}\n' "$(date +%s)000" > "$QQ_ERR_FILE"
    fi
  else
    echo "[whale-docker] 首次启动：按架构从腾讯官方源拉取并免 root 解包 QQ 运行时..."
    if /opt/whale-onebot/bin/whale qq-install; then
      rm -f "$QQ_ERR_FILE"
    else
      echo "[whale-docker] WARN: 官方 QQ 自动拉取失败，请检查网络或通过 WHALE_QQ_DEB 挂载本地 .deb"
      printf '{"at":%s,"source":"official-download","message":"首次启动自动下载官方 QQ 失败，请检查容器网络或在控制台/CLI 执行 whale qq-install，也可挂载本地 WHALE_QQ_DEB"}\n' "$(date +%s)000" > "$QQ_ERR_FILE"
    fi
  fi
else
  rm -f "$QQ_ERR_FILE"
fi

if [ "$#" -gt 0 ]; then
  exec /opt/whale-onebot/bin/whale "$@"
fi

echo "================================================================"
echo "  Whale OneBot 容器已启动（Web 控制台端口：$WHALE_PORT）"
echo "  获取免密带 Token 登录链接：docker exec -it <容器名> whale auth-url"
echo "  终端一键建机向导：         docker exec -it <容器名> whale quickstart"
echo "  离线复算登录段与分钟轨：   docker exec -it <容器名> whale verify-run"
echo "================================================================"

exec /opt/whale-onebot/bin/whale daemon \
  --host "$WHALE_HOST" \
  --port "$WHALE_PORT" \
  --p2p-port "$WHALE_P2P_PORT" \
  --home "$WHALE_HOME"
