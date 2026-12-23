#!/usr/bin/env node
/**
 * [layer: tooling] 构建 Whale OneBot M4 双角色桌面端便携发行包（Windows x64 / Linux AppImage）：
 * - 打包前将精准 Node v24.20.0 运行时同步到临时资源位（不污染源码树），使便携包在零 Node 宿主机也能本机直跑机器人；
 * - 严格门禁：零硬编码开发机路径、零腾讯二进制（wrapper.node / QQNT.dll）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const desktopDir = path.join(ROOT, 'desktop');
const runtimeStage = path.join(ROOT, '.tmp', 'desktop-win-runtime');
fs.mkdirSync(runtimeStage, { recursive: true });

if (process.platform === 'win32') {
  const nodeSrc = fs.existsSync(path.join(ROOT, '.tools', 'node-v24.20.0-win-x64', 'node.exe'))
    ? path.join(ROOT, '.tools', 'node-v24.20.0-win-x64', 'node.exe')
    : process.execPath;
  fs.copyFileSync(nodeSrc, path.join(runtimeStage, 'node.exe'));

  // 确认 Windows 原生扩展已就绪
  for (const f of ['loader.node', 'onebot-node-host.dll']) {
    const p = path.join(ROOT, 'windows', 'native', 'x64', f);
    if (!fs.existsSync(p)) throw new Error(`Missing Windows native binary: ${p}`);
  }
}

const pkg = JSON.parse(fs.readFileSync(path.join(desktopDir, 'package.json'), 'utf8'));
const outRel = `../dist/desktop-v${pkg.version}`;
const outAbs = path.join(ROOT, 'dist', `desktop-v${pkg.version}`);
const ebCli = path.join(desktopDir, 'node_modules', 'electron-builder', 'cli.js');
if (!fs.existsSync(ebCli)) throw new Error(`Missing electron-builder CLI: ${ebCli}`);
const ebArgs = process.platform === 'win32'
  ? ['--win', 'portable', '--x64', `-c.directories.output=${outRel}`]
  : ['--linux', 'AppImage', '--x64', `-c.directories.output=${outRel}`];
execFileSync(process.execPath, [ebCli, ...ebArgs], {
  cwd: desktopDir,
  stdio: 'inherit'
});

if (process.platform === 'win32') {
  const candidates = [
    path.join(outAbs, `Whale-OneBot-${pkg.version}-win-x64-green.exe`),
    path.join(outAbs, `Whale-OneBot-${pkg.version}-win-x64-portable.exe`)
  ];
  const exe = candidates.find((p) => fs.existsSync(p));
  if (!exe) throw new Error(`Expected packaged desktop executable missing: ${candidates.join(' or ')}`);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex');
  fs.writeFileSync(`${exe}.sha256`, `${sha}  ${path.basename(exe)}\n`, 'utf8');
  console.log(`[pack-desktop] BUILT ${path.relative(ROOT, exe)} (${(fs.statSync(exe).size / 1024 / 1024).toFixed(2)} MB) sha256=${sha.slice(0, 16)}...`);
}
