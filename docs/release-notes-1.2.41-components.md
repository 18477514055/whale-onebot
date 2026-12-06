# Whale OneBot 部件发布说明：核心 `v1.2.41` · 平台后端 `v1.2.41` · 协议端 `v1.0.8` · 桌面协议端 `v1.0.8`

> 这四个单元各自独立发版（P14 R3：不换 App、不换壳也能单独拿到）。
> tag：`core-v1.2.41` / `backend-v1.2.41` / `protocol-v1.0.8` / `desktop-protocol-v1.0.8`

---

## 核心 `bot-core` `v1.2.41`

**唯一改动：把 IPv6 黑洞导致的回复延迟修掉。**

`src/server.js`（Linux 服务入口）启动时：

```js
try { dns.setDefaultResultOrder('ipv4first'); } catch {}
try { net.setDefaultAutoSelectFamilyAttemptTimeout?.(500); } catch {}
```

背景：国内移动 / 家庭宽带是双栈网络，部分海外 CDN（如 Cloudflare）的 **IPv6 节点偶发黑洞**
—— 连得上但不回包，于是每条外部请求先等 **30 秒 × 3 次重连**才回落 IPv4。
真机体感是「私聊要等十分钟才回一句」。纯 IPv6 域名仍正常回退，不受影响。

- 包内 `server.js` 与仓库逐字节一致（sha256 `92ee972c…`，7,266 B）
- 整包：`bot-core-1.2.41.zip`，315 条目 / 1,983,327 B / sha256 `6497b0d9…`
- 索引 `current` 更新为 `1.2.41`

## 平台后端 `v1.2.41`（QQ / B站 / 抖音 各一个）

| 平台 | 文件 | 大小 | 主要变化 |
|---|---|---|---|
| QQ | `platform-qq-1.2.41.zip` | 187,943 B | `native-bridge.mjs` 唤醒超时不再算成功 + `syncOnly` |
| B站 | `platform-bilibili-1.2.41.zip` | 51,365 B | 随协议层同批重打 |
| 抖音 | `platform-douyin-1.2.41.zip` | 56,497 B | 随协议层同批重打 |

QQ 后端的实质修复：`wakeSession()` 里原生调用超过 2500ms 原来被计入「已调用」，
上层因此读到 `awake: true`（假成功）。现在分 `invoked` / `timedOut` / `failed` 三栏，
`awake` 只认真正返回；另新增 `syncOnly`，只要消息同步的调用方不会落回 MSF 恢复流程。

## 协议端 SEA `v1.0.8`（三个平台）

- `whale-onebot-protocol-1.0.8-win-x64.exe`（94.5 MB）
- `whale-onebot-protocol-1.0.8-linux-x64`（135.9 MB）
- `whale-onebot-protocol-1.0.8-linux-arm64`（137.1 MB）

含 `src/**` 整棵树 + `protocol/**`。本版带去与 QQ 后端相同的唤醒超时语义修正
（`src/bridge/native-bridge.mjs`）与平台在线态细分（`src/protocol/core.mjs`）。

## 桌面协议端 `v1.0.8`

`whale-desktop-protocol-1.0.8.zip`（364,881 B，85 条目）——
电脑端不换控制台也能单独更新协议层。含 `src/**` 整棵（含 `src/platforms`）。

---

## 兼容性

- 核心 / 后端 / 协议端都要求 `abi = 1`，与 `<= v1.2.42` 的壳兼容。
- 索引 `current = 1.2.41`；手机渠道 `sequence 21`、电脑渠道 `sequence 9`，两个 pin 已同步重指。

## 目前还没有验证过的（只列主要项）

- **B 站 / 抖音**：这两个后端本版只做同批重打，没有在真机上跑完整读写链路。
- 协议端 SEA 的 Windows 版本版没有在干净机上单独启动过（它随三端壳一起被间接用到）。

其余细节按内部台账记录，不在此逐项展开。
