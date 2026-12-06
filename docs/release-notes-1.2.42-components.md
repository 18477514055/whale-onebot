# Whale OneBot 部件发布说明（核心 / 平台后端 `1.2.42` · 协议端 `1.0.9`）

> 对应 tags：`core-v1.2.42`、`backend-v1.2.42`、`protocol-v1.0.9`、`desktop-protocol-v1.0.9`

## 一、内置核心 `bot-core-1.2.42.zip`（`core-v1.2.42`）
- `sender.js`：`syncSleepPresence` 固定按 `Asia/Shanghai`（UTC+8）计算夜间作息窗口，消除非容器 UTC 宿主机白天误切「离开」。
- `config-legacy.js`：移除零引用死字段 `antiRisk.highRiskWriteMaxGapMs`。
- 彻底删除脏文件 `src/onebot/_stickers_probe.js`、`stickers.js.new` 与重复目录 `src/platform-modules/`，核心包收窄至 313 个干净文件。

## 二、平台后端 `1.2.42`（`backend-v1.2.42`）
- `platform-qq-1.2.42.zip`：包含 `native-bridge.mjs`（`set_online_status` 联动 `switchToBackGround`/`switchToFront` + 动态 QQ 版本给 Web CGI）、`web-cgi.mjs`（并发节流串行化 + `aarch64`/`x86_64` 动态桌面 UA）与 `container-bot.mjs` 全部生命周期修复（防风控配置真接线、`bot.log` 8MB 异步轮转、安静群唤醒破局、账密死代码清理、三端同构 42/43/44 退出码）。
- `platform-bilibili-1.2.42.zip` / `platform-douyin-1.2.42.zip`：随批同步发布。

## 三、独立协议端 & 桌面协议端 `1.0.9`（`protocol-v1.0.9` / `desktop-protocol-v1.0.9`）
- `OneBotCore`：`mark_*_as_read` / `set_online_status` / `set_input_status` 剥离全局发信配额（单独 60/min 轻限频）；跨群发信撞抖动窗平滑排队等待；`HIGH_RISK_WRITE_ACTIONS` 补齐 `set_group_kick_members`/`set_group_special_title`；跨群去重支持图片/卡片/转发；北京时间切日；新增 `setRateScale()`；放行并广播 `kicked_offline` 下线事件后作废会话。
- `src/transport/{outbound,server}.mjs`：默认放开私网段（`10/8`、`172.16/12`、`192.168/16`）与无点号 Docker Compose 容器服务名。
- `protocol-standalone.mjs`：新增显式 `--quick-login` / `--uin` 免扫码快登、被踢/票据风暴 `exit(42)` 停机、透传 `--host`、`dlopen` 前清 `WHALE_*`、SEA 资产改 SHA-256 校验、版本号同步 `1.0.9`。
- 内嵌最新编译的 `libwhale-device.so`（x64 + arm64，已校验无高版本 GLIBC 污染）。

## 四、目前还没有验证过的（只列主要项）
- 独立协议端 SEA `--quick-login` 仅经离线逻辑检查，未在三平台实连腾讯服务器逐一实测。
- 平台后端 B 站写操作与抖音读侧未做本版真机复测。
