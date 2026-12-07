# Whale OneBot `v1.4.2`（桌面控制台 · Linux 壳 · Windows 壳 · Docker）发布说明

> 发布单元：P14 第 7 / 8 / 9 / 10 单元（Linux 壳 ×2、Windows 壳、桌面控制台 Win+Linux、Docker 镜像）
> tag：`shell-desktop-v1.4.2` / `shell-linux-v1.4.2` / `shell-windows-v1.4.2` / `ghcr.io/18477514055/whale-onebot:1.4.2`

---

## 一、这一版改了什么

**主题：提示词「光标处纯英文工具名快速填充」、根治桌面/Linux/Docker 端 `LOCAL_ACCOUNT_GUARD` 与 OneBot 401/1401 全链路缺陷、修复 P2P 假热重载与模型库覆盖 Bug、脱敏诊断包防令牌泄露，同步内嵌核心 `1.3.2` 与协议层 `1.1.2`。**

### 1. 提示词「光标处纯英文工具名快速填充」（Web / Desktop SPA）
- 在人设管理页（`BotDetailPage`，同步补齐 `persona.customRules` 编辑框）、高级配置页（`ConfigEditor` `persona.roleText`/`customRules`）与新建机器人向导（`NewBotWizard`）统一接入 `ToolQuickInsertBar`。
- 点击任意工具芯片，通过 `onMouseDown preventDefault` 保持输入框焦点并直接把纯英文工具名（如 `web_search`）精准插入当前光标处；覆盖全部 **87 项内置工具 + 已连 MCP 单个工具 + 已启用插件工具**。
- 独立「🧰 工具列表与开关」页签保持完整，继续负责按单个工具粒度自由启停。

### 2. 桌面 / Linux / Docker 运行端鉴权、账号守卫与配置脑裂根治
- **彻底解决非 Android 端 `LOCAL_ACCOUNT_GUARD` 与 401/1401**：`bot-registry.mjs` 为所有新建与默认机器人自动持久化共享 `onebotToken` 供 `startAgent` 与 `startQq` 同步，同步写回 `config.json` 并传递已知 QQ UIN；核心 `local-account-guard.js` 在未显式指定 `WHALE_STANDALONE_SELF_ID` 时改为按当前已鉴权连接首次 `get_login_info` 动态锁号，不再被默认 `100000001` 拦截。
- **修复 P2P `config.save` 假热重载**：`linux/p2p/host-server.mjs` 写盘后真实调用运行中 Agent `/api/config/reload`（并透传可选 `server.token`），返回真实 `reloaded` 状态；`host-daemon.mjs` 本地代理同样补齐 `server.token` 透传。
- **修复模型库四重脑裂**：`BotDetailPage` 分配模型改为按 `provider.id` 合并（不再整数组覆盖销毁其他渠道）；`model-library.mjs` 同时写入 `baseURL`/`baseUrl`、`displayName`/`name`、`api`/`protocol` 全量兼容键。
- **修复 5 个 Daemon 接口与 CLI 缺陷**：修复 `/api/wizard/rollback`（改用 `readJsonBody` + `stopBot` 不再误停全机 + `await deleteBot`）、`/api/bots/:id/reset`（支持 `presetId` 并热重载）、`/api/qq-install-status`（修 `this.paths` 500）、`/api/host/presets/export & import`、`/api/wizard/create-bot`（修 `startQq`）、默认 `bot-local-1` 的 `botWsPort (3002)` 与 `biliPort` 撞端口，以及 `whale quickstart` 的 QQ 检测对象判断 bug。

### 3. 全站状态口径统一、半残连接识别、脱敏诊断包与国内镜像更新
- **半残连接透明化**：`BotDashboardPanel`、`BotDetailPage`、`MonitorCenterPage` 识别 `onebot.connected && !onebot.self?.user_id` 并明确提示「已连未验身 / 鉴权异常」；修正 `qqHealth.js`、`AllBotsPage`、`HomeDevicesPage` 与 `host-daemon.mjs` 中 `agentRunning` 与 `qqRunning` 混用问题。
- **诊断包安全与日志补齐**：`health-archive.mjs` 递归脱敏 `bots` 与 `agentSnapshots` 中所有 `token`/`secret`/`apiKey`/`cookie` 字段（彻底杜绝 `onebotToken` 泄露）；`bot-registry.mjs` 修复 `getLogs('qq')` 漏读 `state/<botId>/bot.log` 并补齐 `agent-stderr.log`、`/api/status`、`/api/incidents` 与配置摘要。
- **桌面端更新器国内镜像容灾**：`updater.mjs` 真正接入 `networkOptions` 国内镜像回退链，并修复 `VersionCenterPage` 触发远端手机版本刷新的参数错误。
- 桌面控制台 pin 指向 `shell-desktop-v1.4.2/release-index.json`，电脑签名渠道滚动至 `sequence = 14`。

## 二、目前还没有验证过的（只列主要项）
- **Linux AppImage**：由 GitHub Actions Ubuntu runner 构建与签名，尚未在实体 Linux 桌面 GUI 环境中交互启动实测。
- **B 站写操作 / 抖音读侧**：需真实登录态在桌面端逐项验证。

---

*本版按 P11 发正式 Release。*
