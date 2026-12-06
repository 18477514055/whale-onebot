# Whale OneBot 独立部件发布说明（核心 `1.2.43` · 后端 `1.2.43` · 协议端 `1.0.10`）

> 发布单元：P14 第 3 / 4 / 5 / 6 单元
> tags：`core-v1.2.43` / `backend-v1.2.43` / `desktop-protocol-v1.0.10` / `protocol-v1.0.10`

---

## 一、内置核心 `bot-core-1.2.43.zip`（`core-v1.2.43`）
- **视频抽帧彻底修复**（`image-downsample.js` / `tools-core.js`）：新增本地路径直读 `convertLocalVideoToFrameStrip`（零整包读入、零 3 次重复写 `/tmp`）；`ffprobe` 实测 `>= 2s` 才走快速 4 点跳帧；回退滤镜补齐 `tpad=stop_mode=clone:stop=3` 彻底消灭短视频 `exit 0` 空输出，并增加单帧保底。
- **看图稳定性全面提升**（`onebot.js` / `tools-core.js` / `sticker-manager.js`）：保留并优先直读协议端落盘的本地 `path`；多图与图文+视频混发任一失败即补调协议端原生落盘；4–12MB 大图自动尝试降采样到 2048px JPEG。
- **合并转发 / 音频转写 / DNS / 视觉降级修复**（`forward-reader.js` / `audio-transcribe.js` / `local-dns.js` / `llm.js`）：兼容单数 `{ message }` 转发响应；支持 `get_record` 与 `get_message_videos` 本地路径音轨直读；`local-dns` 关闭 `verbatim` 并强制 IPv4 优先；切换纯文本兜底模型前自动剥离 `image_url` 为文字占位防止 400 硬炸。

## 二、协议端 `1.0.10`（`protocol-v1.0.10` · `desktop-protocol-v1.0.10`）与平台后端 `1.2.43`（`backend-v1.2.43`）
- **解除媒体读动作 10s 超时截杀**（`src/protocol/core.mjs`）：`get_message_videos` 放宽至 45s，`get_message_images` / `get_msg` / `get_image` / `get_record` / `get_file` 放宽至 25s。
- **`set_msg_emoji_like` 纳入独立轻频控桶**（`src/protocol/core.mjs`）：不消耗主发信 `120/hr` 配额、不触发主发信抖动间隔锁。
- **原生富媒体落盘与引用修复**（`src/bridge/native-bridge.mjs`）：`getMessageVideos` 优先 `downloadType=1`（原文件）并过滤封面图与失败回调；`mediaReadbackFields[3]` 补 `filePath` 投影；`get_image` 透出本地 `path`；`inlinePictureData` 放宽至 8 图并复用提前到达回调；`findReply` 修复数字 `senderUin` 严格不等误杀。

## 三、未验证项
- B 站写操作与抖音读侧真实账号全流程验证仍待后续真机实测。

---

*本版按 P11 发正式 Release。*
