# Whale OneBot v1.2.41 / 内置核心 v1.2.40 — QQ 终态停手、单次二维码跨代交接、插件凭据钥匙守卫

> 本批覆盖：`v1.2.41`（Android 壳，`versionCode 12042`）+ `core-v1.2.40`（内置核心）。
> **协议端 / 桌面控制台 / Linux 壳 / Windows 壳 / Docker 本批未改，版本号不变**（P14：某单元改了才升它）。

---

## 一、QQ 登录终态：不再自动重拉

**过去的问题**：票据被服务端作废后，旧逻辑仍会做温和唤醒、快登重建、看门狗重拉。结果是「反复登录 → 加重风控 → 再被踢」的循环，而界面还在显示在线。

**本版**：
- 票据失效或收到明确踢线时，**关闭旧会话并落 `token-expired` / `kicked-offline` 终态**，清快登与旧 MSF，用专用 `rc=42` 退出且**不写重拉配额**。
- `ContainerService` 记 `QQ_PROCESS_STOPPED_AWAITING_USER` 后返回，**不再当异常重启**。
- **移除全部自动登录路径**：启动快登、异常退出重拉、冻结快登重建、看门狗快登、容器就绪/闹钟自动拉起。登录只由用户点「免扫码登录」或「获取二维码」触发。
- `QqAuthState` + 启动页/监测中心：已知终态保留、**快照过期单列**、无证据时显示「当前状态未知」，不再把过期快照当在线。

> 边界说明：三档保活（关闭 / 有限 / 全面）**都不自动登录 QQ**。它们只决定「已退出的独立组件（Agent、事件写入器）要不要恢复」。

---

## 二、手动二维码：一次点击只出一张码

**过去的问题**：旧进程在二维码超时后会 12 秒定时补发，一次点击可能在几分钟内刷出多张。

**本版**：
- 二维码请求改走持久 UUID `manual-qr.json`。旧进程只记 `.handoff` 并退 `rc=43`；宿主核实**没有未提交请求**才起 `--manual-qr` 新代。
- 新代**先独占 `.submitted` 再出码**，状态不明不补发；**删除 12 秒定时补发**；主动关闭作废挂起请求。

**真机实测对照**：新代码下一次点击 `requesting-qr` **1 次**、`QR_RETRY` **0 次**；旧代码同一分钟出现 **2 次**。

---

## 三、插件凭据钥匙守卫（修复一个会永久毁数据的缺陷）

**缺陷**：`plugin-secrets/.key` 不存在时，`ensureKey()` 挂在**读路径**上 ⇒ 一次只读的 probe 就会新建钥匙，令老密文**永久作废**。错误信息却说「请重新配置该插件的凭据」，把**钥匙丢了**说成**凭据坏了**。而 B 站插件每个工具（含匿名搜索分支）都调 `cookies()` ⇒ **12 个工具全部被卡死**。

**本版**：
- 拆出只读 `readKey()`，**读路径绝不创建密钥**；`ensureKey()` 只给写路径用。
- 错误码 `E_SECRET_DECRYPT` → **`E_SECRET_KEY_LOST`**，并区分「钥匙文件丢失」与「钥匙与密文对不上」。
- `cap.secrets.get` 读失败**退化为「未配置」并带回 `degraded` 原因**，不再打瘫整个插件；`cap.secrets.set` **仍然抛错**（写覆盖密文是真丢数据）。

> ⚠️ 已丢失的旧钥匙无法恢复。若你之前遇到过「凭据莫名失效」，需要重新配置一次该插件的凭据。

---

## 四、三档保活边界收敛 + 按设备保存

- `componentRecoveryPlan()` 成为**唯一边界真源**：关闭只观测；有限只恢复**确切已退出**的独立组件；全面再对有**第二份证据**的挂起做有界恢复。
- `FULL_MODE_LOCKED=false`，「全面」档开放可选，文案按档位说明边界。
- 保活配置**按被管设备保存**；PC 旧值 `standard/enhanced/extreme` **保守迁为 `limited`**，`full` 须主动选。

---

## 五、其余

- 修复模型通道「测试这个渠道」连错端口：改为精确解析 `server.port`，并回退到 supervisor `binding-status.json` 里 30 秒内仍在服务的 `consolePort`。
- 扫码失败不再一律记成 `qr_expired`：仅 `type=1/code=3` 才是过期，其余按腾讯原文落 `QR_SESSION_FAILED`（含 type/code/clientVer/原文截断 200 字）。
- 新增 `scripts/{audit-extensions,build-drop-timeline,build-bilibili-extension-repair,verify-bilibili-extension-repair}.mjs`。

---

## 资产清单

| 资产 | 说明 |
|---|---|
| `whale-onebot-1.2.41.apk` | Android 壳（Release 签名 `CN=Whale OneBot`，`debuggable` 已剥离） |
| `bot-core-1.2.40.zip` | 内置核心（含三平台桥接） |
| `bot-core-1.2.40.manifest.json` | 核心清单 |
| `whale-onebot-v1.2.41-src.tar.gz` | 脱敏源码（AGPL-3.0 第 6 条合规） |
| `LICENSE` / `THIRD_PARTY_NOTICES.md` | 许可证与第三方声明 |
| `*.sha256` | 逐资产校验和 |

**APK 内置核心**：`core.zip` 的 sha256 = `a16776eff818158e057d1734e271f6237ad245ee2ae5395f9df21cab9311db67`，与 `bot-core-1.2.40.zip` 逐字节一致。

---

## ★ 本版没验什么（P11 逐项写明）

1. **未在真机扫码验证本版 APK**。上一版（`1.2.40`）的真机验证结论不能沿用到本版。
2. **`rc=42/43` 的 proot 透传**只在容器内用同形命令验证过（42→42、43→43、137→137、0→0），**未在真实登录流程中触发验证**。
3. **三档「全面」的挂起恢复未在真机验证**。proot 下 `kill -STOP` 无效，真机无法人为制造「进程活着但控制台无响应」。
4. **扫码失败分类**用 8 条结构化测试钉死，但**真机每次扫码都一次成功**，失败回调从未被真实触发。
5. **长时浸泡未做**：扫码上线后 24h+ 稳定性未测。
6. **腾讯风控根因未修**：Linux QQ NT 的设备指纹 `guid = MD5(/etc/machine-id + 网卡 MAC)`，而容器内 MAC 未固定。本版不含此项修复。
7. **内置环境包仍是 `1.1.8`**（2026-11-25 构建），本版未重打。

---

## 已知既有测试失败（与本版无关）

`node scripts/check.mjs` → 1299 tests / 1285 pass / 4 fail：

- `image-store` 三处 `UNSAFE_PATH: Image assets must be physical files with one link` —— `src/media/image-store.mjs` 未改，单独跑 23/23 全绿，属夹具与 `nlink` 守卫口径问题。
- `linux-m3-interop` 断言 `groupCount === 20`，实际 `runtime-core/config-schema.json` 为 **21** 组 —— `runtime-core/` 未改，前序会话新增分组所致。
- `DeployTargetManager` / `Full-stack Web SPA` 属并行端口竞争，单独跑全绿。

Java 逻辑测试全绿；本批新增 29 条测试全绿。
