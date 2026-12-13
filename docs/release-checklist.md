# Whale OneBot 发布清点清单（Release Checklist）

> **本文件是发版的唯一权威清单。** 每次发版前逐项勾选，缺项不发（P8）。
> **建立** 2026-12-02 ｜ **修订** 2026-12-05（版本表对齐 **10 单元**；平台插件已内化进核心；缺口表按实测重写）
> **2026-12-13 修订**：按新原则 **P16** 加入「发布节奏」一节 —— **源码随时同步，Release 只按用户指令发**。
> **依据**：`PRINCIPLES.md` P7–P16（P14 已于 2026-12-05 由 11 单元修订为 **10 单元**，批准号 `P-mx96xaa7-599e`）

---

## ★ 发布节奏（2026-12-13 新增 · 最重要的一节）

**源码同步 ≠ 发布。** 两件事彻底分开：

| | 触发条件 | 动作 |
|---|---|---|
| **源码同步** | 每轮有改动就做 | 推私有仓 + 导出推公开仓（脱敏扫描 0 命中为准）。**不需要发 Release。** |
| **发 Release** | **只有用户说「发」才做** | 走完整清单：十单元遍历 → 打包 → 签名 → 渠道/pin/索引 → Release → 双侧实装 |

**版本号怎么走**：
- 版本号**照常逐版递增**，基准是**手机 debug 包**与**电脑端（桌面控制台）**的实际版本号；不因为「这版不发」就停号或跳号。
- **Release 是快照**：发的时候取当时手机 debug 与电脑端所处的版本，**允许中间跨过若干个未发布版本**。
- **部件各自独立**（核心 / 后端 / 协议端 / 桌面协议端），可以各自攒几次再一起发。
- **永远只增**：不许为对齐 Release 回退版本号。

**发版时必须做的额外两件事**：
1. **notes 覆盖跨版本区间** —— 若这版跨了 `1.3.4 → 1.3.7`，把这区间所有改动合并写清，不能只写最后一版。
2. **审计清零或逐条说明** —— `node scripts/audit-release-units.mjs` 输出的「待发单元」应归零；某项刻意不发要在 notes 里写明原因。

> 审计脚本自 2026-12-13 起**不再以非零退出码阻断源码推送**，它现在是「积压清单 + 发版核对表」；
> 只有「版本一致性 / 工程卫生」问题才返回非零（那是真缺陷）。

---

## 〇、产品模型：用户从哪进来

这是理解整份清单的前提 —— **不同端有不同的「唯一入口」**：

```
手机用户      →  下载 APK              →  App 内一键部署（自带环境+核心）
电脑用户      →  下载桌面控制台         →  控制台内「一键部署」把机器人装到：
(Windows/Linux)   (Windows 或 Linux)        ① 本机 Windows
                                            ② 本机 Linux
                                            ③ 本机 WSL 2
                                            ④ 云服务器（SSH / 单行命令）
                                            ⑤ 局域网电脑（SSH / 配对码）
无图形界面服务器 → 直接下裸包（tar.gz / zip）→ CLI 部署（不走控制台）
```

**推论（本清单据此重排）**：
1. **桌面控制台必须同时出 Windows 与 Linux 两个包** —— 它是电脑端唯一入口，不是"附带工具"。
2. **Linux / Windows 裸包改变定位** —— 不再是电脑用户的首选下载，而是「控制台下发的部署载荷」＋「无头服务器直装包」。
3. 协议端独立于以上三者 —— 给「只想要 OneBot 11」的人和第三方框架用。

---

## 一、版本号体系（每单元各自 SemVer，互不牵连）

