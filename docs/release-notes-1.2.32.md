# Whale OneBot v1.2.32 — 更新清单按端隔离（手机端只看手机部件）

> 单元类型：Android 手机端壳 + 内置核心　·　tag：`v1.2.32`　·　发布日：2026-12-02
> 许可证：原创代码 **AGPL-3.0-only**；上游 `qq-agent-plus` 衍生的核心部分仍为 MIT（见 `THIRD_PARTY_NOTICES.md`）

## 本版核心

### 1. 更新清单按端隔离（手机端不再看到电脑端产物）
- **服务端**：`release-index.json` 拆成「手机视图 / 电脑视图」两份，各自只列本端需要的部件；`core` / `plugins` / `backends` 属**两端共享**，两边都列。
- **客户端**：`ComponentIndex` 增加平台过滤（手机端隐藏 `desktopProtocol`）；`VersionScreen` 从 GitHub Releases API 结果中剔除 `protocol-*` / `shell-*` / `desktop-*` / `core-channel*`。
- **影响面**：一键更新全部、各部件单独更新、App 自身更新都走同一条链路，一处修完全部受益。

### 2. 本版包含的部件
- App `: 1.2.32 (12033)`
- 内置核心 `: 1.2.31`（`bot-core-1.2.31.zip`，本版未改核心）
- 索引：**手机视图**（不含 `desktopProtocol`）

## 验证记录
- Node 单测：**99/99 通过**（协议端 M3 互操作 / Windows M2 运行时 / Linux M1 运行时 / 健康事件 / 健康结算 / 保活参数 / 容器看门狗 / 发布视图）
- Java 纯逻辑单测：**全部通过**（含 `ComponentIndexTest` 的跨端可见性断言）
- Android 全量编译：**175 个 `.java` `javac --release 8` EXIT=0**
- 公开树脱敏扫描：**908 文件 0 命中**；二进制 / 密钥 **0 个**

## 本版**没有**验证的部分（P11 据实列出）
1. **真人扫码后的实网收发未验证** —— 各端只做到「加载真实 `wrapper.node` 并向腾讯拉取到有效登录二维码（出码）」，本轮无人扫码登录。
2. **Linux arm64 未在独立 ARM 物理机实测** —— 仅交叉编译 + `qemu-aarch64-static` 实跑 Node / `loader.node` / `sharp` / `ws` / `whale doctor`。
3. **Docker `linux/arm64` 镜像未实跑** —— 本机 WSL2 为 x86_64，已实测 `linux/amd64` 容器完整出码；arm64 依赖 CI 的 buildx + qemu。
4. **Electron Linux `AppImage` 未打包** —— 本机为 Windows，仅 Windows 便携版经过实包验证；Linux 需在 Linux 宿主或 CI 执行 `npm run pack:linux`。
5. **单机多 bot 同时在线未验证** —— 隔离锁、端口池与多 bot CRUD 已测通，同时在线多个号需额外备用账号。

6. **本版手机端未在全新空白手机上重跑完整首装引导流**（最后一次干净设备全链通关在 `v1.2.16`）。


