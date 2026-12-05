# Whale OneBot v1.2.40 / 桌面端与 PC 壳 v1.3.6 / 独立协议端 v1.0.6 发布说明

发布日期：2026-12-05

> 说明：本版聚焦真机运行稳定性与面板同步，**内置核心（`core-v1.2.39`）、平台后端（`backend-v1.2.39`）与手机内置环境包（`v1.1.8`）无源码改动，按 P14 原则保持原版本不重复发版**。

## 本轮核心修复与升级

### 1. 根治手机 QQ 进程启动 99ms 秒退（`GLIBC_2.38` 符号不兼容）
- **根因**：`src/native/device-identity.c` 此前调用了 `sscanf()`，在较新工具链下被编译链接到 `__isoc23_sscanf@GLIBC_2.38`，而手机 proot 内的 Debian 容器 glibc 版本为 `2.36`，导致注入 `libwhale-device.so` 后进程在 99ms 内直接崩溃。
- **修复**：以纯 `strchr`/`strtoul` 重写伪装 MAC 解析逻辑，完全消除 `GLIBC_2.38` 符号依赖，并重新编译 Linux x64 / Linux arm64 / Android arm64 三端 `libwhale-device.so`；在 `scripts/build-linux-native.mjs` 新增编译期 GLIBC 版本上限门禁（≤ 2.34），杜绝同类问题回归。

### 2. 根治全新手机首次登录崩溃（`ERR_MODULE_NOT_FOUND: ws`）
- **根因**：新装用户解压协议端到 `/qq-onebot` 后，缺少指向 `/opt/whale/node_modules` 的依赖解析路径，导致加载 WebSocket 传输层时报错退出。
- **修复**：在 `ContainerService.java` 与 `android/container-bot.mjs` 启动阶段自动补齐 `/qq-onebot/node_modules -> ../opt/whale/node_modules` 软链与 `package.json`，并在手机真机 proot 环境完成实测验证。

### 3. 根治刷新二维码扫码确认后始终无法登录
- **根因**：NTQQ 原生 C++ 会话单例（`nt_1`）在同一 Node 进程内不支持二次初始化。此前触发票据风暴（`-10003`）或被踢下线后在原进程直接出码，导致僵尸会话持续报 `-10003`、扫码确认被吞且 `initializeSession()` 直接短路。
- **修复**：在 `android/container-bot.mjs` 新增 `cleanExitToManualLogin(...)` 干净重启路径：凡已初始化会话遇到票据风暴下线、被踢下线或在污染进程中点击「获取 / 刷新二维码」，均先安全落盘 `login.db` 并写入一次性标记后干净退出，由宿主在约 2 秒内拉起全新干净进程再出码；新会话认证成功时同步清零旧会话遗留的防风控红灯状态。

### 4. 24h 静默下线与票据风暴防风控止损改进
- 遇到 `-10003` / `-10004` 票据失效风暴时，停止触发 `LIMITED_GENTLE_WAKE` 与 `LIMITED_QUICK_REBUILD` 无效自伤循环，避免加重风控；
- `MSF=2` 叠加 `1504` 发送失败时自动切入黄灯降速防护；
- 为 `AGENT_REATTACH_ON_QQ_LOGIN` 增加 3 秒就绪缓冲，降低登录瞬间抢连抖动。

### 5. 手机与桌面端面板设置全量同步 + 防风控实时遥测上屏
- **双端面板新增暴露 17 项防风控 P1/P2 配置**（同步更新 `BotConfigSchema.java` 与 `runtime-core/config-schema.json`，总计 21 组 / 396 项；**不覆写老用户已有 `config.json`**）：
  - **发送保护（+4 项）**：全账号跨群每分钟/每小时发送上限（`send.globalMaxPerMinute` / `send.globalMaxPerHour`）、跨会话 10 分钟防群发去重窗口与最大触达数（`send.dedupWindowMs` / `send.dedupMaxTargets`）；
  - **QQ 防风控行为闭环（P1/P2，+13 项）**：总开关、拟人延迟标已读 6 项、夜间作息自动切换在线/离开 3 项、新设备 48h 冷启动预热时长与高危群管写动作节流 2 项；
  - 同步 `humanize.enabled` 面板默认值为 `true`。
- **桌面端跨平台设置补齐 `group-20`（「管理员分流与工作分区」）**：与手机端 1:1 对齐报错私聊静默分流、固定回复总开关与工作分区开关。
- **双端 QQ 状态卡实时展示防风控遥测**：同步呈现防风控三档灯（绿灯正常 / 黄灯降速 / 红灯止损 + 原因）、新设备 48h 冷启动预热进度与伪装设备主机名。

## 本版已验证范围
- 手机真机（Android arm64 proot）：`libwhale-device.so` 零 `GLIBC_2.38` 报错、`/proc/self/{maps,environ,mounts}` 伪装过滤正常、`ws` 模块正常加载、`v1.2.40 (12041)` APK 覆装后原有 `bots.json` 与配置完好。
- 桌面端（Windows x64）：`Whale OneBot v1.3.6` NSIS 安装版静默覆装验证；Web UI Vite 生产构建、Node 自动化回归测试（`test/round-13q-upgrades.test.mjs` 6/6）与 Java 逻辑单测（19/19 套）全部通过。

## 本版未验证范围（P11 诚实披露）
- Linux `AppImage` 由 GitHub Actions CI 构建产出并挂载到 `shell-desktop-v1.3.6`，尚未在真实 Linux 桌面图形环境中手工点击启动验证 GUI。
- 本版修复扫码重登后的 24 小时以上真实账号长跑挂机稳定性尚待发布后持续观测。
- 独立协议端 `linux-x64` / `linux-arm64` SEA 二进制在本轮仅完成交叉打包、哈希校验与 Sigstore 签名，未在独立 ARM64 物理机复跑实号登录。
