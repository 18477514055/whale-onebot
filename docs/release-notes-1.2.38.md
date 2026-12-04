# Whale OneBot v1.2.38 / PC v1.3.4 / Protocol v1.0.4 发布说明

发布日期：2026-12-05

## 本版核心修复与升级

### 1. 表情包假成功彻底根治（严守 P4）
- 修复 `android/container-bot.mjs` 将 `imagePlacement.root` 误传为 `RUNTIME/global` 导致每次发送表情/图片均越界失败（`Media destination is outside its placement area`），统一对齐为 NTQQ `GLOBAL`。
- 修复同 MD5 表情/图片二次发送报错：在严格校验非符号链接与字节/SHA-256/MD5 完全一致的前提下允许安全复用，并兼容 Windows 盘符路径。
- 严守 P4：`NativeBridge` 媒体准备阶段所有异常统一封装为 `outcome='not_started'` 的 `BridgeError`；`OneBotCore` 区分「发送前准备失败」与「已提交原生发送」，绝不再将未发送的异常或超时伪造为 `retcode=0` 假成功。
- 富媒体上传回执等待放宽至 30s，OneBot HTTP/WS 载荷上限提升至 16 MiB、请求超时提升至 60s；失败时严格返回 `sent: false` 且不落「已发送表情」记录。

### 2. 手机与桌面端 MCP 全链路 7 重缺陷根治
- 恢复 Android proot 完整 `CHILD_PATH_ENV`（包含 `/usr/local/bin:/usr/bin:/bin`，彻底解决内置 `npx`/`uvx`/`node`/`python3` 报 `ENOENT`）并透传代理与 TLS 证书环境变量。
- `McpHttpClient` 补齐标准 MCP SSE（`GET endpoint + POST`）握手、Streamable HTTP 流式首包读取（不再卡死等 EOF），并接入手机专用 `local-dns.js` 容错。
- 双端导入精选或官方 Registry MCP 默认开启 `enabled: true`，补齐单条启停、编辑（URL/Headers/Command/Args/Env）与连通测试；修复 `?q=`/`?query=` 搜索参数错配；`secret-keys.js` + `routes/config.js` 同步保护并回填 `mcp.servers[].headers`；手机端保存改走原子 `/api/config` 消除重载竞态，修复空列表总开关弹回。

### 3. 双端机器人卡片封面「未登录」状态修复
- 修复桌面端 `/api/bots/all` 与 `DeviceDetailPage` 读取不存在的 `loggedIn` 字段及 Android 缺失 `activeBotId` 导致的封面恒显「未登录」，统一为精确细分状态（在线 / 初始化中 / 已掉线 / 待扫码 / 未启动）。
- 修复 `container-bot.mjs` 进程内重新扫码登录后漏清 `ssoStorm`、`lastMsfError`、`healthAnomaly` 与 `msfDisconnectedSince` 导致重登后立刻被重判降级。
- 手机端 `PlatformBotsScreen` 与 `BotListScreen` 同步接入实时 QQ 状态与抖音真实登录态封面。

### 4. 本地 OpenAI 模型网关升级为左侧独立导航项（含远端真 SSE 流式）
- 将「本地模型网关」独立升级至桌面端左侧主导航（位于「版本更新中心」上方，快捷键 `Ctrl+5`），修复原有 `supervisor.registry` 调用缺陷。
- 支持全局设置 + 按已连接机器人（本机 / WSL 2 / 远端电脑 / 远端手机）独立配置，路径隔离共享监听端口（`/bots/<slug>/v1`）。
- 独立启用的机器人不受全局总开关关闭影响；单机器人页面在「跟随全局」模式下仍展示专属 BaseURL 并支持随时生成强隔离专属 API Key。
- 复用现有 P2P 加密流通道（`T_STREAM_OPEN` `openai_chat_stream`）实现全端真 SSE 逐字流式透传，旧版远端自动平滑降级。

### 5. 桌面端 1:1 复现手机「运行看板」全部 8 项 + 双端 UI 瘦身与 4 处坏路由修复
- 新增 `BotDashboardPanel` 完整 1:1 复现手机端「运行看板」全部 8 项模块（总览与体检、会话监控、调用明细、待对账与纠偏、异常与主机状态、运行控制与实时指标、亲密度与心情、好友申请），替代原有原始 JSON 倾倒，并补齐抖音日志 Tab。
- 修复桌面端 4 处现存坏路由：插件市场 `api/plugins/index`、技能市场 `/api/skills/market/{install,uninstall}`、监测中心 `api/incidents/bulk-transition`、模型库同步弹窗 `data?.library?.channels`。
- 清理手机端 8 处已内化「独立平台插件」安装/升级旧 UI、孤儿死代码与废弃账密/滑块/上游 `autoUpdate` 残留，收敛双端重复入口并适配无头浏览器模式设置持久化。

## 开源与安全说明
- 本项目以 GNU AGPL-3.0-only 协议开源，所有正式 Release 均附 `SHA256SUMS`、`LICENSE`、`THIRD_PARTY_NOTICES.md` 及 Sigstore 无密钥签名（`.cosign.bundle` + `receipt.md`）。
- 绝不包含任何腾讯二进制文件。
