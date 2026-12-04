# Whale OneBot v1.2.36 / PC v1.3.2 / Protocol v1.0.2 — 根治静默下线假绿灯、移除账密回归纯净扫码与全仓 Bug 清零

> 发布日期：2026-12-04
> 本批涵盖全量受影响可发布单元：`v1.2.36`（Android 壳 12037）、`core-v1.2.36`（内置核心）、`backend-v1.2.36`（三平台后端）、`protocol-v1.0.2`（三平台协议端 SEA）、`shell-linux-v1.3.2`（Linux x64/arm64 裸包）、`shell-windows-v1.3.2`（Windows x64 裸包）、`shell-desktop-v1.3.2`（Win 安装/绿色版 + Linux AppImage + 桌面协议端）、Docker `ghcr.io/18477514055/whale-onebot:1.3.2`。
> 许可证：原创源码 **AGPL-3.0-only**；上游衍生部分及第三方依赖保留原许可证（见 `THIRD_PARTY_NOTICES.md`）。

---

## 一、核心修复：根治手机端「静默下线仍显示绿灯」与孤儿进程

1. **修复踢下线事件彻底失明**：`android/container-bot.mjs` 原先监听 `onebot.on('notice', ...)`，而协议端发出的踢下线信号走 `'event'`，导致 `kicked_offline` 从未被捕获。现已改监听 `'event'` 并接通原生 `onLoginDisConnected` 回调。
2. **根除「发送失败回执被误判为活跃入站消息」的假绿灯**：`src/host/original-chat-bridge.mjs` 与 `android/container-bot.mjs` 原本把 `onMsgInfoListUpdate`（`update: true`，含本机发消息失败回执）及空列表 `n === 0` 全部计为 `INBOUND_MESSAGE`，导致断线后反复重置 `msfDisconnectedSince = 0` 并把 `degraded` 洗回 `agent-running`。现已严格过滤 `update: true` 与 `n <= 0`。
3. **消除换号/重登进程内 `nt_1` 单例冲突与保活双扣配额**：`safe_logout` / `switch_account` / `force_relogin` 改为 `checkpointLoginDb` 落盘后干净退出，由宿主拉起全新容器子进程，并配合 `skip-auto-quick-once.json` 与 `quota-already-counted.flag` 消除 24 小时保活配额被重复扣减的问题。
4. **解决 B 站行为模拟孤儿进程堆积**：`container-bot.mjs` 退出时统一终止 `biliWorkerProc` 与 `healthWriter` 并关闭全部监听 FD；`input/agent-app/src/features/bili-behavior/worker.mjs` 新增 `.bili-worker.pid` 单实例锁。
5. **修复容器异常退出后 `botStopRequested` 误锁死与夜间静默通知未接线**：`ContainerService.java` 区分手动停止与自动恢复，持久化停止标记；接通 `KeepAliveProfile.notifyAroundClock`（关闭时 23:00–08:00 静默）并在等待扫码/被踢/异常降级时主动告警。

---

## 二、全面移除账密登录，回归纯净扫码 + 本地快捷登录

经实机协议日志与官方原生库符号核实，QQ 协议侧已对外部环境封死账密与滑块登录链路（返回 ECDH / 强风控错误码，且原生模块已移除外部环境密码新设备校验接口）。本版本全链路移除账密登录与人机弹窗：

- **Android 壳 / 桌面端 / Web 面板 / P2P RPC / 容器命令**：彻底移除账密表单、保存凭据开关、`pwd_login`、`verify` 弹窗与 `open-verify-window` IPC。
- **旧凭据自动销毁**：Android 端启动时自动对历史遗留 `files/qq-vault/saved-cred.json` 执行随机覆写清零并删除。
- **纯净扫码体验增强**：展示倒计时与一键刷新二维码、一键拉起本机 QQ、保存二维码 PNG；桌面端掉线后突出扫码引导；拉起按钮支持在离线待登录态直接触发。

---

## 三、全仓各层重要修复与能力对齐

### 协议端（`protocol-v1.0.2` / `backend-v1.2.36` / 桌面协议端）
- `src/bridge/web-cgi.mjs`：消除 JSONP 解析中动态执行代码的风险（改用严格截取 + `JSON.parse`），修复空间点赞 `unikey` 拼写错误及群相册上传 `code !== 0` 漏判。
- `src/bridge/native-bridge.mjs`：修复失败路径遗留脏完成条目；收紧群文件空页提前结束条件（要求 `peerOk && reqOk && isEnd && retCode === 0`）；`inlinePictureData` 严格受 `timeoutMs` 预算约束。
- `src/actions.mjs` & `src/protocol/core.mjs` & `src/protocol-standalone.mjs`：补齐 `send_group_notice` 群号校验与数值参数校验；`outcomeStore.confirmed()` 仅在 `latching` 为真时写入；独立协议端版本号动态读取 `protocol/package.json`。

### 内置核心（`core-v1.2.36`）
- 修复知识库重排参数顺序（`rerankDocuments(q, ...)`）、`generate_video` 调用 `ctx.onebot.call` 并在调度器中加门控串行、视频生成轮询检查取消信号与上游错误字段。
- 修复 `secret-keys.js` 漏清理 `videoGen` 与 `config-legacy.js` 漏剥离 `videoGen`/`embedding`/`rerank` 的 `has*` 掩码字段。
- 修复语义引擎配置优先级与脱敏占位符回写问题、重排器开关逻辑、OneBot Token 空环境变量覆盖问题，以及 B 站分区模式自动关闭自由浏览。

