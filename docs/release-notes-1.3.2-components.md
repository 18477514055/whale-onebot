# Whale OneBot 独立部件发布说明（核心 `1.3.2` · 平台后端 `1.3.2` · 协议端 `1.1.2`）

> 覆盖 P14 第 3 / 4 / 5 / 6 单元：`core-v1.3.2`、`backend-v1.3.2`、`desktop-protocol-v1.1.2`、`protocol-v1.1.2`

## 1. 内置机器人核心（`core-v1.3.2` / `bot-core-1.3.2.zip`）
- **动态会话锁号 & 鉴权诊断不吞码**：`local-account-guard.js` 在未指定 `WHALE_STANDALONE_SELF_ID` 时按首次已鉴权 `get_login_info` 动态锁定账号（不再静态锁死 `100000001`），并将 HTTP 401/403 与 `retcode=1401/1403` 独立抛出为 `ONEBOT_AUTH_FAILED`；`onebot.js` 解析非 2xx 响应体 `retcode/wording`，并在 `fetchLoginInfo` 失败时实时写入 `lastConnectError` 广播状态。
- **事故语义重构与通道恢复自愈**：`incident-pilot.js` 将 `ONEBOT_AUTH_FAILED` 与 `LOCAL_ACCOUNT_MISMATCH` 排在 `LOCAL_ACCOUNT_GUARD` 之前、补齐 `1401/1403/1429` 映射、修复 `RUN_DEADLINE` / `SEND_SOCKET_CLOSED` 被吞问题；新增 `autoResolveByCodes()`，在 OneBot 恢复连接并完成身份验身后自动收敛历史 open 守卫/鉴权/断连事故。
- **令牌优先级对齐**：`console/app.js`、`core/notify-owner.js`、`plugins/registry.js`、`ops.js` 统一优先读取 `process.env.WHALE_ONEBOT_TOKEN`。
- **源码隐私卫生清理**：脱敏 `actor-id.js`、`mood-engine.js`、`qq-resolver.js` 注释中的示例标识。

## 2. 协议端与桌面协议端（`protocol-v1.1.2` / `desktop-protocol-v1.1.2`）
- `src/bridge/qq-profile.mjs`、`src/quick-operations.mjs`、`src/host/bridge-ipc.mjs`、`src/service.mjs` 全面由模块加载期静态 `EXPECTED_ACCOUNT` 切换至动态 `currentBotUin()`，消除运行期换号/动态注入下的误拒。
- `src/protocol-standalone.mjs` 更新兜底版本号至 `1.1.2`，同步重编 Windows x64 / Linux x64 / Linux arm64 三端自包含 SEA 可执行文件。

## 3. 平台后端 ×3（`backend-v1.3.2`）
- 同步产出 `platform-qq-1.3.2.zip`、`platform-bilibili-1.3.2.zip`、`platform-douyin-1.3.2.zip`（含协议层动态账号修复）。
