#!/usr/bin/env node
/**
 * [layer: tooling] 构建 Whale OneBot 独立协议端三平台 Node 24 SEA 单可执行文件（M3 / D292 / D295）。
 *
 * 产物目录：dist/protocol-v<version>/
 *   - whale-onebot-protocol-<version>-win-x64.exe   （内嵌纯自研 Win32 loader.node + 指向自身 exe 的 onebot-node-host.dll）
 *   - whale-onebot-protocol-<version>-linux-x64     （内嵌纯自研 Linux x64 原生扩展 + 18 个开源运行时 so）
 *   - whale-onebot-protocol-<version>-linux-arm64   （内嵌纯自研 Linux arm64 原生扩展 + 开源运行时 so）
 *   - 各产物对应 .sha256 与 RELEASE_MANIFEST.json
 *
 * 硬红线（D293 / P4-2）：严禁打入任何腾讯二进制（wrapper.node / QQNT.dll / 官方安装包）。
 * 用法：node scripts/build-protocol-sea.mjs [--target all|win-x64|linux-x64|linux-arm64] [--version 1.0.0]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argVal = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const pkgMeta = JSON.parse(fs.readFileSync(path.join(ROOT, 'protocol', 'package.json'), 'utf8'));
const version = argVal('version', pkgMeta.version || '1.0.0');
const targetArg = argVal('target', 'all');
const targets = targetArg === 'all' ? ['win-x64', 'linux-x64', 'linux-arm64'] : [targetArg];

const esbuildPkg = path.join(ROOT, 'linux', 'web-ui', 'node_modules', 'esbuild', 'lib', 'main.js');
const postjectPkg = path.join(ROOT, '.tools', 'sea-tools', 'node_modules', 'postject', 'dist', 'api.js');
if (!fs.existsSync(esbuildPkg)) throw new Error(`Missing esbuild: ${esbuildPkg}`);
if (!fs.existsSync(postjectPkg)) throw new Error(`Missing postject: ${postjectPkg}`);

const req = createRequire(import.meta.url);
const esbuild = req(esbuildPkg);
const { inject } = req(postjectPkg);

const outDir = path.join(ROOT, 'dist', `protocol-v${version}`);
fs.mkdirSync(outDir, { recursive: true });

const SAFE_LINUX_SO_PREFIXES = [
  'libX11', 'libXext', 'libxcb', 'libXau', 'libXdmcp',
  'libgcrypt', 'libgpg-error', 'libgnutls', 'libffi',
  'libgssapi_krb5', 'libkrb5', 'libk5crypto', 'libcom_err', 'libkeyutils',
  'liblber', 'libldap', 'libnghttp2', 'libp11-kit', 'libpsl',
  'librtmp', 'libsasl2', 'libtasn1', 'libnettle', 'libhogweed',
  'libidn2', 'libunistring', 'libgmp'
];
const toSoname = (name) => {
  const m = name.match(/^(.+\.so\.\d+)\..+$/);
  return m ? m[1] : name;
};

function collectLinuxRuntimeSoAssets(arch) {
  const assets = {};
  const addFromDir = (libDir) => {
    if (!fs.existsSync(libDir)) return;
    for (const f of fs.readdirSync(libDir)) {
      if (!f.includes('.so') || !SAFE_LINUX_SO_PREFIXES.some((p) => f.startsWith(p))) continue;
      const full = path.join(libDir, f);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile() || st.size < 4096) continue;
      const key = `lib/${toSoname(f)}`;
      if (!assets[key]) assets[key] = full;
    }
  };
  if (arch === 'x64') {
    const pkgsRoot = path.join(ROOT, '.tools', 'linux-runtime-deps', 'packages');
    if (fs.existsSync(pkgsRoot)) {
      for (const ent of fs.readdirSync(pkgsRoot, { withFileTypes: true })) {
        if (ent.isDirectory()) addFromDir(path.join(pkgsRoot, ent.name, 'extracted', 'usr', 'lib', 'x86_64-linux-gnu'));
      }
    }
  } else {
    const armCache = path.join(ROOT, '.tools', 'debian-arm64-runtime');
    if (fs.existsSync(armCache)) {
      const dir = fs.readdirSync(armCache)
        .filter((n) => /^libraries-/.test(n))
        .map((n) => path.join(armCache, n, 'lib'))
        .find((p) => fs.existsSync(p));
      if (dir) addFromDir(dir);
    }
  }
  return assets;
}

const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-protocol-sea-'));

try {
  // 1. 使用 esbuild 将独立协议端全部 ESM 源码 + ws 打包为单份 CJS 脚本（供 Node 24 SEA 内嵌）
  const bundleCjs = path.join(stageDir, 'protocol-bundle.cjs');
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'protocol-standalone.mjs')],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    outfile: bundleCjs,
    external: ['sharp', 'node:sea'],
    define: {
      'import.meta.url': '"file:///whale-onebot-protocol/protocol-standalone.mjs"',
      __WHALE_SEA_VERSION__: JSON.stringify(version)
    },
    logLevel: 'warning'
  });
  console.log(`[build-protocol-sea] bundled CJS (${(fs.statSync(bundleCjs).size / 1024).toFixed(1)} KB)`);

  const manifestEntries = [];

  for (const target of targets) {
    const isWin = target === 'win-x64';
    const linuxArch = target === 'linux-arm64' ? 'arm64' : 'x64';
    const exeName = isWin
      ? `whale-onebot-protocol-${version}-win-x64.exe`
      : `whale-onebot-protocol-${version}-${target}`;
    const outFile = path.join(outDir, exeName);

    // 2. 收集目标平台纯自研原生扩展 assets（严禁包含任何腾讯二进制）
    const assets = {};
    if (isWin) {
      // 为 SEA 改名后的 exe 专门编译 PE Forwarder 指向 <exeName>.<sym> 的 onebot-node-host.dll
      const seaWinNativeDir = path.join(stageDir, 'win-sea-native');
      execFileSync(process.execPath, [
        path.join(ROOT, 'scripts', 'build-windows-native.mjs'),
        '--out', seaWinNativeDir,
        '--host-module', exeName,
        '--dll-name', 'onebot-node-host.dll',
        '--force',
        '--skip-smoke'
      ], { stdio: 'inherit' });
      assets['native/loader.node'] = path.join(seaWinNativeDir, 'loader.node');
      assets['native/onebot-node-host.dll'] = path.join(seaWinNativeDir, 'onebot-node-host.dll');
    } else {
      const natDir = path.join(ROOT, 'linux', 'native', linuxArch);
      for (const f of ['loader.node', 'libonebot-node-host.so', 'libwhale-device.so']) {
        const p = path.join(natDir, f);
        if (!fs.existsSync(p)) throw new Error(`Missing Linux native binary for SEA: ${p}`);
        assets[`native/${f}`] = p;
      }
      Object.assign(assets, collectLinuxRuntimeSoAssets(linuxArch));
    }

    // 门禁断言：零腾讯二进制
    for (const [k, p] of Object.entries(assets)) {
      const base = path.basename(p).toLowerCase();
      if (['wrapper.node', 'qqnt.dll', 'qq.exe', 'lightquic.dll'].includes(base)) {
        throw new Error(`Forbidden Tencent binary in SEA assets: ${k} -> ${p}`);
      }
    }

    // 3. 生成 Node 24 SEA blob
    const blobPath = path.join(stageDir, `sea-${target}.blob`);
    const seaConfigPath = path.join(stageDir, `sea-config-${target}.json`);
    fs.writeFileSync(seaConfigPath, JSON.stringify({
      main: bundleCjs,
      output: blobPath,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
      assets
    }, null, 2), 'utf8');

    execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], { stdio: 'inherit' });

    // 4. 复制对应目标平台的精准 Node v24.20.0 二进制并注入 SEA blob
    const baseNodeBin = isWin
      ? (fs.existsSync(path.join(ROOT, '.tools', 'node-v24.20.0-win-x64', 'node.exe'))
        ? path.join(ROOT, '.tools', 'node-v24.20.0-win-x64', 'node.exe')
        : process.execPath)
      : path.join(ROOT, '.tools', `node-v24.20.0-linux-${linuxArch}`, 'bin', 'node');
    if (!fs.existsSync(baseNodeBin)) throw new Error(`Missing base Node v24.20.0 binary for ${target}: ${baseNodeBin}`);

    fs.copyFileSync(baseNodeBin, outFile);
    const blobBytes = fs.readFileSync(blobPath);
    await inject(outFile, 'NODE_SEA_BLOB', blobBytes, {
      sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
      overwrite: true
    });
    if (!isWin) {
      try { fs.chmodSync(outFile, 0o755); } catch {}
    }

    const sha = crypto.createHash('sha256').update(fs.readFileSync(outFile)).digest('hex');
    const bytes = fs.statSync(outFile).size;
    fs.writeFileSync(`${outFile}.sha256`, `${sha}  ${exeName}\n`, 'utf8');
    manifestEntries.push({
      target,
      file: exeName,
      bytes,
      sha256: sha,
      embeddedAssets: Object.keys(assets).sort()
    });
    console.log(`[build-protocol-sea] BUILT ${path.relative(ROOT, outFile)} (${(bytes / 1024 / 1024).toFixed(2)} MB, assets=${Object.keys(assets).length}) sha256=${sha.slice(0, 16)}...`);
  }

  fs.writeFileSync(path.join(outDir, 'RELEASE_MANIFEST.json'), JSON.stringify({
    name: 'whale-onebot-protocol',
    version,
    protocol: 'OneBot 11',
    license: 'AGPL-3.0-only',
    nodeVersion: 'v24.20.0',
    includesTencentBinaries: false,
    builtAt: new Date().toISOString(),
    artifacts: manifestEntries
  }, null, 2) + '\n', 'utf8');
} finally {
  fs.rmSync(stageDir, { recursive: true, force: true });
}