### Android 壳（`v1.2.36` · `versionCode 12037`）
- 新增 `AndroidModelLibrary.java` 并在 `RemoteHostDispatcher.java` 完整接入 15 个 `modelLibrary.*` RPC、新增 `console_http` / `bots.update` 与备份 `coreId` 自动解析，实现手机与桌面控制台对等互通。
- 统一全端保活模式枚举为 `off | limited | standard`（手机端默认 `limited`，自动兼容旧配置）。
- `SignedChannel.java` 拉取渠道与索引时追加防缓存参数与 `Cache-Control: no-cache`；`BundledEnvironment.java` 修复覆盖重装环境时保留 `qq-state` / `device` / `agent/data`。

### Linux / Windows / 桌面控制台（`v1.3.2`）
- `linux/daemon/bot-registry.mjs`：修复 `QQ_AGENT_DATA_DIR` 与 `server.port` 同步、传递 `WHALE_ONEBOT_TOKEN`、解决多实例端口冲突并支持释放后复用。
- `linux/daemon/host-daemon.mjs` & `updater.mjs`：修复 `local-wsl2` 备份代理与更新总览、修复静态目录遍历边界检查（加 `path.sep`）、修复重连定时器泄漏；新增外网下载代理（`proxyUrl` 仅作用于外部版本与模型下载，不影响本机与局域网 P2P）。
- `linux/daemon/model-library.mjs`：补全 `tokenizer_config.json`、新增下载重入锁与早期流错误监听、完善 `video` / `vision` / `memory` 同步映射与 URL 容错解析。
- `desktop/main.mjs`：修复窗口导航竞态（监听 `did-finish-load`）、修复退出时 `before-quit` 异步收尾未阻塞的问题。

---

## 四、本批关键产物摘要

| 单元 | Tag | 核心产物 | SHA-256（前 16 位） |
|---|---|---|---|
| Android 壳 | `v1.2.36` | `whale-onebot-1.2.36.apk`（`109,695,370 B`，内置 core `1.2.36`） | `20ff3b0cf27b60ee` |
| 内置核心 | `core-v1.2.36` | `bot-core-1.2.36.zip`（`1,936,318 B`，303 文件） | `ae3889cfdd7270d8` |
| 平台后端 ×3 | `backend-v1.2.36` | `platform-{qq,bilibili,douyin}-1.2.36.zip` | `863a5a36` / `9e63c86c` / `18fb2ad7` |
| 协议端 SEA ×3 | `protocol-v1.0.2` | `whale-onebot-protocol-1.0.2-{win-x64.exe,linux-x64,linux-arm64}` | `cfdbcbf3` / `5e6723be` / `4b8f5337` |
| Linux 壳 ×2 | `shell-linux-v1.3.2` | `whale-onebot-linux-{x64,arm64}-1.3.2.tar.gz` | `a3ad2e5f` / `d76afebc` |
| Windows 壳 | `shell-windows-v1.3.2` | `whale-onebot-win-x64-1.3.2.zip` | `81c9d98f` |
| 桌面控制台 | `shell-desktop-v1.3.2` | `Whale-OneBot-1.3.2-win-x64-{setup.exe,green.zip}` + `linux-x64.AppImage` + `whale-desktop-protocol-1.0.2.zip` | `b01000e3` / `2c4f514d` / `d17de3b1` |
| Docker 镜像 | `ghcr.io/...:1.3.2` | `linux/amd64` + `linux/arm64` 多架构清单 | 见 workflow 产出 |

双端签名通道同步滚动：
- 手机通道 `core-channel-v1/channel.json` → `sequence = 14`（指向 `v1.2.36/release-index.json`，sha256 `f94c6775a913bc47…`）
- 电脑通道 `core-channel-desktop-v1/channel.json` → `sequence = 4`（指向 `shell-desktop-v1.3.2/release-index.json`，sha256 `a5118823a3524314…`）

---

## 五、已验证项

- Node 自动化测试全量运行：**109 / 109 文件 PASS（1165 pass，0 fail）**。
- Java 逻辑单测全量运行：**19 / 19 PASS**。
- Android 构建：`javac` 176 文件、`d8` 834 类 0 错；Release APK 校验 `debuggable` 已剥离、Release 证书指纹 `4e2e2ef3…`、内置 `core.zip` 与 `bot-core-1.2.36.zip` 字节一致、pin `minSequence = 14`。
- 真机装包验收（Debug 同构包）：成功安装 `1.2.36 (12037)`，确认旧密码保险箱已自动销毁、历史机器人配置无损保留、`bili-behavior/worker.mjs` 仅 1 个活进程（0 孤儿）、容器与内置核心控制台正常就绪。
- 公开树脱敏扫描与敏感信息检查：0 命中；桌面端/Linux/Windows/协议端所有发行包均确认零腾讯二进制。

## 六、本版**没有**验证的部分（P11 据实列出）

1. **未做真机重新扫码后的 24h+ 长时间挂机稳定性浸泡验证**——测试机上此前遗留会话票据已失效，真机侧已完成启动与防孤儿/保险箱销毁验收，但尚未在重新扫码后连续挂机观测多日。
2. **内置核心的 `reranker.js` 与 `video-gen.js` 未跑真实外部模型 API 联调**——仅通过代码审查与单元测试验证调用路径、错误传播与取消信号。
3. **Linux 桌面 `.AppImage` 由 GitHub Actions Ubuntu Runner 构建打包，未在真实 Linux 桌面环境启动验证 GUI**。
4. **手机内置环境包沿用 `1.1.8`（未重打环境包）**；平台插件 ×3 源码无改动，沿用原版本。
