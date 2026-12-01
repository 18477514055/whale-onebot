# Whale OneBot v1.2.30（拟人化第三阶段：生活流、克制主动性、HippoRAG 多跳图谱与睡眠巩固）

> 日期：2026-12-01 · App `versionName=1.2.30` / `versionCode=12031` · 源码与测试机 Debug 包已就绪（GitHub Release `v1.2.30` 待实测后另行确认发布）

## 本版核心功能与改造（拟人化 P2 第三阶段）

### 1. 统一后台生活流（Life Stream）与克制主动性（Proactive Loop v2）
- **统一生活流（`input/agent-app/src/memory/life-stream.js`）**：新增 `robot_life_stream` 表（`life-stream.sqlite`），幂等汇总 B 站巡看（`bili-actions.jsonl`）、见闻（`life-feed.json`）、每日动态（`daily-moments.json`）及精力/睡眠巩固真实事件；`currentActivitySlice()` 严格限制 `≤80` 字注入上下文（有最近真实动作则如实呈现，空闲时仅按当前 `PAD / 睡眠压力 S / 社交电量 B / 时段` 客观推演状态，绝不编造虚假外出经历；严肃场景自动熔断不强插）。
- **克制主动性（`input/agent-app/src/core/proactive-v2.js` + `orchestrator.js`）**：
  - 新增「牵挂闭环（`commitment` 及考试/看病/出差等时效事件 `12–72h` 内自然关心 1 次）」与「兴趣匹配分享（`WZVEC001` 本地余弦相似度匹配 B 站科普摘要与 `lifeFeed` 候选）」；
  - 放开熟人群（亲密度 `≥45` 且未禁用 `proactive`）轻度默认触发，严格受单会话每日 `1–2` 次上限、精力见底与夜间休眠状态拦截。

### 2. 纯 Node 内存稀疏图 + HippoRAG 个性化 PageRank 多跳联想
- **知识图谱引擎（`input/agent-app/src/living-memory/memory-kg.js`）**：
  - 新增 `memory_kg_edges` 边表与 `memory_kg_progress` 断点进度表；单实体度数硬上限 `64`；
  - 内存稀疏无向带权邻接表上运行 10–15 步个性化 PageRank（PPR）并与既有向量/FTS5 召回融合；严格按 `scope_key` 硬隔离，杜绝私聊记忆通过图谱扩散泄漏至群聊；
  - 新增断点续传后台老记忆补全任务：用关闭思考主模型（无模型时退回实体/标签规则）分批为历史老记忆补齐三元组边，聊天忙碌时高优让路、支持控制台暂停/恢复。
- **修复同实体多事误替旧缺陷（`living-memory/store.js`）**：`findSupersededCandidates` 在算词法重合前剥离共有实体名并结合语义槽位比对，消除同一多字实体下不同事实互标 `superseded` 的误判。

### 3. 精力驱动睡眠期离线巩固 + A-MEM 双向链接 + 查后内化飞轮 + B 站科普融合
- **睡眠巩固与 A-MEM（`input/agent-app/src/living-memory/sleep-consolidator.js`）**：
  - 复用 `mood-engine` 睡眠压力/精力休眠状态触发离线巩固（默认每天最多 `1` 次，次数与阈值可配，支持界面立即手动执行）；
  - 按 `scope_key` 同域隔离完成情景→语义抽象、A-MEM `memory_links` 双向链接演化、低激活旧琐事柔化降权（绝不物理删除老记忆），并将巩固摘要同步记入生活流。
- **查后内化飞轮与 B 站科普融源（`knowledge-lib.js`、`local-tools.js`）**：
  - 新增 `kb_usage_log` 记录知识库检索命中；7 天内高频命中（`≥2` 次）知识点及 B 站科普摘要在睡眠巩固时沉淀入 `living-memory`（附 `source.ref` 支持记忆库页一键撤回）；
  - `kb_search` 只读聚合搜索 `bili-library` 科普 `summary`（显式标 `[来自 B 站巡看]`）并附 PAD 人设化转译提示。

### 4. Android 原生 3 页克制露出 & 离线认知回归评测基准
- 新增 `test/cognitive-memory-eval.test.mjs` 固化 5 组硬评测指标（HippoRAG 两跳 `Recall@5`、跨群私聊 `0%` 泄漏、双时间轴准确回溯、生活流 `≤80` 字与每日配额、老记忆断点补全+睡眠巩固+查后内化+低置信度拒答）；
- 控制台新增 `/api/local/life-stream`、`/api/living-memory/links`、`/api/living-memory/kg/{status,control}`、`/api/living-memory/sleep/{status,run}`；
- Android 看板/心情页（`DashboardScreen`、`IntimacyScreen`）、记忆库工具箱与卡片页（`MemoryScreen`）及配置页（`BotConfigSchema`）同步克制接入。

## 已验证内容
- 离线认知评测（`test/cognitive-memory-eval.test.mjs`）**5/5** + P0/P1/P2/v1.2.29/看门狗/保活全部 Node 测试：**56/56 通过**。
- Java 纯逻辑测试（`scripts/run-java-logic-tests.mjs`）：**19 个测试类全部通过**；健康基座离线验收（`scripts/verify-health-base.mjs`）：**24/24 通过**（含 175 个 Java 文件真编译）。
- 真机 `marble`（`100.122.52.103:41387`）：已推送并按 MD5 校验通过 `1.2.30 (12031)` Debug APK（`4ced2d07e131a0a0615a18f0925f02ed`）及 14 份第三阶段核心源码；实测真机 `/api/local/life-stream`、`/api/living-memory/kg/status`（`1625` 条既有活跃记忆 100% 完好）、`/api/living-memory/sleep/status` 全部 `HTTP 200` 正常响应且无 `AndroidRuntime` 报错。

## 本版未验证部分（P11 据实列出）
1. 1,625 条老记忆完整图谱后台回填、真实触发一次睡眠期自动巩固与真实群聊内牵挂闭环/兴趣匹配主动开口尚待长运行期继续观察。
2. 尚未打 Release 签名 APK 及正式发布 GitHub Release `v1.2.30`。