> **2026-12-05 更新**：P14 已由 11 单元修订为 **10 单元**（平台插件 ×3 内化进内置核心），本表随之收缩。
> **2026-12-07 统一全栈优化发版**：APK `v1.3.1`（13001）/ 核心与后端 `1.3.1` / 协议端与桌面协议端 `1.1.1` /
> 壳与 Docker `v1.4.1` / 双渠道 `seq 25`（`core-index-android-v1.3.1`）与 `seq 13`（`shell-desktop-v1.4.1`）。
> 判断「要不要发新版本」不要看这张表凭记忆，**跑 `node scripts/audit-release-units.mjs`**。
> ★ 该脚本现已修掉**三个盲区**并新增版本一致性/脏文件守卫：① 壳的内嵌目录并入判据（§五）；② **工作区未提交改动也算需发**；
> ③ **Android 壳同样是「壳」**——`build.ps1` 会把 `container-*.mjs` ×6、`health/**`、`src/bridge/` ×5
> 与 `src/` 整棵协议树打进 APK assets，所以改 `src/**` 就必须重打 APK。

| 产物 | 当前版本 | tag 形式 | 版本号写在哪 |
|---|---|---|---|
| **桌面控制台** | `1.4.4` | `shell-desktop-v1.4.4` | `desktop/package.json` |
| **Android 壳** | `1.3.4`（13004） | `v1.3.4` | `android/app/AndroidManifest.xml` |
| **内置核心（含三平台桥接）** | `1.3.1` | **`core-v1.3.1`**（独立 tag，R3） | 打包时 `--ver`（已内化 `src/platform-bridges/{qq,bilibili,douyin}`） |
| ~~平台插件 ×3~~（已内化进核心，**不再是独立单元**） | 索引冻结 `1.1.8` / `1.2.7` | 冻结只读兼容 `<= v1.2.36` 旧 APK | 随 `bot-core-*.zip` 分发 |
| **平台后端 ×3** | 全部 `1.3.1` | **`backend-v1.3.1`** | `src/platforms/<p>/`、`src/bridge/`；打包用 `scripts/pack-platform-backend.mjs --platform <p>` |
| **桌面协议端** | `1.1.4` | **`desktop-protocol-v1.1.4`**（独立 tag，R3） | 打包用 `scripts/pack-desktop-protocol.mjs` |
| **协议端 SEA ×3** | `1.1.1` | `protocol-v1.1.1` | `protocol/package.json`；打包用 `scripts/build-protocol-sea.mjs --target all --version <v>` |
| **Linux 裸包** | `1.4.4` | `shell-linux-v1.4.4` | 根 `package.json`；打包用 `--version`（**不是 `--ver`**） |
| **Windows 裸包** | `1.4.4` | `shell-windows-v1.4.4` | 根 `package.json`；打包用 `--version` |
| **手机环境包** | `1.1.8` | 随 `v1.1.8` | 环境构建输入 |
| **Docker 镜像** | `1.4.4` | `ghcr.io/18477514055/whale-onebot:1.4.4`（派生于 Linux 壳） | 同上；须**带 `version` 输入**手动触发 `docker-ghcr.yml` |
| **下载中心（入口 Release）** | —（无资产） | **`downloads`**（永久 tag，占据 Latest） | `docs/download-center.md`，随发版更新正文 |

**规则**：某个产物改了才升它的版本号；**不要求各单元同版本号**；`versionCode` 只对 Android 有意义，必须单调递增（P7）。

### ★ 索引视图自己也要占一个 tag

索引是**可变元数据**（P14 §三.6 允许滚动），但**已发布 tag 里的索引文件不能覆盖**（P7）。
所以滚索引的正确做法是**新开一个 tag**：

- 手机视图：`v<ver>/release-index.json`（或滚动独立 tag `core-index-android-v<ver>`，最新 `core-index-android-v1.3.0`）
- 电脑视图：随 `shell-desktop-v<ver>`（最新 `shell-desktop-v1.4.0`）

> **2026-12-04 踩过的坑**：为了让手机端看到新核心，曾用 `--clobber` 覆盖 `v1.2.34/release-index.json`，
> 导致已装 APK 的 pin 与渠道记录的 sha 同时失效。已用原字节恢复。**以后一律新开 tag。**

