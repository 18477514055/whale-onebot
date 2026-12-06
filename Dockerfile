# [layer: tooling] Whale OneBot 官方无头 Linux 容器镜像（M1b / D292 / D293）
# - 纯无头运行（无需 Xvfb/GUI）：wrapper.node 所需最小开源共享库已随自包含包落盘至 runtime/lib
# - 镜像内绝不含任何腾讯二进制（wrapper.node / 官方 .deb），首次启动或运行 `whale qq-install` 时自动获取
# - 支持 linux/amd64 与 linux/arm64

FROM debian:trixie-slim AS stage
ARG TARGETARCH
ARG WHALE_VERSION=1.3.10

WORKDIR /build
COPY dist/whale-onebot-linux-*.tar.gz /tmp/bundles/
RUN set -eux; \
    case "${TARGETARCH:-amd64}" in \
      amd64) ARCH_TAG="x64" ;; \
      arm64) ARCH_TAG="arm64" ;; \
      *) echo "Unsupported TARGETARCH=${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    BUNDLE="/tmp/bundles/whale-onebot-linux-${ARCH_TAG}-${WHALE_VERSION}.tar.gz"; \
    test -f "$BUNDLE"; \
    mkdir -p /opt/whale-onebot; \
    tar -xzf "$BUNDLE" --strip-components=1 -C /opt/whale-onebot; \
    chmod 0755 /opt/whale-onebot/bin/whale /opt/whale-onebot/runtime/bin/node /opt/whale-onebot/install.sh

FROM debian:trixie-slim
ARG WHALE_VERSION=1.3.10

LABEL org.opencontainers.image.title="Whale OneBot" \
      org.opencontainers.image.description="Self-contained Whale OneBot Linux Host Daemon, OneBot 11 Protocol & Builtin Core (no Tencent binaries bundled)" \
      org.opencontainers.image.version="${WHALE_VERSION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      ffmpeg \
      libgnutls30t64 \
      libgssapi-krb5-2 \
      xz-utils \
      zstd \
      tar \
    && rm -rf /var/lib/apt/lists/*

COPY --from=stage /opt/whale-onebot /opt/whale-onebot
COPY docker/entrypoint.sh /usr/local/bin/whale-entrypoint.sh
RUN groupadd -g 1000 whale && useradd -u 1000 -g 1000 -m -s /bin/bash whale \
    && sed -i 's/\r$//' /usr/local/bin/whale-entrypoint.sh \
    && chmod 0755 /usr/local/bin/whale-entrypoint.sh \
    && ln -sf /opt/whale-onebot/bin/whale /usr/local/bin/whale \
    && mkdir -p /data \
    && chown -R whale:whale /data /opt/whale-onebot

USER whale

ENV WHALE_RUNTIME=linux \
    WHALE_HOME=/data \
    WHALE_HOST=0.0.0.0 \
    WHALE_PORT=41909 \
    WHALE_P2P_PORT=41988 \
    WHALE_AUTO_INSTALL_QQ=1

VOLUME ["/data"]
EXPOSE 41909 41988 3001 3002 3210

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD /opt/whale-onebot/runtime/bin/node -e "fetch('http://127.0.0.1:' + (process.env.WHALE_PORT || 41909) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/local/bin/whale-entrypoint.sh"]
