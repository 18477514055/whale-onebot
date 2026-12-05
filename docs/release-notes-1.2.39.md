# Whale OneBot v1.2.39 / 桌面端与 PC 壳 v1.3.5 / 独立协议端 v1.0.5 发布说明

发布日期：2026-12-05

## 本轮核心修复与升级

### 1. 手机新用户「核心下载一直失败」彻底根治与 100% 离线首装
- **全网紧急止血 + 根治**：修复 `release-index.json` 核心条目缺失 `file` / `manifestSha256` 导致的整棵索引崩溃；在 `scripts/build-release-views.mjs` 加入发版期强校验门禁，彻底杜绝缺字段索引流出。
- **100% 离线优先首装**：将匹配当前世代的 `release-index.json` 随 `core.zip` 与 `environment.bin` 一并打入 APK `assets/bundled/`；首次启动自动预埋本地缓存并复用同一份已解包环境，免去 51.2 MB 二次解压与弱网阻塞。
- **容错与边界修复**：修正 `BundledEnvironment.ensureBundledAgentApp()` 的 `payload/` 前缀剥离问题；`SignedChannel.fetch()` 将验签与 `sequence/expires` 校验收进镜像回退循环；`CoreInstaller` 单条损坏容错且可自动推导 `file`；修复 `DeployWizardScreen` 120s 超时假成功。

### 2. 桌面端 B 站 / 抖音专属页 1:1 补齐与全站跨平台串台清零
- **B 站 / 抖音专属页彻底独立**：重写桌面端 `PlatformDetailPage.jsx`，完整落地 B 站全部 36 项配置 + 专属运行看板/动作流水，以及抖音 6 项写操作分级权限 + 浏览预算 + 队列列表与黑匣子；彻底清除原本误渲染的 QQ/OneBot 项。
- **本机后端真实持久化**：将 `linux/p2p/host-server.mjs` 中 B 站与抖音相关 RPC 全部替换为真实磁盘持久化。
- **全站 7 处串台清零 + Android 4 处细节收口**：`BotDashboardPanel`、`MonitorCenterPage`、`BotDetailPage`（跨平台组移出 QQ 专属项、非 QQ 隐藏 OneBot、固定回复试跑补平台选择）、`App.jsx`（多平台统一告警）、`AllBotsPage`、`HomeDevicesPage`、`DeviceDetailPage`、`NewBotWizard`、`host-daemon.mjs` 与 `bot-registry.mjs` 全部按启用平台严格隔离。

### 3. 多字体自选（默认霞鹜文楷）与双端自定义动态背景
- **全新排版**：默认采用圆润飘逸的开源字体 **霞鹜文楷（LXGW WenKai，SIL OFL 1.1）**；支持在霞鹜文楷、得意黑（Smiley Sans）、朱雀仿宋（Zhuque Fangsong）、寒蝉全圆体、系统默认以及用户本地导入字体（`.ttf`/`.otf`/`.woff2`）间自由切换。
- **零 APK 增重策略**：桌面端内置 3 套精简 WOFF2 字体；Android 端不内嵌任何字体文件，按需走国内镜像下载或从本地文件导入。
- **双端自定义媒体背景**：支持 JPG/PNG/WebP 静图、GIF/动图 WebP 与静音循环视频（MP4/WebM）；桌面端补齐 HTTP Range 206 流媒体响应与 Electron H.264→WebM 本机 FFmpeg 智能转码兜底；Android 端以原生 `ImageDecoder + AnimatedImageDrawable` 与 `TextureView + MediaPlayer` 零第三方库实现；双端开放遮罩浓度、卡片毛玻璃透明度、背景模糊度滑块与切后台自动暂停省电。

### 4. QQ 防风控与保号 P0–P3 全链路加固
- **P0 底层伪装闭环**：重写并重编全三端 `libwhale-device.so`（Linux x64 / arm64 / Android arm64），启动后立刻抹除进程环境中的 `LD_PRELOAD` 与 `WHALE_FAKE_*`、按架构返回真实内核串、过滤 `/proc/self/{maps,environ,mounts}` 并固定非回环网卡 MAC（消除 `GUID = MD5(machine-id + MAC)` 漂移）；全量新老实例切换至自然桌面主机名池 + 固定 MAC；修正 `web-cgi.mjs` 与 `qq-client.mjs` 为桌面端一致 UA + Referer + CGI 限速；Docker 镜像切换非 root 用户 `whale`。
- **P1 行为基线与发信护栏**：按手机实机行为基线融合 P1 防风控安全上限更新**默认值**（单会话与全局每分钟 12 条 / 每小时 120 条、850–1800ms 写间隔随机抖动、跨会话 10 分钟相似文案去重闸门、高危群管写节流、延迟自动标已读与夜间作息前后台同步），**绝不覆写老用户磁盘已有配置**；双端新增「一键恢复推荐默认行为设置」按钮（完整保留 API Key / 白名单 / 人设 / 管理员库 / 固定回复 / MCP / 插件）。
- **P2/P3 设备保活与风险自降级**：补全 `deviceInfo` 与 `onGetSrvCalTime` 时钟校准回调；新增版本-AppID 一致性告警、新设备 48 小时冷启动预热期、多 QQ 同机密度告警与错峰启动；升级黑匣子为 Green / Yellow / Red 三级自动风控降级状态机。
