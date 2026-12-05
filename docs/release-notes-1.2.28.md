# Whale OneBot v1.2.28（全更新链路深度修复、「一键更新全部」与秒退诊断保护）

> 日期：2026-12-01 · App `versionName=1.2.28` / `versionCode=12029` · 源码与测试机 Debug 包已就绪（GitHub Release `v1.2.28` 待单独确认发布）

## 本版核心修复与增强

### 1. 彻底打通内置核心打包与安装链路（`[layer: tooling][layer: shell-android]`）
- **修复 `scripts/pack-core.mjs` 与 `ModuleArchive.java` 不兼容缺陷**：此前 `v1.2.16` / `v1.2.27` 的核心压缩包将 ZIP central directory `external_attr` 写为 `0`（触发 `Non-regular ZIP member`）、且 `manifest.json` 使用 `id="whale-builtin-core"` 与 `files: [...]` 数组格式、并混入 `src/platform-modules/**`，导致 `ModuleArchive.checkCentral / filemap / scope / unpack` 必败。现已完全对齐 `ModuleArchive.java` 与 `scripts/bot-modules.py`（Unix 常规文件属性 `(0100644 << 16)`、对象字典 `files` 映射、`id="core"`、`abi=1`、`kind="core"`、包含 `LICENSE` / `THIRD_PARTY_NOTICES.md`、严格排除 `src/platform-modules/`），并在单测中用 JVM 真实跑通 `ModuleArchive.unpack` + `verify`。
- **修复 `CoreManagerScreen.safe()` 吞掉全部真实异常的问题**：不再把网络/校验/格式异常一律掩盖为“请检查网络或安装源、存储空间、版本兼容性或文件权限后重试。”；改为精确识别并展示可读中文原因与脱敏摘要（如 ZIP 清单不兼容、未授权跳转域名、SHA-256 校验失败、通道签名过期、磁盘空间不足、全部镜像源失败细节等），并允许状态卡文本选中复制。
- **修复镜像 302 重定向白名单与过时节点（`MirrorFetch` / `ReleaseCache` / `SignedChannel` / `ComponentFetcher`）**：
  - 将 `hk.gh-proxy.org`、`cdn.gh-proxy.org`、`edgeone.gh-proxy.org` 纳入 `MirrorFetch.isMirrorHost` 跳转白名单（此前 `hk/cdn/edgeone.gh-proxy.com` 302 跳转 `.org` 时被 `ReleaseCache.redirect` 拦截报 `Untrusted release redirect`）；
  - 移除持续 `HTTP 429` 的失效镜像节点，补充 `edgeone.gh-proxy.com`，并调整 raw 列表优先直转国内镜像，避免 `jsDelivr @main` 长缓存拖住版本更新发现；
  - `ReleaseCache` / `SignedChannel` / `ComponentFetcher` 统一补充 `User-Agent: WhaleOneBot-Android` 与损坏 `channel.json` 缓存自愈清理；
  - `ModuleArchive.known()` 补全 `douyin` 插件识别；
  - `VersionScreen.loadIndexBytes()` 改经 `CoreInstaller.indexBytes()`（走 `SignedChannel` 签名滚动指针 + `ReleaseCache`），不再死绑 APK 旧 `pin.url`；同步刷新 `runtime-index/app-releases.json`（30 条，含 `v1.2.27`）。

### 2. 新增「一键更新全部可更新项」（`[layer: shell-android]`）
- 在「版本与国内镜像」顶部总览卡新增 **「一键更新全部可更新项」** 主按钮：
  - 强刷 `SignedChannel` 与发布列表，一次扫描 **App 客户端、全部受管内置核心实例、平台插件与独立内置部件（最新已发布且未就绪条目）**；
  - 汇总显示预计总下载流量，二次确认后按序执行：**先预约升级受管内置核心/补齐与升级平台插件 → 下载缺失独立部件 → 最后自动拉起新版 APK 下载与系统安装器**（单项失败不阻塞后续项，清晰列出成败明细）。

### 3. 补齐 `bot 5s exit rc=1` 早崩误判与日志导出短板（`[layer: shell-android]`）
- **早崩保护与防陈旧 `manual_logout` 误判（`ContainerService.java`、`android/container-bot.mjs`）**：
  - `container-bot.mjs` 启动早期即清零陈旧 `offlineReason / needsManualLogin`；
  - 若子进程在未更新 `bot.json` 前秒退（`bot.json.lastModified < spawnAt` 且 `rc != 0`），自动回写 `bot-start-failed`（含 `bot.log` 末行报错），不再误读上一代遗留的 `manual_logout`；
  - 连续 3 次在 10 秒内非 0 秒退立即停机并推送高优通知，阻止无效重启打转。
- **受管核心日志留存与一键导出（`InstalledRuntimeHost.java`、`MainActivity.java`、`BoundStartScreen.java`）**：
  - 受管核心子进程输出由 `/dev/null` 改为按实例留存有界 `runtime.log`（超过 1 MB 自动轮转）；
  - `BoundStartScreen` 实时诊断日志栏新增 **「导出」** 按钮，一键将脱敏诊断报告（状态快照 + `bot.log` 末尾 400 行 + `blackbox.log` 末尾 200 行 + `container.log` 末尾 100 行）写入系统 `Download/whale-diag-*.txt`。

## 已验证内容
- Node 单元测试（`test/update-chain-v1228.test.mjs`、`incident-pilot-v1227.test.mjs`、`health-archive-v1226.test.mjs`、`keepalive-v1224.test.mjs`、`container-watchdog.test.mjs`）：11/11 通过。
- Java 纯逻辑测试（`scripts/run-java-logic-tests.mjs`，19 个测试类含更新后的 `MirrorAndDouyinTest`、`ComponentIndexTest`）：全部通过；另以 `VerifyPackCoreDriver` 在 JVM 上实测 `scripts/pack-core.mjs` 产物通过 `ModuleArchive.row / checkCentral / unpack / verify`。
- `scripts/verify-health-base.mjs`：24/24 通过（含 175 个 Java 文件编译）。
- Debug APK（`1.2.28 / 12029`，MD5 校验一致）已构建并 `pm install -r` 安装至测试机 `device-a` 且成功拉起。

## 本版未验证部分（P11 据实列出）
1. GitHub Release `v1.2.28` 尚未公开发布（`core-release-pin.json` 仍指向 `v1.2.27`）；已发布 `v1.2.27` 核心 ZIP 系旧版打包器产物，待发布包含新打包 `bot-core-1.2.28.zip` 的 Release 后方可在真机端到端完成“一键更新全部 → 新版核心成功解包”全流程闭环。
2. 未在测试机执行带账号在线的真机“一键更新全部”与 5 秒 `rc=1` 故障注入实测；仅完成安装包安装与启动验证。
3. 未重编与安装 Release 签名 APK。
