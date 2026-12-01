# Whale OneBot 1.2.22（versionCode 12023）发布说明

本版本根治真机实测暴露的 **NTQQ「MSF 假在线僵尸态」**（`onMSFStatusChange` 报 `1`，但 SSO 通道彻底哑火、`get_stranger_info` 连续 `1502` 超时且不收消息）导致的静默假死与假绿灯问题。

## 核心修复

1. **真机假在线僵尸态自愈闭环（`[layer: shell-android]`）**
   - **区分本机断网与 NTQQ 假在线僵尸态**：`android/container-watchdog.mjs` 新增轻量外网 TCP 探测 `probeTcpConnectivity()` 与 `allowZombieProbeRecovery` 状态机开关；当 `get_stranger_info` 连续 4 次（6 分钟）探活超时、第 2 次强断网重拨仍未恢复，且实测本机外网畅通、`canQuickLogin === true` 时，将其纳入受退避冷却（`2m/10m`）与每小时 ≤2 次限频保护的免扫码快登重建（`quick_restart`）；外网不通则继续原地等待不盲目重启。
   - **探活超时强制断网重拨**：`container-bot.mjs` 在看门狗 `count >= 2` 实锤探活超时及 `hot_reconnect` / `MSF_FAST_WAKE` 路径上显式传入 `force: true, toggleNetwork: true`，强制 MSFSDK 丢弃僵死半开连接重拨；
   - **禁止盲信 `onMSFStatusChange(1)` 洗白降级态**：`degraded` 态下收到 `onMSFStatusChange(1)` 时，先异步执行一次真实联网探活（`get_stranger_info`），仅在探活确认通过后才恢复 `agent-running`；`MSF_FAST_WAKE` 探活失败亦同步记录并保持降级态。

2. **全链路消灭假绿灯 + 动态账号兜底（`[layer: protocol]`）**
   - `src/bridge/native-bridge.mjs` 与 `src/host/original-chat-bridge.mjs` 新增 `probeDegraded` / `setProbeDegraded(boolean)`，并接入 `src/protocol/core.mjs`：`OneBotCore.status()` 在连续探活超时进入降级态时同步如实返回 `online: false, good: false, write_ready: false, platform_state: 'native_probe_failed'`，彻底消除 Agent 侧仍见全绿灯的盲区；同时在 `probeDegraded === true` 时放行真实断网重拨（健康在线态仍严格保留防误触保护）。
   - `src/host/original-chat-bridge.mjs` 同步改用 `currentBotUin()` 动态读取运行期绑定账号，与 `native-bridge.mjs` 保持一致。
