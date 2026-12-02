# Whale OneBot v1.2.31（假在线四重口径根治、账密人机验证全链路修复与手机主控体验升级）

> 发布日期：2026-12-02 · 手机端 App `versionName=1.2.31` / `versionCode=12032` · 内置核心 `bot-core-1.2.31.zip`
> 端形态边界：本版为**纯手机端公开发布版**（汇聚 `v1.2.28`–`v1.2.31` 手机端与内置核心全部成果）；Windows / Linux 桌面端目前处于内部开发期，暂不公开发布。

---

## 本版核心升级（v1.2.31）

### 1. 假在线四重口径根治（保守纯观测，绝不盲杀重启）
- **持续 `MSF=0` 与连续发送失败 `1504` 审计（`android/container-watchdog.mjs` / `android/container-bot.mjs`）**：
  - `createHealthAnomalyTracker` 纳入持续 `MSF=0`（$\ge 60\text{ s}$）、连续出站失败（`OUTBOUND_FAIL` $\ge 2$ 次且无成功出站）以及 `LIMITED_GENTLE_WAKE` 将 `msfStatus` 翻回 `1` 后 5 分钟仍零收发的「唤醒后哑火」检测；
  - **严禁空抖动续命**：`onMSFStatusChange` 从 `0→1` / `2→1` 的空回调不再刷新 `lastHealthyAt`，也不清零唤醒恢复与出站连败审计；仅真实入站或成功出站可恢复健康态。
- **温和唤醒后截断旧静默计数（`android/health/events.mjs` / `settlement.mjs`）**：
  - 新增 `WAKE_WINDOW_RESET` 等 5 类事件码与 `resetForReconnect()`，执行温和唤醒时立即清零断链前旧收发计数，防止把旧流量与唤醒后静默期拼接出虚假的 `SILENCE_NONE`。
- **手机端统一警报呈现（`QqAuthState.java` / `HomeScreen` / `BoundStartScreen` / `LoginHealthScreen` / `ContainerService`）**：
  - 统一识别唤醒后哑火、连出 `1504`、持续 `MSF=0` 为降级预警，摘除在线绿灯并推送高优离线告警，绝不自动快登或刷码重启。

### 2. 账密登录平滑替换与人机验证全链路闭环
- **平滑释放旧 QQ 会话（`container-bot.mjs` / `MainActivity` / `RemoteHostDispatcher`）**：
  - 支持 `login.password` `force: true` 触发 `releaseQqSessionOnly()`，仅平滑释放并重拉 QQ 原生会话（保持 Agent 与 B 站不掉线），并向 `bot.json` 写入实时 `pwdLoginStatus` 回执供界面立即提示。
- **多步人机验证字段对齐与 WebView 早期钩子增强（`QqVerifyWebView.java` / `container-watchdog.mjs`）**：
  - 在 `onPageStarted` 与 `onPageFinished` 双时机注入 `window.mqq` 兼容桩、`XMLHttpRequest` / `fetch` 响应嗅探，并扩展从 URL `#fragment` 及 `jsbridge://ui/closeWebViews?p={...}` 载荷提取验证票据；
  - 容器端对齐 `wrapper.node` `step`、`tipsTitle`/`tipsContent`/`jumpWord` 与多步安全签名，即使服务端扫码/短信确认不返回前端 `ticket`，也自动推进 `step + 1` 并携带保留的 `sid` 与安全签名完成重试，彻底消除「验证通过仍无限重弹验证」死循环；同时新增 `waitForLoginConnected(8000)` 防止建连前过早调用 `passwordLogin`。

### 3. 手机远程控制与部署体验补全
- `RemoteHostDispatcher` 补齐 `bots.create` / `bots.delete` / `bots.setActive` 远程 RPC；
- `DeployWizardScreen` Step 2 支持向远端节点直接下发官方 QQ 安装包拉取（`env.downloadQqOfficial`），Step 3 与 `NewBotScreen` / `BotListScreen` 支持远端多机器人管理与主机自检查看；
- `RemoteControlManager` 纳入远端 `isSsoTicketInvalid()` 与 `isAnomalyDegraded()` 高优推送告警。

---

## 汇总自 v1.2.27 以来的公开版本演进（v1.2.28 – v1.2.31）

`v1.2.28`–`v1.2.30` 源码已于此前同步仓库但未单独创建 GitHub Release；本版将四版累积成果随 `bot-core-1.2.31.zip` 与签名 Release APK 一并公开发布：

| 版本 | 主要内容 |
|---|---|
| `1.2.28` | 核心包 ZIP 格式与 `ModuleArchive` 彻底对齐、302 镜像重定向修复、「一键更新全部可更新项」、5 秒早崩防误判与诊断报告导出 |
| `1.2.29` | 纠偏学习与动态教训注入闭环、`BoundStartScreen` 防跳动、出错静默容错、`msfStatus=1` + 连环 `-10003` 风暴追踪器 |
| `1.2.30` | 拟人化 P2 第三阶段：统一生活流、克制主动性 Proactive v2、纯 Node HippoRAG 个性化 PageRank 多跳图谱、睡眠巩固与 `test/cognitive-memory-eval.test.mjs` |
| **`1.2.31`** | 假在线四重口径根治（保守纯观测）、账密登录强替与人机验证 WebView 早期钩子/XHR 嗅探/`step` 递进修复、手机远程建机与部署断点补齐 |

**从 `1.2.27` 覆盖升级**：Release 签名用户直接覆盖安装即可，全部本地配置、登录态、记忆库与知识库完整保留；内置核心随新索引拉取 `bot-core-1.2.31.zip`（首次使用也可通过应用内向导完成部署）。

---

## 验证记录
- `test/container-watchdog.test.mjs`：**16/16 PASS**；
- Node 核心与认知/健康/升级全量测试套件通过；
- [run-java-logic-tests.mjs](scripts/run-java-logic-tests.mjs)：全部 **19 组**纯 Java 逻辑单元测试通过（含 `QqAuthStateTest` 49 项）；
- Release 签名 APK（`whale-onebot-1.2.31.apk`，无 `debuggable`）与 Debug APK（`1.2.31 / 12032`）均全量 `javac --release 8`（175 Java 文件）+ `apksigner` 校验通过，并通过 `audit-release-assets.mjs` 与发布前脱敏/密钥扫描检查；
- Debug APK 已通过 `adb install -r` 安装至测试设备实机运行。

## 本版**没有**验证的部分（P11 据实列出）
1. **Release 签名包未在真机安装覆盖过**（测试设备遵循 P12 继续使用同源 `1.2.31` Debug 包），仅完成构建、`aapt2` 无 `debuggable` 核验与 `apksigner verify`。
2. **`v1.2.31` 尚未在全新空白手机上重跑完整首装引导流**（最后一次干净设备全链通关在 `v1.2.16`）。
3. **账密登录新增 `window.mqq` 早期钩子与 XHR 嗅探的实网验证码通过率**尚待本次真机装入 `1.2.31` 后由用户在线触发一次 `140022008` / 滑块实测最终确认。
4. **Linux / Windows 桌面端正处于开发期**，尚未纳入本版源码树及 GitHub Release。
