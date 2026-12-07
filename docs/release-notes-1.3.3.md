# Whale OneBot Android v1.3.3

## 核心修复

1. **动态读取官方 QQ `AppID`（修复新版 QQ 扫码授权被拒）**
   - `container-bot.mjs` 改为优先从已安装官方 QQ 的 `package.json` 自动读取对应平台 `appid`（如 Linux QQ `3.2.36-55173` → `537404088`、`3.2.35-54395` → `537391511`），彻底消除硬编码旧 `AppID` 导致新版官方 QQ 扫码弹窗「请前往 QQ 官网下载最新版 QQ 后重试」的问题，并同步在启动日志输出 `appid` 便于核查。
2. **修复「已连未验身」看板误报**
   - 核心 `/api/status` 同步返回 `self.userId` 与 `self.user_id`；Android `DashboardScreen` 与 `ControlScreen` 双读兼容两字段，修复机器人已正常在线回复但看板仍误报「已连未验身」的显示 Bug。
3. **核心同步日志与核心维护版本切换落地**
   - `BundledEnvironment.syncBundledAgentAppIfNewer` 返回明确同步摘要并写入 `ContainerService` 诊断日志（`sync agent-app: ...`）；
   - 新增 `CoreInstaller.applyAllPendingOnNormalStart`，容器启动时统一落地所有托管核心实例已安排的 `pending` 切换，修复「核心维护页安排切换到新版本后多次重启不生效」。

## 本版说明

- Android Release 签名包（`versionCode=13003`，已剥离 `android:debuggable`），内置核心已同步至 `bot-core-1.3.3.zip`
- 手机签名渠道 `core-channel-v1` 滚动至 `sequence 27`（指向 `core-index-android-v1.3.3`）

## 主要未验项

- Android 托管核心「安排切换 → 重启落地」多实例升级路径待社区真机进一步复验
- B 站写操作与抖音读侧完整真机流程
- 24 小时以上多群自然浸泡稳定性
