# Whale OneBot v1.2.27（上游聊天运行错误深度融合 &「1 + N」多平台检测中心）

> 发布日期：2026-12-01 · App `versionName=1.2.27` / `versionCode=12028` · Core `1.2.27`
> 需求对齐报告：[2026-12-01-上游聊天错误系统深度融合与1+N多平台检测中心需求对齐与架构报告.md](2026-12-01-上游聊天错误系统深度融合与1+N多平台检测中心需求对齐与架构报告.md)

## 本版核心升级

### 1. 上游聊天运行错误系统深度融合与 5 大痛点根治（`[layer: core-bot]`）
- **智能语义码归一化**（`incident-pilot.js #normalizeIncidentSemantics`）：100% 向下兼容历史老库中裸 `Error` / `OneBotActionError` / `23` 等原始条目，实时识别并附带中文标题、归属平台与处置建议（`ONEBOT_RET_1500`、`ONEBOT_HTTP_504`、`SEND_SOCKET_CLOSED`、`TOOL_TIMEOUT`、`FFMPEG_MISSING`、`RUN_DEADLINE`、`LLM_RATE_LIMIT`、`LLM_QUOTA_OR_AUTH`、`BILI_TOOL_ERR`、`DOUYIN_TOOL_ERR` 等）。
- **剥离动态正文根治指纹膨胀**：指纹哈希由 `semanticCode + category + source + chatKey` 计算，彻底消除“聊一句话变一个字就新建一行”导致的千条散行堆积；`LOCAL_ACCOUNT_GUARD` 跨群全局折叠。
- **正常业务限额噪音降级**：如「今天已经分享 2 次了」等业务上限与预期中断自动降级为 `EXPECTED_LIMIT`（`severity='info'`），不再混入报错风暴。
- **消除“两套账”重复记录**：主 Agent 激活后，`health-reporter.js` 自动通过 `setPrimaryIncidentSink` 将大模型/记忆/限流报错直接写入统一主库 `incident-pilot.sqlite`，不再双写 `agent-events-*.jsonl`。
- **新增聚合分组与批量处置 API**：新增 `GET /api/incidents/grouped`、`POST /api/incidents/bulk-transition` 与 `POST /api/incidents/chat-control`。

### 2. 「1 + N」全局与各平台独立检测中心（`[layer: shell-android]`）
- **全局检测与系统保活中心**（`LoginHealthScreen`）：总览跨平台实时状态与三档保活模式，居中新增 **「各平台独立检测入口」**（实时徽标展示各平台未解决报错数），并融合展示 `incident-pilot` 归一化汇总与全栈故障档案。
- **独立平台检测专页**（`PlatformMonitorScreen`，支持 **双向直达**：从全局中心或 QQ/B 站/抖音各自平台页一键进入）：
  - **QQ 独立检测页**：QQ 在线态与「关闭/打开 QQ」控制 · 双口径在线台账与 `-10004` 测试观测/静默四象限 · QQ 聊天与发送报错归一化分组与一键归档/解决 · 克制按需「单群运行闸门（暂停/恢复/强制放行）」与「待对账（`ReconcileScreen`）」直达；
  - **B 站独立检测页**：托管 B 站账号状态与热重启 + B 站登录失效与巡看/分享/评论/私信工具报错处置；
  - **抖音独立检测页**：Cookie 保活核验 + 抖音失效与作品解析报错处置；
  - **AI 核心与容器系统检测页**：大模型限流/超时/额度 · 工具/插件/记忆错误处置 · 容器异常（`rc=137`）与 6 项保活自检仪。
- **旧看板统一收口**：`OpsScreen`「异常」页签升级为复用归一化分组视图，支持一键归档历史堆积与直达检测中心。

### 3. 双轨诊断包 v2 与完整远程 P2P
- `HealthBundle` 导出 `24h / 3 天 / 7 天` 诊断包时自动纳入 **`[2d] 聊天与 AI 执行错误汇总（来自 incident-pilot）`**（归一化排行 + Top 30 详单含三层 `cause` 真因，全脱敏且不挤占底层事件配额）。
- 所有 `/api/incidents/*` 读/处置/闸门控制均通过 `DashApi` 原生支持远程 P2P 与本机一致操作。

## 验证记录
- 新增 `test/incident-pilot-v1227.test.mjs` + 全量 Node 单测（77/77）+ 18 套 Java 纯逻辑单测（含 `HealthArchiveEngineTest` 30 项）+ `verify-health-base.mjs`（24/24）+ Android 175 Java 文件真编译与 Debug APK（`1.2.27 / 12028`）构建全绿。
- 测试机 `marble` 实机验收通过：老库 2,132 条历史报错瞬间折叠为干净归一化分组卡片，无任何数据丢失。
