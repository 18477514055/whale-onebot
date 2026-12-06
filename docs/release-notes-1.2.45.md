# Whale OneBot `v1.2.45`（Android）发布说明

> 发布单元：P14 第 1 单元（Android 壳）
> tag：`v1.2.45`（versionCode **12046**）· 索引：`core-index-android-v1.2.44`（核心 `1.2.43` 未变）
> 资产：`whale-onebot-1.2.45.apk`、`bot-core-1.2.43.zip`、源码 tar、`LICENSE`、`THIRD_PARTY_NOTICES.md`。

---

## 一、这一版改了什么

**主题：彻底根治新装内置环境「运行端（41907）起不来、拉取模型列表失败」与「保存后第二轮拉取模型失败」全链问题。**

### 1. 手机原生「拉取模型列表 / 测试渠道」彻底解耦 41907 运行端（`ProviderEditScreen.java`）
- 本机模式下仍优先走运行端 41907（兼顾容器代理与远控 P2P），**一旦运行端未启动、QQ 未登录或 41907 已随容器退出，自动无缝切回 Android 原生直连 `GET /models`**（完整兼容 OpenCode 专用路径/Header 与 `/v1/models` 兜底），彻底杜绝 `Failed to connect to /127.0.0.1:41907`。
- 新增 `resolveEffectiveApiKey`：保存渠道后第二轮再次点击「拉取模型列表 / 测试渠道」且未重新输入明文 Key 时，自动在内存中复用当前配置里已保存的 `providerKeys[providerId]`（不回显、不落日志），彻底消除「第一轮手填能拉取、保存后第二轮因非主机器人或未热重载导致空 Key 401」的问题。

### 2. 修复内置环境（`.whale-public-environment`）不拉运行端与缺 `node_modules` 两大启动缺陷
- **`ContainerService.java`**：修复内置受管环境下错误省略 `--with-agent` 的三元表达式，改为默认一律拉起运行端（仅显式排障开关 `WHALE_WITH_AGENT=0` 时关闭）。
- **`ContainerService.java` / `BundledEnvironment.java` / `android/container-bot.mjs`**：在宿主机首装解压、每次启动与容器内 `startAgent()` 三处统一使用**相对路径软链 `../../opt/whale/node_modules`** 补齐 `/input/agent-app/node_modules`（并兜底 `package.json`），保留用户已有真实目录不覆盖、自动修复悬空坏链，确保宿主机 Android Java 层与 proot 容器双侧均可解析。
- **`android/container-bot.mjs`**：运行端异常退出（`AGENT_EXIT code!=0`）时自动将 `agent-stderr.log` 尾部摘要与依赖自检结果写入 `bot.log` 与健康事件，便于一眼定位启动报错。

### 3. 内置核心与索引
- 内置核心 `core.zip` = `bot-core-1.2.43.zip`（sha256 `2bb58722…`）
- 内置 `release-index.json` = `core-index-android-v1.2.44` 手机视图（sha256 `a1f8466b…`，`minSequence = 23`）

## 二、安装
- release 签名 `CN=Whale OneBot, O=Whale OneBot, C=CN`，`debuggable` 已剥离。
- `versionCode 12045 → 12046`，可直接覆盖升级，**数据完整保留**。

## 三、目前还没有验证过的（只列主要项）
- **B 站**：写操作（发动态 / 评论 / 私信）需重新扫码后在真机逐项确证。
- **抖音**：读侧浏览器通道需真实登录态，本版未在手机上完整跑通。
- 全新清空数据后的内置环境首装一键拉模型路径已由 `test/issue002-agent-bootstrap.test.mjs` 回归覆盖，待新机实装长测反馈。

---

*本版按 P11 发正式 Release。*
