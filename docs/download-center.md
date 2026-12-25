# ⬇️ Whale OneBot · 下载中心

> **这一页是永久入口，地址永远不变。** 每次发版只更新里面的内容，不改 tag。
>
> 为什么需要这一页：手机端与电脑端在**同一个仓库**、但**版本号各自独立**发版 ——
> 而 GitHub 的 `/releases` 首页只按「谁最近发布」排序，所以那里你会**只看得见最近发的那一端**。
> 要两端的最新都在，看这一页就够了。
>
> ★ **每一行都有两个入口**：
> **左列下载**该端的最新包；**右列「本版改了什么」**跳到那一版自己的 Release，
> 可以看到完整改动清单、资产列表、校验值与源码包。

---

## 📱 手机端（Android arm64）

| 下载 | 版本 | 本版改了什么 |
|---|---|---|
| **[whale-onebot-1.3.33.apk](https://github.com/18477514055/whale-onebot/releases/download/v1.3.33/whale-onebot-1.3.33.apk)** | `v1.3.33` (13033) | [查看 v1.3.33 改动](https://github.com/18477514055/whale-onebot/releases/tag/v1.3.33) |

**手机上只需要装这一个。** 装好后 App 内「一键部署」会把内置环境包与机器人核心一起装好。

- release 签名（`CN=Whale OneBot, O=Whale OneBot, C=CN`），已剥离 `android:debuggable`
- 内置核心已随包更新到 `1.3.32`，pin 指向 `core-index-android-v1.3.33`（`minSequence = 30`）

## 🖥️ 电脑端（Windows / Linux）

| 平台 | 下载 | 版本 | 本版改了什么 |
|---|---|---|---|
| Windows · 安装版 | **[Whale-OneBot-1.4.4-win-x64-setup.exe](https://github.com/18477514055/whale-onebot/releases/download/shell-desktop-v1.4.4/Whale-OneBot-1.4.4-win-x64-setup.exe)** | `v1.4.4` | [查看 v1.4.4 改动](https://github.com/18477514055/whale-onebot/releases/tag/shell-desktop-v1.4.4) |
| Windows · 绿色版 | [Whale-OneBot-1.4.4-win-x64-green.zip](https://github.com/18477514055/whale-onebot/releases/download/shell-desktop-v1.4.4/Whale-OneBot-1.4.4-win-x64-green.zip) | `v1.4.4` | 同上 |
| Linux x64 · AppImage | **[Whale-OneBot-1.4.4-linux-x64.AppImage](https://github.com/18477514055/whale-onebot/releases/download/shell-desktop-v1.4.4/Whale-OneBot-1.4.4-linux-x64.AppImage)** | `v1.4.4` | 同上 |

**电脑上只需要装这一个（桌面控制台）。** 其余的机器人与服务器都由它在界面里「一键部署」：

```
控制台 → 一键部署机器  本机 Windows / 本机 Linux / WSL2 / 云服务器 / 局域网电脑
       → 一键新建机器人  选节点 → 5档行为预设/人设 → 模型 Key → 选平台 → 启动
```

- AppImage 需要 `libfuse2`（`sudo apt install libfuse2`），`chmod +x` 后直接运行
- 控制台内嵌的核心已更新到 `1.3.4`，pin 指向 `shell-desktop-v1.4.4`（电脑渠道 `sequence = 16`）

## 🐧 服务器端（只有 SSH / 容器）

| 形态 | 下载 | 版本 | 本版改了什么 |
|---|---|---|---|
| Linux x64 裸包 | [whale-onebot-linux-x64-1.4.4.tar.gz](https://github.com/18477514055/whale-onebot/releases/download/shell-linux-v1.4.4/whale-onebot-linux-x64-1.4.4.tar.gz) | `v1.4.4` | [查看 v1.4.4 改动](https://github.com/18477514055/whale-onebot/releases/tag/shell-linux-v1.4.4) |
| Linux arm64 裸包 | [whale-onebot-linux-arm64-1.4.4.tar.gz](https://github.com/18477514055/whale-onebot/releases/download/shell-linux-v1.4.4/whale-onebot-linux-arm64-1.4.4.tar.gz) | `v1.4.4` | 同上 |
| Windows x64 裸包 | [whale-onebot-win-x64-1.4.4.zip](https://github.com/18477514055/whale-onebot/releases/download/shell-windows-v1.4.4/whale-onebot-win-x64-1.4.4.zip) | `v1.4.4` | [查看 v1.4.4 改动](https://github.com/18477514055/whale-onebot/releases/tag/shell-windows-v1.4.4) |
| Docker 镜像 | `ghcr.io/18477514055/whale-onebot:1.4.4`（亦 `:latest`） | `v1.4.4` | 镜像页见 GHCR |

```bash
docker run -d --name whale -p 41909:41909 -p 5700:5700 \
  -v whale-data:/data \
  ghcr.io/18477514055/whale-onebot:1.4.4
# 获取带令牌的一键免登控制台地址：
docker exec -it whale whale auth-url
```

> 普通用户**不用**下这一栏 —— 桌面控制台的「一键部署到 Linux / 云服务器」下发的就是这些包。

## 🧩 部件（不换 App、不换壳，也能单独更新）

这一栏是 P14 第 4 条硬规则（**R3 部件独立可达**）的落地：每个部件有自己的 Release 与版本号，
`App / 控制台` 只负责引导、安装与切换。

| 部件 | 下载 | 版本 | 本版改了什么 |
|---|---|---|---|
| 机器人核心（含三平台桥接） | [bot-core-1.3.32.zip](https://github.com/18477514055/whale-onebot/releases/download/core-v1.3.32/bot-core-1.3.32.zip) | `v1.3.32` | [查看 v1.3.32 改动](https://github.com/18477514055/whale-onebot/releases/tag/core-v1.3.32) |
| 平台后端 · QQ | [platform-qq-1.3.33.zip](https://github.com/18477514055/whale-onebot/releases/download/backend-v1.3.33/platform-qq-1.3.33.zip) | `v1.3.33` | [查看 v1.3.33 改动](https://github.com/18477514055/whale-onebot/releases/tag/backend-v1.3.33) |
| 平台后端 · B站 | [platform-bilibili-1.3.32.zip](https://github.com/18477514055/whale-onebot/releases/download/backend-v1.3.32/platform-bilibili-1.3.32.zip) | `v1.3.32` | [查看 v1.3.32 改动](https://github.com/18477514055/whale-onebot/releases/tag/backend-v1.3.32) |
| 平台后端 · 抖音 | [platform-douyin-1.3.32.zip](https://github.com/18477514055/whale-onebot/releases/download/backend-v1.3.32/platform-douyin-1.3.32.zip) | `v1.3.32` | 同上 |
| 桌面协议端 | [whale-desktop-protocol-1.1.4.zip](https://github.com/18477514055/whale-onebot/releases/download/desktop-protocol-v1.1.4/whale-desktop-protocol-1.1.4.zip) | `v1.1.4` | [查看 v1.1.4 改动](https://github.com/18477514055/whale-onebot/releases/tag/desktop-protocol-v1.1.4) |
| 协议端 · Windows x64 | [whale-onebot-protocol-1.1.4-win-x64.exe](https://github.com/18477514055/whale-onebot/releases/download/protocol-v1.1.4/whale-onebot-protocol-1.1.4-win-x64.exe) | `v1.1.4` | [查看 v1.1.4 改动](https://github.com/18477514055/whale-onebot/releases/tag/protocol-v1.1.4) |
| 协议端 · Linux x64 | [whale-onebot-protocol-1.1.4-linux-x64](https://github.com/18477514055/whale-onebot/releases/download/protocol-v1.1.4/whale-onebot-protocol-1.1.4-linux-x64) | `v1.1.4` | 同上 |
| 协议端 · Linux arm64 | [whale-onebot-protocol-1.1.4-linux-arm64](https://github.com/18477514055/whale-onebot/releases/download/protocol-v1.1.4/whale-onebot-protocol-1.1.4-linux-arm64) | `v1.1.4` | 同上 |

> 协议端是**单可执行文件**，下载即跑、免装 Node；接 NoneBot2 / Koishi 时只需要它。

## 🔐 校验与信任

每条资产都带两样东西：

- **`.sha256`** —— 完整性校验
- **`.cosign.bundle`** —— Sigstore keyless 签名（来自 GitHub Actions OIDC，签进公开 Rekor 透明日志）

```bash
# 完整性
sha256sum -c <asset>.sha256

# 签名（需要 cosign）
cosign verify-blob \
  --bundle <asset>.cosign.bundle \
  --certificate-identity-regexp '^https://github\.com/18477514055/whale-onebot/' \
  --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' \
  <asset>
```

每个 Release 还有一份 `receipt.md` 记录这一批的签名时间与工作流运行号。
源码：每个版本都附 **`*-src.tar.gz`**（AGPL-3.0 要求），与本页的二进制一一对应。

---

## 关于版本号（重要）

**三件产物各自独立 SemVer**，不要拿一个版本号去对全套：

| 产物 | 当前版本 |
|---|---|
| Android 壳 | `v1.3.33` |
| 桌面控制台 / Linux 壳 / Windows 壳 | `v1.4.4` |
| 机器人核心 | `v1.3.32` |
| 平台后端 | QQ `v1.3.33` · B站 / 抖音 `v1.3.32` |
| 协议端（SEA） | `v1.1.4` |
| 桌面协议端 | `v1.1.4` |
| 手机内置环境包 | `v1.1.8` |

判据一句话：**这次只改了核心，就不会出现新的 App 版本号；反过来，你不换 App 也必须能拿到新核心。**

---
