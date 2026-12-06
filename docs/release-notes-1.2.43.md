# Whale OneBot `v1.2.43`（Android）发布说明

> 发布单元：P14 第 1 单元（Android 壳）
> tag：`v1.2.43`（versionCode **12044**）· 索引：`core-index-android-v1.2.43`
> 资产：`whale-onebot-1.2.43.apk`、`bot-core-1.2.42.zip`、源码 tar、`LICENSE`、`THIRD_PARTY_NOTICES.md`。

---

## 一、这一版改了什么

**主题：全栈代码与连接生命周期集中修复——解决已读回执抢占发信配额、防风控配置接线、安静群假掉线、日志无限膨胀与底层伪装加固。**

### 1. 修复正常发消息被 `1429` 拒发的两处协议层回归（`src/protocol/core.mjs` / `src/actions.mjs`）
- `mark_*_as_read`、`set_online_status`、`set_input_status` 从全局发信配额桶与发信写间隔锁剥离，改走独立轻量限频（60/min），彻底杜绝自动标已读饿死正常回复。
- 跨群并发发信撞上全局抖动窗口时改为平滑排队等待（上限 5s），不再直接 `1429` 拒发。
- `OneBotCore` 现已放行并向下游广播 `kicked_offline` 下线事件并作废会话代际。

### 2. 防风控闭环彻底接通（`android/container-bot.mjs` / `src/bridge/web-cgi.mjs` / `src/native/device-identity.c`）
- `config.json` 中的 `antiRisk.{coldStartHours, highRiskWriteMinGapMs, highRiskDailyCap}` 与 `send.*` 全局配额真正透传到 `OneBotCore`。
- 统一 `coldStartWarmup` 字段（`rateScale`/`rateFactor`/`totalHours`），12–48h `0.7x` 限速真实生效且两端 UI 如实显示。
- `HIGH_RISK_WRITE_ACTIONS` 补齐 `set_group_kick_members` 与 `set_group_special_title`；跨群 10 分钟去重扩展到图片/卡片/转发消息，每日计数统一按北京时间切日。
- `web-cgi.mjs` 并发节流改为串行队列并按真实架构（`aarch64`/`x86_64`）与 QQ 版本动态生成 UA。
- `libwhale-device.so` 补齐 `EINTR` 防中断截断、去除默认 MAC 特征字、过滤全量 `WHALE_*` 环境变量与 `loader.node` 路径（已校验无高版本 GLIBC 依赖）。

### 3. 连接生命周期稳定性与运维清理
- 温和唤醒后安静群 5 分钟零消息时，若 MSF 在线且无票据风暴，允许 1 次轻量确认破除无限期 `degraded` 滞留。
- `bot.log` 改为异步缓冲写入并增加 8 MB 双文件轮转，防止长时间运行撑爆手机存储。
- 清理已下线的账密登录死代码、24h 自动清理过期手动登录收据、对齐 `keepalive-config.mjs` 零自动登录文案、`checkpointLoginDb` 增加 WAL 大小黑匣子记录。
- 清理隐私占位残留与内核脏文件（`_stickers_probe.js`）。

### 4. 内置核心与索引
- 内置核心 `core.zip` = `bot-core-1.2.42.zip`（sha256 `0f825776…`）
- 内置 `release-index.json` = `core-index-android-v1.2.43` 手机视图（sha256 `bd0acfe8…`，29,790 B）
- pin：`url → core-index-android-v1.2.43`、`minSequence → 22`

## 二、安装
- release 签名 `CN=Whale OneBot, O=Whale OneBot, C=CN`，`debuggable` 已剥离。
- `versionCode 12043 → 12044`，可直接覆盖升级，**数据完整保留**。

## 三、目前还没有验证过的（只列主要项）
- **B 站**：写操作（发动态 / 评论 / 私信）需重新扫码后在真机逐项确证。
- **抖音**：读侧浏览器通道需真实登录态，本版未在手机上完整跑通。
- 本轮新加的 `libwhale-device.so`（arm64）与跨群排队等待已在离线测试与 WSL 烟测通过，**尚未在新版真机上跑完 24h+ 浸泡**。

---

*本版按 P11 发正式 Release。*
