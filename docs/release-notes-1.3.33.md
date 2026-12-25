# Whale OneBot Android v1.3.33

> 发布单元：P14 单元 B（Android 手机端）· tag `v1.3.33`（`versionName 1.3.33` / `versionCode 13033`）
> 同批：内置核心 `bot-core-1.3.32.zip`（`core-v1.3.32`）、平台后端（QQ `platform-qq-1.3.33.zip` @ `backend-v1.3.33`；B站 / 抖音 `platform-*-1.3.32.zip` @ `backend-v1.3.32`）、手机视图 `core-index-android-v1.3.33`
> 只发手机端相关单元：桌面控制台、Linux / Windows 壳、协议端 SEA、桌面协议端、Docker 本轮不发，等后续改动一起发。

## 一、这一版改了什么（自 v1.3.14 跨到 v1.3.33，共 19 个版本号）

### 1. 整合端止血与手机壳底盘（v1.3.15 ～ v1.3.16）
- 表情：`fetchFavEmojiList` / `add_custom_face` 增加 6 小时云端熔断与本地库优先兜底，保留原收藏与发表情能力；`result=7` 不再无冷却重打。
- 合并转发：私聊 / @ 自动展开，普通群按需 `read_forward`；原生 `result=5` / `1006507` 禁止双击补发并加 10 分钟负缓存。
- 多群已读：改为全局串行 FIFO「逐群依次点过去」，同群合并只标最新，切群加 2.2–5.5s 抖动，避免并发 `mark_msg_as_read` 被 `CANCELLED`；`1504` 单会话 60s 退避。
- 夜间模式：双端显式开关 + 手动 `HH:mm` 区间；区间内响应概率减半、单分钟最多 3 条、全局最多 10 条（内置安全线不暴露 UI）。
- 监测中心加入行为取证（`BehaviorForensicsTracker`、`ACTION_OBSERVED`、`PRE_OFFLINE_FORENSICS`）：按 action 频次 / 原生拒绝码 / FD 采样，掉线时落盘「掉线前 5 分钟动作回放」。
- 消除核心读风暴：取消登录时一次性 12 群 catchup，改为生命周期开头按需单群补拉（10 分钟单群冷却、遇 1 错 15 分钟熔断）；`resolveAtName` / 成员名缓存落盘并本地优先、旁听零联网；群名用 `get_group_list` 批量落盘替代逐群 `get_group_info`；`binding-monitor` 取消 5s 轮询改事件驱动 + 300s 兜底。
- PRoot seccomp：去掉 `PROOT_NO_SECCOMP=1` 后 50,000 次 128B `readSync` 从 3,535 ms 降至 44 ms（约 80 倍）；老内核遇 `rc=159` / fatal 自动降级。
- 手机壳底盘加固：`LogSecretRedactor` 逐行脱敏、`ShellRuntimeGuards`（flock 内核单实例锁、动态 SHA-256 `/etc/resolv.conf`、4MB 日志轮转）、`PARTIAL_WAKE_LOCK` 每 9 分钟续租、清理残留时保护 `agentProc`。

### 2. 长期在线：登录段、快登与监测中心（v1.3.17 ～ v1.3.32）
- 每个 `LOGIN_OK` 建立独立登录段；「本地票据规则判停 `local.ticket_rule`」与「QQ 原生明确下线 `native.lifecycle`」分开记录与展示，不再互相冒充。
- 快登六时点 T0–T5 取证、MSF 回调白名单与扫码错误分类（仅明确 `type=1/code=3` 记过期）、原生 `140022015` 拒绝与改用单次扫码的判定、本地保护不注销凭据（D305）；修复历史关联冻结、计时器残留、迟到回执误撤验身等竞态。
- 监测中心：事故分型、登录段复算、分钟双轨、完整刻钟有效群入站、被动资源预警、全平台异常登录直达、匿名脱敏证据包。
- 新增「首错窗口」被动取证：首个有效票据错误（`-10003` / `-10004`）前 10 分钟至后 5 分钟，提前结束时截短；记录动作、结果（含已读返回 2）、收发、MSF 状态、阶段与资源；最多保留 8 个段，独立存于实例健康目录 `health/first-error`。
- 登录段健康计数隔离（旧段异步回调不再写入新段）；本地控制端代次改从 `state.loginGeneration` 读取，不再依赖可能被原生清理的环境变量。

