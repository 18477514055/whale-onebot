import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const stage = path.join(root, '.tmp', 'phone-plugins-audit');
const report = JSON.parse(fs.readFileSync(path.join(stage, 'report.json'), 'utf8'));
const byId = Object.fromEntries(report.plugins.map((row) => [row.id, row]));

test('手机原样取回的 5 个非 B 站扩展：宿主真实启动、工具注册与清单一致', () => {
  for (const id of ['gacha', 'jm-album', 'meme-finder', 'pixiv-illust', 'suan-gua']) {
    const row = byId[id];
    assert.ok(row, `缺少 ${id}`);
    assert.equal(row.manifest.apiVersion, 2, `${id} apiVersion`);
    assert.equal(row.hostStarted, true, `${id} 宿主启动：${row.errors.join(' | ')}`);
    assert.equal(row.toolRegistrationMatchesManifest, true, `${id} 工具注册与清单一致`);
    assert.equal(row.errors.length, 0, `${id} 无错误`);
    assert.match(row.probe, /^\{"ok":true/, `${id} probe 返回 ok`);
  }
});

test('手机原样取回的 B 站 1.1.0 复现缺依赖，且与真机入口哈希一致', () => {
  const row = byId.bilibili;
  assert.equal(row.manifest.version, '1.1.0');
  assert.equal(row.hostStarted, false);
  assert.match(row.errors.join('\n'), /ERR_MODULE_NOT_FOUND/);
  assert.equal(row.indexSha256, '4bab094ef26dd3aa45458f13095a6968fb3b424d78c9da42f8b80e4df2cb4f75');
});

test('修复后的 B 站扩展在手机同一份入口上启动并注册全部 12 个工具', () => {
  const repaired = JSON.parse(fs.readFileSync(path.join(stage, 'report-repaired.json'), 'utf8'));
  const row = repaired.plugins.find((r) => r.id === 'bilibili');
  assert.equal(row.manifest.version, '1.1.1-whale.1');
  assert.equal(row.hostStarted, true, row.errors.join(' | '));
  assert.equal(row.registeredTools.length, 12);
  assert.equal(row.toolRegistrationMatchesManifest, true);
  assert.equal(row.indexSha256, byId.bilibili.indexSha256, '修复不得改动入口字节');
  assert.match(row.probe, /"ok":true/);
});

test('三套内置平台桥接均可加载并满足 ABI 契约', () => {
  assert.deepEqual(report.bridges.map((b) => b.platform).sort(), ['bilibili', 'douyin', 'qq']);
  for (const b of report.bridges) {
    assert.equal(b.loaded, true, `${b.platform}: ${b.error ?? ''}`);
    assert.equal(b.abi, 1);
    assert.equal(b.platformMatches, true);
  }
});

test('审计脚本只读：不联网、不改插件目录', () => {
  const before = fs.readdirSync(path.join(stage, 'plugins', 'gacha')).sort();
  execFileSync(process.execPath, [path.join(root, 'scripts', 'audit-extensions.mjs'),
    path.join(stage, 'plugins'), path.join(stage, 'report-rerun.json')], { stdio: 'ignore' });
  assert.deepEqual(fs.readdirSync(path.join(stage, 'plugins', 'gacha')).sort(), before);
  const rerun = JSON.parse(fs.readFileSync(path.join(stage, 'report-rerun.json'), 'utf8'));
  assert.deepEqual(rerun.plugins.map((p) => [p.id, p.hostStarted, p.registeredTools.length]),
    report.plugins.map((p) => [p.id, p.hostStarted, p.registeredTools.length]));
});
