# Whale OneBot Desktop / Host v1.4.4

## 核心修复（风控根治与桌面宿主自洽专项）

1. **真实物理 OUI 网卡与存量 LAA MAC 一次性洗白**
   - 桌面守护进程（`bot-registry.mjs`）与独立协议端（`protocol-standalone.mjs`）统一采用真实物理厂商 OUI 池，并在启动加载 `bots.json` 时一次性洗白存量 LAA 虚拟 MAC 与缺失的 `bot-local-1.fakeMac` 后永久冻结。
2. **桌面端真实宿主识别与跨平台指纹自洽**
   - Windows 物理机不再注入 Linux 假主机名与假 MAC；真实 Linux 物理桌面默认使用真实宿主身份与内核（仅在容器 / PRoot / WSL2 或显式开启时启用伪装）；
   - 修正 Windows 10/11 `osVer` 硬编码矛盾、真实 Linux `/etc/os-release` 读取、`web-cgi.mjs` Windows ARM64 UA 适配，以及 `native-bridge.mjs` `this.clientVer` 回退透传。
3. **作息节律、冷启动防风控与 Windows 7z 拆包加固**
   - 内置核心同步至 `v1.3.4`（`17h+7h=24h ± 25m` 无漂移作息、`advance()` 状态统一、60s 登录后 `catchup` 冷静期、冷启动期仅记录不爆发回复）；
   - 协议端（`v1.1.4`）补齐红灯全熔断（含轻状态同步）、48h/168h 冷启动分档与首 24h 高危写冻结、独立协议端冷启动保护、QR `code=5` 准确归因；
   - `qq-client.mjs` 为 Windows 官方 QQ 安装包内嵌 7z 提取增加 32 字节 StartHeader CRC32 与精确长度校验，并补齐 `tar.exe` 失败时回退 `7z.exe`/`7za.exe` 兜底。

## 本版说明

- 桌面端覆盖 Windows 安装版/绿色版与 Linux x64 AppImage；内嵌核心 `1.3.4`、协议端 `1.1.4`
- 电脑签名渠道 `core-channel-desktop-v1` 滚动至 `sequence 16`（指向 `shell-desktop-v1.4.4`）

## 主要未验项

- 真实 Linux 物理机无伪装模式与 WSL2 伪装模式的长期在线对照观察
- Windows ARM64 实机与无内置 `tar.exe` 7z 支持的旧版 Windows 10 兜底拆包验证
- 24 小时以上多群自然浸泡稳定性
