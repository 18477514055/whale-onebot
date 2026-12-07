# Whale OneBot Android v1.3.4

## 核心修复（风控根治与指纹自洽专项）

1. **真实物理 OUI 网卡指纹与存量 LAA 虚拟 MAC 一次性洗白**
   - `ContainerService.ensureDeviceIdentity` 改为从真实物理网卡厂商 OUI 池生成全局单播 MAC（消除 `0x02` LAA 虚拟网卡位），并在首次升级启动时自动检测存量虚拟 MAC 一次性洗白固化（老设备洗白后需重新扫码一次，此后永久稳定不再跳变）。
2. **Android PRoot `/proc` 反检测加固（重编双架构 `libwhale-device.so`）**
   - `device-identity.c` 补齐 `/proc/self/status`（恒定 `TracerPid: 0` 且 `Uid/Gid` 与 `getuid()` 对齐）、PRoot 专属标志门控 `/proc/self/cgroup`（隐藏 `/top-app` 与 `/uid_10xxx`，且不影响 Docker 内存限制）、`/proc/version`（与伪装内核一致的 Debian 版本串），并在 `maps/smaps` 追加过滤 `proot` 与 `/data/data/`、`/data/user/` 等路径特征；同步重编 arm64/x64 `.so` 并通过 `GLIBC < 2.37` 兼容门禁。
3. **作息周期、冷启动护栏与登录后 `catchup` 防洪**
   - 修复 `mood-engine.js` `advance()` 漏传 `dataDir` 导致的作息状态分裂，将默认 `uptime` 周期由 `16h+7h=23h` 修正为 `17h+7h=24h ± 25m` 无漂移日内抖动；
   - `OneBotCore` 红灯防御改为最高优先级（连同 `mark_msg_as_read` 等轻状态同步一并熔断）；冷启动支持 `48h`/`168h`（7 天新号）分档、首 24h 冻结高危群管写动作、高危日上限随 `rateScale` 缩放，并在设备或账号切换时重置 `device-birth.json`；
   - 登录后 `catchup` 冷静期延长至 60 秒，冷启动期间仅入库留痕不触发回复风暴，并对齐 `catchupHistoryCount` 默认上限（40 条）。
4. **QR `type=1 code=5` 精准归因与 `verify-required` 状态清理**
   - 明确区分 QR `(type=1, code=5)` 为服务端风控或设备/登录态拒签，不再误甩锅客户端版本；清理废弃的 `verify-required` 死胡同，统一引导扫码登录建立设备信任。

## 本版说明

- Android Release 签名包（`versionCode=13004`，已剥离 `android:debuggable`），内置核心同步至 `bot-core-1.3.4.zip`
- 手机签名渠道 `core-channel-v1` 滚动至 `sequence 28`（指向 `core-index-android-v1.3.4`）

## 主要未验项

- 老设备存量 LAA MAC 一次性洗白后重新扫码的真机全周期长稳观察
- 24 小时以上多群自然浸泡与 PRoot `/proc` 隐匿长期风控效果验证
- B 站写操作与抖音读侧完整真机流程
