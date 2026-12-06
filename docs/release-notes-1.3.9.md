# Whale OneBot 桌面控制台 `v1.3.9` 发布说明

> 发布单元：P14 第 10 单元（桌面控制台）· 电脑端唯一入口
> tag：`shell-desktop-v1.3.9` · 同批壳产物：Linux 裸包 `shell-linux-v1.3.9`、Windows 裸包 `shell-windows-v1.3.9`
> 资产：`Whale-OneBot-1.3.9-win-x64-setup.exe`（安装版）、`-green.zip`（绿色版）、
> `Whale-OneBot-1.3.9-linux-x64.AppImage`、电脑视图 `release-index.json`、源码 tar、`LICENSE`、`THIRD_PARTY_NOTICES.md`。

---

## 一、这一版改了什么

**主题：消灭桌面/Web 端重扫码卡死与尸体绿灯，修通一键装服务器与 Docker Compose 跨容器通信，同步全栈协议/防风控修复。**

### 1. 桌面 / Linux 端重扫码、切号、安全下线不再卡死 `recovering`
- 补齐 `bot-registry.mjs` 与 `container-bot.mjs` 三端同构的退出码 `42`（终端停机）/ `43`（单 QR 跨代交接）/ `44`（干净重建待登录通道）处理，已登录过的 QQ 重新出码或切号后可自动拉起干净新代次。

### 2. 彻底消灭 Web SPA / 桌面端「尸体绿灯」
- `bot-registry.mjs`、`host-daemon.mjs`、`host-server.mjs` 与 Web UI `qqHealth.js` 补齐 `120s` 快照过期校验（`snapshotAgeMs`）及 QQ 进程真实存活校验（`qqRunning`），进程退出或僵死后不再误亮绿灯。

### 3. 一键装服务器 404 修复 & Docker Compose 跨容器开箱即用
- `desktop/deploy/ssh-deployer.mjs` 修复硬编码旧版本 `1.3.0` 与失效 `releases/latest` 导致的 404，改为动态跟随对应 `shell-linux-v1.3.9` tag，并补上端口/URL/路径校验与 Shell 单引号转义。
- `src/transport/outbound.mjs` 与 `server.mjs` 默认放开私网段（`10/8`、`172.16/12`、`192.168/16`）与无点号容器服务名（如 `ws://nonebot:8080/...`），Docker Compose 跨容器直连反向 WS / Webhook 开箱即用。
- Electron 主窗口显式开启 `sandbox: true`；`bot-registry.mjs` 读日志改为尾部 256 KB 切片防大日志 OOM；支持多 QQ 实例并发启动自动错峰（`staggerDelayMs`）。

### 4. 内嵌协议层、核心与工程卫生同步升级
- 同步内嵌核心 `1.2.42` 与协议层 `1.0.9` 全部修复（已读回执不再饿死发信配额、跨群排队防 `1429`、防风控 UI 配置真接线、12–48h `0.7x` 生效、图片/卡片去重、上海时区作息联动切后台、`kicked_offline` 事件透传）。
- 删除脏文件 `_stickers_probe.js` / `stickers.js.new` 与桌面包中重复打包的 `platform-modules/` 目录；清理公开仓隐私占位残留并统一全仓版本号至 `1.3.9`。

## 二、安装与升级
- **从 `1.3.8` 升级**：直接覆盖安装，配置与机器人数据完整保留。
- 控制台内嵌核心 `1.2.42`，电脑渠道 `core-channel-desktop-v1` → `sequence 10`，pin 指向 `shell-desktop-v1.3.9`。

## 三、目前还没有验证过的（只列主要项）
- **Linux AppImage**：由 CI 在 ubuntu-22.04 产出，未在真实 Linux 桌面启动过 GUI。
- **B 站写操作与抖音读侧**：本版未在桌面端实跑全链路。
- **Windows / Linux 跨代重扫码实机流程**：已在单测覆盖退出码与状态机，尚未在真机长跑浸泡。

---

*本版按 P11 发正式 Release。*