---

## 二、索引与渠道（按端隔离）

**为什么分开**：手机端更新检查不该看到 APK 之外的电脑产物，电脑端也不该被手机环境包之类干扰。但**内置核心、平台插件、后端是两端通用的**，两边都要列。

### 三份索引

| 索引 | 用途 | 发布吗 |
|---|---|---|
| `release-index.full.json` | 权威全量（CI / 内部核对） | ❌ 不发布 |
| **手机视图** → 发布为 `release-index.json` | 只含手机需要的部件 | ✅ 放手机端 Release tag |
| **电脑视图** → 发布为 `release-index.json` | 只含电脑需要的部件 | ✅ 放电脑端 Release tag |

> ⚠️ **两个视图都必须叫 `release-index.json`** —— `SignedChannel.java` 与 `release-channel.mjs` 都强制 `url.endsWith('/release-index.json')`，靠**不同 tag** 区分。

### 两条独立签名渠道

| 渠道 | 路径 | 指向 | 约束 |
|---|---|---|---|
| **手机** | `core-channel-v1/channel.json` | 手机视图 | **路径不可改**（Android 硬编码），否则已装机用户全部更新失败 |
| **电脑** | `core-channel-desktop-v1/channel.json` | 电脑视图 | 新增；`sequence` 从 1 起，`minSequence = 1` |

两条各自 RSA-3072 签名、各自 `sequence` 单调、各自 180 天有效期。

### 两个 pin

| pin | 路径 | 用者 |
|---|---|---|
| Android | `android/app/assets/core-release-pin.json` | 现有，不动 |
| 电脑 | `desktop/release-pin.json` | **新增**（Linux daemon / Electron 控制台） |

### 部件可见性矩阵

| 部件 | 手机视图 | 电脑视图 | 说明 |
|---|---|---|---|
| `components.core[]`（内置核心） | ✅ | ✅ | **两端通用** |
| `components.plugins{}`（平台插件） | ✅ 冻结 | ✅ 冻结 | **已内化进核心**；索引里只保留历史条目，兼容 `<= v1.2.36` 旧 APK，不再随新版更新 |
| `components.backends{}`（B站/抖音后端） | ✅ | ✅ | **两端通用** |
| `components.environment[]`（手机内置环境） | ✅ | ❌ | 手机专属（电脑内嵌 Node） |
| `components.desktopProtocol` | ❌ | ✅ | 电脑专属 |
| `releases[]`（v2 兼容层，给 1.1.x） | ✅ 保留 | ✅ 保留 | **两条不变量照旧：与上一版深相等；components 除新增外不得变** |

### 视图生成（已实现）

```bash
# 1) 准备权威全量索引（把本次所有部件都写进 components{}）
#    例：dist/release-index.full.json

# 2) 切视图 + 顺带生成电脑端 pin
node scripts/build-release-views.mjs ^
  --full dist/release-index.full.json ^
  --out  dist/views ^
  --pin-out desktop/release-pin.json ^
  --tag  shell-desktop-v1.3.0

# 只校验不写盘：
node scripts/build-release-views.mjs --full <全量> --out <dir> --check
```

产出：
- `dist/views/android/release-index.json` → 打进手机端 Release
- `dist/views/desktop/release-index.json` → 打进电脑端 Release
- `desktop/release-pin.json`（`url` 指向电脑端 tag，`sha256` = 电脑视图哈希）

脚本内置断言：**共享部件两边都在 · 无跨端泄漏 · releases[] 两端逐字节一致**。任一不满足直接退出码 1。

### 客户端侧的第二道防线（已实现）

即便读到全量索引或旧索引，客户端也不会显示别端的部件：

