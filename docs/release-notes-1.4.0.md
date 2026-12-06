# Whale OneBot `v1.4.0`（桌面控制台 · Linux 壳 · Windows 壳 · Docker）发布说明

> 发布单元：P14 第 7 / 8 / 9 / 10 单元（Linux 壳 ×2、Windows 壳、桌面控制台 Win+Linux、Docker 镜像）
> tag：`shell-desktop-v1.4.0` / `shell-linux-v1.4.0` / `shell-windows-v1.4.0` / `ghcr.io/18477514055/whale-onebot:1.4.0`

---

## 一、这一版改了什么

**主题：桌面控制台配置分级、深度调用透视看板、全新「群友人物档案页」、5 步新手向导与全量看板 Bug 修复，同步内嵌核心 `1.3.0` 与协议层 `1.1.0`。**

### 1. 深度可观测运行看板与 6 项历史缺陷清零
- **完整调用链路透视（`BotDashboardPanel`）**：接入 `GET /api/sessions/:id` 5 标签深度检视器（概览 + 多轮 `callUsage[]` 明细表、完整输入与 Tools、思考过程 `reasoning_content`、工具与发送流、原始 JSON 一键复制），支持按平台（全部 / QQ / B站 / 抖音）过滤；B 站与抖音页同步内嵌运行看板。
- **彻底修复 6 项看板缺陷**：修复多机监控中心费用区间 `range=7`、`totalTokens`/`estimatedYuan` 字段错配、`rows[]`/`.cost` 读空、`durationMs` 缺失兜底、`cacheHitRate*100` 百分比显示及数组型 `callUsage[]` 渲染异常。

### 2. 全新「群友人物档案页」（`MemberDossierPanel`）
- 在桌面端机器人看板新增独立「群友档案」标签页，支持从亲密度 Top 10 与实时对话监控一键跳转具体群友；
- 完整覆盖身份信息与共同群、6 维人物画像与历史版本恢复、印象管理（含手动锁定开关）+ 长期记忆、分群/跨群消息与回复流、里程碑与亲密度事件补记/撤销及一键 AI 刷新。

### 3. 新手友好配置、行为预设与 5 步建机向导
- **常用 / 全部高级参数分级（`ConfigEditor`）**：顶部新增 4 套内置行为预设切换栏（日常群友 / 活跃接梗 / 低打扰潜水 / 精准问答）及脱敏配置导出/导入；默认聚焦常用核心设置，按需一键展开全部 411 项高级参数。
- **机器人与平台细粒度配置补全（`BotDetailPage` / `PlatformDetailPage`）**：
  - 机器人页新增 9 套内置人设模板库、免密免费联网搜索（`free`）与模型预算兜底；
  - QQ 平台页新增实时拉群/拉好友白名单选择器、全局按群默认（`groupDefaults`）与单群跟随/覆盖开关、私聊独立设置；B 站页补齐常用/全部开关；移除未实现的小黑盒残留入口。
- **5 步新建向导（`NewBotWizard`）**：直连 `/api/host/presets` 加载 4 套行为预设与 9 套人设，并支持建机时直接配置初始群白名单。

### 4. 内嵌核心 `1.3.0` 与协议层 `1.1.0` 同步
- 同步修复 Issue #2 全部缺陷（`local-account-guard` 运行时自身账号读取、`onebotToken` 透传、`web-cgi` `bkn(skey)` 回退修复 `get_group_list`、`onKickedOffLine` 完整踢出日志等）。
- 桌面控制台 pin 指向 `shell-desktop-v1.4.0/release-index.json`（sha256 `fae2f5f2…`，35,660 B），电脑签名渠道滚动至 `sequence = 12`。

## 二、目前还没有验证过的（只列主要项）
- **Linux AppImage**：由 GitHub Actions Ubuntu runner 构建与签名，尚未在实体 Linux 桌面 GUI 环境中交互启动实测。
- **B 站写操作 / 抖音读侧**：需真实登录态在桌面端逐项验证。
- 本版新增前后端与协议端改动已通过全套自动化测试，多群长时运行稳定性持续观察中。

---

*本版按 P11 发正式 Release。*
