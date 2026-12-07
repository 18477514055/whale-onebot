# Whale OneBot `v1.4.1`（桌面控制台 · Linux 壳 · Windows 壳 · Docker）发布说明

> 发布单元：P14 第 7 / 8 / 9 / 10 单元（Linux 壳 ×2、Windows 壳、桌面控制台 Win+Linux、Docker 镜像）
> tag：`shell-desktop-v1.4.1` / `shell-linux-v1.4.1` / `shell-windows-v1.4.1` / `ghcr.io/18477514055/whale-onebot:1.4.1`

---

## 一、这一版改了什么

**主题：桌面/Web 端「人设内置工具一键填充」与独立「工具列表与自由开关」页面、五档分级部署预设、选择性遗忘与自我学习灰度回滚看板、全平台一键部署与 Docker 免密鉴权体验闭环，同步内嵌核心 `1.3.1` 与协议层 `1.1.1`。**

### 1. 两大工具控制新功能（桌面 / Web SPA）
- **人设管理 → 内置工具清单与一键填充（`BotDetailPage` + `ToolsManagePanel`）**：在人设编辑区下方提供可搜索的完整内置工具中文说明多选面板，支持一键无重复填充进 `persona.roleText`。
- **独立「🧰 工具列表与开关」页签（与 MCP / 插件配置页彻底分离）**：按 **全部 / 内置工具 / MCP 单个工具 / 插件单个工具** 分组列出每一个独立工具，支持搜索与即时单工具自由启停（核心 `send_message` / `finish` 自动锁定防误关）。

### 2. 五档分级预设、选择性遗忘与自我学习看板
- 升级 5 档行为预设（`starter-safe` / `quiet-tool` / `daily-balanced` / `companion-rich` / `multi-group-pro`），全面支持多个 2000 人大群并发场景；默认安全基线收敛（单群 6/分·80/时、全局 10/分·180/时、私聊默认不跨群泄露）。
- 群友档案页（`MemberDossierPanel`）新增「🧹 遗忘 TA（先预览再确认清理）」；运维观测页（`BotDashboardPanel`）新增 4 场景手动选择性遗忘与自我学习灰度批次一键回滚面板。

### 3. 全平台一键部署与 Docker / Linux CLI 闭环
- **远端 P2P 建机修复 & 事务回滚**：修复远程 P2P 创建机器人漏套行为预设与白名单且吞错的问题；新增 `POST /api/wizard/rollback`（向导中途放弃一键清理）与 `POST /api/bots/:id/reset`（轻重置保留登录态与密钥）。
- **Docker 401 令牌弹窗 & 免密直达**：新增 `whale auth-url`（打印带 `?token=` 的直达链接，前端自动吸收存入本地并抹去 URL 参数）、`whale quickstart` 终端一步建机向导、全局 401 Token 输入弹窗及 Docker 首启 QQ 自动拉取失败告警条（`/api/qq-install-status`）。
- **本地模型网关安全升级**：默认监听端口调整为 `41929`（避开 WSL2 桥接冲突），首次开启若密钥为空自动生成随机 `whale-sk-...` Key。

### 4. 内嵌核心 `1.3.1` 与协议层 `1.1.1` 同步
- 同步累计在线作息引擎（16h 清醒 / 7h 休眠）、现代反 AI 味与两段式回复节律、协议端每群 5 分钟轻量状态限流与重编的双架构 `libwhale-device.so`（真实厂商 OUI、`/proc/self/mountinfo` 过滤）。
- 桌面控制台 pin 指向 `shell-desktop-v1.4.1/release-index.json`，电脑签名渠道滚动至 `sequence = 13`。

## 二、目前还没有验证过的（只列主要项）
- **Linux AppImage**：由 GitHub Actions Ubuntu runner 构建与签名，尚未在实体 Linux 桌面 GUI 环境中交互启动实测。
- **B 站写操作 / 抖音读侧**：需真实登录态在桌面端逐项验证。

---

*本版按 P11 发正式 Release。*