| 位置 | 行为 |
|---|---|
| `ComponentIndex.of(text)` | 默认按 `PLATFORM_ANDROID` 解析，**隐藏 `desktopProtocol`**；`of(text, PLATFORM_DESKTOP)` 则隐藏 `environment` |
| `VersionScreen.isAndroidReleaseTag()` | 从 GitHub Releases API 的返回里**剔除** `protocol-* / shell-* / desktop-* / core-channel*`，手机端只看得到自己的 `v<semver>` |
| `LinuxCoreUpdater.checkUpdates()` | 读 `desktop/release-pin.json` → 抓 `core-channel-desktop-v1` → 验签 → 抓电脑视图；每一步失败返回结构化错误不抛 |

> 一键更新全部、各部件单独更新、App 自身更新都走上面这几条路径，因此**一处修完全部受益**。

### ★ 发版时必须重指 Android pin

`android/app/assets/core-release-pin.json` 指向的是**手机视图**的 url + sha256（服务端分端已生效）。
当前：手机 `core-index-android-v1.2.42/release-index.json`，`minSequence = 21`（渠道 `sequence 21`）；电脑端 `desktop/release-pin.json`
指向 `shell-desktop-v1.3.8/release-index.json`，`minSequence = 9`（渠道 `sequence 9`）。
发手机端新版时，要把它改成**新一版手机视图**的 url + sha256，并同步升 `minSequence`。

---

## 三、发布单元总表（10 个单元）

> **2026-12-05 修订**：原「单元 B」里的 `bot-<platform>-<ver>.zip`（平台插件 ×3）已内化进内置核心，
> 随 `bot-core-*.zip` 分发，不再是独立资产。下表已同步。
> **资产状态列的「✅ / ❗缺」是 2026-12-02 首次清点时的记录，仅作历史参考** ——
> 当前是否齐备一律以最近一次发版（`v1.2.42` / `v1.3.8` / `v1.0.8` / core `1.2.41` / backend `1.2.41` 世代）
> 的 Release 资产列表与 `.cosign.bundle` 为准。
>
> **★ 2026-12-06 实测已知缺口（记在案，未修）**：
> ① ~~`shell-linux-v1.3.7` 缺 LICENSE/NOTICES/源码 tar~~ → **`shell-linux-v1.3.8` 已补齐七类**（2026-12-06 实测 12 原件 + 12 bundle + receipt）；
> ② ~~`shell-windows-v1.3.6` 缺源码 tar~~ → `1.3.7` / `1.3.8` 均已补齐；
> ③ `desktop/deploy/ssh-deployer.mjs` 的 `DEFAULT_LINUX_RELEASE_BASE` 用的是 `releases/latest/download`，
>    且版本号**写死 `1.3.0`** —— 从 `v1.2.40` 成为 Latest 起这条单行安装命令就已取不到包（现 Latest 是 `downloads`，同样无该资产）。
>    修它需要改成具体 tag + 参数化版本号，并**连带重打桌面端**。

### 单元 A ｜ **桌面控制台（电脑端唯一入口）** `shell-desktop-v<ver>`

| # | 资产 | 必需 | 当前状态 |
|---|---|---|---|
| A1 | `Whale-OneBot-<ver>-win-x64-portable.exe` | ✅ **必需** | ✅ 103.59 MiB |
| A2 | `Whale-OneBot-<ver>-linux-x64.AppImage` | ✅ **必需** | ✅ 已由 CI `build-desktop-appimage.yml` 产出并挂载（`shell-desktop-v1.3.4`） |
| A3 | `*.sha256` ×2 | ✅ | ✅ 两个平台都有 |
| A4 | `whale-onebot-desktop-src-<ver>.tar.gz` | ✅ | ✅ 已随附（脱敏源码 tar） |
| A5 | `LICENSE` + `THIRD_PARTY_NOTICES.md` | ✅ | ✅ 已随附 |
| A6 | `LICENSE.electron.txt` + `LICENSES.chromium.html` | ⚠️ 包内已有 | 打包时不能漏 |
| A7 | `release-notes-<ver>.md` | ✅ | ✅ 已落盘到 `docs/` 并随 Release |

