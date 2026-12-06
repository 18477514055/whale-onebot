# Whale OneBot `v1.2.42`（Android）发布说明

> 发布单元：P14 第 1 单元（Android 壳）
> tag：`v1.2.42`（versionCode **12043**）· 索引：`core-index-android-v1.2.42`
> 资产：`whale-onebot-1.2.42.apk`、`bot-core-1.2.41.zip`、源码 tar、`LICENSE`、`THIRD_PARTY_NOTICES.md`。

---

## 一、这一版改了什么

APK 本身只有两处变化（版本号 + 内置核心 / 索引），**实质改进都在随包分发的运行期脚本与协议层里**：
`build.ps1` 每次打包都会把 `container-*.mjs`、`android/health/**`、`src/bridge/**`、`src/` 整棵协议树
复制进 APK assets，所以这些文件一改就必须重打 APK 才能落到真机。

### 1. 回复迟 1–2 分钟的解析黑洞（内置核心 `1.2.41`）

容器里运行的机器人原来按系统默认顺序解析域名。国内移动 / 家庭宽带双栈环境下，部分海外 CDN 的
**IPv6 节点会黑洞**（握手成功但永不回包），每条请求要等 **30s × 3 次重连**才回落 IPv4 ——
体感就是「私聊十分钟才回一句」。

`server.js` 现改为 `dns.setDefaultResultOrder('ipv4first')` + Happy Eyeballs 切栈等待 `500ms`。

### 2. 唤醒超时不再被算成成功（`src/bridge/native-bridge.mjs`）

`wakeSession()` 原来把 2500ms 超时也计入「已调用」，上层读到的 `awake: true` 是假的。
现在分开记 `invoked` / `timedOut` / `failed`，`awake` 只认真正返回。

### 3. 平台在线态分得更细（`src/protocol/core.mjs`）

探活降级由笼统的 `native_probe_failed` 拆成 `outbound_unconfirmed`（发出去没回执）与
`native_probe_failed`（原生探活失败）—— 两者处置完全不同。

### 4. 新增纯观测信号（不改行为）

- 入站回调证明计数：`nativeReceiveCallbacks` / `callbackProofRejected` / `publishedInboundChatMessages`
- MSF **短抖动（≤5s 的 0→1）** 计数 + 2 分钟滑动窗口风暴阈值
- ★ 全部**只记数、不重登、不重连、不切断活桥**

### 5. 内置核心与索引

- 内置核心 `core.zip` = **`bot-core-1.2.41.zip` 逐字节一致**（sha256 `6497b0d9…`）
- 内置 `release-index.json` = `core-index-android-v1.2.42` 的手机视图（sha256 `a8815ac6…`，27,872 B）
- pin：`url → core-index-android-v1.2.42`、`minSequence → 21`

## 二、安装

- release 签名 `CN=Whale OneBot, O=Whale OneBot, C=CN`，`debuggable` 已剥离。
- `versionCode 12042 → 12043`，可直接覆盖升级，**数据保留**（机器人实例、登录态、记忆与知识库）。
- 装好后 App 内「一键部署」会按 pin → 渠道（`sequence 21`）→ 索引拿到最新核心与平台后端。

## 三、目前还没有验证过的（只列主要项）

- **B 站**：写操作（发动态 / 评论 / 私信）需要重新扫码后逐项确证，本版没有在真机上跑完整链路。
- **抖音**：读侧浏览器通道需要真实登录态，本版没有在手机上完整跑过。
- 本轮新增的观测计数只在离线事件回放里验过阈值行为，**真机长时段数据尚未积累**。

其余细节按内部台账记录，不在此逐项展开。

---

*本版按 P11 发正式 Release。*
