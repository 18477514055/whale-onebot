# Whale OneBot v1.2.26（全栈故障、下线档案与错误码观测台全面重做）

> 发布日期：2026-12-01 · App `versionName=1.2.26` / `versionCode=12027` · Core `1.2.26`
> 需求对齐报告：[2026-12-01-全栈故障下线档案与错误码观测台需求对齐问答与架构报告.md](2026-12-01-全栈故障下线档案与错误码观测台需求对齐问答与架构报告.md)

## 本版核心升级（全面修复“未完全生效”5 大硬断点 + 重构观测体验）

### 1. 双轨物理分流存储（根治高频流水冲爆缓冲与诊断包）
- **高价值事故轨**（`events-YYYYMMDD.jsonl` / `android-events-YYYYMMDD.jsonl` / `agent-events-YYYYMMDD.jsonl`）与 **高频流量轨**（`traffic-YYYYMMDD.jsonl`，每分钟 1 条收发汇总）物理拆分，互不冲刷；
- **永不自动删除**任何双轨历史文件，仅在档案页提供「手动清理高频流量轨」按钮（高价值事故与人工标注永久保留），且 100% 向下兼容既有旧版事件文件（自动滤除旧文件内高频噪音行）。

### 2. 全栈 5 大域采集补全（填补历史空白）
- **QQ 登录态全谱系**：补齐 `enterManualOffline()` 零事件断点，完整发射 `KICKED_OFFLINE` / `TOKEN_EXPIRED` / `VERIFY_REQUIRED` / `QUICK_LOGIN_FAILED` / `PASSWORD_LOGIN_FAILED` / `MANUAL_LOGIN_REQUIRED`，同步闭合 `ONLINE_SEGMENT_END`。
- **测试功能 · 错误码样本观测与 5 分钟伴随追踪**：面对 `-10004` 等未定案底层错码，**严守不擅自改 `phase` 原则**，打标 `[测试观测]` 发射 `SSO_ANOMALY_OBSERVED` 并自动追踪随后 5 分钟内的 `-10003` 频次、入站增量、出站成功增量与 MSF 状态，5 分钟后自动回写 `SSO_ANOMALY_FOLLOWUP`。
- **QQ 静默与发送链路**：保留四象限精准内存统计，每一笔 `OUTBOUND_FAIL` / `OUTBOUND_BLOCKED`（带 `action` / `retcode` / 明细）直接进入高价值事故轨。
- **进程与容器**：补齐 `BOT_EXIT_ABNORMAL`（含 `rc=137`）、`AGENT_EXIT_ABNORMAL`、`WATCHDOG_FUSE_TRIPPED` 及 `USER_STOP_QQ` / `USER_START_QQ` 人工操作留痕。
- **跨平台（B 站 / 抖音）与 AI 核心（`src=agent`）**：接入 B 站/抖音状态异常跃迁（`BILI_SESSION_EXPIRED`/`BILI_ERROR`/`DOUYIN_SESSION_EXPIRED`/`DOUYIN_ERROR`），新增 Agent 核心零阻塞脱敏上报器 `health-reporter.js`（`AGENT_LLM_FAIL` / `AGENT_TOOL_FAIL` / `AGENT_MEMORY_ERR` / `AGENT_SEND_BLOCKED` / `AGENT_SEND_FAIL`，内置 60s 同指纹节流）。

### 3. 纯 Java 聚合分析引擎 + 独立全屏专页 + 完整远程 P2P
- 新增纯逻辑引擎 `HealthArchiveEngine`（含 29 项纯 Java 单测）：15 分钟连环报错自动归并为双语「事故卡片」，构建**双口径单次在线时长台账**（主轴 + 疑似/已标注静默下线标红与估算有效时长），汇总 5 大统计总览（今日/近 7 天/累计、在线时长分布、5 大域源头排行、静默四象限、外部/自家/人工三分类）与「错误码观测榜」。
- 新增独立全屏专页 `HealthArchiveScreen`（4 页签：概览统计 / 事故档案 / 在线台账 / 错误码观测），支持跨天切换、分域筛选、关键词搜索、事故下钻（底层事件链 + 前后 5 分钟跨层上下文）、**4 档一键人工标注（确系真下线 / 静默不说话 / 虚惊波动 / 人工操作）+ 备注**并自动反哺错误码观测榜；`LoginHealthScreen` 同步升级为精炼概览入口卡。
- 补齐 `health.archive` / `health.annotate` / `health.exportBundle` / `health.clearTraffic` 4 项远程 P2P RPC，远程端查看、筛选、下钻、标注与导出与本机体验一致。

### 4. 升级版双轨整机诊断包导出
- 支持按 **24h / 3 天 / 7 天** 导出脱敏诊断包，内置稳定性统计总览、错误码观测与人工校准榜、近期聚合事故、滤噪后的高价值事故流、人工标注原文与高频 1 分钟流量摘要。

## 验证记录
- 全套 Node 语法检查与单测（含新增 `test/health-archive-v1226.test.mjs`）、18 套 Java 纯逻辑单测（含 `HealthArchiveEngineTest` 29 项）、`verify-health-base.mjs`（24/24）、Android 174 文件真编译与 Debug APK（`1.2.26 / 12027`）构建全绿。
- 测试机 `device-a` 热推新版 Core 1.2.26 + 覆盖安装 Debug APK 1.2.26 实机验收通过。