> **控制台必须能做的事**（验收点，与资产同等重要）：
> - 五个部署目标全部可用：`local-windows` / `local-wsl2` / `local-linux` / `cloud-server` / `local-server`
> - 「一键部署机器」与「一键新建机器人」两个向导并列且可用
> - 双角色：既当主控，也能在自己身上跑机器人

---

### 单元 B ｜ **Android 手机端** `v<appver>`

| # | 资产 | 必需 | 当前状态 |
|---|---|---|---|
| B1 | `whale-onebot-<appver>.apk` | ✅ | ✅ `v1.2.38 (12039)` 已重打并真机覆盖安装验证 |
| B2 | `bot-core-<corever>.zip` | ✅ | 随 `v1.2.38` 一起（`bot-core-1.2.38.zip`），**同时有独立 `core-v1.2.38` Release**（R3） |
| B3 | `release-index.json` | ✅ | ✅ 已有 |
| B4 | `SHA256SUMS` | ✅ | ✅ 已有 |
| B5 | `whale-environment-arm64-<ver>.tar.gz` | ⚠️ 首装需要 | 走 `components.environment[]` |
| B6 | ~~`bot-<platform>-<ver>.zip`~~ | — | **已内化**：随 `bot-core-*.zip` 的 `src/platform-bridges/` 分发，不再单独发布 |

**配套滚动指针**（不在本 Release 内）：`core-channel-v1` 的 `channel.json` —— RSA-3072 签名、`sequence` 单调、签名对象是 `payload` 的 base64 字节。只有 core/environment 变了才滚。

---

### 单元 C ｜ **Linux 部署载荷** `shell-linux-v<ver>`

**双重身份**：① 控制台「一键部署到 Linux / WSL2 / 云服务器」时下发的载荷；② 无头服务器用户直接解压使用的包。

| # | 资产 | 必需 | 当前状态 |
|---|---|---|---|
| C1 | `whale-onebot-linux-x64-<ver>.tar.gz` | ✅ | ✅ 57.40 MiB |
| C2 | `whale-onebot-linux-arm64-<ver>.tar.gz` | ✅ | ✅ 58.78 MiB |
| C3 | `*.sha256` ×2 | ✅ | ✅ 已有 |
| C4 | `BUNDLE_MANIFEST.json` 单独上传一份 | 建议 | 包内有 |
| C5 | `whale-onebot-shell-src-<ver>.tar.gz` | ✅ | ✅ 已随附（与 D 共用一份脱敏源码 tar） |
| C6 | `LICENSE` + `THIRD_PARTY_NOTICES.md` | ✅ | ✅ 已随附 |
| C7 | `release-notes-<ver>.md` | ✅ | ✅ 已落盘 `docs/` 并随 Release |

> 包内**内嵌** `input/agent-app`（核心源码 + prod node_modules）与 `core-release-pin.json` ⇒ 自带核心，但也意味着核心更新要重打（见 §5 设计问题）。

---

### 单元 D ｜ **Windows 部署载荷** `shell-windows-v<ver>`

**双重身份**：① 控制台「一键部署到本机 Windows」时下发的载荷；② 想用命令行直跑的用户直接解压使用。

| # | 资产 | 必需 | 当前状态 |
|---|---|---|---|
| D1 | `whale-onebot-win-x64-<ver>.zip` | ✅ | ✅ 45.80 MiB |
| D2 | `*.sha256` | ✅ | ✅ 已有 |
| D3 | `whale-onebot-shell-src-<ver>.tar.gz` | ✅ | ✅ 与 C5 共用一份 |
| D4 | `LICENSE` + `THIRD_PARTY_NOTICES.md` | ✅ | ✅ 已随附 |
| D5 | `release-notes-<ver>.md` | ✅ | ✅ 已落盘 `docs/` 并随 Release |

> 内含自研 `onebot-node-host.dll` + Win32 `loader.node`（运行期隔离映射 QQNT.dll）⇒ **零静态 `QQNT.dll`、零腾讯二进制**。

---

