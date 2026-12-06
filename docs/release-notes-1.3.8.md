# Whale OneBot 桌面控制台 `v1.3.8` 发布说明

> 发布单元：P14 第 10 单元（桌面控制台）· 电脑端唯一入口
> tag：`shell-desktop-v1.3.8` · 同批壳产物：Linux 裸包 `shell-linux-v1.3.8`、Windows 裸包 `shell-windows-v1.3.8`
> 资产：`Whale-OneBot-1.3.8-win-x64-setup.exe`（安装版）、`-green.zip`（绿色版）、
> `Whale-OneBot-1.3.8-linux-x64.AppImage`、电脑视图 `release-index.json`、源码 tar、`LICENSE`、`THIRD_PARTY_NOTICES.md`。

---

## 一、这一版改了什么

**主题：把「在线却收不到回复」的一条真实链路修掉，并让诊断不再把失败当成功。**

### 1. 修掉一条会让回复迟 1–2 分钟的解析黑洞（核心 `1.2.41`，随壳内嵌）

机器人跑在容器/进程里，模型与外部 CDN 的请求原来按系统默认顺序解析域名。国内移动与家庭宽带是
双栈网络，部分海外 CDN 的 **IPv6 节点会黑洞丢包**（连得上但永远不回），表现为每条请求先等
**30 秒 × 3 次重连**才回落 IPv4 —— 实测体感就是「私聊要等十分钟才回一句」。

改动：`input/agent-app/src/server.js` 启动时设 `dns.setDefaultResultOrder('ipv4first')`，
并把 Happy Eyeballs 的切栈等待收敛到 `500ms`（纯 IPv6 域名仍正常回退）。

### 2. 唤醒超时不再被算成「唤醒成功」（协议层）

`src/bridge/native-bridge.mjs` 的 `wakeSession()` 里，原生调用超过 2500ms 原来会被直接计入
「已调用」清单，于是上层看到 `awake: true` —— 实际什么都没发生。现在拆开记：

- 真正返回 → `invoked`
- 超时 → `timedOut`（未知结果，不算成功）
- 抛错 → `failed`
- `awake` **只认 `invoked` 非空**

另加 `syncOnly` 选项：只要消息同步的调用方不会因为状态中途变化而落回 MSF 恢复流程。

### 3. 平台在线状态分得更细（协议层）

`src/protocol/core.mjs`：探活降级原来一律报 `native_probe_failed`。现在区分：

- `outbound_unconfirmed` —— 发出去但拿不到回执（发送侧未确认）
- `native_probe_failed` —— 原生探活本身失败

两者的处置完全不同，混在一起会误导判断。

### 4. 新增纯观测信号（不改变任何行为）

- `original-chat-bridge`：`nativeReceiveCallbacks` / `callbackProofRejected` /
  `publishedInboundChatMessages` / `lastPublishedInboundChatAt` 等计数（只记数量，不记内容）
- `container-watchdog`：MSF **短抖动**（≤5s 的 0→1）计数 + 2 分钟滑动窗口风暴阈值；
  ★ 纯观测 —— **不自动重登、不重连、不切断活着的桥**

---

## 二、为什么三个壳一起发

桌面控制台、Linux 裸包、Windows 裸包都把 `src/**`、`linux/*`、`runtime-core`、`android/container-*`、
`input/agent-app` 打进自己包里（P14 §五 内嵌依赖矩阵）。这一轮改的正是这些目录，
所以三个壳必须同批重打 —— 否则装了旧壳的机器上跑的还是旧代码。

版本号：`1.3.7` → **`1.3.8`**。

## 三、安装与升级

| 平台 | 下载 | 说明 |
|---|---|---|
| Windows | `Whale-OneBot-1.3.8-win-x64-setup.exe` | NSIS 安装器，可勾选「运行」「创建桌面快捷方式」；升级保留数据 |
| Windows | `Whale-OneBot-1.3.8-win-x64-green.zip` | 免安装绿色版，解压即用 |
| Linux x64 | `Whale-OneBot-1.3.8-linux-x64.AppImage` | `chmod +x` 后直接运行（需要 `libfuse2`） |

- **从 `1.3.7` 升级**：直接覆盖安装，配置与实例数据保留。
- AppImage 由 CI（`build-desktop-appimage.yml`）在 ubuntu-22.04 上产出 —— 本机是 Windows，打不出 AppImage。
- 控制台内嵌核心已到 `1.2.41`；电脑渠道 `core-channel-desktop-v1` → `sequence 9`；
  pin 指向 `shell-desktop-v1.3.8`。

---

## 四、目前还没有验证过的（只列主要项）

- **B 站**：这一版没有在真机上跑完 B 站全链路（读侧此前用过，写侧仍需重新扫码后逐项确证）。
- **抖音**：读侧浏览器通道没有在桌面端实跑过（需要真实 Chrome + 登录态）。
- **Linux AppImage**：CI 只负责产出文件，**没有在任何真实 Linux 桌面上启动过 GUI**。
- **微信/其他平台后端**：本版未涉及，未单独验证。

其余细节按内部台账记录，不在此逐项展开。

---

*本版按 P11 发正式 Release。*
