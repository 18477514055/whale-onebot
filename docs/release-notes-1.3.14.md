# Whale OneBot Android v1.3.14

> 发布单元：P14 单元 B（Android 手机端）· tag `v1.3.14`（`versionName 1.3.14` / `versionCode 13014`）
> 同批：内置核心 `bot-core-1.3.14.zip`（`core-v1.3.14`）、平台后端 `platform-*-1.3.14.zip`（`backend-v1.3.14`）、手机视图 `core-index-android-v1.3.14`
> 只发手机端相关单元：电脑控制台、Linux / Windows 壳、协议端 SEA、桌面协议端、Docker 本轮不发，等后续改动一起发。

## 一、这一版改了什么（自 v1.3.4 跨到 v1.3.14，共 10 个版本号）

### 1. 一键部署向导全链路修复与首启独立本体恢复（v1.3.5 / 13005）
- 向导补齐「环境 / 核心 / QQ」逐项校验、阻止假完成、留在建草稿、部署目标隔离、后台读写、白名单 v2 生效与 test-send 回执。
- 修复首启独立本体与离线恢复、索引哈希匹配；`build.ps1` 新增 `-PreviewRuntime` 供本地 debug/beta 联调。

### 2. 点击「启动 QQ」秒退（v1.3.6 / 13006）
- 根因：`container-bot.mjs` 在安卓 proot 内位于 `/opt/whale/`，顶层静态导入 `../src/` 被解析到不存在的 `/opt/src/`，触发 `ERR_MODULE_NOT_FOUND`（约 270 ms 秒退）。
- 改为 `resolveProjectModuleUrl` 按 `PROJECT`（`/qq-onebot`）优先动态解析，并兼容开发树回退；补回归单测。

### 3. legacy rootfs 旧 `loader.node` 导致秒退（v1.3.7 / 13007）
- 根因：`ContainerService` 只在受管镜像分支释放 `loader.node`，legacy rootfs 残留旧版，去掉 `LD_PRELOAD` 里的 libgnutls 后无法再全局载入 `libgnutls.so.30`，报 `libbugly.so: undefined symbol: gnutls_free`。
- 现在 legacy 与内置环境都无条件同步最新 `native/loader.node`（不触碰 legacy 原有的 `libonebot-node-host.so` 与图形库）。

### 4. QQ 登录在线却不回话：两个根因一起修（v1.3.8 / 13008）
- 单实例清扫（含 60 秒周期清扫）豁免 `--whale-standalone-agent` 独立机器人本体 —— 此前点击启动 QQ 的瞬间会把 41907 上的独立核心按 `SIGKILL(137)` 误杀。
- `app.js` 的 `POST /api/core/onebot/reconnect` 不只是落盘，还同步刷新活跃 `OneBotClient` 实例的 `wsUrl / httpUrl / accessToken / httpToken`（此前热重连仍沿用旧随机令牌 → 403）。
- 热重连通知支持 4 次重试并写明确日志；启动 QQ 时顺手兜底未运行的独立核心。

### 5. 宿主符号补齐、官方 QQ 新包直链与交接修复（v1.3.11 / 13011，合流 13009–13010）
- `node-host.cc` 按 `/opt/QQ/qq` 实测 ABI 补齐 `NodeContextifyContextMetrics1` 导出，消除 `wrapper.node` 的 `dlsym failed NodeContextifyContextMetrics1`。
- `QqDebFetch` 把官方 `/qqfile/QQNTV2/` 规范化为小写 `/qqfile/qqntv2/`，根治 403 回退旧版问题，并补 3.2.36 兜底；legacy 与内置环境都无条件同步最新 `libonebot-node-host.so`。
- 合流交接 / Socket 世代 / 离线好友探测修复：配置交接只接纳与磁盘完全一致且无其他业务修改的 OneBot 五字段（保留真实冲突）；区分「已受理」与「已验身」；处理旧 socket 迟到帧、在途 RPC、QQ 停机与快照状态；离线好友同步延到双验之后并保护已有好友库。

### 6. 第一模式补强（v1.3.12 / 13012）
- 协议宿主补齐 `PerfTrace` 5 参导出并纳入原生构建脚本，清零 `bot.log` 的全部 `loadSymbolFromShell` 报错。
- 高成本原生只读查询加温和限流（45 次/分、并发 4），并把原生拒绝码 `1006507` 透传给上层。
- 看门狗新增「10 分钟内 MSF `0→1` 微闪断 ≥6 次」聚类检测；出现微闪断聚类或 `1006507` 时自动转入黄灯降速观察。
- 登录后 catchup 错峰拉长到 2.5–4 秒、单轮封顶 12 个会话；出口 IP 监控优先纯 IPv4 探测，避免双栈环境误报。

### 7. 18 秒 MSF IPv6 黑洞闪断与 `/proc` 指纹加固（v1.3.13 / 13013）
- `device-identity.c` 增补 `fopen / fopen64 / connect / getaddrinfo` 拦截，补 `/proc/self/task/<tid>` 与 `<tid>` 路径处理，`/proc/*/maps` 去 rootfs 前缀。
- 设置 `WHALE_MSF_IPV4_ONLY=1`，IPv6 黑洞不再把 MSF 连接锁死；容器侧相应调整启动参数。

### 8. `wrapper.node` 武装触发与 `/etc/gai.conf` 真生效（v1.3.14 / 13014）
- 补齐 `wrapper.node` 的武装触发流程；容器内 `/etc/gai.conf` 去掉注释，使 IPv4 优先真正生效。

### 9. 同批内嵌核心 / 平台后端（随包更新，自动随 App 生效）
- 2026-12-13 的机器人本体与平台解耦、监测中心人话升级、第一模式深度风控加固一并进入 `bot-core-1.3.14` 与 `platform-*-1.3.14`：新增配置迁移 `config-migration.js`、`openai-compat` 网关路由、监测遥测 `monitor-telemetry.mjs`、一致性校验 `consistency.mjs`、出站代理 `proxy-fetch.mjs` 等；详见 `release-notes-1.3.14-components.md`。

## 本版说明

- Android Release 签名包（`versionCode=13014`，已剥离 `android:debuggable`），内置核心同步至 `bot-core-1.3.14.zip`。
- 手机签名渠道 `core-channel-v1` 滚动至 `sequence 29`（指向 `core-index-android-v1.3.14`），新包内置 pin 已同批更新。
- 本轮只发手机端相关的四个 Release：`v1.3.14`、`core-v1.3.14`、`backend-v1.3.14`、`core-index-android-v1.3.14`；电脑端各单元保持上一条已发布版本（`shell-desktop-v1.4.4` / `shell-linux-v1.4.4` / `shell-windows-v1.4.4` / `protocol-v1.1.4` / `desktop-protocol-v1.1.4`），后续追加改动再发。

## 主要未验项

- 本版 Release 包为本地签名构建 + `aapt` / `apksigner` / APK 内嵌 pin 自检，尚未在真机做 release 签名包的覆盖安装验证（测试机维持 debug 签名，按 P12 不装 release 包）。
- 24 小时以上多群自然浸泡与长期在线稳定性未测。
- B 站写操作与抖音读侧完整真机流程未逐项确证。
- v1.3.12–v1.3.14 新加固（IPv6 黑洞、`wrapper.node` 武装、`gai.conf`）在真实风控环境下的效果需要更长时间观察。
