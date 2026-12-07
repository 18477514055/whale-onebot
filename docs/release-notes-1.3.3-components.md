# Whale OneBot 部件发布说明（核心 `1.3.3` / 协议端 `1.1.3`）

## 内置核心 `bot-core-1.3.3.zip`

- `/api/status` 接口的 `onebot.self` 同时返回 `userId` 与 `user_id`，彻底消除新旧客户端读取字段名不一致导致的「已连未验身」误报。

## 协议端 `protocol-v1.1.3` & 桌面协议端 `desktop-protocol-v1.1.3`

- `protocol-standalone.mjs` 改为优先从已安装官方 QQ 的 `package.json` 动态读取 `appid[process.platform]`（支持最新官方 Linux QQ `3.2.36-55173` `537404088` 与 Windows QQ `9.9.38` `537404051`），避免官方发版后旧硬编码 `AppID` 引发扫码被拒。
- 平台后端 `backend-v1.3.2` 本次无源码改动，按 P14 维持不变。
