# Whale OneBot 桌面控制台 `v1.3.7` 发布说明

> 发布单元：P14 第 10 单元（桌面控制台）· 电脑端唯一入口
> tag：`shell-desktop-v1.3.7` · 对应源码 commit：私有 `bedf16d` / 公开 `e18038a`
> 同批资产：`Whale-OneBot-1.3.7-win-x64-setup.exe`（安装版）、`Whale-OneBot-1.3.7-win-x64-green.zip`（绿色版）、
> `Whale-OneBot-1.3.7-linux-x64.AppImage`（Linux）、电脑视图 `release-index.json`、
> 源码 `whale-onebot-shell-desktop-v1.3.7-src.tar.gz`、`LICENSE`、`THIRD_PARTY_NOTICES.md`、本说明。
> 桌面协议端 `whale-desktop-protocol-1.0.7.zip` **不重复挂在本文** —— 它有自己的 Release（`desktop-protocol-v1.0.7`，
> P14 R3「部件独立可达」），电脑视图索引里的 `components.desktopProtocol` 已直接指向那一条。

---

## 一、为什么会有这一版（必读）

`v1.3.6` 本身没坏，但它**内嵌的代码过期了**。

桌面控制台不是「只含 `desktop/` 目录」的独立程序 —— 打包时它把别人的代码**打进自己包里**（`desktop/package.json`
的 `extraResources`）。`1.3.6` 出包之后，下列目录都被改过，而 `1.3.6` 里装的还是改动前那一份：

| 内嵌目录 | 1.3.6 之后改了什么 |
|---|---|
| `android/container-bot.mjs`、`android/container-native/` | 容器层 QR 会话清理、登录态污染重启、17 项防风控设置同步 |
| `android/health/` | 保活配置、单次二维码请求（跨代交接） |
| `input/agent-app/src/plugins/{secrets,capabilities}.js` | ★ **凭据修复**：`readKey` / `E_SECRET_KEY_LOST` 与能力判定 |
| `input/agent-app/src/{identity,memory,onebot}` | 账号解析、本地情节与印象、账号守卫 |
| `linux/daemon/*`、`linux/p2p/*` | 机器人注册表、宿主守护、控制器池与 host-server |
| `linux/web-ui/src/components/DeviceDetailPage.jsx` | 设备详情页 |
| `runtime-core/config-schema.json` | 配置 Schema（21 组） |
| `src/platforms/douyin/browser/**` | 抖音读侧浏览器通道（CDP / 会话 / 页面抓取 / 读侧 provider） |

⇒ **`1.3.6` 的安装包里，上述能力全部是旧的**（包括上一轮修好的「凭据丢失」守卫）。
这一版的唯一目的就是**把这些改过的代码重新嵌进壳里**，不是加新功能。

---

## 二、本版实际变化

1. **重新内嵌**上述 8 组目录的最新代码（`1.3.7` 内嵌 `linux/{daemon,p2p,cli,web-ui/dist}`、`runtime-core`、
   `src/**`、`android/{container-*,health/**,assets/core-release-pin.json}`、`windows/native/x64`、`input/agent-app`）。
2. **重指桌面更新 pin**：`desktop/release-pin.json`
   - `url` → `…/releases/download/shell-desktop-v1.3.7/release-index.json`
   - `sha256` → `9739ea0133a2330760bb9b1e79ec88ccc138e42280dc19332a9cc49c7db84630`（电脑视图 26,045 B）
   - `minSequence` → **8（未变）** —— 电脑渠道本轮没有前进
3. **电脑视图索引补齐漏登条目**：`components.desktopProtocol` 增 `1.0.7`；
   `components.backends.{qq,bilibili,douyin}` 增 `1.2.40`。
   （上一轮这些包已发布，但索引里漏登 ⇒ 从桌面端更新中心看不到它们。）
4. 桌面控制台版本号 `1.3.6` → **`1.3.7`**（`desktop/package.json`）。

### 没有变化的

