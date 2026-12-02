// [layer: tooling] 生成各发布单元的 release notes（P11：必须逐项写明「本版没验什么」）
import fs from 'node:fs';
import path from 'node:path';

const OUT = path.resolve('dist', '_notes');
fs.mkdirSync(OUT, { recursive: true });

const SHARED_VERIFY = `- Node 单测：**99/99 通过**（协议端 M3 互操作 / Windows M2 运行时 / Linux M1 运行时 / 健康事件 / 健康结算 / 保活参数 / 容器看门狗 / 发布视图）
- Java 纯逻辑单测：**全部通过**（含 \`ComponentIndexTest\` 的跨端可见性断言）
- Android 全量编译：**175 个 \`.java\` \`javac --release 8\` EXIT=0**
- 公开树脱敏扫描：**908 文件 0 命中**；二进制 / 密钥 **0 个**`;

const SHARED_UNVERIFIED = `1. **真人扫码后的实网收发未验证** —— 各端只做到「加载真实 \`wrapper.node\` 并向腾讯拉取到有效登录二维码（出码）」，本轮无人扫码登录。
2. **Linux arm64 未在独立 ARM 物理机实测** —— 仅交叉编译 + \`qemu-aarch64-static\` 实跑 Node / \`loader.node\` / \`sharp\` / \`ws\` / \`whale doctor\`。
3. **Docker \`linux/arm64\` 镜像未实跑** —— 本机 WSL2 为 x86_64，已实测 \`linux/amd64\` 容器完整出码；arm64 依赖 CI 的 buildx + qemu。
4. **Electron Linux \`AppImage\` 未打包** —— 本机为 Windows，仅 Windows 便携版经过实包验证；Linux 需在 Linux 宿主或 CI 执行 \`npm run pack:linux\`。
5. **单机多 bot 同时在线未验证** —— 隔离锁、端口池与多 bot CRUD 已测通，同时在线多个号需额外备用账号。`;

