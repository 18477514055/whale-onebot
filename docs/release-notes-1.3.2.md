# Whale OneBot `v1.3.2`（Android）发布说明

> 发布单元：P14 第 1 单元（Android 壳）
> tag：`v1.3.2`（versionCode **13002**）· 索引：`core-index-android-v1.3.2`
> 资产：`whale-onebot-1.3.2.apk`、`bot-core-1.3.2.zip`、源码 tar、`LICENSE`、`THIRD_PARTY_NOTICES.md`。

---

## 一、这一版改了什么

**主题：提示词编辑器「光标处纯英文工具名快速填充」、根治「版本更新卡 1.2.27」与旧版升级后继续跑旧核心的致命缺陷、全端状态口径统一、鉴权与账号守卫透明化、诊断包日志补全。**

### 1. 提示词「光标处快速填入工具名」（双端重做）
- 在人设编辑页（`PersonaEditScreen`，含整文 Markdown、10 段结构化分段与管理员附加规则）、专家配置页（`BotConfigScreen` `persona.roleText`/`customRules`）、一键部署向导（`DeployWizardScreen`）与新建机器人页（`NewBotScreen`）统一嵌入快捷工具芯片栏。
- **纯光标处插入**：点击任意工具芯片或搜索结果，直接将纯英文工具名（如 `web_search`）精准填入当前聚焦输入框的光标所在处，不抢焦点、不重建页面、不再向文末塞大段模板。
- **全量覆盖**：离线兜底表扩充至全部 **87 项内置工具**，在线自动拉取 `/api/tools/catalog` 合并已连接 MCP 单个工具与已启用插件单个工具。
- 详细设置中独立的「🧰 工具列表与自由开关」页面保持独立，继续负责按单工具粒度开关内置 / MCP / 插件工具。

### 2. 彻底修复「版本更新只展示到 1.2.27」
- 根因：静态发布清单 `runtime-index/app-releases.json` 停留在 `v1.2.27` 且未过滤 P14 多单元 tag，客户端命中静态清单后不再走 API 兜底。
- 修复 `scripts/gen-app-releases.mjs` 分页全量筛选 Android `v*` APK 发布并按语义化版本降序排序；在 `scripts/audit-release-units.mjs` 加入发版闸门防再次漏更。
- `MirrorFetch.java` 请求 `app-releases.json` 附加 `?_ts=` 绕过国内镜像边缘缓存；`VersionScreen.java` 改为 `per_page=100`、按语义化版本降序排序，并新增「🔄 强制刷新全部版本与签名渠道」按钮。

### 3. 根治 Android v1.2.45 → v1.3.x 升级与运行端全链路隐患
- **APK 升级自动增量同步内置核心源码**：`BundledEnvironment.syncBundledAgentAppIfNewer` + `ContainerService.boot()` 在 `apkStamp` 更新时原子更新 `rootfs/input/agent-app/` 源码（严格遵守 P13 不碰 `data/`、`config.json`、`node_modules/`），彻底消灭旧版用户升级后仍运行旧 1.2.43 核心的问题。
- **统一「运行端」状态口径**：修复 `ContainerService.bindingStatus` 与 `BindingControl.status` 对新建主机器人 `bot-<uuid>` 恒返回 `stopped` 导致「启动与上线 / 核心维护显示 `运行端：已停止`，而配置页与看板显示在线」的同页冲突；修复 `probeLiveRuntime` 进程已死假阳与多机器人详情页状态串台。
- **半残连接识别与 401/1401 诊断**：`DashboardScreen` 与 `ControlScreen` 检查 `onebot.self.user_id`，在 WS 已连但鉴权失败或身份未验身时明确提示「已连未验身（鉴权/账号异常）」而非盲报绿灯。
- **配置脑裂与启动修复**：修复 `RemoteHostDispatcher.resolveConfigFile` 写死 `"whale-1"` 导致 P2P 远程改配置写错文件；修复 `MainActivity.loadLiveWithLegacyRescue` 覆写冲掉活配置 `onebot.accessToken`；修复 `ContainerService.boot()` 吞掉停机态「打开 QQ」请求、`binding-host.mjs` 残留已删 `src/platform-modules/` 强校验、`DeployWizardScreen` 渠道字段名（`displayName`/`api`/`baseURL`）及 `AndroidModelLibrary` 漏扫 `instance-data/` 与不触发热重载；清理 `fakeMac` 兜底残留指纹。
- **诊断包补全**：`HealthBundle` 与启动页诊断日志补齐 `agent-stderr.log`、`agent-stdout.log`、`blackbox.log`、`/api/status`、原始 `/api/incidents`、脱敏 `config.json` 摘要与核心同步印记，修复大 `config.json` 截断解析异常并扩展密钥脱敏正则。

### 4. 内置核心与索引
- 内置核心 `core.zip` = `bot-core-1.3.2.zip`（含 `local-account-guard` 动态会话锁号 + 401/1401 独立 `ONEBOT_AUTH_FAILED` 语义 + 通道恢复事故自动收敛 + 注释隐私脱敏）
- 内置 `release-index.json` = `core-index-android-v1.3.2` 手机视图
- pin：`url → core-index-android-v1.3.2`、`minSequence → 26`

## 二、安装
- release 签名 `CN=Whale OneBot, O=Whale OneBot, C=CN`，`debuggable` 已剥离。
- `versionCode 13001 → 13002`，可直接覆盖升级，**用户配置、记忆库与聊天记录完整保留**。

## 三、目前还没有验证过的（只列主要项）
- **B 站写操作 / 抖音读侧**：需真实账号登录态在真机逐项实测。
- **多机器人并行独立运行实例**：单主机器人全链路已覆盖，多受管实例并发仍持续观察。

---

*本版按 P11 发正式 Release。*
