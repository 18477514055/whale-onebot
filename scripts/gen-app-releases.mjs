#!/usr/bin/env node
/**
 * [layer: tooling] 从 GitHub Releases 分页生成静态 runtime-index/app-releases.json，
 * 只保留 Android 客户端 v<semver> 且含 .apk 资产的发布并按语义化版本降序排序，
 * 让无 VPN 的 Android 端通过国内镜像 / jsDelivr 直接拉取完整最新的 App 版本列表，
 * 避免被 P14 多单元（shell-* / protocol-* / core-*）Release 挤爆 30 条分页。
 *
 * 用法：
 *   node scripts/gen-app-releases.mjs [--out runtime-index/app-releases.json] [--extra-json path.json] [--limit 40]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const REPO = '18477514055/whale-onebot';
const args = process.argv.slice(2);
let outPath = path.resolve('runtime-index/app-releases.json');
let extraJsonPath = null;
let maxKeep = 40;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out' && args[i + 1]) outPath = path.resolve(args[++i]);
  else if (args[i] === '--extra-json' && args[i + 1]) extraJsonPath = path.resolve(args[++i]);
  else if (args[i] === '--limit' && args[i + 1]) maxKeep = Math.max(10, Number(args[++i]) || 40);
}

function isAndroidAppTag(tag) {
  const t = String(tag || '').trim();
  if (!/^v\d+\.\d+\.\d+/i.test(t)) return false;
  return true;
}

function parseSemverTuple(tag) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/i.exec(String(tag || '').trim());
  if (!m) return [0, 0, 0, ''];
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] || ''];
}

function compareSemverDesc(aTag, bTag) {
  const a = parseSemverTuple(aTag);
  const b = parseSemverTuple(bTag);
  for (let i = 0; i < 3; i++) {
    if (b[i] !== a[i]) return b[i] - a[i];
  }
  // 正式版 > 预发布版
  if (!a[3] && b[3]) return -1;
  if (a[3] && !b[3]) return 1;
  return String(b[3]).localeCompare(String(a[3]));
}

function slimRelease(r) {
  const assets = Array.isArray(r.assets)
    ? r.assets
        .filter((a) => a && a.name && a.browser_download_url)
        .map((a) => ({
          name: String(a.name),
          size: Number(a.size || 0),
          browser_download_url: String(a.browser_download_url),
        }))
    : [];
  return {
    tag_name: String(r.tag_name || ''),
    name: String(r.name || r.tag_name || ''),
    prerelease: Boolean(r.prerelease),
    published_at: String(r.published_at || ''),
    html_url: String(r.html_url || `https://github.com/${REPO}/releases/tag/${r.tag_name}`),
    assets,
  };
}

const collected = [];
try {
  // 翻页最多拉 5 页（500 条 Release），过滤出全部 Android v* 客户端版本
  for (let page = 1; page <= 5; page++) {
    const raw = execFileSync(
      'gh',
      ['api', `/repos/${REPO}/releases?per_page=100&page=${page}`],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
    );
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) break;
    collected.push(...parsed);
    if (parsed.length < 100) break;
  }
} catch (err) {
  console.error('[gen-app-releases] 调用 gh api 失败:', err.message);
  process.exit(1);
}

const byTag = new Map();
for (const r of collected) {
  if (!r || r.draft) continue;
  const slim = slimRelease(r);
  if (!isAndroidAppTag(slim.tag_name)) continue;
  const hasApk = slim.assets.some((a) => a.name.toLowerCase().endsWith('.apk'));
  if (!hasApk) continue;
  byTag.set(slim.tag_name, slim);
}

if (extraJsonPath && fs.existsSync(extraJsonPath)) {
  const extra = JSON.parse(fs.readFileSync(extraJsonPath, 'utf8'));
  const extras = Array.isArray(extra) ? extra : [extra];
  for (const item of extras) {
    const slim = slimRelease(item);
    if (!slim.tag_name || !isAndroidAppTag(slim.tag_name)) continue;
    byTag.set(slim.tag_name, slim);
  }
}

const list = [...byTag.values()]
  .sort((a, b) => compareSemverDesc(a.tag_name, b.tag_name))
  .slice(0, maxKeep);

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(list, null, 2) + '\n', 'utf8');
console.log(`[gen-app-releases] 已写入 ${list.length} 条 Android App 版本记录（最新：${list[0]?.tag_name || '无'}）→ ${outPath}`);
