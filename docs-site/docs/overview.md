# 产品总览与架构

Whale OneBot 的目标是搭建一套**在任何机器上都可以运行的聊天机器人程序**，配套自研 **OneBot 11** 协议端 `whale-onebot`。

## 三件独立产物

| 产物 | 版本号 | 作用 |
|---|---|---|
| **协议端（`whale-onebot-protocol`）** | `v1.0.0` | 与 NapCat / SnowLuma 同类的独立 OneBot 11 协议端，单可执行文件下载即跑，对外开放标准 HTTP + 正/反向 WebSocket |
| **机器人核心（`whale-core`）** | `v1.2.31` | 人格、记忆库、知识库、群游戏与多平台编排（262 条 Headless API），可独立升级 |
| **多端壳（Shells）** | Android `v1.2.31` / PC & Linux `v1.3.0` | Android APK、Linux 自包含包与 Docker、Windows 自包含包、Electron 双角色桌面控制台 |

## 架构分层

- **协议层（`src/protocol/`、`src/actions.mjs`）**：130 个 OneBot 11 标准 action，第三方框架（NoneBot2 / Koishi）只面向此契约。
- **QQ 原生桥（`src/bridge/native-bridge.mjs` + `src/native/`）**：通过 QQ 官方原生模块的公开 N-API 接口在独立 Node v24 进程运行，不注入 QQ 进程、不 Hook 内存。
- **多端宿主层（`linux/daemon/`、`desktop/`、`android/`）**：管理单机多 bot 实例（目录排他锁 + 动态端口）、AES-256-GCM 凭据保险箱、双向加密 P2P 控制与健康档案。
- **按端分叉的保活策略**：Android 手机端遵循移动端省电与保守观测防封号红线；Linux / Windows 端采用 `systemd --user` 与宿主管家进程监管。