const units = [
  {
    tag: 'v1.2.32',
    title: 'Whale OneBot v1.2.32 — 更新清单按端隔离（手机端只看手机部件）',
    kind: 'Android 手机端壳 + 内置核心',
    body: `## 本版核心

### 1. 更新清单按端隔离（手机端不再看到电脑端产物）
- **服务端**：\`release-index.json\` 拆成「手机视图 / 电脑视图」两份，各自只列本端需要的部件；\`core\` / \`plugins\` / \`backends\` 属**两端共享**，两边都列。
- **客户端**：\`ComponentIndex\` 增加平台过滤（手机端隐藏 \`desktopProtocol\`）；\`VersionScreen\` 从 GitHub Releases API 结果中剔除 \`protocol-*\` / \`shell-*\` / \`desktop-*\` / \`core-channel*\`。
- **影响面**：一键更新全部、各部件单独更新、App 自身更新都走同一条链路，一处修完全部受益。

### 2. 本版包含的部件
- App \`: 1.2.32 (12033)\`
- 内置核心 \`: 1.2.31\`（\`bot-core-1.2.31.zip\`，本版未改核心）
- 索引：**手机视图**（不含 \`desktopProtocol\`）

## 验证记录
${SHARED_VERIFY}

## 本版**没有**验证的部分（P11 据实列出）
${SHARED_UNVERIFIED}

6. **本版手机端未在全新空白手机上重跑完整首装引导流**（最后一次干净设备全链通关在 \`v1.2.16\`）。`,
  },
  {
    tag: 'protocol-v1.0.0',
    title: 'whale-onebot-protocol v1.0.0 — 独立 OneBot 11 协议端（三平台单可执行文件）',
    kind: '协议端（与 NapCat / SnowLuma 同性质，可独立分发）',
    body: `## 这是什么

**独立协议端**。把 QQ 变成标准 OneBot 11，不依赖本项目的机器人核心与外壳。可直连 NoneBot2 / Koishi 或你自己的框架。

**130 个 action**，HTTP + 正向 WS + 反向 WS 三种接入。\`--offline\` 模式可在没有 QQ 的情况下起纯契约服务用于框架联调。

**不注入、不 Hook**：走 QQ 官方 N-API 公开接口，在独立 Node 进程中加载官方 \`wrapper.node\`，不进 QQ 的 Electron 进程、不改内存。

## 三平台产物

| 目标 | 文件 | 体积 |
|---|---|---|
| Windows x64 | \`whale-onebot-protocol-1.0.0-win-x64.exe\` | 90.12 MiB |
| Linux x64 | \`whale-onebot-protocol-1.0.0-linux-x64\` | 129.57 MiB |
| Linux arm64 | \`whale-onebot-protocol-1.0.0-linux-arm64\` | 130.75 MiB |

Node 24 SEA 单可执行文件，**免装 Node**。自研原生 shim 启动时自动释放到缓存目录。

## 验证记录
- Windows x64 干净目录：\`--version\`（\`sea=true\`）+ 模拟 NoneBot2/Koishi 的**反向 WS + 正向 WS + HTTP \`POST /\` 全绿** + 单 exe 真实出码
- Linux x64 干净目录：\`--version\` + HTTP \`POST /\` + 单 ELF 真实出码
- Linux arm64：AArch64 ELF 校验 + \`qemu-aarch64-static --version\`（\`sea=true\`）
${SHARED_VERIFY.split('\n').slice(1).join('\n')}

## 本版**没有**验证的部分（P11 据实列出）
${SHARED_UNVERIFIED}

6. **未在真实第三方框架（NoneBot2 / Koishi 实装）上跑完整会话** —— 只做了协议层握手与 action 往返验证。`,
  },
  {
    tag: 'shell-linux-v1.3.0',
    title: 'Whale OneBot Linux Shell v1.3.0 — 自包含免 root 包（x64 / arm64）',
    kind: 'Linux 壳（部署载荷 + 无头服务器直装包）',
    body: `## 这是什么

Linux 端自包含包。**解压即跑，零系统依赖，不需要 root。**

- 内置 Node 24.20.0 + 18 份 SONAME 开源运行时库（\`runtime/lib\`），零 \`apt install\`
- 内置宿主管家 Daemon（\`bots.json\` 托管多实例、独立数据目录排他锁、独立回环端口）
- 内置纯 Node P2P 对等双向主控引擎
- 内置 React SPA 管理面板 + \`whale\` CLI
- 内置 Agent 核心（可在控制台「一键部署」时下发，也可直接解压使用）

## 快速开始

\`\`\`bash
tar -xzf whale-onebot-linux-x64-1.3.0.tar.gz
cd whale-onebot-linux-x64-1.3.0
./bin/whale doctor        # 5 项原生自检
./bin/whale qq-install    # 免 root 从官方源拉 .deb 并解包
./bin/whale daemon        # 起守护进程
./bin/whale qr --request  # 终端渲染 UTF-8 登录二维码
./install.sh              # 或注册 systemd --user 常驻
\`\`\`

## 本版修复

- **更新检查按端隔离**：新增 \`desktop/release-pin.json\`，不再读 Android 的 pin；\`checkUpdates()\` 从「只返回 pin 元数据」改为**真正抓渠道 → 验签 → 抓索引 → 比版本**。
- **★ 修掉渠道验签的致命 bug**：此前重建规范串的键序与签名端不一致，在真实渠道上**永远验签失败**。现改为按原始 payload 字节验证（与 Android \`SignedChannel.java\` 一致），已用线上 v1.2.31 渠道实测通过。

## 验证记录
- WSL2 Debian x64 干净 ext4 目录：解压 → \`whale qq-install\`（真实下载 179.6 MB \`.deb\` 免 root 解包）→ \`missingLibs: []\` → \`/healthz\` 200 → 内置 Agent HTTP 200 → QQ 加载 \`wrapper.node\` 真实出码
- Linux arm64：AArch64 ELF 校验 + \`qemu-aarch64-static\` 实跑 Node / \`loader.node\` / \`sharp\` / \`ws\` / \`whale doctor\` 全绿
${SHARED_VERIFY.split('\n').slice(1).join('\n')}

## 本版**没有**验证的部分（P11 据实列出）
${SHARED_UNVERIFIED}`,
  },
  {
    tag: 'shell-windows-v1.3.0',
    title: 'Whale OneBot Windows Shell v1.3.0 — 原生自包含包（免安装解包官方 QQ）',
    kind: 'Windows 壳（部署载荷 + 命令行直跑包）',
    body: `## 这是什么

Windows 端自包含包，**解压即跑**。内含：

- 内置 Node 24.20.0 运行时
- **自研 Windows 原生宿主** \`onebot-node-host.dll\`（2 个原创接口 + 480 个 \`node.exe\` PE 转发符号）与 Win32 \`loader.node\`（运行期把 \`QQNT.dll\` 隔离映射进来）
- **零第三方工具的官方 \`.exe\` 免安装解包器** —— 直接把官方安装包拆到自有目录取出 \`wrapper.node\`
- 也支持自动复用本机已装的 QQNT

⇒ **仓库与发行包里零静态 \`QQNT.dll\`、零腾讯二进制。**

## 快速开始

\`\`\`bat
bin\\whale.cmd doctor
start-whale.cmd
\`\`\`

## 本版修复
与 Linux 壳一致：更新检查按端隔离 + 渠道验签 bug 修复。

## 验证记录
- 干净 Windows 目录：解压 → \`whale.cmd doctor\` OK → \`sharp\` + \`ws\` OK → \`/healthz\` 200 → 内置 Agent HTTP 200 → 加载解包出的 \`wrapper.node\`（官方 Windows appid \`537291048\`）**114ms 拉出真实二维码**
- 官方 \`.exe\` 解包器：实测 314 MB 安装包解出 17 文件 \`ready=true\`
${SHARED_VERIFY.split('\n').slice(1).join('\n')}

## 本版**没有**验证的部分（P11 据实列出）
${SHARED_UNVERIFIED}`,
  },
  {
    tag: 'shell-desktop-v1.3.0',
    title: 'Whale OneBot Desktop v1.3.0 — Electron 双角色桌面控制台（Windows）',
    kind: '电脑端唯一入口',
    body: `## 这是什么

**电脑端的唯一入口。** 装好这一个，电脑上该有的能力就都有了 —— 剩下的机器人由它去部署。

**双角色**：既能当主控（并发操控多台手机 / Linux / Windows 节点，多标签 + 分屏并控 + 顶部设备切换胶囊），也能当被控（本机跑机器人，接受手机或其他电脑远程管理）。

## 一键部署（五个目标）

\`\`\`
控制台启动
   └─ 一键部署机器（基础设施层）
        ├─ 本机 Windows   ← 直接本机跑，免配对
        ├─ 本机 Linux     ← 直接本机跑，免配对
        ├─ 本机 WSL 2     ← 自动探测发行版、自动在 ext4 部署拉起，免配对
        ├─ 云服务器       ← SSH 自动推送 + 自动配对，或单行命令
        └─ 局域网电脑     ← SSH / 单行命令 / whale-pair://v1 配对码
   └─ 一键新建机器人（业务层）
        选节点 → 名称/人设 → 模型 Key（可一键测通）→ 选平台 → 启动
\`\`\`

**边界铁律**：本机归本机（免配对、走本机进程/回环），他机归远程（一律走端到端加密 P2P）。

## 界面

与手机端 1:1 的分区结构（首页启动台 / 登录健康中心 / 机器人与核心 / 机器人配置 / 运行看板 / 系统设置），Fluent 2 设计语言，6 套主题，\`Ctrl+K\` 命令面板，系统托盘常驻。

## 内嵌能力

打包时自带 Node 运行时 + 自研原生扩展 + 协议端 + 核心 —— **脱离源码树也能独立工作**。

## 本版修复
更新检查按端隔离：新增 \`desktop/release-pin.json\`，不再读 Android 的 pin；渠道验签 bug 修复。

## 验证记录
- Windows 便携版实包：脱离源码树的 \`app-runtime\` 中 \`/healthz\` 200 + P2P 监听 + 本机 QQ 真实出码
- PC ↔ Phone **双向 P2P 主控/被控 E2E** 通过
${SHARED_VERIFY.split('\n').slice(1).join('\n')}

## 本版**没有**验证的部分（P11 据实列出）
${SHARED_UNVERIFIED}`,
  },
];

for (const u of units) {
  const file = path.join(OUT, `${u.tag}.md`);
  fs.writeFileSync(file, `# ${u.title}\n\n> 单元类型：${u.kind}　·　tag：\`${u.tag}\`　·　发布日：2026-12-02\n> 许可证：原创代码 **AGPL-3.0-only**；上游 \`qq-agent-plus\` 衍生的核心部分仍为 MIT（见 \`THIRD_PARTY_NOTICES.md\`）\n\n${u.body}\n`);
  console.log('written', file);
}
