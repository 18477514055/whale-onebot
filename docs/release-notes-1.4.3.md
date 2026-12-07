# Whale OneBot Desktop / Linux / Windows / Docker v1.4.3

## 核心修复

1. **动态读取官方 QQ `AppID`（修复最新官方 QQ `3.2.36` / `9.9.38` 扫码授权失败）**
   - `container-bot.mjs` 与独立协议端 `protocol-standalone.mjs` 均改为优先从已安装官方 QQ 的 `package.json` 动态读取 `appid[process.platform]`（Linux `3.2.36-55173` → `537404088`、Windows `9.9.38` → `537404051`），已于 WSL2 原生 Linux x64 实测一把扫码登录并正常收发。
2. **修复 Web / 桌面控制台看板误报「已连未验身」**
   - 核心 `/api/status` 双写 `self.userId` 与 `self.user_id`；Web 端 `BotDetailPage`、`BotDashboardPanel`、`MonitorCenterPage` 统一双读兼容，消除机器人已正常在线收发却显示「已连未验身」的误判。

## 本版产物与渠道

- 内嵌核心同步升级至 `bot-core-1.3.3`，桌面协议端与独立 SEA 协议端升级至 `1.1.3`
- 桌面签名渠道 `core-channel-desktop-v1` 滚动至 `sequence 15`（指向 `shell-desktop-v1.4.3`）
- Docker 多架构镜像同步发布 `ghcr.io/18477514055/whale-onebot:1.4.3`

## 主要未验项

- Linux AppImage 实体桌面 GUI 启动与托盘交互
- Windows 桌面端搭配最新官方 QQ `9.9.38` 完整扫码与长跑浸泡
- B 站写操作与抖音读侧端到端实机验证
