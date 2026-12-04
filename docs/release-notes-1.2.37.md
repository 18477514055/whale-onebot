# Whale OneBot v1.2.37 / PC v1.3.3 / Protocol v1.0.3 — 模型库跨端同步、表情包 400 根治、平台桥接内化、跨平台管理员与报错静默、固定回复与桌面本地模型网关

> 发布日期：2026-12-05
> 本批涵盖全量受影响可发布单元（P14 10 单元口径，除手机内置环境包 `v1.1.8` 无改动外全部同步更新）：`v1.2.37`（Android 壳 12038）、`core-v1.2.37`（内置核心 + 5 款脱敏插件市场包）、`backend-v1.2.37`（三平台后端）、`protocol-v1.0.3`（三平台独立协议端 SEA）、`shell-linux-v1.3.3`（Linux x64/arm64 裸包）、`shell-windows-v1.3.3`（Windows x64 裸包）、`shell-desktop-v1.3.3`（Win 安装/绿色版 + Linux AppImage + 桌面协议端）、Docker `ghcr.io/18477514055/whale-onebot:1.3.3`。
> 许可证：原创源码 **AGPL-3.0-only**；上游衍生部分及第三方依赖保留原许可证（见 `THIRD_PARTY_NOTICES.md`）。

---

## 一、核心升级与根因修复

### 1. 模型库跨端同步彻底修复 + 硅基流动入口 + 开源免费语音（STT/TTS）
- **统一手机真源**：`AndroidModelLibrary.java` 统一以 `files/model-library.json` 为唯一真源，首次加载自动归集所有机器人旧 `config.json` 渠道与密钥并双向写回，修齐 7 项跨端 Schema 不对齐字段；桌面端 `ModelLibraryPage.jsx` 修复同步弹窗读取来源设备渠道列表，实现手机 ↔ 电脑双向模型库同步。
- **硅基流动直达入口**：手机与桌面端「添加渠道」及向量/重排区均新增硅基流动官网直达链接（`https://cloud.siliconflow.cn`），同时完整保留本地 ONNX 模型拉取能力。
- **开源免费本地语音目录（优先国内镜像）**：模型库与核心语音适配器新增 `whisper.cpp`（tiny / base / small / large-v3-turbo-q5）、`sherpa-onnx`（SenseVoiceSmall 中文 STT + VITS 中文 TTS）、`edge-tts`（免下载免费中文 TTS）与 `kokoro-onnx` TTS；手机端解锁本地模型下载并附带 `>500MB` 内存风险确认。**发行包与默认安装均不预下载任何语音模型权重**。

### 2. 根治表情包发不出（HTTP 400 / retcode=1400）与聊天高频报错
- **协议端根因修复（`protocol-v1.0.3`）**：修复 `src/bridge/native-bridge.mjs` 中 `file.length > 32768` 硬限拦截所有 >24 KB 本机 `base64://` 表情/图片的问题（上限放宽至与 `IMAGE_INLINE_MAX_BYTES` 对齐）；补齐 `fetch_custom_face_detail` 能力与动作分发。
- **表情包意图召回升级**：`sticker-pad-index.js` 新增 10 组中文情绪同义词簇并将默认匹配门槛从 `0.35` 下调至 `0.22`，`prompt.js` 在续轮同样注入表情候选。
- **聊天高频噪音降噪**：`web_search` 在 Bing 返回空/验证时自动降级 360 搜索 → 搜狗搜索；OCR 404 与合并转发 1500 改为非故障引导；DNS/TCP 瞬断降级 `info` 静默记录；`container-bot.mjs` 启动时自动清理旧 `.asset` 残留（保留最新 80 个）。

