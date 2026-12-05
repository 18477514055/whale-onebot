# Whale OneBot Windows 裸包 `v1.3.7`

> 发布单元：P14 第 9 单元（Windows 壳）· 运行环境为 Windows x64 裸机 / 无图形界面的场景
> tag：`shell-windows-v1.3.7` · 对应源码 commit：私有 `bedf16d` / 公开 `e18038a`
> 资产：`whale-onebot-win-x64-1.3.7.zip`（59.7 MB，1441 条目）+ `.sha256` + `LICENSE` +
> `THIRD_PARTY_NOTICES.md` + 源码 `whale-onebot-v1.3.7-src.tar.gz` + 本说明。

---

## 一、这是什么

**部署载荷 + 无头直装包。** 普通用户不需要自己下它 —— 桌面控制台「一键部署到本机 / 局域网电脑」时下发的就是它。
只有两种情况需要直接下载：

1. 你要在**没有图形界面**的 Windows 机器上跑（Server Core / 只走 RDP 命令行）；
2. 你想把 Windows 端的载荷放进自己的分发流程里。

解压即用，自带 Node 运行时、协议端与一份内置核心，不依赖系统装 Node。

## 二、为什么这一版是 `1.3.7`

`v1.3.6` 之后，裸包里内嵌的代码有 8 组目录被改过（容器层 QR 会话清理与 17 项防风控同步、核心插件的
凭据修复 `secrets.js` / `capabilities.js`、`linux/{daemon,p2p}`、`runtime-core` Schema、
抖音读侧 `src/platforms/douyin/browser/**` 等）。

`v1.3.6` 的 Windows 裸包里装的仍是**改动前**的那一份 ⇒ 需要重打。
本版与同批的 `shell-desktop-v1.3.7`（桌面控制台）**内嵌同一批源码**，两者版本号同为 `1.3.7`。

### 没有变化的

- 核心仍是 `v1.2.40`；协议端仍是 `v1.0.7`；平台后端仍是 `v1.2.40`。
- 裸包**不带**桌面控制台的图形界面（那是 P14 第 10 单元，见 `shell-desktop-v1.3.7`）。

## 三、验证了什么

- 打包成功：`whale-onebot-win-x64-1.3.7.zip` 59,700,722 B，zip 内 1441 条目。
- 解包目录结构核对：含 `bin/`、`input/`、`android/`、`BUNDLE_MANIFEST.json`、`LICENSE`，与 `v1.3.6` 同形。
- **零腾讯二进制**：包内不含 `wrapper.node` / `QQNT.dll` / 官方 `.deb`（P14 与全仓「零腾讯二进制」原则）。
- 公开树脱敏扫描 973 文件，0 处需脱敏。

## 四、本版没验什么（P11 要求逐项写明）

1. **没有在真实 Windows 机器上解压运行过这个裸包** —— 只验了构建与结构。
2. **没有从桌面控制台「一键部署到本机 Windows」用这个包跑通一次**（端到端链路未验）。
3. Windows Server Core / 无图形界面场景**完全没测**。
4. 没有做长时间运行观察。
5. 本版未附 release notes 之外的额外回归报告。

> 按 P11 一律发正式 Release（不是 prerelease），未验内容照实列在此。
