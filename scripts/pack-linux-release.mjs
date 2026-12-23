#!/usr/bin/env node
/**
 * [layer: tooling] 构建 Whale OneBot Linux 自包含免依赖 `.tar.gz` 发行包（M1 / D292 / D294）。
 *
 * 产物：dist/whale-onebot-linux-<arch>-<version>.tar.gz
 * 内含：
 * - 精准匹配的官方 Node.js v24.20.0 Linux 运行时（runtime/bin/node）
 * - Linux 自研原生扩展（linux/native/<arch>/{libonebot-node-host.so,loader.node,libwhale-device.so}）
 * - 完整 OneBot 11 协议端 + QQ 原生桥 + 多平台后端（src/ + 目标架构根 node_modules）
 * - 跨端共享运行核（runtime-core/ + android/container-*.mjs + android/health/ + android/bili-protocol-host.mjs + android/binding-host.mjs）
 * - Linux 宿主管家 Daemon + M2 纯 Node P2P 引擎 + M3 Web SPA (dist/) + CLI (bin/whale)
 * - 内置 Agent 核心（input/agent-app/ + 生产依赖）与一键安装脚本 install.sh（支持注册 systemd --user）
 *
 * 硬红线（D293 / P4-2）：严禁打入任何腾讯二进制（wrapper.node / QQNT.dll / 官方 .deb）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argVal = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const arch = argVal('arch', 'x64');
// ★ 版本号必须从真源读，不许写死（P14 §三.2：版本号归属该单元，跟着源码走）。
//   历史事故：这里曾硬编码 '1.3.0'，根 package.json 升到 1.3.1 后产物名仍是 1.3.0。
const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = argVal('version', rootPkg.version);
if (!['x64', 'arm64'].includes(arch)) throw new Error(`Unsupported --arch=${arch}`);

const distDir = path.join(ROOT, 'dist');
fs.mkdirSync(distDir, { recursive: true });
const bundleName = `whale-onebot-linux-${arch}-${version}`;
const outTarGz = path.join(distDir, `${bundleName}.tar.gz`);

const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-linux-pkg-'));
const pkgDir = path.join(stageRoot, bundleName);
fs.mkdirSync(pkgDir, { recursive: true });

function copyIfExists(relSrc, relDst = relSrc, filter = null) {
  const src = path.join(ROOT, relSrc);
  const dst = path.join(pkgDir, relDst);
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, {
    recursive: true,
    filter: filter || ((p) => !p.includes('node_modules') && !p.endsWith('.log'))
  });
  return true;
}

function extractNpmTgz(tgzFile, destPackageDir) {
  if (!fs.existsSync(tgzFile)) throw new Error(`Missing sharp Linux tarball: ${tgzFile}`);
  const tmpExtract = fs.mkdtempSync(path.join(stageRoot, 'tgz-'));
  execFileSync('tar', ['-xzf', tgzFile, '-C', tmpExtract], { stdio: 'pipe' });
  const unpackedPkg = path.join(tmpExtract, 'package');
  if (!fs.existsSync(unpackedPkg)) throw new Error(`Invalid npm tarball (missing package/): ${tgzFile}`);
  fs.mkdirSync(path.dirname(destPackageDir), { recursive: true });
  fs.rmSync(destPackageDir, { recursive: true, force: true });
  fs.cpSync(unpackedPkg, destPackageDir, { recursive: true });
  fs.rmSync(tmpExtract, { recursive: true, force: true });
}

function assertNoTencentBinaries(dir) {
  const forbidden = new Set(['wrapper.node', 'qqnt.dll', 'qq.exe', 'lightquic.dll']);
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (forbidden.has(ent.name.toLowerCase())) {
        throw new Error(`Forbidden Tencent binary detected in release bundle: ${path.relative(dir, full)}`);
      }
    }
  }
}

try {
  // 1. 嵌入精准 Node v24.20.0 Linux 运行时二进制 + wrapper.node 所需最小开源共享库（runtime/lib）
  const nodeBinSrc = path.join(ROOT, '.tools', `node-v24.20.0-linux-${arch}`, 'bin', 'node');
  if (!fs.existsSync(nodeBinSrc)) throw new Error(`Missing bundled Node binary: ${nodeBinSrc}`);
  fs.mkdirSync(path.join(pkgDir, 'runtime', 'bin'), { recursive: true });
  fs.copyFileSync(nodeBinSrc, path.join(pkgDir, 'runtime', 'bin', 'node'));
  try { fs.chmodSync(path.join(pkgDir, 'runtime', 'bin', 'node'), 0o755); } catch {}

  // 嵌入开源 Debian 运行时依赖（libX11/libxcb/libXext/libgcrypt/libgpg-error 等），避免无头服务器/容器缺库
  const runtimeLibDst = path.join(pkgDir, 'runtime', 'lib');
  fs.mkdirSync(runtimeLibDst, { recursive: true });
  const SAFE_RUNTIME_SO_PREFIXES = [
    'libX11', 'libXext', 'libxcb', 'libXau', 'libXdmcp',
    'libgcrypt', 'libgpg-error', 'libgnutls', 'libffi',
    'libgssapi_krb5', 'libkrb5', 'libk5crypto', 'libcom_err', 'libkeyutils',
    'liblber', 'libldap', 'libnghttp2', 'libp11-kit', 'libpsl',
    'librtmp', 'libsasl2', 'libtasn1', 'libnettle', 'libhogweed',
    'libidn2', 'libunistring', 'libgmp'
  ];
  const isSafeRuntimeSo = (name) => name.includes('.so') && SAFE_RUNTIME_SO_PREFIXES.some((p) => name.startsWith(p));
  const toSoname = (name) => {
    const m = name.match(/^(.+\.so\.\d+)\..+$/);
    return m ? m[1] : name;
  };
  let bundledSoCount = 0;
  const copySoDir = (libDir) => {
    if (!fs.existsSync(libDir)) return;
    for (const f of fs.readdirSync(libDir)) {
      if (!isSafeRuntimeSo(f)) continue;
      const srcFile = path.join(libDir, f);
      let stat;
      try { stat = fs.statSync(srcFile); } catch { continue; }
      // 跳过空文件或非实体大文件（WSL symlink 在 Windows 侧 statSync 可能为 0 字节或失败）
      if (!stat.isFile() || stat.size < 4096) continue;
      const soname = toSoname(f);
      const dstFile = path.join(runtimeLibDst, soname);
      if (!fs.existsSync(dstFile)) {
        fs.copyFileSync(srcFile, dstFile);
        bundledSoCount++;
      }
    }
  };
  if (arch === 'x64') {
    const pkgsRoot = path.join(ROOT, '.tools', 'linux-runtime-deps', 'packages');
    if (fs.existsSync(pkgsRoot)) {
      for (const pkgEnt of fs.readdirSync(pkgsRoot, { withFileTypes: true })) {
        if (!pkgEnt.isDirectory()) continue;
        copySoDir(path.join(pkgsRoot, pkgEnt.name, 'extracted', 'usr', 'lib', 'x86_64-linux-gnu'));
      }
    }
  } else {
    const armCache = path.join(ROOT, '.tools', 'debian-arm64-runtime');
    if (fs.existsSync(armCache)) {
      const libDirCand = fs.readdirSync(armCache)
        .filter((n) => /^libraries-/.test(n))
        .map((n) => path.join(armCache, n, 'lib'))
        .find((p) => fs.existsSync(p));
      if (libDirCand) copySoDir(libDirCand);
    }
  }
  if (bundledSoCount === 0) {
    console.warn(`[pack-linux-release] WARN: no bundled runtime/lib shared libs found for arch=${arch}`);
  }

  // 2. 复制自研原生扩展 + 跨端共享核 + Linux Daemon/P2P/CLI + 已编译 Web SPA dist
  const nativeArchDir = path.join('linux', 'native', arch);
  if (!copyIfExists(nativeArchDir)) throw new Error(`Missing Linux native binaries: ${nativeArchDir}`);
  for (const bin of ['loader.node', 'libonebot-node-host.so', 'libwhale-device.so']) {
    if (!fs.existsSync(path.join(pkgDir, nativeArchDir, bin))) {
      throw new Error(`Missing required native binary in bundle: ${nativeArchDir}/${bin}`);
    }
  }
  copyIfExists('linux/daemon');
copyIfExists('linux/split-gui');
  copyIfExists('linux/p2p');
  copyIfExists('linux/cli');
  copyIfExists('linux/web-ui/dist');
  for (const kind of ['plugins', 'mcp', 'skills']) {
    if (!copyIfExists(`market/${kind}/index.json`)) throw new Error(`Missing extension catalog: ${kind}`);
  }
  copyIfExists('runtime-core');
  copyIfExists('scripts/verify-login-run.mjs');
  copyIfExists('android/app/assets/core-release-pin.json');
  copyIfExists('android/health');
  for (const f of ['container-bot.mjs', 'container-watchdog.mjs', 'container-health-writer.mjs', 'bili-protocol-host.mjs', 'binding-host.mjs']) {
    copyIfExists(path.join('android', f));
  }

  // 3. 复制完整协议端与多平台源码（src/ + 根 package.json + LICENSE/THIRD_PARTY_NOTICES）
  copyIfExists('src', 'src', (p) => {
    const rel = path.relative(path.join(ROOT, 'src'), p).replace(/\\/g, '/');
    if (!rel) return true;
    // 排除源码目录下的二进制残留
    if (/\.(node|so|dll|exe|deb)$/i.test(rel)) return false;
    return true;
  });
  for (const meta of ['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    copyIfExists(meta);
  }

  // 4. 装配目标 Linux 架构的根生产依赖（ws + sharp + @img/colour + 精准平台 sharp/libvips）
  const rootNmDst = path.join(pkgDir, 'node_modules');
  fs.mkdirSync(rootNmDst, { recursive: true });
  for (const mod of ['ws', 'sharp', 'detect-libc', 'semver']) {
    const src = path.join(ROOT, 'node_modules', mod);
    if (!fs.existsSync(src)) throw new Error(`Missing root node_module: ${mod}`);
    fs.cpSync(src, path.join(rootNmDst, mod), { recursive: true });
  }
  const colourSrc = path.join(ROOT, 'node_modules', '@img', 'colour');
  if (fs.existsSync(colourSrc)) {
    fs.mkdirSync(path.join(rootNmDst, '@img'), { recursive: true });
    fs.cpSync(colourSrc, path.join(rootNmDst, '@img', 'colour'), { recursive: true });
  }
  const sharpDir = path.join(ROOT, '.tools', 'sharp-linux-packages');
  if (arch === 'x64') {
    extractNpmTgz(path.join(sharpDir, 'img-sharp-linux-x64-0.35.5.tgz'), path.join(rootNmDst, '@img', 'sharp-linux-x64'));
    extractNpmTgz(path.join(sharpDir, 'img-sharp-libvips-linux-x64-1.3.4.tgz'), path.join(rootNmDst, '@img', 'sharp-libvips-linux-x64'));
  } else {
    extractNpmTgz(path.join(sharpDir, 'sharp-linux-arm64-0.35.5.tgz'), path.join(rootNmDst, '@img', 'sharp-linux-arm64'));
    extractNpmTgz(path.join(sharpDir, 'sharp-libvips-linux-arm64-1.3.4.tgz'), path.join(rootNmDst, '@img', 'sharp-libvips-linux-arm64'));
  }

  // 5. 复制内置 Agent 核心（含生产依赖，不含用户私密数据/sqlite/devDependencies）
  copyIfExists('input/agent-app', 'input/agent-app', (p) => {
    const base = path.basename(p);
    if (base === 'data' || base === '.git' || base === 'node_modules' || base === 'sessions' || base === 'logs' || base.endsWith('.sqlite') || base.endsWith('.db')) {
      return false;
    }
    return true;
  });
  const agentProdNm = path.join(ROOT, '.tools', 'agent-app-prod-modules', 'node_modules');
  const agentLocalNm = path.join(ROOT, 'input', 'agent-app', 'node_modules');
  const agentNmSrc = fs.existsSync(agentProdNm) ? agentProdNm : (fs.existsSync(agentLocalNm) ? agentLocalNm : '');
  if (!agentNmSrc) {
    throw new Error(`Missing agent-app production node_modules (expected ${agentProdNm})`);
  }
  fs.cpSync(agentNmSrc, path.join(pkgDir, 'input', 'agent-app', 'node_modules'), { recursive: true });

  // 6. 生成 bin/whale 启动封装器与 install.sh 一键安装脚本（强制 Unix LF）
  fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true });
  const whaleSh = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'SCRIPT_PATH="$(readlink -f "$0" 2>/dev/null || echo "$0")"',
    'ROOT="$(cd "$(dirname "$SCRIPT_PATH")/.." && pwd)"',
    'export WHALE_RUNTIME=linux',
    'export WHALE_PROJECT_DIR="$ROOT"',
    `export WHALE_NATIVE_DIR="$ROOT/linux/native/${arch}"`,
    'export WHALE_RUNTIME_LIB_DIR="$ROOT/runtime/lib"',
    'export WHALE_HOME="${WHALE_HOME:-$HOME/.local/share/whale-onebot}"',
    'exec "$ROOT/runtime/bin/node" "$ROOT/linux/cli/whale.mjs" "$@"',
    ''
  ].join('\n');
  fs.writeFileSync(path.join(pkgDir, 'bin', 'whale'), whaleSh, { encoding: 'utf8', mode: 0o755 });

  const installSh = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'SCRIPT_PATH="$(readlink -f "$0" 2>/dev/null || echo "$0")"',
    'ROOT="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"',
    'chmod +x "$ROOT/runtime/bin/node" "$ROOT/bin/whale"',
    'export WHALE_RUNTIME=linux',
    'export WHALE_PROJECT_DIR="$ROOT"',
    `export WHALE_NATIVE_DIR="$ROOT/linux/native/${arch}"`,
    'export WHALE_RUNTIME_LIB_DIR="$ROOT/runtime/lib"',
    'export WHALE_HOME="${WHALE_HOME:-$HOME/.local/share/whale-onebot}"',
    'mkdir -p "$WHALE_HOME"',
    '"$ROOT/bin/whale" doctor || true',
    '"$ROOT/bin/whale" service install "$@" || true',
    'echo "[whale-onebot] 安装完成。可执行 $ROOT/bin/whale qq-install 安装官方 QQ，随后 $ROOT/bin/whale daemon 或 systemctl --user start whale-onebot.service"',
    ''
  ].join('\n');
  fs.writeFileSync(path.join(pkgDir, 'install.sh'), installSh, { encoding: 'utf8', mode: 0o755 });

  // ★ 各部件版本一律从真源读（P14 §三.2），不写死 —— 否则清单里的版本会和产物对不上。
  const protocolVer = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'protocol', 'package.json'), 'utf8')).version; }
    catch { return 'unknown'; }
  })();
  const builtinCoreVer = (() => {
    // 内置核心版本以最新已打的核心 zip 名为准（核心有自己的版本线，见 P14 R3）
    try {
      const zips = fs.readdirSync(path.join(ROOT, 'dist'))
        .filter((n) => /^bot-core-[\d.]+\.zip$/.test(n))
        .map((n) => n.replace(/^bot-core-|\.zip$/g, ''))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      return zips[zips.length - 1] || 'unknown';
    } catch { return 'unknown'; }
  })();

  fs.writeFileSync(path.join(pkgDir, 'BUNDLE_MANIFEST.json'), JSON.stringify({
    name: 'whale-onebot-linux',
    version,
    arch,
    nodeVersion: 'v24.20.0',
    protocolVersion: protocolVer,
    builtinCoreVersion: builtinCoreVer,
    includesTencentBinaries: false,
    builtAt: new Date().toISOString()
  }, null, 2) + '\n', 'utf8');

  // 7. 安全门禁：确认包内零腾讯二进制
  assertNoTencentBinaries(pkgDir);

  // 8. 打包 tar.gz（在 Windows 上优先通过 WSL tar 保留精确 Unix 可执行权限位，否则回退 bsdtar）
  let packedWithWsl = false;
  if (process.platform === 'win32') {
    try {
      const toWsl = (p) => {
        const resolved = path.resolve(p).replace(/\\/g, '/');
        const m = resolved.match(/^([A-Za-z]):\/(.*)$/);
        return m ? `/mnt/${m[1].toLowerCase()}/${m[2]}` : resolved;
      };
      const wslStage = toWsl(stageRoot);
      const wslOut = toWsl(outTarGz);
      execFileSync('wsl', [
        '-d', 'Debian', '--', 'bash', '-lc',
        `chmod 0755 '${wslStage}/${bundleName}/runtime/bin/node' '${wslStage}/${bundleName}/bin/whale' '${wslStage}/${bundleName}/install.sh' && tar --owner=0 --group=0 --numeric-owner -czf '${wslOut}' -C '${wslStage}' '${bundleName}'`
      ], { stdio: 'inherit' });
      packedWithWsl = true;
    } catch {
      packedWithWsl = false;
    }
  }
  if (!packedWithWsl) {
    execFileSync('tar', ['-czf', outTarGz, '-C', stageRoot, bundleName], { stdio: 'inherit' });
  }

  const size = fs.statSync(outTarGz).size;
  const sha = crypto.createHash('sha256').update(fs.readFileSync(outTarGz)).digest('hex');
  fs.writeFileSync(`${outTarGz}.sha256`, `${sha}  ${path.basename(outTarGz)}\n`);
  console.log(`[pack-linux-release] BUILT ${path.relative(ROOT, outTarGz)} (${(size / 1024 / 1024).toFixed(2)} MB) sha256=${sha.slice(0, 16)}... (unixModes=${packedWithWsl ? 'wsl-tar' : 'host-tar'})`);
} finally {
  fs.rmSync(stageRoot, { recursive: true, force: true });
}
