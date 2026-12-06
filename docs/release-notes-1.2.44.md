# Whale OneBot `v1.2.44`（Android）发布说明

> 发布单元：P14 第 1 单元（Android 壳）
> tag：`v1.2.44`（versionCode **12045**）· 索引：`core-index-android-v1.2.44`
> 资产：`whale-onebot-1.2.44.apk`、`bot-core-1.2.43.zip`、源码 tar、`LICENSE`、`THIRD_PARTY_NOTICES.md`。

---

## 一、这一版改了什么

**主题：集中根治「看图时灵时不灵」「看视频高频失败」与「活跃群贴表情/已读回执抢发信配额导致在线静默」全链路问题。**

### 1. 彻底修复看视频高频失败与看图不稳定（协议端 + 内置核心双侧联动）
- **解除协议端读侧媒体 10s 强杀**（`src/protocol/core.mjs`）：`get_message_videos` 读超时提升至 45s，`get_message_images` / `get_msg` / `get_image` / `get_record` / `get_file` 提升至 25s，解决大视频被 10s 中途截杀、永远走不到第二轮原文件下载的问题。
- **修复原生媒体回调与缓存命中**（`src/bridge/native-bridge.mjs`）：
  - `getMessageVideos` 优先尝试 `downloadType=1`（原文件），自动跳过 NTQQ 先推的封面图 `.jpg`/`.png` 回调与 `result !== 0` 失败回调，刚落盘 `size=0` 短等重试；
  - `mediaReadbackFields[3]` 补全 `filePath` 投影（群文件视频 0ms 命中缓存）；`get_image` 透出本地 `path`；`inlinePictureData` 放宽至 8 图并优先复用已到达的完成回调；
  - `findReply` 修复数字型 `senderUin` 严格不等比较误杀合法引用的问题。
- **修复视频抽帧 `exit 0` 空输出与重复写盘**（`input/agent-app/src/tools/image-downsample.js` / `tools-core.js`）：
  - 新增本地视频路径直读抽帧 `convertLocalVideoToFrameStrip`，消除 64MB 整包进内存 + 连续 3 次 `writeFileSync` 写 `/tmp` 卡顿；
  - 仅在 `ffprobe` 实测时长 `>= 2s` 时走 4 点快速 `-ss` 抽帧，回退常规 2×2 滤镜补齐 `tpad=stop_mode=clone:stop=3`（彻底消灭短视频不足 4 帧时 `tile=2x2` 输出 0 字节却返回 `exit 0` 报错的 Bug），并增加单帧保底。
- **保留本地落盘 `path`、多图/图文混发补重取与大图自动降采样**（`onebot.js` / `tools-core.js` / `sticker-manager.js`）：
  - `extractMediaFromSegments`、`currentMessageImageUrls` 与 `sticker-manager` 完整保留并优先直读协议端本地 `path`；
  - 多图或图文+视频混发时只要存在任一失败项或未落地视频，自动触发协议端原生补齐；
  - HTTP 拉回的 4–12MB 大图自动尝试降采样到 2048px JPEG，规避上游视觉网关 413/400。
- **修复合并转发看图 100% 失效、图床 IPv6 超时与纯文本兜底降级**（`forward-reader.js` / `local-dns.js` / `audio-transcribe.js` / `llm.js`）：
  - `forward-reader.js` 兼容 Whale OneBot 单数 `{ message }` 与复数 `{ messages }`；
  - `local-dns.js` 关闭 `verbatim: true` 并显式 IPv4 优先排序，消除 `gchat.qpic.cn` 撞 IPv6 黑洞 20s 超时；
  - `audio-transcribe.js` 支持 `get_record` 本地路径与 `get_message_videos` 视频音轨直读；
  - 主视觉模型故障切换纯文本兜底模型（如 `deepseek-chat`）时自动将 `image_url` 安全降级为文字占位，避免 400 硬炸。

### 2. 活跃群防静默进一步加固（`src/protocol/core.mjs`）
- 继 `v1.2.43` 将 `mark_*_as_read` / `set_online_status` / `set_input_status` 剥离出全局发信配额后，本版同步将 `set_msg_emoji_like`（贴表情回应）纳入独立轻状态频控桶（60/min），不再争抢每小时 120 条主发信配额或触发主发信抖动锁 `1429 Busy`。

### 3. 内置核心与索引
- 内置核心 `core.zip` = `bot-core-1.2.43.zip`（sha256 `2bb58722…`）
- 内置 `release-index.json` = `core-index-android-v1.2.44` 手机视图（sha256 `a1f8466b…`，31,708 B）
- pin：`url → core-index-android-v1.2.44`、`minSequence → 23`

## 二、安装
- release 签名 `CN=Whale OneBot, O=Whale OneBot, C=CN`，`debuggable` 已剥离。
- `versionCode 12044 → 12045`，可直接覆盖升级，**数据完整保留**。

## 三、目前还没有验证过的（只列主要项）
- **B 站**：写操作（发动态 / 评论 / 私信）需重新扫码后在真机逐项确证。
- **抖音**：读侧浏览器通道需真实登录态，本版未在手机上完整跑通。
- 本版多模态与轻频控修复已完成离线回归测试（新增 `test/multimodal-fixes-20261206.test.mjs`），真机 24h+ 长期浸泡仍在观察中。

---

*本版按 P11 发正式 Release。*
