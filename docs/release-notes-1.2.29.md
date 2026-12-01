# Whale OneBot v1.2.29（纠偏学习全链路闭环、扫码页防跳动、静默容错与假在线风暴根治）

> 日期：2026-12-01 · App `versionName=1.2.29` / `versionCode=12030` · 源码与测试机 Debug 包已就绪（GitHub Release `v1.2.29` 待单独确认发布）

## 本版核心修复与增强

### 1. 纠偏学习与动态教训注入全链路闭环（`[layer: core-bot]`）
- **解除纠偏学习对低社交电量的误伤压制（`group-dynamics.js` / `orchestrator.js`）**：新增 `detectCorrectionOrLookupCue`，当群内出现“说错了/不对/查一下”等明确纠正或求证信号时提高显著性并旁路低电量限流，确保被纠正回合稳定进入工具核验与学习流程。
- **修复 `lessons/store.js` 的 `{ limit }` 参数 NaN 死穴并接入按需注入**：兼容数值与 `{ limit }` 对象两种调用签名；新增 `lessonsForPrompt` 按当前群聊与话题相关性按需注入教训与梗知识。
- **补全工具分类、纠正词库与搜索回落（`experimental-tool-scheduler.js` / `living-memory/cognition.js` / `llm/web-search.js`）**：完整归类学习与记忆读写工具、扩展群聊纠偏触发词，并为联网检索补齐 DeepSeek Provider 回落路径。
- **新增回合后自省学习器（`learning/post-turn-learner.js`）**：对话模型忘记调用 `lesson_remember` 时在回合后自动复核纠偏/查证内容，并严格拦截未经核验的臆测写入。

### 2. QQ 扫码页防上下窜动与静默拟人容错（`[layer: shell-android][layer: core-bot]`）
- **根治 QQ 扫码/启动页上下窜动（`BoundStartScreen.java` / `QrPanel.java`）**：移除内嵌日志框的 `logScroll.fullScroll(View.FOCUS_DOWN)` 与 `setTextIsSelectable(true)`（防止每秒刷新日志时抢占焦点把外层 `ScrollView` 拉到底部），改为 `FOCUS_BLOCK_DESCENDANTS` + `scrollTo` 并保持外层滚动位置；为可见性、票据栏、倒计时宽度补充脏检查防重排。
- **出错时默认直接沉默（`orchestrator.js` / `config-legacy.js`）**：移除 `#ensureDirectedReply` 中的“刚走神了，你再说一遍”等兜底话术，并将 `#maybeSayFailureNotice` 与 `failureNotice.enabled` 默认改为关闭，出错不再向群内发提示语。

### 3. 根治 `msfStatus=1` + 连环 `-10003` 假在线绿灯盲区（`[layer: shell-android][layer: environment]`）
- **连续 MSF 票据失效风暴追踪器（`container-watchdog.mjs` / `container-bot.mjs`）**：
  - 修复此前 `onMSFStatusChange 1` 瞬时闪烁即清空 `lastMsfError`、且 `evaluateLimitedMsfHardFreeze` 只认 `msfStatus=2` 导致“连续数十次 `-10003` + 长期零入站但全页面仍显示在线正常”的重大盲区；
  - `createSsoTicketStormTracker` 仅在真实收到入站消息、成功出站或主动探活成功时清零；连续 `≥3` 次 `-10003/-10004` 且持续 `≥ msfDownHoldMs(3m)` + 零入站 `≥ inboundSilenceMs(3m)` 时，先立即脱离假绿灯（`degraded`）并留痕 `SSO_TICKET_STORM_OFFLINE`，再按 `limited` 策略执行克制三阶恢复（1 次不掐网温和唤醒 → 24h 唯一配额快登重拉 → 失败停手告警转人工）。
- **全端统一状态真源防假绿灯（`QqAuthState.java` / `HomeScreen` / `BoundStartScreen` / `LoginHealthScreen` / `PlatformMonitorScreen` / `ContainerService`）**：
  - `QqAuthState` 解析 `lastMsfError` 与 `health.sso.ticketErrorCount` 等字段并暴露 `isSsoTicketInvalid()`；
  - 票据异常激活时所有首页卡片、保活总览条、QQ 独立页、监控中心及后台离线通知监听统一报“票据异常 · -10003”并触发告警，不再在掉线后继续显示绿色“在线”。

## 已验证内容
- Node 定向回归测试（`container-watchdog` / `keepalive-config` / `learning-loop-v1229` / `update-chain-v1228` / `incident-pilot-v1227` / `health-archive-v1226`）：**35/35** 全部通过。
- Java 纯逻辑测试（`scripts/run-java-logic-tests.mjs`）：19 个测试类全部通过（含 `QqAuthStateTest` 36 项断言）。
- 健康事件基座离线验收（`scripts/verify-health-base.mjs`）：**24/24** 全部通过（含 175 个 Java 源码真编译）。
- 真机验证（`marble` `100.122.52.103:41387`）：已将 `1.2.29 (12030)` Debug APK（MD5 一致：`5617baca56a60d5e63e497b9d894f4a9`）及 9 份热更新核心 JS 源码推送并核验启动，`bot.json` 正确识别过期快登票据停留在 `token-expired` 且无 `AndroidRuntime` 致命报错。

## 本版未验证部分（P11 据实列出）
1. 尚未在测试机执行真实扫码重登后的在线期 `-10003` 连环风暴实景注入与自动 1x/24h 重拉验证。
2. GitHub Release `v1.2.29` 尚未正式创建与发布，亦未重编 Release 签名 APK。