- **核心仍是 `1.2.40`**，渠道 `core-channel-desktop-v1` 仍是 **sequence 8** —— 本版不动核心，只动壳。
- Linux / Windows 裸包（`shell-linux-v1.3.7`）本轮不重发：它们的版本号仍为 `1.3.7`，与上一轮一致（P14 §三.2：
  部件没变就不跳版本号）。**但请注意**：它们与桌面控制台内嵌的是同一批代码，若你之前装的是 `1.3.7` 之前的裸包，
  建议一并更新到 `shell-linux-v1.3.7` / `shell-linux-v1.3.6` 之后的那一版。

---

## 三、安装与升级

| 平台 | 下载 | 说明 |
|---|---|---|
| Windows | `Whale-OneBot-1.3.7-win-x64-setup.exe` | NSIS 安装器，可勾选「运行」「创建桌面快捷方式」；升级保留数据 |
| Windows | `Whale-OneBot-1.3.7-win-x64-green.zip` | 免安装绿色版，解压即用 |
| Linux x64 | `Whale-OneBot-1.3.7-linux-x64.AppImage` | `chmod +x` 后直接运行（需要 `libfuse2`） |

- **从 `1.3.6` 升级**：直接覆盖安装即可，配置与实例数据保留。
- **AppImage 是本机跑不出来、由 CI（`build-desktop-appimage.yml`）在 ubuntu-22.04 上产出的**
  —— 因为 P14 R1 要求电脑端必须 Win + Linux 双包，只出 Windows 视为未完成。
- 所有资产都有 `.sha256` 与 Sigstore `.cosign.bundle`；验证方法见 `docs/verify-release-signature.md`。

---

## 四、验证了什么

- `v1.3.7` Windows 安装包与绿色版**构建成功**（electron-builder 25.1.8 / Electron 35.7.5 / x64，exit 0）。
- **包内 pin 已核对**：解包 `win-unpacked/resources/app-runtime/desktop/release-pin.json`，读出的
  `url` / `sha256` / `minSequence` 与仓库中的 `desktop/release-pin.json` **逐字段一致**（`shell-desktop-v1.3.7` /
  `9739ea01…` / `8`）。
- AppImage 由 CI 从公开 commit `e18038a`（含新 pin）产出，工作流自带的
  「`inputs.version` 必须等于 `desktop/package.json`」校验与「`extraResources` 输入存在」断言均通过。
- 电脑视图索引 `build-release-views.mjs` 自校验通过：共享部件齐 · 无跨端泄漏 · `releases[]` 两端逐字节一致。
- 公开树脱敏：1044 文件导出，独立扫描 973 文件，**0 处需要脱敏**、0 二进制、0 内部过程文档。

## 五、本版没验什么（P11 要求逐项写明）

1. **`1.3.7` 的 Windows 安装包与绿色版没有在本机实跑过界面** —— 只验了构建成功与包内 pin 正确。
2. **Linux AppImage 从未在任何真实 Linux 桌面上启动过 GUI**（本机是 Windows，CI 只负责产出文件）。
   从 `1.3.5` 起每一版都有这一条，至今未消除。
3. **内嵌的抖音读侧浏览器通道（`src/platforms/douyin/browser/**`）没有在桌面端里跑过** ——
   它需要真实 Chrome + 登录态，本版只保证代码被打进包里。
4. **桌面端从 `1.3.6` 覆盖升级到 `1.3.7` 的实际升级动作没跑** —— 配置/实例数据保留属推断，不是实测。
5. **`components.backends` 新增的 `1.2.40` 条目没有从桌面端更新中心真实拉取验过**（只验了索引结构合法）。
6. Android 端相关代码虽然被打进桌面壳，但**桌面壳不跑 Android 那套容器/界面**，这部分属于「同仓同批」而非本版功能。
7. 未做 24h 以上长时间运行观察。

> 本版按 P11 一律发**正式 Release**（不是 prerelease）。上面没验的部分照实列在这里，不靠标签免责。
