# Whale OneBot v1.2.33 — 手机端账密/人机验证死锁与假绿灯哑火根治

> 发布单元：Android 手机端壳（仅更新手机端，电脑端与协议端未变动，无需重发）

## 本版核心修复

### 1. 账密登录与人机验证连环「过期 / 弹不出验证页」根治
- **修复 `step` 双重 `+1` 错位**：此前服务端返 `140022008` + `errStep=1` 时已将 `nextStep=1` 写入内存，提交滑块票据时又执行 `+1` 错发 `step=2`，导致滑块刚完成 3 秒即被腾讯拒收 `result="2" ("你太久没有操作，请重新登录。")`。现改为将 `lastSentStep` 与服务端下发的 `nextStep` 分离，续步严格按服务端 `nextStep` 提交（`0 → 1`）。
- **修复重输账密继承过期 `sid` 死锁**：此前重新提交账密（`captchaExtra=null`）时未清空上一轮作废的 `proofWaterSid` / `proofWaterRand` / `newDeviceLoginSig`，导致腾讯直接秒拒 `140022012` 且不再下发新验证页。现改为：全新提交强制归零 `step=0` 并清空旧验证上下文；非验证类失败（`result="2"` / `140022012` / 密码错误等）与切换扫码/快登时立即清空 `pendingPwdLogin`；增加 `pwdLoginInFlight` 防双击并发连击。
- **修复错误分类与日志误记**：`result="2"` / `140022012` 等账密验证超时不再被误归类为 `token_expired_140022015`（快登令牌过期）；扫码成功不再被误记为 `PASSWORD_LOGIN_RESULT -> succeeded`。
- **加固内置人机验证 WebView 与提示**：`QqVerifyWebView` 跳过对初始 `verifyUrl` 本身参数的误匹配（防止携带初始 `sig=` 的页面提前关闭）；`BoundStartScreen` 按 `verifyUrl + verifyAt` 组合键去重提示。

### 2. 治理 `LIMITED_GENTLE_WAKE` 假绿灯静默哑火（遵循 P3）
- 触发 `LIMITED_GENTLE_WAKE` 时不再调用 `setOnNetworkChanged` 刺激底层连接层，并立即诚实切入 `degraded`（`msf_disconnected_waking`）等待真实收发验真。
- 处于温和唤醒待验真期（`postWakePending`）或已实锤唤醒哑火（`postWakeSilentSuspected`）时，收到内核局部 `MSF=1` 回调不再伪造 `online` 绿灯，必须等到真实入站或成功出站消息后才恢复 `agent-running` 绿灯。

### 3. 伴随缺陷止血
- **`ContainerService.isTcpPortListening`**：Android 10+（API 29+）直接跳过 `/proc/net/tcp*` 读取，根治每秒 2 条 SELinux `avc: denied` 刷屏。
- **`ContainerService.startQrRetryDaemon`**：补发前检查 `bot.json`，用户已在线或已进入账密/验证流程时立即停手，杜绝登录成功后继续连发 3 次多余 `request_qr`。

## 本版包含的部件
- App：`1.2.33 (12034)`（release 签名 APK）
- 内置核心：`1.2.31`（`bot-core-1.2.31.zip`，未改动）
- 索引：手机视图 `release-index.json`（与 `v1.2.32` 手机视图一致，`core-channel-v1` 维持 `sequence=10` 无需滚动）

## 验证记录
- Node 单测：`test/container-watchdog.test.mjs` **17/17 通过**（含新增账密多步验证 `step=0→1`、重输清旧 `sid`、非验证失败清空、`2`/`140022012` 分类回归测试）；`test/update-chain-v1228.test.mjs` + `test/keepalive-config.test.mjs` **21/21 通过**
- Java 纯逻辑单测：`KeepAliveProfileTest`（38/38）+ `QqAuthStateTest`（49/49）+ `ComponentIndexTest`（32/32）**全部通过**
- Android 全量编译：175 个 `.java` `javac --release 8` EXIT=0，debug + release 双包 `apksigner verify` 通过
- 测试机（Redmi Note 12 Turbo，Android 14）：debug 包 `1.2.33 (12034)` 推包校验 MD5 一致并 `pm install -r` 覆盖成功

## 本版**没有**验证的部分（P11 据实列出）
1. **真机账密登录 + 腾讯滑块/新设备实网交互验证尚未由真人执行** —— 需由用户在手机解锁启动 App 后实测输入账密并完成人机验证。
2. **长期（≥24 小时）真机 MSF 长连接稳定性未在本版重新跑满观测周期** —— 需待用户上线后持续采集监控轨验证。
3. **全新空白手机首装引导流未重跑**（最后一次干净设备全链通关在 `v1.2.16`）。
4. **电脑端（Linux / Windows / Electron 桌面控制台）与独立协议端本版未改动、未重新打包发布**。


