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
npm --prefix linux/web-ui ci --ignore-scripts
npm --prefix linux/web-ui run build

# 跑仓库校验、Node 回归与 Java 逻辑测试
npm run check
npm test
npm run test:java
```

## 2. 构建各端产物

```bash
# 示例对应源码分支，不代表已发布。先准备各平台原生依赖，在同一快照中构建。
node scripts/pack-linux-release.mjs --arch x64 --version 1.4.6
node scripts/pack-linux-release.mjs --arch arm64 --version 1.4.6

# Windows 自包含包及三包共享载荷校验（Python 3）
node scripts/pack-windows-release.mjs --version 1.4.6
python scripts/verify-shell-parity.py --version 1.4.6

# 构建三平台独立协议端 Node 24 SEA 单可执行文件
node scripts/build-protocol-sea.mjs --target all --version 1.1.6

# 打包独立核心、三平台后端与桌面协议端
node scripts/pack-core.mjs --ver 1.3.32
node scripts/pack-desktop-protocol.mjs --version 1.1.6
node scripts/pack-platform-backend.mjs --platform qq --ver 1.3.33
node scripts/pack-platform-backend.mjs --platform bilibili --ver 1.3.32
node scripts/pack-platform-backend.mjs --platform douyin --ver 1.3.32

# 打包双角色 Electron 桌面控制台（Windows / Linux AppImage）
node scripts/pack-desktop.mjs
```

## 3. 发布前核对

```bash
node scripts/audit-release-units.mjs
python scripts/verify-shell-parity.py
```
