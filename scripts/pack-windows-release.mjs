#!/usr/bin/env node
/**
 * [layer: tooling] 构建 Whale OneBot Windows x64 自包含免依赖 `.zip` 发行包（M2 / D292 / D294）。
 *
 * 产物：dist/whale-onebot-win-x64-<version>.zip
 * 内含：
 * - 精准匹配的官方 Node.js v24.20.0 Windows x64 运行时（runtime/node.exe）
 * - Windows 纯自研原生扩展（windows/native/x64/{onebot-node-host.dll, loader.node}）
 * - 完整 OneBot 11 协议端 + QQ 原生桥 + 多平台后端（src/ + Windows x64 根 node_modules）
 * - 跨端共享运行核（runtime-core/ + android/container-*.mjs + android/health/ + bili/binding）
 * - 宿主管家 Daemon + M2 纯 Node P2P 引擎 + Web SPA (dist/) + CLI（bin/whale.cmd, bin/whale.ps1）
 * - 内置 Agent 核心（input/agent-app/ + 生产依赖）
 *
 * 硬红线（D293 / P4-2）：严禁打入任何腾讯二进制（wrapper.node / QQNT.dll / 官方 exe / LightQuic.dll）。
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
const version = argVal('version', JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);

const distDir = path.join(ROOT, 'dist');
fs.mkdirSync(distDir, { recursive: true });
const bundleName = `whale-onebot-win-x64-${version}`;
const outZip = path.join(distDir, `${bundleName}.zip`);

const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-win-pkg-'));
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

function assertNoTencentBinaries(dir) {
  const forbidden = new Set(['wrapper.node', 'qqnt.dll', 'qq.exe', 'lightquic.dll', 'qbar.dll', 'broadcast_ipc.dll']);
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (forbidden.has(ent.name.toLowerCase())) {
        throw new Error(`Forbidden Tencent binary detected in Windows release bundle: ${path.relative(dir, full)}`);
      }
    }
  }
}

try {
  // 1. 嵌入精准 Node.js v24.20.0 Windows x64 二进制
  const toolsNode = path.join(ROOT, '.tools', 'node-v24.20.0-win-x64', 'node.exe');
  const nodeExeSrc = fs.existsSync(toolsNode) ? toolsNode : (process.platform === 'win32' ? process.execPath : '');
  if (!nodeExeSrc || !fs.existsSync(nodeExeSrc)) {
    throw new Error('Missing Windows Node.js v24.20.0 node.exe binary');
  }
  fs.mkdirSync(path.join(pkgDir, 'runtime'), { recursive: true });
  fs.copyFileSync(nodeExeSrc, path.join(pkgDir, 'runtime', 'node.exe'));

  // 2. 复制纯自研 Windows 原生扩展（绝不含 QQNT.dll）
  const winNativeRel = path.join('windows', 'native', 'x64');
  if (!copyIfExists(winNativeRel)) {
    throw new Error(`Missing Windows native binaries: ${winNativeRel} (run node scripts/build-windows-native.mjs first)`);
  }
  for (const bin of ['loader.node', 'onebot-node-host.dll']) {
    if (!fs.existsSync(path.join(pkgDir, winNativeRel, bin))) {
      throw new Error(`Missing required Windows native binary: ${winNativeRel}/${bin}`);
    }
  }

  // 3. 复制共享运行核、宿主管家、P2P、CLI、Web SPA dist、协议端源码
  copyIfExists('linux/daemon');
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
  copyIfExists('src', 'src', (p) => {
    const rel = path.relative(path.join(ROOT, 'src'), p).replace(/\\/g, '/');
    if (!rel) return true;
    if (/\.(node|so|dll|exe|deb)$/i.test(rel)) return false;
    return true;
  });
  for (const meta of ['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    copyIfExists(meta);
  }

  // 4. 装配 Windows x64 根生产依赖（ws + sharp + @img/sharp-win32-x64 + @img/colour）
  const rootNmDst = path.join(pkgDir, 'node_modules');
  fs.mkdirSync(rootNmDst, { recursive: true });
  for (const mod of ['ws', 'sharp', 'detect-libc', 'semver']) {
    const src = path.join(ROOT, 'node_modules', mod);
    if (!fs.existsSync(src)) throw new Error(`Missing root node_module: ${mod}`);
    fs.cpSync(src, path.join(rootNmDst, mod), { recursive: true });
  }
  fs.mkdirSync(path.join(rootNmDst, '@img'), { recursive: true });
  for (const imgMod of ['colour', 'sharp-win32-x64']) {
    const src = path.join(ROOT, 'node_modules', '@img', imgMod);
    if (!fs.existsSync(src)) throw new Error(`Missing Windows sharp native module: @img/${imgMod}`);
    fs.cpSync(src, path.join(rootNmDst, '@img', imgMod), { recursive: true });
  }

  // 5. 复制内置 Agent 核心（含生产依赖，不含用户数据/sqlite/devDependencies）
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
  if (!agentNmSrc) throw new Error(`Missing agent-app production node_modules (expected ${agentProdNm})`);
  fs.cpSync(agentNmSrc, path.join(pkgDir, 'input', 'agent-app', 'node_modules'), { recursive: true });

  // 6. 生成 Windows 启动封装器（bin/whale.cmd、bin/whale.ps1、start-whale.cmd）
  fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'bin', 'whale.cmd'), [
    '@echo off',
    'setlocal',
    'for %%I in ("%~dp0..") do set "ROOT=%%~fI"',
    'set "WHALE_RUNTIME=windows"',
    'set "WHALE_PROJECT_DIR=%ROOT%"',
    'set "WHALE_NATIVE_DIR=%ROOT%\\windows\\native\\x64"',
    'if not defined WHALE_HOME set "WHALE_HOME=%LOCALAPPDATA%\\whale-onebot"',
    '"%ROOT%\\runtime\\node.exe" "%ROOT%\\linux\\cli\\whale.mjs" %*',
    ''
  ].join('\r\n'), 'utf8');

  fs.writeFileSync(path.join(pkgDir, 'bin', 'whale.ps1'), [
    '$ErrorActionPreference = "Stop"',
    '$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path',
    '$env:WHALE_RUNTIME = "windows"',
    '$env:WHALE_PROJECT_DIR = $Root',
    '$env:WHALE_NATIVE_DIR = Join-Path $Root "windows\\native\\x64"',
    'if (-not $env:WHALE_HOME) { $env:WHALE_HOME = Join-Path $env:LOCALAPPDATA "whale-onebot" }',
    '& (Join-Path $Root "runtime\\node.exe") (Join-Path $Root "linux\\cli\\whale.mjs") @args',
    ''
  ].join('\r\n'), 'utf8');

  fs.writeFileSync(path.join(pkgDir, 'start-whale.cmd'), [
    '@echo off',
    'setlocal',
    'call "%~dp0bin\\whale.cmd" daemon %*',
    ''
  ].join('\r\n'), 'utf8');

  fs.writeFileSync(path.join(pkgDir, 'BUNDLE_MANIFEST.json'), JSON.stringify({
    name: 'whale-onebot-win-x64',
    version,
    platform: 'win32',
    arch: 'x64',
    nodeVersion: 'v24.20.0',
    protocolVersion: (() => {
      try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'protocol', 'package.json'), 'utf8')).version; }
      catch { return 'unknown'; }
    })(),
    builtinCoreVersion: (() => {
      // 内置核心有自己的版本线（P14 R3），从最新已打的核心 zip 读，不写死
      try {
        const zips = fs.readdirSync(path.join(ROOT, 'dist'))
          .filter((n) => /^bot-core-[\d.]+\.zip$/.test(n))
          .map((n) => n.replace(/^bot-core-|\.zip$/g, ''))
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        return zips[zips.length - 1] || 'unknown';
      } catch { return 'unknown'; }
    })(),
    includesTencentBinaries: false,
    builtAt: new Date().toISOString()
  }, null, 2) + '\n', 'utf8');

  // 7. 安全门禁：绝不含腾讯二进制或静态 QQNT.dll
  assertNoTencentBinaries(pkgDir);

  // 8. 打包 .zip（Windows 原生 tar.exe -a -cf 支持标准 ZIP 且速度极快）
  fs.rmSync(outZip, { force: true });
  execFileSync(process.platform === 'win32' ? 'tar.exe' : 'zip', process.platform === 'win32'
    ? ['-a', '-cf', outZip, '-C', stageRoot, bundleName]
    : ['-qr', outZip, bundleName], { cwd: stageRoot, stdio: 'inherit' });

  const size = fs.statSync(outZip).size;
  const sha = crypto.createHash('sha256').update(fs.readFileSync(outZip)).digest('hex');
  fs.writeFileSync(`${outZip}.sha256`, `${sha}  ${path.basename(outZip)}\n`);
  console.log(`[pack-windows-release] BUILT ${path.relative(ROOT, outZip)} (${(size / 1024 / 1024).toFixed(2)} MB) sha256=${sha.slice(0, 16)}...`);
} finally {
  fs.rmSync(stageRoot, { recursive: true, force: true });
}