### 单元 E ｜ **协议端** `protocol-v<ver>`

| # | 资产 | 必需 | 当前状态 |
|---|---|---|---|
| E1 | `whale-onebot-protocol-<ver>-win-x64.exe` | ✅ | ✅ 90.12 MiB |
| E2 | `whale-onebot-protocol-<ver>-linux-x64` | ✅ | ✅ 129.57 MiB |
| E3 | `whale-onebot-protocol-<ver>-linux-arm64` | ✅ | ✅ 130.75 MiB |
| E4 | `RELEASE_MANIFEST.json` | ✅ | ✅ 已有 |
| E5 | `*.sha256` ×3 | ✅ | ✅ 已有 |
| E6 | `whale-onebot-protocol-<ver>-src.tar.gz` | ✅ | ✅ 已随附 |
| E7 | `LICENSE` + `THIRD_PARTY_NOTICES.md` | ✅ | ✅ 已随附 |
| E8 | `release-notes-<ver>.md` | ✅ | ✅ 已落盘 `docs/` 并随 Release |

---

### 单元 F ｜ **Docker 镜像**

| # | 资产 | 必需 | 当前状态 |
|---|---|---|---|
| F1 | `ghcr.io/18477514055/whale-onebot:<ver>` | ✅ | ✅ 已推 `:1.3.4`（`47412454649`），与 `shell-linux-v1.3.4` 同源 |
| F2 | `ghcr.io/18477514055/whale-onebot:latest` | ✅ | 同上 alias |
| F3 | 多架构 `linux/amd64` + `linux/arm64` | 建议 | 靠 `docker-ghcr.yml` 的 buildx |

> 不是 GitHub Release，是独立渠道。镜像里同样不许有腾讯二进制，且要能追溯到同一源码 tag。

---

### 单元 G ｜ **源码公开树**

| # | 资产 | 必需 | 当前状态 |
|---|---|---|---|
| G1 | `origin/main` 推送公开树 | ✅ | 已备 `.tmp/public-export-m5`（962 文件 / 13.37 MB / 二进制 0） |
| G2 | GitHub Pages 上线 `docs-site/` | ✅ | workflow 已备 |
| G3 | 脱敏扫描 0 命中 | ✅ | 已过 |
| G4 | 零腾讯二进制 | ✅ | 已核 0 |

> ⚠️ **不要用 `.tmp/public-export-m5/.git` 推送** —— 那是无 remote 的测试克隆。同步进真仓库再 commit + push。

---

## 四、每次发版的固定顺序

```
1. 定版本号（发哪个改哪个，versionCode 单调）
2. 构建
   ├─ 桌面控制台: node scripts\pack-desktop.mjs（Win）/ npm run pack:linux（Linux）
   ├─ App:       powershell -File android\build.ps1 -Release -AndroidSdk "<绝对路径>"
   ├─ 核心:      node scripts\pack-core.mjs
   ├─ 协议端:    node scripts\build-protocol-sea.mjs
   ├─ Linux:     node scripts\pack-linux-release.mjs --arch x64 / --arch arm64
   └─ Windows:   node scripts\pack-windows-release.mjs
3. 哈希落盘（每个产物 .sha256，写进清单 / RELEASE_MANIFEST.json）
4. ★ 切索引视图
   ├─ 先更新权威全量 release-index.full.json
   ├─ node scripts\build-release-views.mjs --full <全量> --out dist\views\
   └─ 手机视图 → 手机端 tag 的 release-index.json
      电脑视图 → 电脑端 tag 的 release-index.json
5. 写 release notes（P11：逐项写明「本版没验什么」）
6. 打 tag + 建 Release（P7：资产只增不换，不勾 prerelease）
7. ★ 滚两条 channel（各自按需）
   ├─ 手机: core-channel-v1/channel.json（路径不可改）
   └─ 电脑: core-channel-desktop-v1/channel.json
   只有在对应视图的 core/environment/desktopProtocol 变了才滚
8. ★ 触发 Sigstore keyless 签名（每个 Release 一次）
   └─ gh workflow run sign-release.yml -f tag=<tag>
      产出 <asset>.cosign.bundle + receipt.md 并回传 Release
9. 公开树导出 → 同步进真仓库 → commit → push
10. Docker 推（gh workflow run docker-ghcr.yml -f version=<ver>）
11. 事后核对（gh release view <tag> 逐个比对远端 digest）
```

