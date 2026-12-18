# Whale OneBot 独立部件发布说明（core v1.3.14 / backend v1.3.14）

> 本批只发手机端需要的共享部件：`core-v1.3.14`、`backend-v1.3.14`，以及手机索引视图 `core-index-android-v1.3.14`。
> 协议端 SEA（`protocol-v1.1.4`）、桌面协议端（`desktop-protocol-v1.1.4`）、Linux / Windows / 桌面壳与 Docker 本轮不发。

## 变更摘要（自 v1.3.4 起）

- **内置核心 `bot-core-1.3.14.zip`**
  - 机器人本体与平台彻底解耦：新增配置迁移 `config-migration.js`、`channel-transport.js`，面板与状态路由（`console/app.js`、`routes/status.js`、`routes/openai-compat.js`）调整，支持多平台绑定下按本体聚合与统一 OpenAI 兼容入口。
  - 修复在线不回话的令牌侧：热重连时刷新活跃 OneBot 客户端的地址与令牌；catchup 错峰 2.5–4 秒并单轮封顶 12 会话。
  - `onebot.js` / `sender.js` / `identity-pilot-core.js` 同步「已受理 vs 已验身」区分、快照与离线好友同步保护、原生拒绝码透传等。
- **平台后端 `backend-v1.3.14`（QQ / B 站 / 抖音）**
  - `native-bridge.mjs`：高成本原生只读查询加温和限流（45 次/分、并发 4）并透传 `1006507`；补齐第一模式相关一致性保护；`web-cgi.mjs`、`bridge/error.mjs` 同步。
  - 新增 `proxy-fetch.mjs`（出站代理）、`protocol/consistency.mjs`、`protocol/monitor-telemetry.mjs`（监测遥测：优先纯 IPv4 探测防双栈误报），`host/original-chat-bridge.mjs` 与 `protocol-standalone.mjs` 同步调整。
  - 原生环境（随协议构建）：`device-identity.c` 增补 `fopen / fopen64 / connect / getaddrinfo` 拦截、`/proc/self/task/<tid>` 路径与 `/proc/*/maps` 去 rootfs 前缀；`node-host.cc` 补齐 `PerfTrace`、`NodeContextifyContextMetrics1` 导出；`loader-bootstrap.cc` 调整。

## 主要未验项

- 独立协议端 SEA 本轮未重发（版本仍为 `protocol-v1.1.4`），新宿主符号与原生加固仅随手机端核心/后端构建验证。
- 24 小时以上多群自然浸泡稳定性。
- B 站写操作与抖音读侧真机逐项确证。
