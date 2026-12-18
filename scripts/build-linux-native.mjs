#!/usr/bin/env node
/**
 * [layer: tooling] 跨架构 Linux 原生扩展构建脚本（支持 --arch x64 | arm64）：
 * 在 Linux / WSL 2 下使用仓内 .tools/gcc-linux（或系统 g++/gcc）与 .tools/node-internals-v24.20.0 编译：
 *   1. libonebot-node-host.so（仅导出 qq_magic_napi_register + node::IsEnvironmentStopping 2 符号）
 *   2. loader.node（运行期按同目录解析 libonebot-node-host.so）
 *   3. libwhale-device.so（LD_PRELOAD 稳定设备身份层，默认屏蔽 WSL2/localhost）
 *
 * 用法（在 Linux/WSL2 下运行）：
 *   node scripts/build-linux-native.mjs [--arch x64|arm64] [--out linux/native/x64]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argVal = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const arch = argVal('arch', process.arch === 'arm64' ? 'arm64' : 'x64');
const force = args.includes('--force');
if (!['x64', 'arm64'].includes(arch)) throw new Error(`Unsupported --arch=${arch} (use x64 or arm64)`);
const outDir = path.resolve(ROOT, argVal('out', path.join('linux', 'native', arch)));
fs.mkdirSync(outDir, { recursive: true });

function isUpToDate(outFile, srcFiles) {
  if (force || !fs.existsSync(outFile)) return false;
  const outMtime = fs.statSync(outFile).mtimeMs;
  return srcFiles.every((f) => fs.existsSync(f) && fs.statSync(f).mtimeMs <= outMtime);
}

const nodeInternals = path.join(ROOT, '.tools', 'node-internals-v24.20.0');
const nodeIncDir = path.join(ROOT, '.tools', arch === 'arm64' ? 'node-v24.20.0-linux-arm64' : 'node-v24.20.0-linux-x64', 'include', 'node');
if (!fs.existsSync(path.join(nodeInternals, 'src', 'env-inl.h'))) {
  throw new Error(`Missing Node internals headers: ${nodeInternals}`);
}
if (!fs.existsSync(path.join(nodeIncDir, 'node_api.h'))) {
  throw new Error(`Missing Node include headers: ${nodeIncDir}`);
}

function findCompiler(kind) {
  const extRoot = path.join(ROOT, '.tools', arch === 'arm64' ? 'gcc-linux-arm64' : 'gcc-linux', 'extracted');
  const ext = path.join(extRoot, 'usr', 'bin');
  const probeEnv = compilerEnv(extRoot);
  const cands = arch === 'x64'
    ? (kind === 'cxx'
      ? [path.join(ext, 'x86_64-linux-gnu-g++-14'), path.join(ext, 'g++-14'), 'g++']
      : [path.join(ext, 'x86_64-linux-gnu-gcc-14'), path.join(ext, 'gcc-14'), 'gcc', path.join(ext, 'x86_64-linux-gnu-g++-14'), 'g++'])
    : (kind === 'cxx'
      ? [path.join(ext, 'aarch64-linux-gnu-g++-14'), 'aarch64-linux-gnu-g++']
      : [path.join(ext, 'aarch64-linux-gnu-gcc-14'), 'aarch64-linux-gnu-gcc', path.join(ext, 'aarch64-linux-gnu-g++-14'), 'aarch64-linux-gnu-g++']);
  for (const c of cands) {
    if (c.includes('/') && !fs.existsSync(c)) continue;
    try {
      execFileSync(c, ['--version'], { env: probeEnv, stdio: 'ignore' });
      return { bin: c, extRoot, asC: kind === 'cc' && /g\+\+/.test(path.basename(c)) };
    } catch {}
  }
  throw new Error(`No ${kind} compiler found for arch=${arch}`);
}

function compilerEnv(extRoot) {
  const env = { ...process.env };
  const x64GccRoot = path.join(ROOT, '.tools', 'gcc-linux', 'extracted');
  const libPaths = [
    path.join(extRoot, 'usr', 'lib', 'x86_64-linux-gnu'),
    path.join(extRoot, 'usr', 'lib'),
    path.join(extRoot, 'lib', 'x86_64-linux-gnu'),
    path.join(x64GccRoot, 'usr', 'lib', 'x86_64-linux-gnu'),
    path.join(x64GccRoot, 'usr', 'lib')
  ].filter((p) => fs.existsSync(p));
  if (libPaths.length) {
    env.LD_LIBRARY_PATH = [...libPaths, env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  }
  const binDir = path.join(extRoot, 'usr', 'bin');
  if (fs.existsSync(binDir)) env.PATH = `${binDir}:${env.PATH || ''}`;
  return env;
}

const cxx = findCompiler('cxx');
const cc = findCompiler('cc');
const env = compilerEnv(cxx.extRoot);
const isBundledGcc = cxx.bin.startsWith(cxx.extRoot);

function sysrootFlags() {
  if (!isBundledGcc) return [];
  const triple = arch === 'arm64' ? 'aarch64-linux-gnu' : 'x86_64-linux-gnu';
  const flags = ['-fno-use-linker-plugin'];
  const gccBase = path.join(cxx.extRoot, 'usr', 'lib', 'gcc', triple, '14');
  const libexec = path.join(cxx.extRoot, 'usr', 'libexec', 'gcc', triple, '14');
  if (fs.existsSync(libexec)) flags.push(`-B${libexec}`, `-B${gccBase}`);
  if (arch === 'arm64') {
    const sr = path.join(ROOT, '.tools', 'arm64-linux-sysroot', 'extracted');
    const gccCrossLib = path.join(cxx.extRoot, 'usr', 'lib', 'gcc-cross', triple, '14');
    const gccCrossExec = path.join(cxx.extRoot, 'usr', 'libexec', 'gcc-cross', triple, '14');
    if (fs.existsSync(gccCrossExec)) flags.push(`-B${gccCrossExec}`);
    if (fs.existsSync(gccCrossLib)) flags.push(`-B${gccCrossLib}`, `-L${gccCrossLib}`);
    const incDirs = [
      path.join(cxx.extRoot, 'usr', triple, 'include', 'c++', '14'),
      path.join(cxx.extRoot, 'usr', triple, 'include', 'c++', '14', triple),
      path.join(gccCrossLib, 'include'),
      path.join(gccCrossLib, 'include-fixed'),
      path.join(cxx.extRoot, 'usr', triple, 'include'),
      path.join(sr, 'usr', 'include', triple),
      path.join(sr, 'usr', 'include')
    ];
    for (const p of incDirs) {
      if (fs.existsSync(p)) flags.push('-isystem', p);
    }
    const libDirs = [
      path.join(cxx.extRoot, 'usr', triple, 'lib'),
      path.join(sr, 'usr', 'lib', triple),
      path.join(sr, 'lib', triple)
    ];
    for (const p of libDirs) {
      if (fs.existsSync(p)) flags.push(`-L${p}`, `-B${p}`);
    }
  } else {
    // 兼容 .tools/gcc-linux 与 .tools/tinycc-linux/{libc-headers,kernel-headers}
    const libcRoot = path.join(ROOT, '.tools', 'tinycc-linux', 'libc-headers');
    const kernRoot = path.join(ROOT, '.tools', 'tinycc-linux', 'kernel-headers');
    const incDirs = [
      path.join(cxx.extRoot, 'usr', 'include', 'c++', '14'),
      path.join(cxx.extRoot, 'usr', 'include', triple, 'c++', '14'),
      path.join(gccBase, 'include'),
      path.join(gccBase, 'include-fixed'),
      path.join(cxx.extRoot, 'usr', 'include', triple),
      path.join(cxx.extRoot, 'usr', 'include'),
      path.join(libcRoot, 'usr', 'include', triple),
      path.join(libcRoot, 'usr', 'include'),
      path.join(kernRoot, 'usr', 'include', triple),
      path.join(kernRoot, 'usr', 'include')
    ];
    for (const p of incDirs) {
      if (fs.existsSync(p)) flags.push('-isystem', p);
    }
    const libDirs = [
      gccBase,
      path.join(cxx.extRoot, 'usr', 'lib', triple),
      path.join(libcRoot, 'usr', 'lib', triple),
      '/usr/lib/x86_64-linux-gnu',
      '/lib/x86_64-linux-gnu'
    ];
    for (const p of libDirs) {
      if (fs.existsSync(p)) flags.push(`-L${p}`, `-B${p}`);
    }
  }
  return flags;
}

const mapFile = path.join(outDir, '.node-host-exports.map');
fs.writeFileSync(mapFile, `{
  global:
    qq_magic_napi_register;
    _ZN4node21IsEnvironmentStoppingEPN2v87IsolateE;
    NodeContextifyContextMetrics1;
    PerfTrace;
  local:
    *;
};\n`);

const commonSys = sysrootFlags();
const hostSo = path.join(outDir, 'libonebot-node-host.so');
const loaderNode = path.join(outDir, 'loader.node');
const deviceSo = path.join(outDir, 'libwhale-device.so');

const nodeIntIncludes = [
  `-I${path.join(ROOT, 'src', 'native')}`,
  `-I${path.join(nodeInternals, 'src')}`,
  `-I${path.join(nodeInternals, 'deps', 'v8', 'include')}`,
  `-I${path.join(nodeInternals, 'deps', 'uv', 'include')}`,
  `-I${path.join(nodeInternals, 'deps', 'simdjson')}`,
  `-I${path.join(nodeInternals, 'deps', 'uvwasi', 'include')}`,
  `-I${nodeIncDir}`
];

const arm64Libc = path.join(ROOT, '.tools', 'arm64-linux-sysroot', 'usr', 'aarch64-linux-gnu', 'lib', 'libc.so.6');
const linkTail = (isBundledGcc && arch === 'x64')
  ? ['-nodefaultlibs', '/lib/x86_64-linux-gnu/libc.so.6', '-Wl,-z,relro,-z,now']
  : (isBundledGcc && arch === 'arm64' && fs.existsSync(arm64Libc))
    ? ['-nodefaultlibs', arm64Libc, '-Wl,-z,relro,-z,now']
    : ['-Wl,-z,relro,-z,now'];

console.log(`[build-linux-native] arch=${arch} cxx=${cxx.bin}`);
const hostSrc = path.join(ROOT, 'src', 'native', 'node-host.cc');
if (isUpToDate(hostSo, [hostSrc])) {
  console.log(`[1/3] up-to-date ${path.relative(ROOT, hostSo)} (${fs.statSync(hostSo).size} B)`);
} else {
  execFileSync(cxx.bin, [
    ...commonSys,
    '-shared', '-fPIC', '-O2', '-std=gnu++20',
    '-fno-rtti', '-fno-exceptions', '-fvisibility=hidden',
    '-DNODE_WANT_INTERNALS=1', '-DV8_DEPRECATION_WARNINGS=0',
    '-DHAVE_SQLITE=1', '-DHAVE_AMARO=1', '-DHAVE_OPENSSL=1', '-DHAVE_INSPECTOR=1', '-DNODE_HAVE_I18N_SUPPORT=1',
    ...nodeIntIncludes,
    hostSrc,
    `-Wl,--version-script=${mapFile}`,
    ...linkTail,
    '-o', hostSo
  ], { env, stdio: 'inherit' });
  console.log(`[1/3] built ${path.relative(ROOT, hostSo)} (${fs.statSync(hostSo).size} B)`);
}
try { fs.unlinkSync(mapFile); } catch {}

const loaderSrc = path.join(ROOT, 'src', 'native', 'loader-bootstrap.cc');
if (isUpToDate(loaderNode, [loaderSrc])) {
  console.log(`[2/3] up-to-date ${path.relative(ROOT, loaderNode)} (${fs.statSync(loaderNode).size} B)`);
} else {
  execFileSync(cxx.bin, [
    ...commonSys,
    '-shared', '-fPIC', '-O2', '-std=gnu++17',
    `-I${nodeIncDir}`,
    loaderSrc,
    ...(isBundledGcc && arch === 'x64' ? [] : ['-ldl']),
    ...linkTail,
    '-o', loaderNode
  ], { env, stdio: 'inherit' });
  console.log(`[2/3] built ${path.relative(ROOT, loaderNode)} (${fs.statSync(loaderNode).size} B)`);
}

const defaultRel = arch === 'arm64' ? '6.1.0-28-arm64' : '6.1.0-28-amd64';
const deviceSrc = path.join(ROOT, 'src', 'native', 'device-identity.c');
if (isUpToDate(deviceSo, [deviceSrc])) {
  console.log(`[3/3] up-to-date ${path.relative(ROOT, deviceSo)} (${fs.statSync(deviceSo).size} B)`);
} else {
  execFileSync(cc.bin, [
    ...commonSys,
    '-shared', '-fPIC', '-O2',
    `-DWHALE_FAKE_REL="${defaultRel}"`,
    ...(cc.asC ? ['-x', 'c++', '-fno-rtti', '-fno-exceptions'] : []),
    deviceSrc,
    ...(cc.asC ? ['-x', 'none'] : []),
    ...(isBundledGcc && arch === 'x64' ? [] : ['-ldl']),
    ...linkTail,
    '-o', deviceSo
  ], { env, stdio: 'inherit' });
  console.log(`[3/3] built ${path.relative(ROOT, deviceSo)} (${fs.statSync(deviceSo).size} B)`);
}

// GLIBC 版本兼容门禁：确保 libwhale-device.so 不引入 GLIBC_2.37+（如 __isoc23_sscanf@GLIBC_2.38），
// 兼容 Debian 12 bookworm (glibc 2.36) / Ubuntu 22.04 (glibc 2.35) 与手机 proot 环境。
{
  const rawSo = fs.readFileSync(deviceSo);
  const forbidden = rawSo.toString('latin1').match(/GLIBC_2\.(?:3[7-9]|[4-9]\d)/g);
  if (forbidden && forbidden.length > 0) {
    throw new Error(`libwhale-device.so (${arch}) 引入了不兼容的高版本 GLIBC 符号: ${[...new Set(forbidden)].join(', ')}`);
  }
}

// 如果是当前架构 Linux，直接用精确 Node v24.20.0 烟测 dlopen(loader.node) 与 LD_PRELOAD(libwhale-device.so)
if (process.platform === 'linux' && ((arch === 'x64' && process.arch === 'x64') || (arch === 'arm64' && process.arch === 'arm64'))) {
  const pinnedNode = path.join(ROOT, '.tools', `node-v24.20.0-linux-${arch}`, 'bin', 'node');
  if (fs.existsSync(pinnedNode)) {
    const out = execFileSync(pinnedNode, [
      '-e',
      `const os=require('os'); const m={exports:{}}; process.dlopen(m, ${JSON.stringify(loaderNode)}, os.constants.dlopen.RTLD_NOW|os.constants.dlopen.RTLD_LOCAL); console.log(JSON.stringify(m.exports));`
    ], { encoding: 'utf8' }).trim();
    console.log(`[smoke] pinned node v24.20.0 dlopen(loader.node) -> ${out}`);
    if (!out.includes('"providerLoaded":true')) throw new Error('loader.node smoke check failed: ' + out);
  }
  const unameOut = execFileSync('uname', ['-n', '-r'], {
    encoding: 'utf8',
    env: { ...process.env, LD_PRELOAD: deviceSo, WHALE_FAKE_HOSTNAME: 'deb-x64-smoke123' }
  }).trim();
  console.log(`[smoke] LD_PRELOAD libwhale-device.so uname -n -r -> ${unameOut}`);
  if (!unameOut.includes('deb-x64-smoke123') || !unameOut.includes(defaultRel)) {
    throw new Error('libwhale-device.so smoke check failed: ' + unameOut);
  }
}
