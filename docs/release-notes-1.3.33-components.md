# Whale OneBot 独立部件发布说明（core v1.3.32 / backend v1.3.33 · v1.3.32）

> 本批只发手机端需要的共享部件：`core-v1.3.32`、`backend-v1.3.33`（QQ 后端）、`backend-v1.3.32`（B站 / 抖音后端），以及手机索引视图 `core-index-android-v1.3.33`。
> 协议端 SEA（`protocol-v1.1.4`）、桌面协议端（`desktop-protocol-v1.1.4`）、Linux / Windows / 桌面壳与 Docker 本轮不发（源码已同步，版本号已递增到协议 1.1.6 / 壳 1.4.6，后续再发）。

## 变更摘要（自 v1.3.14 起）

- **内置核心 `bot-core-1.3.32.zip`**（329 个文件）
  - 机器人核心自 1.3.14 起累积：跨群调度与抖动保护、非 Hook 常用动作与媒体分路、多机器人群聊指代、40% 参与率 / 表情 1/3 / 颜文字 1/5 两档软偏好、本地保护不注销凭据（D305）、MSF 白名单与快登六时点 T0–T5、B 站独立绑定与重授权票据接管、B 站五类写权限分权、独立聊天室与全局模型 / 扩展库等。
  - 核心源码在 1.3.32 对齐后未再变更，故本批核心版本保持 `1.3.32`。
- **QQ 平台后端 `platform-qq-1.3.33.zip`（`backend-v1.3.33`）**
  - 包含平台 QQ 后端、`src/bridge` 与 Android 容器侧脚本（`container-bot.mjs`、`container-login.mjs`、`container-watchdog.mjs`、`container-health-writer.mjs`、`binding-host.mjs`、`bili-protocol-host.mjs`、`android/health/**`）。
  - 容器侧脚本自 1.3.32 后有改动：新增首错窗口（`createFirstErrorWindow`，首错前 10 分钟 / 后 5 分钟、最多 8 段）、按登录段隔离健康计数、控制端 `generation` 改读 `state.loginGeneration`，以及 1.3.33 对齐中的手动登录意图与实例取证修正。
- **B站 平台后端 `platform-bilibili-1.3.32.zip`（`backend-v1.3.32`）**
  - 包含 `src/platforms/bilibili/**`；自 1.3.14 起包括 B 站五类写权限分权与旧总闸迁移保护、独立绑定 / 重授权票据接管、扫码失败分类与竞态修复、限流隔离等。源码在 1.3.32 对齐后未变。
- **抖音 平台后端 `platform-douyin-1.3.32.zip`（`backend-v1.3.32`）**
  - 包含 `src/platforms/douyin/**`；随 1.3.32 全端对齐更新读侧会话相关逻辑与能力提示。源码在 1.3.32 对齐后未变。

## 主要未验项

- 独立协议端 SEA 本轮未重发（版本仍为 `protocol-v1.1.4`），新宿主符号与原生加固仅随手机端核心 / QQ 后端构建验证。
- 24 小时以上同号自然在线未达终验；B 站写操作、抖音读侧真实真机链路未逐项确证。
- 电脑端各壳、桌面协议端与 Docker 仍停留在上一次发布版本，源码已推进到 1.4.6 / 1.1.6。