---

## 五、版本联动矩阵

| 改了什么 | 必须重发 | 说明 |
|---|---|---|
| **桌面控制台** | 单元 A | 控制台一变，两个平台都要重打 |
| **Android 壳 Java** | 单元 B | — |
| **协议端源码** | 单元 E + C + D + A | 因为三个包都内嵌协议端 |
| **核心 `input/agent-app`** | 单元 B（B2）+ 滚 channel + C + D + A | 三个包都内嵌核（见下方设计问题） |
| **Linux daemon / CLI** | 单元 C + F | — |
| **Windows native** | 单元 D | — |
| **只改文档** | 单元 G | 全部二进制不升版本号 |

### ❗ 一个尚未拍板的设计问题：壳内嵌核心

**现状（路线 1）**：控制台 / Linux / Windows 包都内嵌核心 ⇒ **核心一更新，三个包都要重打**。
**备选（路线 2）**：壳不内嵌核心，首装或运行期从 channel 拉。

- 路线 1 好处：首装即用，不依赖网络；坏处：包体大 + 核心更新代价高。
- 路线 2 好处：壳与核心真正解耦；坏处：首装必须联网。

**当前是路线 1，未拍板。**

---

## 六、缺口台账（2026-12-02 首轮清点 → 2026-12-05 复核）

> **下面 11 条是 2026-12-02 首次清点时的原始记录，原样保留以留证据。**
> 「处理」列已按后续实际进展更新到 **2026-12-05** 的真实状态。

| # | 缺口 | 影响 | 处理（2026-12-05 复核） |
|---|---|---|---|
| 1 | **单元 A 缺 Linux AppImage** | 与「电脑端唯一入口」定位直接冲突 | ✅ **已修**：CI `build-desktop-appimage.yml` 产出，`shell-desktop-v1.3.4` 已挂载 `Whale-OneBot-1.3.4-linux-x64.AppImage`。★ 仍未在真实 Linux 桌面启动过 GUI |
| 2 | **四个二进制单元都没有源码包**（A4/C5/D3/E6） | **违反 AGPL 第 6 条** | ✅ **已修**：各单元随附脱敏源码 tar + `LICENSE` + `THIRD_PARTY_NOTICES.md`（P8 第 5 类） |
| 3 | **四个二进制单元都没有 LICENSE / THIRD_PARTY_NOTICES** | AGPL 与第三方许可要求 | ✅ **已修**：同 #2，已随附 |
| 4 | **Android APK 未重打** | 内资产是旧的 | ✅ **已修**：`v1.2.38 (12039)` 已重打并真机覆盖安装验证，内置核心同步 |
| 5 | **`bot-core` 没有独立 Release** | 与「三件独立产物」定位不符 | ✅ **已修**：`core-v1.2.38` 独立 tag + Release（R3） |
| 6 | **`.build-*` 残留 9 个**（共 7 MB） | 工作区脏 | ✅ 已清 |
| 7 | **索引未分端** | 电脑端读手机端 pin，更新清单会混入 APK/环境包 | ✅ **已修**：`scripts/build-release-views.mjs` + 客户端双防线 |
| 8 | **电脑端没有自己的 pin** | `LinuxCoreUpdater` 读 `android/app/assets/core-release-pin.json` | ✅ **已修**：新增 `desktop/release-pin.json`（现 `minSequence = 6`） |
| 9 | **电脑端更新检查是半成品** | `checkUpdates()` 只返回 pin 元数据 | ✅ **已修**：真抓 + 验签 + 抓索引，失败返结构化错误；并补 `?_ts` + `no-store` 破 CDN 缓存 |
| 10 | **★ 渠道验签有真 bug（已修）** | `verifySignedChannelPointer` 重建规范串的键序与签名端不一致 ⇒ **在真实渠道上永远验签失败** | ✅ 已改为按原始 payload 字节验；两端真实渠道均实测通过 |
| 11 | **Android pin 仍指全量索引** | 服务端分端未生效 | ✅ **已修**：现指 `v1.2.38/release-index.json`（手机视图），`minSequence = 16` |

