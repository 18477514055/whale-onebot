# Whale OneBot 1.2.23（versionCode 12024）发布说明

本版本正式收口健康观测基座（D290 P0–P4）、自愈总开关（D291）、「关闭 QQ / 打开 QQ」主入口与 UI 快照新鲜度校验，并一次性根治独立源码审计发现的 **8 项核心 Bug** 及 P0 拟人化群聊过度静默问题。

## 核心修复

1. **保活与自愈系统全链路 Bug 清零（`[layer: shell-android]` + `[layer: environment]`）**
   - **修复 A1 被动优先失效**：`android/health/keepalive-config.mjs` 新增 `isMsfOnline()`，兼容 `'online'`/`'connected'`/`'proxy-online'`/`1`/`true`，彻底杜绝正常在线被误判为 `msf-down` 退化回高频探活；
   - **闭环 D291 自愈总开关并移除 30 分钟归零无限重启**：`ContainerService.java` 8 秒自动重启循环、网络恢复回调、`WatchdogReceiver.java` 闹钟拉活与 `container-bot.mjs` `network_available` 唤醒全部受 `selfHealEnabled` 约束；删除无据的 30 分钟 `botRestarts` 归零逻辑；
   - **修复「打开 QQ」在容器未启时被吞点击**：`ContainerService.java` 新增 `pendingUserStartQq`，用户显式点击「打开 QQ」时容器就绪后必一次性拉起 QQ，不再被总开关关闭状态吞掉；
   - **修复 `checkHeartbeatFreeze` 120 秒自相矛盾**：改用无年龄 `parseBotJson` + `hasLiveBotProcess()` + 配置化 `heartbeatFreezeMs`，既不因 120 秒 `snapshotStale` 清零 `freezeLatch` 漏报假死，也不因进程已退出误报；
   - **统一健康事件本地日期**：`container-bot.mjs` 新增 `localDayKey()`，消除每天 00:00–08:00 与 `container-health-writer.mjs` / `HealthEventWriter.java` 的 UTC/CST 跨天文件劈叉；
   - **接通纸面保活配置与 `lastOutboundOkAt=0` 兜底**：真接入 24 小时 `relogin.maxPerDay`/`cooldownMs` 配额、`watchdogFusePerDay`、`heartbeatFreezeMs`；`lastOutboundOkAt === 0` 时用在线片段起点兜底计算 `outboundSilenceMs`；`selfHealOn()` 补 2 秒 mtime 缓存；
   - **消除 UI 主线程导出卡顿**：`LoginHealthScreen.java` 将「导出诊断包」迁入独立后台线程执行。

2. **平衡 P0 拟人化群聊发言率（`[layer: core-bot]`）**
   - `input/agent-app/src/core/group-dynamics.js`：修正 `evaluateLiteToM` 提示词中“绝大多数时候默认选 `SILENT_ABSORB`”造成的两层概率乘法压制，使群聊在通过回复概率抽样后只在确实不宜插嘴时静默，自然接话率恢复正常。

3. **仓库与公开仓导出收口（`[layer: protocol]` + `[layer: docs]`）**
   - 收口 `src/protocol/core.mjs` / `src/host/original-chat-bridge.mjs` / `src/service.mjs` 出入站打点与全套健康观测模块、`HealthEventWriter.java` / `HealthBundle.java` / `container-health-writer.mjs`，彻底消除 `5eead39` 遗留的未提交依赖断链；
   - 补齐 `scripts/export-public-tree.mjs` 中遗漏的 `keepalive-config.mjs` / `container-watchdog.mjs` / `binding-host.mjs` / `bili-protocol-host.mjs`。
