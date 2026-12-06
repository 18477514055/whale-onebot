# Whale OneBot 独立部件发布说明（核心 `1.3.0` · 后端 `1.3.0` · 协议端 `1.1.0`）

> 发布单元：P14 第 3 / 4 / 5 / 6 单元
> tags：`core-v1.3.0` / `backend-v1.3.0` / `desktop-protocol-v1.1.0` / `protocol-v1.1.0`

---

## 一、内置核心 `bot-core-1.3.0.zip`（`core-v1.3.0`）
- **全新群友人物档案 API（`src/console/routes/person-dossier.js`）**：提供 13 条独立读写路由（不依赖 `identityPilot`），覆盖人物目录、6 维画像与历史回滚、印象手动锁定编辑、跨群聊天与机器人回复、里程碑与亲密度事件补记/撤销及 AI 刷新。
- **深度可观测会话索引与跨平台记录（`sessions.js` / `orchestrator.js` / `bili-behavior/comment-generator.mjs`）**：`SessionRegistry` 补齐 `platform`/`durationMs` 摘要与跨进程 `.sessions-index.jsonl` 实时同步，B 站私信/评论/总结调用统一落盘可查，`callUsage[]` 记录每轮精确耗时。
- **新手友好默认配置、免密免费搜索与精细按群/私聊规则**：
  - 默认配置对齐实战稳态（`runtime.mode='active'`、5% 插话、`10/min` 与 `1000/hr` 发信配额、关闭对管理员刷屏报错、默认开启 `livingMemory`）；
  - `web-search.js` 新增内置免密免费搜索 `freeSearch`（搜狗 → 360 → 中文维基），保留对已移除的百度/必应爬虫源显式拦截；
  - 新增 `groupDefaults` 全局按群默认与 `privateChat` 私聊独立开关/冷却规则；修复 `routes/memory.js` `memory.append` 传参错位 Bug 与 `local-account-guard.js` 运行时读取 `WHALE_STANDALONE_SELF_ID`。

## 二、协议端 `1.1.0`（`protocol-v1.1.0` · `desktop-protocol-v1.1.0`）与平台后端 `1.3.0`（`backend-v1.3.0`）
- **修复 `get_group_list` 与掉线取证（`web-cgi.mjs` / `native-bridge.mjs`）**：`web-cgi.mjs` 补齐 `bkn(skey)` 回退兜底，提升群列表拉取成功率；`native-bridge.mjs` 完整记录 `onKickedOffLine(info)` `kick_info` 明细并支持发信节流步进配置。

## 三、未验证项
- B 站写操作与抖音读侧真实账号全流程验证仍待后续真机实测。

---

*本版按 P11 发正式 Release。*
