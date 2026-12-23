# 从源码构建与打包

## 前置条件

- Node.js `v24.20.0`（或 `>= 24.0.0`）
- Java JDK（用于从 `BotConfigSchema.java` 与 `Theme.java` 自动导出跨端共享配置核 `runtime-core/config-schema.json`）
- Linux 原生扩展构建：GCC 14（x86_64 / aarch64）+ Node v24 内部头文件
- Windows 原生扩展构建：Visual Studio 2022 / MSVC 14.44 + Windows SDK + `node.lib`

## 1. 同步共享配置核并运行全量测试

```bash
git clone https://github.com/18477514055/whale-onebot.git
cd whale-onebot
npm ci --ignore-scripts

# 从 Android 真源导出 21 组 422 项跨端配置核与 6 套主题
node scripts/export-config-schema.mjs

# 编译 Web SPA
npm --prefix linux/web-ui run build

# 跑仓库校验、Node 回归与 Java 逻辑测试
npm run check
npm test
npm run test:java
```

## 2. 构建各端产物

```bash
# 打包 Linux 自包含包（dist/whale-onebot-linux-{x64,arm64}-1.4.5.tar.gz）
node scripts/pack-linux-release.mjs --arch x64 --version 1.4.5
node scripts/pack-linux-release.mjs --arch arm64 --version 1.4.5

# 打包 Windows 自包含包（dist/whale-onebot-win-x64-1.4.5.zip）
node scripts/pack-windows-release.mjs --version 1.4.5

# 构建三平台独立协议端 Node 24 SEA 单可执行文件（dist/protocol-v1.1.5/）
node scripts/build-protocol-sea.mjs --target all --version 1.1.5

# 打包独立核心、三平台后端与桌面协议端
node scripts/pack-core.mjs --ver 1.3.32
node scripts/pack-desktop-protocol.mjs --version 1.1.5
node scripts/pack-platform-backend.mjs --platform qq --ver 1.3.32
node scripts/pack-platform-backend.mjs --platform bilibili --ver 1.3.32
node scripts/pack-platform-backend.mjs --platform douyin --ver 1.3.32

# 打包双角色 Electron 桌面控制台（Windows / Linux AppImage）
node scripts/pack-desktop.mjs
```

## 3. 公开树脱敏与单元积压核对

```bash
node scripts/audit-release-units.mjs
node scripts/export-public-tree.mjs --out .tmp/public-export
node scripts/scan-public-tree.mjs .tmp/public-export
node scripts/check-secrets.mjs --strict
```