### 3. 平台插件零破坏内化进机器人核心（11 → 10 单元）
- 将 `qq` / `bilibili` / `douyin` 平台桥接层内置到 `input/agent-app/src/platform-bridges/` 随 `bot-core-1.2.37.zip` 一体分发，`platform-modules.js` 支持优先读取内置桥接层并兼容回退旧 `platform-modules/` 路径。
- Android 壳 7 处就绪检查同步识别内置桥接层，历史 `components.plugins` 冻结兼容老客户端。

### 4. 跨平台管理员账号库、报错默认静默分流与固定回复上线
- **机器人级跨平台管理员库**：新增 `admin-registry.js`，支持在机器人设置内跨平台登记 QQ / B站 / 抖音 / 其他管理员账号，并与旧 `admin.ownerUin` 双向同步。
- **报错私聊默认静默 + 跨平台汇总**：新增 `admin.sendErrorsToAdmin`（**默认 `false`**）与独立 `admin.errorReceiver`（支持指定任一平台账号汇总全平台报错）；关闭开关且留空接收账号时，全部 6 条私聊报错通道完全静默（仍完整记录于监测中心）。
- **固定回复机恢复上线（零同步唤醒 + 双库落盘）**：命中触发词后直接发出固定正文，零同步模型调用与零 Token 消耗，同时写入 `messages.sqlite` 与 `living-memory` 记忆表（事后问及机器人可见），新增 `onlyAdmin`、`maskInMemory` 与在线试跑接口 `POST /api/canned-replies/test`。手机端（`AdminCannedScreen.java`）与桌面端（`BotDetailPage.jsx`）同步上线管理界面。

### 5. 监测中心深度合并上游看板 + 插件/MCP 市场 + 审批 400 修复
- **监测中心合并上游看板**：桌面 `MonitorCenterPage.jsx` 直连 `/api/status`、`/api/incidents/grouped`（含批量确认/已解决）、`/api/usage/breakdown`（7 天费用）、`/api/sessions`、`/api/metrics` 与一键 `POST /api/health/check`；Android 端在 `DashboardHubScreen` 接出 `ControlScreen` 并对全部内置机器人开放看板与扩展中心。
- **自有插件市场与审批修复**：收录 5 款经脱敏与 sha256 严格校验的通用插件（`bilibili`、`gacha`、`meme-finder`、`pixiv-illust`、`suan-gua`），托管于 `core-v1.2.37` Release；同步修复手机端 `PluginsScreen.java` 审批缺 `pendingId` 报 400 的 Bug。
- **MCP 市场与官方 Registry**：`market/mcp/index.json` 扩充至 15 款常用 MCP（明确标注手机友好远程 HTTP 与桌面推荐 stdio）；修复 `mcp/registry.js` 允许直接导入官方 MCP Registry 中的远程 HTTP/SSE 服务；桌面端新增 `MarketPage.jsx`，手机端 `NativeManageScreen.java` 支持在线搜索官方 Registry。

### 6. 桌面本地 OpenAI 模型提供商网关 + 严格单向隔离工作分区
- **本地 OpenAI 兼容网关（仅监听 `127.0.0.1`）**：新增 `linux/daemon/openai-gateway.mjs`、`provider-bridge.js` 与 `routes/openai-compat.js`，在桌面设置中可一键启停、配置固定端口（默认 `41919`）与自定义 API Key，将每台本机机器人映射为 `whale/<botId>`，支持真实 SSE 流式响应与外部 Agent（如 DSH / Cursor / OpenWebUI）`tool_calls` 透传，并始终注入该机器人完整人设、知识库与记忆库。
- **严格单向隔离工作分区（`work`）**：默认关闭锁定写入；在机器人「工作分区」页开启后，工作助手可读全库并仅将工作对话写入 `work` 分区；**所有群聊与非管理员私聊绝对不可见工作分区**，仅跨平台管理员私聊特例可读。

---

## 二、本批关键产物摘要

