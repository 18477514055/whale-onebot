#!/usr/bin/env node
/**
 * [layer: tooling] 索引分端视图生成器（D297）
 *
 * 把一份**权威全量索引**切成两端的**视图**，使各端只看得到自己需要的部件：
 *   - 手机视图（android）：保留 environment / core / plugins / backends；**剔除 desktopProtocol**
 *   - 电脑视图（desktop）：保留 core / plugins / backends / desktopProtocol；**剔除 environment**
 *
 * ★ 共享部件（core / plugins / backends）**两边都保留** —— 用户口径：内置核心等两端通用，
 *   大家都能看到，不用完全分开。
 *
 * ★ 为什么两个视图都必须叫 `release-index.json`：
 *   `SignedChannel.java` 与 `release-channel.mjs` 都强制 `url.endsWith('/release-index.json')`，
 *   所以视图靠**不同的 Release tag** 区分，而不是靠文件名。
 *
 * ★ `releases[]` 两个视图**必须逐字节相同**，理由：
 *   ① 既有不变量要求它与上一版深相等；
 *   ② 它是给已装 1.1.x 老客户端的兼容层，与平台无关；
 *   ③ 桌面端根本不读它，保留无害。
 *
 * 用法：
 *   node scripts/build-release-views.mjs --full dist/release-index.full.json --out dist/views
 *   node scripts/build-release-views.mjs --full <path> --out <dir> --check   # 只校验不写盘
 */

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : dflt;
};
const flag = (name) => args.includes(`--${name}`);

const fullPath = arg('full', 'dist/release-index.full.json');
const outDir = arg('out', 'dist/views');
const checkOnly = flag('check');

/** 各端可见的 components 分组。★ 共享的三项两边都在。 */
const VISIBILITY = {
  android: {
    label: '手机端',
    groups: ['environment', 'core', 'plugins', 'backends'],
    hiddenGroups: ['desktopProtocol'],
  },
  desktop: {
    label: '电脑端',
    groups: ['core', 'plugins', 'backends', 'desktopProtocol'],
    hiddenGroups: ['environment'],
  },
};

function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

function readJson(p) {
  if (!fs.existsSync(p)) fail(`找不到索引文件：${p}`);
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    fail(`索引不是合法 JSON：${p} → ${e.message}`);
  }
}

function isEmpty(v) {
  if (v == null) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') return Object.keys(v).length === 0;
  return false;
}

function buildView(full, platform) {
  const cfg = VISIBILITY[platform];
  const view = {
    schemaVersion: full.schemaVersion,
    platform,
    note: `${cfg.label}视图（由 build-release-views.mjs 从全量索引切出，勿手改）`,
    current: full.current,
  };

  // releases[] 原样保留 —— 两端逐字节相同
  if (Array.isArray(full.releases)) view.releases = JSON.parse(JSON.stringify(full.releases));

  const comps = full.components && typeof full.components === 'object' ? full.components : {};
  const outComps = {};
  for (const g of cfg.groups) {
    if (g in comps && !isEmpty(comps[g])) outComps[g] = comps[g];
  }
  view.components = outComps;

  return view;
}

/** 断言：共享部件两边都在；跨端专属部件不泄漏；releases[] 深相等。 */
function verify(views) {
  const problems = [];
  const SHARED = ['core', 'plugins', 'backends'];

  for (const p of ['android', 'desktop']) {
    const v = views[p];
    if (!v) { problems.push(`${p} 视图缺失`); continue; }
    for (const g of SHARED) {
      if (!(g in (v.components || {}))) problems.push(`${p} 视图缺少共享部件 ${g}`);
    }
    for (const g of VISIBILITY[p].hiddenGroups) {
      if (g in (v.components || {})) problems.push(`${p} 视图泄漏了不该有的 ${g}`);
    }
    if (typeof v.platform !== 'string' || v.platform !== p) problems.push(`${p} 视图的 platform 字段不对`);
    // 强校验 components.core[] 每条必含 file + 64-hex sha256 + 64-hex manifestSha256 + url + bytes（防 Android CoreInstaller 崩溃）
    const coreArr = v.components?.core;
    if (!Array.isArray(coreArr) || coreArr.length === 0) {
      problems.push(`${p} 视图缺少 components.core[]`);
    } else {
      for (const row of coreArr) {
        const ver = row?.version || '(unknown)';
        if (typeof row?.file !== 'string' || !row.file.trim()) problems.push(`${p} 视图 core[${ver}] 缺少 file 字段`);
        if (typeof row?.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(row.sha256)) problems.push(`${p} 视图 core[${ver}] sha256 非法`);
        if (typeof row?.manifestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(row.manifestSha256)) problems.push(`${p} 视图 core[${ver}] 缺少或非法 manifestSha256`);
        if (typeof row?.url !== 'string' || !row.url.startsWith('https://')) problems.push(`${p} 视图 core[${ver}] url 非法`);
        if (typeof row?.bytes !== 'number' || row.bytes <= 0) problems.push(`${p} 视图 core[${ver}] bytes 非法`);
      }
    }
  }

  // releases[] 必须两端完全一致
  const a = JSON.stringify(views.android?.releases ?? null);
  const d = JSON.stringify(views.desktop?.releases ?? null);
  if (a !== d) problems.push('releases[] 在两个视图之间不一致（必须逐字节相同）');

  return problems;
}

