# Whale OneBot `v1.3.10`（桌面控制台 · Linux 壳 · Windows 壳 · Docker）发布说明

> 发布单元：P14 第 7 / 8 / 9 / 10 单元（Linux 壳 ×2、Windows 壳、桌面控制台 Win+Linux、Docker 镜像）
> tag：`shell-desktop-v1.3.10` / `shell-linux-v1.3.10` / `shell-windows-v1.3.10` / `ghcr.io/18477514055/whale-onebot:1.3.10`

---

## 一、这一版改了什么

**主题：同步内嵌核心 `1.2.43` 与协议层 `1.0.10` 全套看图/看视频/防静默修复，并为官方 Docker 镜像补齐 `ffmpeg` 开箱视频理解支持。**

### 1. 多模态看图与看视频全链路修复（随内嵌核心 `1.2.43` & 协议端 `1.0.10` 同步生效）
- 解除协议端对 `get_message_videos`（45s）与 `get_message_images` / `get_msg` / `get_record` / `get_file`（25s）的 10s 读超时强杀；修复视频封面图污染、群文件 `filePath` 缓存缺失与 `findReply` 类型比较误杀。
- 视频抽帧改为本地路径直读、消除重复 3 次写 `/tmp`；补齐 `tpad=stop_mode=clone:stop=3` 彻底消灭短视频 `exit 0` 空输出，并增加单帧保底。
- 完整保留协议端本地落盘 `path`，修复多图（含 >2MB 大图）与图文+视频混发丢媒体、合并转发 `{ message }` 单复数错配、`local-dns` 绕过 `ipv4first` 撞 IPv6 超时、视频音轨本地直读及切换纯文本兜底模型时 `image_url` 400 崩溃。
- 将 `set_msg_emoji_like` 纳入独立轻状态频控桶（60/min），防止活跃群贴表情回应抢占主发信额度。

### 2. 官方 Docker 镜像开箱支持视频抽帧与音频转码（`Dockerfile`）
- 官方多架构 Docker 镜像（`linux/amd64` + `linux/arm64`）新增预装 `ffmpeg`，容器部署后无需手动装依赖即可开箱看视频、看动图与超大图片自动降采样。

### 3. 版本与渠道同步
- 桌面控制台 pin 指向 `shell-desktop-v1.3.10/release-index.json`（sha256 `86192139…`，33,270 B），电脑签名渠道滚动至 `sequence = 11`。
- `ssh-deployer.mjs` / `host-daemon.mjs` / `Dockerfile` / `package.json` 全部统一至 `1.3.10`。

## 二、目前还没有验证过的（只列主要项）
- **Linux AppImage**：由 GitHub Actions Ubuntu runner 构建与签名，尚未在实体 Linux 桌面 GUI 环境中交互启动实测。
- **B 站写操作 / 抖音读侧**：需真实登录态在桌面端逐项验证。
- 多模态修复已通过全套离线回归单测，桌面端长时多群实测仍在持续观察。

---

*本版按 P11 发正式 Release。*