### 2026-12-05 新增的待办（不在上面那 11 条里）

| # | 事项 | 状态 |
|---|---|---|
| N1 | **Linux AppImage 从未在真实 Linux 桌面启动过 GUI** | ⏳ CI 构建成功、产物已挂载，但**没跑过** |
| N2 | **手机内置环境包仍是 `1.1.8`**（2026-11-25 构建） | ⏳ 未重打；源码未变，按 P14 保持原版本号 |
| N3 | **真机扫码后 24h+ 长时间浸泡未测** | ⏳ |
| N4 | **P14 提案 `P-mx96xaa7-599e` 已写入 `PRINCIPLES.md`，但台账正文的 P14 摘要仍写「十一个」** | ⏳ 见下方说明 |

> **关于 N4**：`PRINCIPLES.md` 里 P14 的**正文标题仍是「十一个可发布单元」**，
> 修订内容以文末追加的「P14 修订：平台插件 ×3 内化归并入内置核心 bot-core（11 → 10 单元）」段落为准。
> 原则文件**只有用户能改**，本清单不擅自重写标题；引用时请以**修订段**为准，并以 `audit-release-units.mjs` 的实际输出为最终判据。

---

## 七、发版前勾选表

```
□ 版本号已改，versionCode 单调
□ 桌面控制台 Win + Linux 两个包都已产出
□ 构建全部 EXIT=0（判成败看产物 + 验签，不看退出码）
□ 每个产物都有 .sha256，本地重算与记录一致
□ 源码包已打包（每个发二进制的单元都要）
□ LICENSE + THIRD_PARTY_NOTICES 已随附
□ Electron 的 LICENSE.electron.txt / LICENSES.chromium.html 在包内
□ release notes 已写，含「本版没验什么」逐项
□ tag 已打，Release 已建，未勾 prerelease
□ 远端 digest 与本地 .sha256 逐一对齐

□ 索引视图已切：手机视图无电脑条目、电脑视图无手机条目
□ 共享部件（core / plugins / backends）两个视图都在
□ releases[] 两个视图都与上一版深相等
□ 手机渠道 core-channel-v1/channel.json 已滚（路径未改）
□ 电脑渠道 core-channel-desktop-v1/channel.json 已滚
□ 两个视图都命名为 release-index.json 且落在各自 tag 下

□ 公开树已导出 + 脱敏 0 命中 + 零腾讯二进制
□ Docker 镜像已推且同一源码 tag
□ 每个 Release 的资产都有 .cosign.bundle，且 receipt.md 已上传
□ 已发布资产一个都没被替换（P7）
```

---

## 八、禁止清单（违反即违规）

1. **绝不把腾讯二进制打进任何 Release / 镜像 / 公开树**：`wrapper.node`、`QQNT.dll`、`loader.node`、`libonebot-node-host.so`、QQ 安装包。
2. **绝不替换已发布资产**（P7）。要改就发新版本号。
3. **绝不发 prerelease**（P11）。
4. **绝不把开发过程文档放进公开树**（需求对齐 / 调研 / 审查 / 验收 / 交接报告）。
5. **绝不用 `.tmp/public-export-m5/.git` 推送**。
6. **绝不 `git add -A`**，只 `git add -- <明确路径>`。

---

*本清单为发版权威依据。新增产物或调整产品模型时，先改本文件，再发版。*