### 3. 抖动放大防护与非 Hook 常用动作
- 抖动放大防护（9 个原始反例）：HTTP 502 混文案、WebSocket EPIPE、`1504` 三种写入合并、转发超时三入口 6 次→1 次、好友冷却恢复、迟到 WS 回执不误撤验身等。
- 非 Hook 常用动作按实效校正：群公告、群搜索、OCR、图片 / 视频分路按需拉取、合并记录只读解包、收拍 / 戳一戳等；不产生实效或对端不可见的动作撤下默认发送、保留入站提示与说明，不伪造成功。
- 媒体与资源：修复取图超时被误当过期、媒体失败分型、原生返回码透传；`resolveAtName` 与群名缓存减少无谓原生调用。

### 4. 群聊行为与多平台工作台
- 群聊行为：保留 40% 参与率、群聊指代 / 引用 / 回复关系判断、表情包约 1/3 与颜文字约 1/5 两档软偏好，兼顾共同话题与直接提问。
- 多平台整合：设置、平台账号与数据目录重整；独立聊天室会话页；全局模型库与全局扩展库（插件 / MCP / 技能统一管理、机器人按需选用）；设备配置与机器人级配置分离。
- B 站：五类写权限分槽分权、旧总闸迁移保护、独立绑定与重授权票据接管、扫码失败分类、限流隔离。
- Android 设置项扩充（`BotConfigSchema`）与最近一次逆向撤销。

### 5. 全端工程对齐（v1.3.32，源码层，随本版一起首次对外）
- 非手机 8 个可发布单元与共享底座全部对齐手机端 1.3.32 口径（Shell 1.4.5 / Protocol 1.1.5 / Core 1.3.32 为当时号段；本版继续递增手机壳到 1.33、壳与协议到 1.4.6 / 1.1.6，仅在源码中，本轮未发这些电脑端包）。
- 统一配置导出（`BotConfigSchema.java` → `runtime-core/config-schema.json`）、监测归档 v3、P2P 远端扩展库 / 快登 / B 站分权 / 健康归档、本机授权聊天室与远端操作边界。

### 6. v1.3.33（本版）
- Android 壳 `1.3.33 (13033)`：手动登录意图、实例取证、跨端归档、扩展库与 B 站授权对齐；内置核心与打包索引同步。
- 同批核心为 `bot-core-1.3.32.zip`（329 文件）；平台后端分平台版本：QQ `1.3.33`、B站 / 抖音 `1.3.32`（各后端只在自己有改动时升版本）。
- 代码配套：桌面端 `--attach-wsl` 独立只连接入口、Linux 宿主 `--p2p-loopback`（均属电脑端源码，本轮不发布电脑端包）。

## 本版说明

- Android Release 签名包（`versionCode=13033` / `versionName=1.3.33`，已剥离 `android:debuggable`，`CN=Whale OneBot, O=Whale OneBot, C=CN`，v3 签名），内置核心为 `bot-core-1.3.32.zip`（`5b94e45d…`）。
- 内置离线索引与 `core-release-pin.json` 同步指到 `core-index-android-v1.3.33`（`minSequence = 30`）；手机签名渠道 `core-channel-v1` 滚到 `sequence 30`。
- 本轮只发手机端相关 Release：`v1.3.33`、`core-v1.3.32`、`backend-v1.3.33`（QQ）、`backend-v1.3.32`（B站 / 抖音）、`core-index-android-v1.3.33`；电脑端各单元保持上一次已发布版本（`shell-desktop-v1.4.4` / `shell-linux-v1.4.4` / `shell-windows-v1.4.4` / `protocol-v1.1.4` / `desktop-protocol-v1.1.4`），后续再发。

## 主要未验项

- 本版 Release 包经本地签名构建 + `aapt` / `apksigner` / APK 内嵌 pin 与索引自检，尚未在真机做 release 签名包覆盖安装（测试机保持 debug 签名，按 P12 不装 release 正式包）。
- 24 小时以上同号自然在线（168 小时目标）尚未达成并验收；高密度多群浸泡结果仍以实机取证为准。
- B 站写操作、抖音读侧完整真机流程未逐项确证；B 站扫码重授权与五类分权仅做离线 / 有限实测。
