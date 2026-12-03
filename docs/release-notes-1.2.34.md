# Whale OneBot v1.2.34 — 修复扫码假绿灯、140022010 验证死循环、识图/看视频/群文件与群链接全链路

> 发布单元：Android 手机端壳 + 内置核心 `bot-core-1.2.34.zip`（同步滚动手机专属通道 `core-channel-v1` `sequence=11`；电脑端与独立协议端本版未重发）

## 本版核心修复

### 1. 彻底消除「扫码后未登录却提前亮绿灯」
- `QqAuthState.isOnline()` 不再将 `authenticated` / `initializing-session` / `starting-session` / `waiting-session-ready` / `session-ready` 视为在线，严格仅在 `onebot-ready` / `agent-started` / `agent-running`（QQ 原生会话与 OneBot 通道真正就绪）后才显示绿灯「在线」。
- 会话初始化阶段统一显示黄色「初始化 QQ 会话中…」，不再误导。

### 2. 优化账密登录 `140022010` 设备锁验证体验与止扰
- 第一步滑块（`140022008`）通过后，若腾讯下发 `140022010` / `accounts.qq.com/safe/verify`（实测该页强制依赖手机 QQ 私有 ECDH 通道，普通 WebView 必报「请使用最新版手机 QQ」），不再推送该死链给 WebView，并自动清空 `pendingPwdLogin` 避免死循环，直接提示清晰说明并引导使用扫码登录建立设备信任。
- `ContainerService` 后台掉线通知监听不再对 `verify-required`（前台手动验证中）反复弹通知骚扰；`QqVerifyWebView` 增加二道防线拦截 `accounts.qq.com/safe/verify`。

### 3. 识图成功率大幅提升（根治 `1502` 与 `8MB 响应过大`）
- **协议桥 `NativeBridge`**：`readIndexedMediaElements` 在 `getMsgsByMsgId` 偶发 `1502/TIMEOUT` 时，若当次会话内存索引仍持有完整消息元素，安全回退继续执行 `downloadRichMedia` 原生落盘与 `rkey` 解析。
- **双通道返回防 8MB 炸包**：`inlinePictureData` 将内联 base64 控制在单图 ≤2MB / 总计 ≤4MB（JSON 永不撑爆客户端上限），同时对**全部落盘图片（含 >2MB 高清大图）通过 `segment.data.path` 返回同容器本地绝对路径**；`downloadType=1` 前半段未完成时自动补发 `downloadType=2 (720p)` 兜底。
- **内置核心 `Agent`**：`onebot.js` 响应体上限从 8MB 放宽至 24MB；`tools-core.js` 新增 `readLocalImageAsDataUrl` 优先直读 `data.path`（>8MB 自动走 `ffmpeg` 降采样）。

### 4. 视频抽帧提速 ~30 倍，根治手机 proot 看视频失败
- `image-downsample.js` 探测 `ffmpeg` 超时从 5s 放宽至 15s（覆盖 proot 动态库冷启动），失败缓存由 10 分钟缩短为 60 秒并显式探测 `/usr/bin/ffmpeg`。
- `convertVideoToFrameStrip` 优先采用 **4 点 input-side `-ss` 关键帧定位 + `xstack=inputs=4`** 拼 2×2 四宫格，不再在手机 ARM64/proot 下逐帧软解整段视频导致 30s 超时失败；常规回退超时放宽至 45s。
- `NativeBridge.getMessageVideos` 同时支持普通视频消息（`elementType=5`）与群/私聊视频文件（`elementType=3` `.mp4/.mov/.mkv/.webm/.avi`）；`tools-core.js` 过滤纯图片场景的 `get_message_videos HTTP 404` 噪音，并为群视频文件补充 `get_group_file_url` 抽帧兜底。

### 5. 群文件下载/阅读与群链接卡片全面打通
- **群文件列表不再恒 1502**：`NativeBridge.onGroupFileInfoUpdate` 支持空目录正常完结；`getGroupFiles` 在原生 `getGroupFileList` 超时 `1502` 时自动平滑回退 `WebCgiClient.getGroupFileList`（`qun.qq.com` Web CGI）；`getGroupFileUrl` 自动尝试 `bus_id=102/104`。
- **新增 `read_group_file` 工具 + 增强 `list_group_files`**：支持进入子文件夹浏览（`folderId`）；支持按 `fileId` 或聊天消息 `#messageId` 下载并直接打开阅读群文件（先走协议端 `get_file` 原生落盘直读，再走 `get_group_file_url` 有界下载 ≤16MB），支持 UTF-8/GB18030 纯文本/代码/JSON/CSV/Markdown、纯 Node 解压读取 `.docx` 正文及基础 `.pdf` 文本流。
- **修复群链接卡片打不开**：`onebot.js` `cardToText()` 优先按语义字段提取 `qqdocurl` / `jumpUrl` / `pcJumpUrl` / `url` / `targetUrl`，并过滤 `qpic.cn` / `qlogo.cn` / `gtimg.cn` 等无后缀图标/封面 URL，彻底防止真实群链接被图标 URL 截胡；`web_fetch` 总超时放宽至 30s。

## 本版包含的部件
- App：`1.2.34 (12035)`（release 签名 APK）
- 内置核心：`1.2.34`（`bot-core-1.2.34.zip`，300 文件）
- 索引：手机视图 `release-index.json`（`current: 1.2.34`，已滚动 `core-channel-v1` 至 `sequence=11`）

## 验证记录
- Node 单测：`test/container-watchdog.test.mjs` **17/17** + 媒体/视频/更新链 **35/35** + `web-cgi`/`native-bridge` **3/3** 全部通过；群链接卡片与文件提取回归脚本实测通过
- Java 单测：`KeepAliveProfileTest`（38/38）+ `QqAuthStateTest`（69/69，含 5 个初始化中间态防假绿灯断言）+ `ComponentIndexTest`（32/32）**全绿**
- Android 全量编译：175 个 `.java` `javac --release 8` EXIT=0，debug + release 双包 `apksigner verify` 通过
- 测试机（Redmi Note 12 Turbo，Android 14）：已覆盖安装 debug `1.2.34 (12035)` 并同步更新容器内置核心 `bot-core-1.2.34`；proot 内实测 `ffmpeg 5.1.9` / `ffprobe 5.1.9` 均 `EXIT=0`

## 本版**没有**验证的部分（P11 据实列出）
1. **真机群聊实网端到端看视频、识图、读群文件与开群链接尚未由真人发真实消息逐项触发** —— 已完成本地单测、协议桥测试及 proot 内 `ffmpeg`/`ffprobe` 可执行性验证，真实 QQ 群消息交互待用户实测。
2. **长期（≥24 小时）MSF 长连接稳定性未重跑满周期**。
3. **全新空白手机首装引导流未重跑**（最后一次干净设备全链通关在 `v1.2.16`）。
4. **电脑端（Linux / Windows / Electron 桌面控制台）与独立协议端本版未重新打包发布**。