| 单元 | Tag | 核心产物 | SHA-256（前 16 位） |
|---|---|---|---|
| Android 壳 | `v1.2.37` | `whale-onebot-1.2.37.apk`（`109,765,002 B`，内置 core `1.2.37`） | `f653e890fa11154e` |
| 内置核心 & 市场插件 | `core-v1.2.37` | `bot-core-1.2.37.zip`（`1,975,398 B`，314 文件）+ 5 款插件 `.tar.gz` | `c2c1dcfdb317ca8f` |
| 平台后端 ×3 | `backend-v1.2.37` | `platform-{qq,bilibili,douyin}-1.2.37.zip` | `1a35f171` / `8819e371` / `3b762672` |
| 协议端 SEA ×3 | `protocol-v1.0.3` | `whale-onebot-protocol-1.0.3-{win-x64.exe,linux-x64,linux-arm64}` | `e2f34195` / `04ec883d` / `de81ac36` |
| Linux 壳 ×2 | `shell-linux-v1.3.3` | `whale-onebot-linux-{x64,arm64}-1.3.3.tar.gz` | `eca2339e` / `ad9ecfa7` |
| Windows 壳 | `shell-windows-v1.3.3` | `whale-onebot-win-x64-1.3.3.zip` | `77741c19` |
| 桌面控制台 | `shell-desktop-v1.3.3` | `Whale-OneBot-1.3.3-win-x64-{setup.exe,green.zip}` + `linux-x64.AppImage` + `whale-desktop-protocol-1.0.3.zip` | `351a9d1d` / `50c5f6f4` / `0ed2b0c9` |
| Docker 镜像 | `ghcr.io/...:1.3.3` | `linux/amd64` + `linux/arm64` 多架构清单 | 见 workflow 产出 |

双端签名通道同步滚动：
- 手机通道 `core-channel-v1/channel.json` → `sequence = 15`（指向 `v1.2.37/release-index.json`，sha256 `eaa19f34ce494d5b…`）
- 电脑通道 `core-channel-desktop-v1/channel.json` → `sequence = 5`（指向 `shell-desktop-v1.3.3/release-index.json`，sha256 `ae481acd6647e3d0…`）

---

## 三、已验证项与未验证项（P11 如实说明）

### 已验证
- Node 自动化测试全量通过：**111 / 111 文件 PASS**（含新增 `test/round-18q-features.test.mjs` 7/7 覆盖跨平台管理员与静默分流、固定回复双库、工作分区单向隔离、本地 OpenAI 网关 SSE+`tool_calls` 透传、表情同义词簇、开源 STT/TTS 目录、5 款插件 sha256 与官方 MCP Registry 远程 HTTP）。
- Java 逻辑单测全量通过：**19 / 19 类 PASS**。
- Android 全量构建：`javac` 177 文件、`d8` 839 类 0 错误；Release APK 校验 `debuggable` 已剥离、Release 证书指纹 `4e2e2ef3…`、内置 `core.zip` = `bot-core-1.2.37.zip`、pin `minSequence = 15`。
- 手机真机覆盖安装验收（Debug 同构包）：MD5 校验一致，`pm install -r` 升至 `1.2.37 (12038)`，原有 `bots.json` 与 `config.json` 无损保留。
- 公开树脱敏扫描与敏感信息检查：948 个文件 0 泄漏；所有发行包均确认零腾讯二进制。

### 未实机验收项（待用户真机验收）
- 本批新增功能尚未在手机端长时间挂机实测（含实群发送 >24 KB 表情包、真机点模型库跨端同步、手机端下载语音模型权重）。
- 桌面端本地 OpenAI 网关（`127.0.0.1:41919/v1`）已通过离线自动化流式 + `tool_calls` 集成测试，尚未由真实外部客户端（如 DSH / Cursor）连入实机机器人做端到端会话验收。
- Linux AppImage 由 GitHub Actions Ubuntu runner 构建并通过签名，未在真实 Linux 桌面 GUI 启动实测。
- 手机内置环境包仍沿用 `v1.1.8`（本批无改动）。
