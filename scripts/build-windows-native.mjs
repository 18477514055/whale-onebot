#!/usr/bin/env node
/**
 * [layer: tooling] Windows x64 原生扩展构建脚本（M2）：
 * 使用仓内离线 MSVC (.tools/msvc-windows) 与精准 Node v24.20.0 头文件/导入库编译：
 *   1. windows/native/x64/onebot-node-host.dll（纯自研：2 个原创接口 + 指向 node.exe 的标准 N-API/libuv/V8 导出转发器）
 *   2. windows/native/x64/loader.node（Win32 预加载器：运行期以 QQNT.dll 名加载自研宿主并注册 QQ DLL 搜索路径）
 *
 * 硬红线（D293 / P4-2）：仓库与产物内绝不含任何腾讯二进制，亦不产出名为 QQNT.dll 的静态文件。
 * 用法：node scripts/build-windows-native.mjs [--out windows/native/x64] [--force]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectPE } from './inspect-pe.mjs';

if (process.platform !== 'win32') {
  throw new Error('build-windows-native.mjs must be run on Windows x64');
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argVal = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const force = args.includes('--force');
const skipSmoke = args.includes('--skip-smoke');
const hostModule = argVal('host-module', 'node.exe');
const dllName = argVal('dll-name', 'onebot-node-host.dll');
const outDir = path.resolve(ROOT, argVal('out', path.join('windows', 'native', 'x64')));
fs.mkdirSync(outDir, { recursive: true });

function findOneFile(dir, fileName, predicate = () => true) {
  const matches = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    if (!fs.existsSync(cur)) continue;
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.name.toLowerCase() === fileName.toLowerCase() && predicate(full)) matches.push(full);
    }
  }
  if (matches.length !== 1) {
    throw new Error(`Expected 1 match for ${fileName} under ${dir}, found ${matches.length}`);
  }
  return matches[0];
}

// 1. 定位离线 MSVC 14.44 + Windows SDK 10.0.26100 + Node v24.20.0
const msvcRoot = path.join(ROOT, '.tools', 'msvc-windows');
const vcVersionsDir = path.join(msvcRoot, 'toolchain', 'VC', 'Tools', 'MSVC');
const vcDir = path.join(vcVersionsDir, fs.readdirSync(vcVersionsDir)[0]);
const binDir = path.join(vcDir, 'bin', 'Hostx64', 'x64');
const clExe = path.join(binDir, 'cl.exe');
const linkExe = path.join(binDir, 'link.exe');
const libExe = path.join(binDir, 'lib.exe');

const sdkInc = path.join(msvcRoot, 'extracted', 'microsoft.windows.sdk.cpp');
const sdkLib = path.join(msvcRoot, 'extracted', 'microsoft.windows.sdk.cpp.x64');
const umInc = path.dirname(findOneFile(sdkInc, 'Windows.h'));
const ucrtInc = path.dirname(findOneFile(sdkInc, 'stdio.h'));
const sharedInc = path.dirname(findOneFile(sdkInc, 'guiddef.h', (p) => path.basename(path.dirname(p)).toLowerCase() === 'shared'));
const umLib = path.dirname(findOneFile(sdkLib, 'kernel32.lib', (p) => path.basename(path.dirname(p)).toLowerCase() === 'x64'));
const crtLib = path.dirname(findOneFile(sdkLib, 'ucrt.lib', (p) => path.basename(path.dirname(p)).toLowerCase() === 'x64' && path.basename(path.dirname(path.dirname(p))).toLowerCase() === 'ucrt'));

const nodeInternals = path.join(ROOT, '.tools', 'node-internals-v24.20.0');
const nodeIncDir = path.join(ROOT, '.tools', 'node-v24.20.0-linux-x64', 'include', 'node');
const nodeLib = path.join(ROOT, '.tools', 'node-v24.20.0-win-x64', 'node.lib');
const nodeSimdjson = path.join(ROOT, '.tools', 'node-simdjson-win32');

for (const req of [clExe, linkExe, nodeLib, path.join(nodeInternals, 'src', 'env-inl.h'), path.join(nodeIncDir, 'node_api.h')]) {
  if (!fs.existsSync(req)) throw new Error(`Missing build prerequisite: ${req}`);
}

const cleanEnv = { ...process.env };
for (const k of ['INCLUDE', 'LIB', 'CL', '_CL_', 'LINK', '_LINK_']) delete cleanEnv[k];
cleanEnv.PATH = `${binDir};${cleanEnv.PATH || ''}`;

function isUpToDate(outFile, srcs) {
  if (force || !fs.existsSync(outFile)) return false;
  const outMtime = fs.statSync(outFile).mtimeMs;
  return srcs.every((s) => fs.existsSync(s) && fs.statSync(s).mtimeMs <= outMtime);
}

// 2. 从当前 Node v24.20.0 node.exe 导出表动态生成 .def Forwarder 清单
const nodePe = inspectPE(fs.readFileSync(process.execPath));
const nodeExports = new Set(
  (nodePe.exports?.entries || [])
    .flatMap((e) => (e.names || []).map((n) => (typeof n === 'string' ? n : n?.name)))
    .filter(Boolean)
);
const forwarded = [...nodeExports]
  .filter((name) =>
    name.startsWith('napi_') ||
    name.startsWith('node_api_') ||
    name.startsWith('uv_') ||
    name === '?GetCurrent@Isolate@v8@@SAPEAV12@XZ'
  )
  .sort();
if (!nodeExports.has('napi_call_function') || !nodeExports.has('uv_run') || !nodeExports.has('?GetCurrent@Isolate@v8@@SAPEAV12@XZ')) {
  throw new Error('Current node.exe is missing expected N-API / libuv / V8 exports');
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-win-native-'));
const hostDll = path.join(outDir, dllName);
const loaderNode = path.join(outDir, 'loader.node');

try {
  const hostSrc = path.join(ROOT, 'src', 'native', 'node-host-win32.cc');
  const hostHdr = path.join(ROOT, 'src', 'native', 'node-host.h');
  const loaderSrc = path.join(ROOT, 'src', 'native', 'loader-bootstrap-win32.cc');

  const commonIncludes = [
    `/I${path.join(vcDir, 'include')}`,
    `/I${umInc}`,
    `/I${ucrtInc}`,
    `/I${sharedInc}`
  ];
  const commonLibs = [
    `/LIBPATH:${path.join(vcDir, 'lib', 'x64')}`,
    `/LIBPATH:${umLib}`,
    `/LIBPATH:${crtLib}`
  ];

  // 若 --host-module 不是 node.exe（例如 SEA 单可执行文件 whale-onebot-protocol-1.0.0-win-x64.exe），
  // 用 lib.exe 生成导入模块名为 hostModule 的精确导入库，避免 loader.node / onebot-node-host.dll
  // 静态导入外部 node.exe 导致双 V8 实例冲突（0xC0000005）。
  let targetHostLib = nodeLib;
  if (hostModule.toLowerCase() !== 'node.exe') {
    const allNodeSyms = [...nodeExports].sort();
    const hostDef = path.join(workDir, 'sea-host-import.def');
    const hostLibOut = path.join(workDir, 'sea-host-import.lib');
    fs.writeFileSync(hostDef, [
      `NAME "${hostModule}"`,
      'EXPORTS',
      ...allNodeSyms.map((s) => `  ${s}`)
    ].join('\r\n') + '\r\n', 'utf8');
    execFileSync(libExe, ['/nologo', '/MACHINE:X64', `/DEF:${hostDef}`, `/OUT:${hostLibOut}`], {
      env: cleanEnv, cwd: workDir, stdio: 'inherit'
    });
    targetHostLib = hostLibOut;
  }

  // 3. 编译 onebot-node-host.dll（静态链接 CRT /MT，零外部 VC++ Redist 依赖！）
  if (isUpToDate(hostDll, [hostSrc, hostHdr])) {
    console.log(`[1/2] up-to-date ${path.relative(ROOT, hostDll)} (${fs.statSync(hostDll).size} B)`);
  } else {
    const defLines = [
      'EXPORTS',
      '  qq_magic_napi_register',
      '  ?IsEnvironmentStopping@node@@YA_NPEAVIsolate@v8@@@Z',
      ...forwarded.map((sym) => `  ${sym}=${hostModule}.${sym}`)
    ];
    const defFile = path.join(workDir, 'onebot-node-host.def');
    fs.writeFileSync(defFile, defLines.join('\r\n') + '\r\n', 'utf8');

    const hostObj = path.join(workDir, 'node-host-win32.obj');
    const simdjsonSrc = path.join(nodeSimdjson, 'simdjson.cpp');
    const simdjsonObj = path.join(workDir, 'simdjson.obj');
    const nodeIntInc = [
      `/I${path.join(ROOT, 'src', 'native')}`,
      `/I${path.join(nodeInternals, 'src')}`,
      `/I${path.join(nodeInternals, 'deps', 'v8', 'include')}`,
      `/I${path.join(nodeInternals, 'deps', 'uv', 'include')}`,
      ...(fs.existsSync(nodeSimdjson) ? [`/I${nodeSimdjson}`] : []),
      `/I${path.join(nodeInternals, 'deps', 'simdjson')}`,
      `/I${path.join(nodeInternals, 'deps', 'uvwasi', 'include')}`,
      `/I${nodeIncDir}`
    ];
    execFileSync(clExe, [
      '/nologo', '/c', '/O2', '/Gy', '/Gw', '/Zc:inline', '/MT', '/std:c++20', '/Zc:__cplusplus', '/utf-8', '/GR-', '/EHs-c-',
      '/DNDEBUG', '/D_ITERATOR_DEBUG_LEVEL=0', '/DNOMINMAX', '/DWIN32_LEAN_AND_MEAN',
      '/DNODE_WANT_INTERNALS=1', '/DV8_DEPRECATION_WARNINGS=0',
      '/DHAVE_SQLITE=1', '/DHAVE_AMARO=1', '/DHAVE_OPENSSL=1', '/DHAVE_INSPECTOR=1', '/DNODE_HAVE_I18N_SUPPORT=1',
      ...commonIncludes,
      ...nodeIntInc,
      `/Fo${hostObj}`,
      hostSrc
    ], { env: cleanEnv, cwd: workDir, stdio: 'inherit' });

    const extraObjs = [];
    if (fs.existsSync(simdjsonSrc)) {
      execFileSync(clExe, [
        '/nologo', '/c', '/O2', '/Gy', '/Gw', '/MT', '/std:c++20', '/Zc:__cplusplus', '/utf-8', '/GR-', '/EHs-c-',
        '/DNDEBUG', '/DSIMDJSON_EXCEPTIONS=0',
        ...commonIncludes,
        `/I${path.join(nodeInternals, 'deps', 'simdjson')}`,
        `/Fo${simdjsonObj}`,
        simdjsonSrc
      ], { env: cleanEnv, cwd: workDir, stdio: 'inherit' });
      extraObjs.push(simdjsonObj);
    }

    execFileSync(linkExe, [
      '/nologo', '/DLL', '/MACHINE:X64', '/OPT:REF', '/OPT:ICF',
      `/DEF:${defFile}`,
      `/OUT:${hostDll}`,
      `/IMPLIB:${path.join(workDir, 'onebot-node-host.lib')}`,
      ...commonLibs,
      hostObj,
      ...extraObjs,
      targetHostLib,
      'kernel32.lib'
    ], { env: cleanEnv, cwd: workDir, stdio: 'inherit' });
    console.log(`[1/2] built ${path.relative(ROOT, hostDll)} (${fs.statSync(hostDll).size} B, forwarded=${forwarded.length} syms)`);
  }

  // 4. 编译 loader.node（Win32 预加载器）
  if (isUpToDate(loaderNode, [loaderSrc])) {
    console.log(`[2/2] up-to-date ${path.relative(ROOT, loaderNode)} (${fs.statSync(loaderNode).size} B)`);
  } else {
    const loaderObj = path.join(workDir, 'loader-bootstrap-win32.obj');
    execFileSync(clExe, [
      '/nologo', '/c', '/O2', '/MT', '/std:c++17', '/utf-8', '/EHsc',
      '/DNDEBUG', '/D_ITERATOR_DEBUG_LEVEL=0', '/DNOMINMAX',
      ...commonIncludes,
      `/I${nodeIncDir}`,
      `/Fo${loaderObj}`,
      loaderSrc
    ], { env: cleanEnv, cwd: workDir, stdio: 'inherit' });

    execFileSync(linkExe, [
      '/nologo', '/DLL', '/MACHINE:X64',
      `/OUT:${loaderNode}`,
      `/IMPLIB:${path.join(workDir, 'loader.lib')}`,
      ...commonLibs,
      loaderObj,
      targetHostLib,
      'kernel32.lib'
    ], { env: cleanEnv, cwd: workDir, stdio: 'inherit' });
    console.log(`[2/2] built ${path.relative(ROOT, loaderNode)} (${fs.statSync(loaderNode).size} B)`);
  }

  // 5. 立即在本机 Node v24.20.0 上烟测 dlopen(loader.node)（若编译的是 SEA 专用改名宿主则跳过 node.exe 烟测）
  if (!skipSmoke && hostModule.toLowerCase() === 'node.exe') {
    const smokeOut = execFileSync(process.execPath, [
      '-e',
      `const m={exports:{}}; process.dlopen(m, ${JSON.stringify(loaderNode)}); console.log(JSON.stringify(m.exports));`
    ], { encoding: 'utf8', env: { ...process.env, WHALE_NATIVE_SHIM_DIR: path.join(workDir, 'shim-smoke') } }).trim();
    console.log(`[smoke] node ${process.version} dlopen(loader.node) -> ${smokeOut}`);
    if (!smokeOut.includes('"providerLoaded":true')) {
      throw new Error(`Windows loader.node smoke check failed: ${smokeOut}`);
    }
  }
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