function summaryOf(view) {
  const comps = Object.keys(view.components || {});
  const counts = comps.map((g) => {
    const v = view.components[g];
    const n = Array.isArray(v) ? v.length : Object.values(v).reduce((s, arr) => s + (Array.isArray(arr) ? arr.length : 0), 0);
    return `${g}:${n}`;
  });
  return `components{${counts.join(', ')}} releases:${(view.releases || []).length}`;
}

const full = readJson(fullPath);
if (!full.components) fail('全量索引里没有 components{}，这不是 v2 索引');

const views = {
  android: buildView(full, 'android'),
  desktop: buildView(full, 'desktop'),
};

const problems = verify(views);
if (problems.length) {
  console.error('✗ 视图校验失败：');
  for (const p of problems) console.error(`   - ${p}`);
  process.exit(1);
}

console.log(`源：${fullPath}  (schemaVersion=${full.schemaVersion}, current=${full.current})`);
console.log(`手机视图  ${summaryOf(views.android)}`);
console.log(`电脑视图  ${summaryOf(views.desktop)}`);
console.log('校验：共享部件齐 · 无跨端泄漏 · releases[] 两端一致 ✓');

if (checkOnly) {
  console.log('（--check 模式，未写盘）');
  process.exit(0);
}

fs.mkdirSync(outDir, { recursive: true });
// ★ 两个视图都以 release-index.json 的名义产出 —— 发布时各自落进自己的 Release tag
const targets = [
  ['android', path.join(outDir, 'android', 'release-index.json')],
  ['desktop', path.join(outDir, 'desktop', 'release-index.json')],
];
for (const [p, target] of targets) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(views[p], null, 2)}\n`, 'utf8');
  console.log(`写入 ${target}`);
}

// 顺带产出 hash，方便直接拿去签 channel
const crypto = await import('node:crypto');
for (const [p, target] of targets) {
  const buf = fs.readFileSync(target);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  console.log(`${p} sha256 = ${sha}  (${buf.length} B)`);
}

// ★ 可选：生成桌面端 pin（url 指向本次即将发布的 tag）
const pinOut = arg('pin-out', '');
if (pinOut) {
  const tag = arg('tag', '');
  if (!tag) fail('--pin-out 需要同时给 --tag <即将发布的 Release tag>');
  const androidPinPath = path.join('android', 'app', 'assets', 'core-release-pin.json');
  if (!fs.existsSync(androidPinPath)) fail(`找不到 ${androidPinPath}（需要它的 channelPublicKey）`);
  const androidPin = JSON.parse(fs.readFileSync(androidPinPath, 'utf8'));
  const origin = 'https://github.com/18477514055/whale-onebot/releases/download/';
  const desktopBuf = fs.readFileSync(path.join(outDir, 'desktop', 'release-index.json'));
  const pin = {
    platform: 'desktop',
    sha256: crypto.createHash('sha256').update(desktopBuf).digest('hex'),
    url: `${origin}${tag}/release-index.json`,
    // ★ 电脑端自带渠道路径 —— Android 那边是硬编码在 SignedChannel 里的，桌面端不硬编码
    channelUrl: `${origin}core-channel-desktop-v1/channel.json`,
    channelPublicKey: androidPin.channelPublicKey,
    minSequence: 1,
  };
  fs.mkdirSync(path.dirname(pinOut), { recursive: true });
  fs.writeFileSync(pinOut, `${JSON.stringify(pin, null, 2)}\n`, 'utf8');
  console.log(`写入 ${pinOut}（指向 ${tag}）`);
}
