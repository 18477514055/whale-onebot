#!/usr/bin/env node
// [layer: shell-android] 从真机拉取最新诊断包到本机（D290 P3 配套）。
//
// 行为：**只读**。只做 adb shell ls + adb pull，不启动/不停止/不重启任何东西，
//       不会影响机器人登录态。这是刻意设计：验收期谁也不想因为「导出个日志」掉线。
//
// 用法：node scripts/export-health-bundle.mjs [--serial 192.0.2.15:37517] [--out .tmp/diag]

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const PKG = 'com.whaleonebot';
const EXT_DIR = `/sdcard/Android/data/${PKG}/files/diagnostics`;

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}

const serial = arg('serial', '');
const outDir = path.resolve(arg('out', '.tmp/diag'));
const adbArgs = serial ? ['-s', serial] : [];

function adb(args, opts = {}) {
  return execFileSync('adb', [...adbArgs, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
}

function main() {
  let devices = '';
  try {
    devices = adb(['devices']);
  } catch (err) {
    console.error('调不到 adb：' + String(err?.message || err));
    process.exit(2);
  }
  const online = devices.split(/\r?\n/).filter((l) => /\tdevice$/.test(l.trim()));
  if (!online.length) {
    console.error('没有在线设备（adb devices 无 device 行）。先 adb connect，或插线。');
    process.exit(2);
  }
  console.log('在线设备: ' + online.map((l) => l.split('\t')[0]).join(', '));

  // 1) 列出诊断包
  let listing = '';
  try {
    listing = adb(['shell', 'ls', '-1', EXT_DIR]);
  } catch (err) {
    console.error('读不到 ' + EXT_DIR + '\n' + String(err?.stderr || err?.message || err));
    console.error('提示：目录为空 = App 里还没点过「导出诊断包」；这是正常情况，不是故障。');
    process.exit(3);
  }
  const files = listing.split(/\r?\n/).map((s) => s.trim()).filter((n) => n.startsWith('health-bundle-') && n.endsWith('.txt'));
  if (!files.length) {
    console.error('目录里没有 health-bundle-*.txt。先在 App「登录健康中心」点一次「导出诊断包」。');
    process.exit(3);
  }
  files.sort();
  const newest = files[files.length - 1];

  // 2) 拉回本机
  fs.mkdirSync(outDir, { recursive: true });
  const remote = `${EXT_DIR}/${newest}`;
  const local = path.join(outDir, newest);
  try {
    adb(['pull', remote, local], { stdio: ['ignore', 'pipe', 'inherit'] });
  } catch (err) {
    console.error('pull 失败：' + String(err?.message || err));
    process.exit(4);
  }
  if (!fs.existsSync(local)) {
    console.error('pull 声称成功但本地没有文件：' + local);
    process.exit(4);
  }
  const size = fs.statSync(local).size;
  console.log(`已拉取: ${local}（${size} 字节）`);
  console.log(`设备上一共 ${files.length} 个包，最新 = ${newest}`);

  // 3) 粗检：脱敏是否生效（只报计数，不打印内容）
  const body = fs.readFileSync(local, 'utf8');
  const tokenHits = (body.match(/"token"\s*:\s*"(?!\*\*\*)[^"]+"/gi) || []).length;
  const evidenceLines = body.split('\n').filter((l) => l.includes('"evidence"')).length;
  const inferredNoRef = body.split('\n').filter((l) => l.includes('"evidence":"inferred"') && !l.includes('"evidenceRef":"')).length;
  console.log(`脱敏检查: 未打码 token 命中 ${tokenHits}（应为 0）；事件行 ${evidenceLines}；inferred 缺 ref ${inferredNoRef}（应为 0）`);
  if (tokenHits > 0) {
    console.error('★ 脱敏失败：诊断包里仍有明文 token，请勿外传，先修 HealthBundle。');
    process.exit(5);
  }
  if (inferredNoRef > 0) {
    console.error('★ 证据链不合规：存在 inferred 但缺 evidenceRef 的事件。');
    process.exit(6);
  }
  console.log('结论：包可用（脱敏通过、证据链合规）。');
}

main();
