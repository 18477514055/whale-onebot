# 从源码构建与打包

## 前置条件

- Node.js `v24.20.0`（或 `>= 24.0.0`）
- Linux 原生扩展构建：GCC 14（支持 x86_64 与 aarch64 交叉编译）+ Node v24 内部头文件
- Windows 原生扩展构建：Visual Studio 2022 / MSVC 14.44 + Windows 10/11 SDK + `node.lib`

## 1. 克隆并运行本地校验

```bash
git clone https://github.com/18477514055/whale-onebot.git
cd whale-onebot
npm ci --ignore-scripts
npm run check
npm test
```

## 2. 构建各端产物

```bash
# 构建 Linux 原生扩展（需在 Linux / WSL2 下执行）
node scripts/build-linux-native.mjs --arch x64
node scripts/build-linux-native.mjs --arch arm64

# 打包 Linux 自包含包（dist/whale-onebot-linux-{x64,arm64}-1.3.0.tar.gz）
node scripts/pack-linux-release.mjs --arch x64 --version 1.3.0
node scripts/pack-linux-release.mjs --arch arm64 --version 1.3.0

# 构建 Windows 原生扩展（需在 Windows x64 下执行）
node scripts/build-windows-native.mjs

# 打包 Windows 自包含包（dist/whale-onebot-win-x64-1.3.0.zip）
node scripts/pack-windows-release.mjs --version 1.3.0

# 构建三平台独立协议端 Node 24 SEA 单可执行文件（dist/protocol-v1.0.0/）
node scripts/build-protocol-sea.mjs --target all --version 1.0.0

# 打包双角色 Electron 桌面便携版（dist/desktop-v1.3.0/）
node scripts/pack-desktop.mjs
```

## 3. 公开树脱敏与发布前审计

```bash
node scripts/export-public-tree.mjs --out .tmp/public-export
node scripts/scan-public-tree.mjs .tmp/public-export
node scripts/check-secrets.mjs --strict
```
