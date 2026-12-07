# Whale OneBot 独立部件发布说明（core v1.3.4 / backend v1.3.4 / protocol v1.1.4）

## 变更摘要

- **内置核心 `bot-core-1.3.4.zip`**：修复 `mood-engine.js` `advance()` `dataDir` 分裂并将默认 `uptime` 作息修正为 `17h+7h=24h ± 25m` 无漂移抖动；登录后 `catchup` 冷静期延长至 60s 且冷启动期只记不回，默认拉取条数对齐 40 条。
- **平台后端 `backend-v1.3.4`**：`native-bridge.mjs` `getClientVer` 优先回退 `this.clientVer`；`web-cgi.mjs` 适配 Windows ARM64 UA 并更新默认客户端/Electron 版本。
- **协议端 `protocol-v1.1.4` / `desktop-protocol-v1.1.4`**：`OneBotCore` 红灯拦截轻状态同步动作、冷启动首 24h 冻结高危写动作且高危日限随 `rateScale` 缩放；独立协议端补齐冷启动、真实物理 OUI 一次性洗白、真实宿主自洽与 QR `code=5` 完整日志输出。

## 主要未验项

- 独立协议端 SEA 跨发行版长稳运行（Ubuntu / Debian / Windows x64）
- 24 小时以上多群自然浸泡稳定性
