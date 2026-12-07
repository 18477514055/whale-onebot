# Whale OneBot 独立部件发布说明（核心 `1.3.1` · 后端 `1.3.1` · 协议端 `1.1.1`）

> 发布单元：P14 第 3 / 4 / 5 / 6 单元
> tags：`core-v1.3.1` / `backend-v1.3.1` / `desktop-protocol-v1.1.1` / `protocol-v1.1.1`

---

## 一、内置核心 `bot-core-1.3.1.zip`（`core-v1.3.1`）
- **统一工具目录与单工具开关引擎（`src/tools/tool-catalog.js`）**：提供全部内置工具中文元信息与动态枚举 MCP / 插件单个工具，接入 `GET /api/tools/catalog`、`PUT /api/tools/toggles`、`POST /api/tools/prompt-snippet`，并在 LLM 工具列表与 `executeTool()` 双层强执行 `config.tools.disabled`。
- **双轨语义向量、4 场景手动选择性遗忘与自我学习闭环**：
  - `living-memory` 接入可选 `sqlite-vec` `vec0` 加速 + 纯 JS 平滑降级，打通模型库向量模型状态与重索引；全量写入接入 `redactSecretValue` 脱敏；
  - 新增 `src/memory/selective-forget.js`（4 场景 Dry-Run 预览 + 执行 + `/forget` 聊天指令）与 `src/learning/self-learning.js`（信号采集、每日睡眠复盘、A/B 级灰度 48h 自动回滚 + 14 天冷却，硬拒绝 C 级变更）。
- **拟人化增强与累计在线作息周期**：新增 `sleepMode: 'uptime'`（16h 清醒 / 7h 休眠 + 半梦半醒滞后回复，与 `antiRisk.sleepPresence` 单源同步）、现代反 AI 味规则（严肃场景豁免）、5 轮口癖频控、短句句末句号松弛、15% 两段式节律与工具链后人设回正锚点。

## 二、协议端 `1.1.1`（`protocol-v1.1.1` · `desktop-protocol-v1.1.1`）与平台后端 `1.3.1`（`backend-v1.3.1`）
- **解除独立运行目录名硬编码**：`outcome-store.mjs` 与 `image-store.mjs` 不再硬要求父目录名必须为 `qq-onebot`；`native-bridge.mjs` 动态读取 `protocol/package.json` 版本号。
- **发信与防风控细节修复（`src/protocol/core.mjs`）**：修复 `dedupMaxTargets` 边界差一、`send_forward_msg` 无回执放行、媒体发信前置失败不误扣配额，并新增单群 5 分钟轻量状态限流 `lightStateMaxPerGroup5Min`。
- **原生设备伪装加固（`src/native/device-identity.c`）**：默认主机名改为自然桌面名、使用真实厂商 OUI（去掉强制 LAA 标志位）、过滤 `/proc/self/mountinfo` 与 `smaps`，并重编 x64 / arm64 `libwhale-device.so`。

## 三、未验证项
- B 站写操作与抖音读侧真实账号全流程验证仍待后续真机实测。

---

*本版按 P11 发正式 Release。*
