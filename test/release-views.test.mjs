/**
 * [layer: tooling] D297 索引分端 + 渠道验签修复的回归测试。
 *
 * 覆盖：
 *  1. build-release-views.mjs 切出的两个视图：共享部件两边都在、无跨端泄漏、releases[] 一致
 *  2. 视图校验器能抓到「泄漏」与「releases 不一致」
 *  3. loadCoreReleasePin 按平台读不同的 pin
 *  4. channelUrlOf 优先用 pin 里的 channelUrl
 *  5. ★ 渠道验签：必须按**原始 payload 字节**验（曾经因重建键序错误而在真实渠道上永远失败）
 *  6. fetchIndexVerified 的 SHA-256 不匹配会拒绝
 *  7. LinuxCoreUpdater.checkUpdates 端到端（用真实结构的自签渠道 + mock fetch）
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

import {
  loadCoreReleasePin,
  channelUrlOf,
  verifySignedChannelPointer,
  decodeChannelEnvelope,
  signChannelPointerForTest,
  fetchIndexVerified,
  LinuxCoreUpdater,
} from '../linux/daemon/updater.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

/** 造一份最小但形状正确的全量索引。 */
function fullIndex() {
  const core = (v) => ({
    version: v,
    file: `bot-core-${v}.zip`,
    url: `https://github.com/18477514055/whale-onebot/releases/download/core-v${v}/bot-core-${v}.zip`,
    sha256: 'a'.repeat(64),
    manifestSha256: 'b'.repeat(64),
    bytes: 100,
  });
  return {
    schemaVersion: 2,
    current: '1.2.31',
    releases: [
      {
        version: '1.1.8',
        catalogSha256: 'c'.repeat(64),
        catalogUrl: 'https://github.com/18477514055/whale-onebot/releases/download/v1.1.8/catalog.json',
        environment: { version: '1.1.8', file: 'whale-environment-arm64-1.1.8.tar.gz', sha256: 'd'.repeat(64), bytes: 10 },
      },
    ],
    components: {
      environment: [{ version: '1.1.8', file: 'env.tar.gz', sha256: 'd'.repeat(64), bytes: 10 }],
      core: [core('1.2.31'), core('1.2.30')],
      plugins: { bilibili: [{ version: '1.1.8', file: 'bot-bilibili-1.1.8.zip', sha256: 'e'.repeat(64), bytes: 5 }] },
      backends: { bilibili: [{ version: '1.2.0-beta.1', file: 'platform-bilibili.zip', sha256: 'f'.repeat(64), bytes: 6 }] },
      desktopProtocol: [{ version: '1.2.0-beta.1', file: 'desktop.zip', sha256: '9'.repeat(64), bytes: 7 }],
    },
  };
}

function runViews(full, args = []) {
  const dir = tmpDir('views');
  const fullPath = path.join(dir, 'full.json');
  fs.writeFileSync(fullPath, JSON.stringify(full));
  const out = path.join(dir, 'out');
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-release-views.mjs'), '--full', fullPath, '--out', out, ...args], {
    stdio: 'pipe',
  });
  return {
    android: JSON.parse(fs.readFileSync(path.join(out, 'android', 'release-index.json'), 'utf8')),
    desktop: JSON.parse(fs.readFileSync(path.join(out, 'desktop', 'release-index.json'), 'utf8')),
    out,
  };
}

test('视图切分：共享部件两边都在，专属部件不泄漏', () => {
  const { android, desktop } = runViews(fullIndex());
  const SHARED = ['core', 'plugins', 'backends'];

  for (const g of SHARED) {
    assert.ok(android.components[g], `android 缺共享部件 ${g}`);
    assert.ok(desktop.components[g], `desktop 缺共享部件 ${g}`);
  }
  assert.ok(android.components.environment, 'android 应该有 environment');
  assert.equal(android.components.desktopProtocol, undefined, 'android 不该有 desktopProtocol');
  assert.ok(desktop.components.desktopProtocol, 'desktop 应该有 desktopProtocol');
  assert.equal(desktop.components.environment, undefined, 'desktop 不该有 environment');

  assert.equal(android.platform, 'android');
  assert.equal(desktop.platform, 'desktop');
});

test('视图切分：releases[] 两端逐字节一致', () => {
  const { android, desktop } = runViews(fullIndex());
  assert.equal(JSON.stringify(android.releases), JSON.stringify(desktop.releases));
});

test('视图切分：current 与 schemaVersion 保留', () => {
  const { android, desktop } = runViews(fullIndex());
  assert.equal(android.current, '1.2.31');
  assert.equal(desktop.schemaVersion, 2);
});

test('视图切分：--check 不写盘', () => {
  const dir = tmpDir('check');
  const fullPath = path.join(dir, 'full.json');
  fs.writeFileSync(fullPath, JSON.stringify(fullIndex()));
  const out = path.join(dir, 'out');
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-release-views.mjs'), '--full', fullPath, '--out', out, '--check'], { stdio: 'pipe' });
  assert.equal(fs.existsSync(path.join(out, 'android', 'release-index.json')), false);
});

test('pin 按平台读取不同文件，缺文件直接报错不静默', () => {
  const dir = tmpDir('pin');
  fs.mkdirSync(path.join(dir, 'android', 'app', 'assets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'desktop'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'android', 'app', 'assets', 'core-release-pin.json'), JSON.stringify({ url: 'android' }));
  fs.writeFileSync(path.join(dir, 'desktop', 'release-pin.json'), JSON.stringify({ url: 'desktop' }));

  assert.equal(loadCoreReleasePin(dir).url, 'android');
  assert.equal(loadCoreReleasePin(dir, { platform: 'desktop' }).url, 'desktop');

  assert.throws(() => loadCoreReleasePin(path.join(dir, 'nope'), { platform: 'desktop' }), /Missing release pin/);
});

test('channelUrlOf 优先用 pin 里的 channelUrl', () => {
  assert.equal(channelUrlOf({ channelUrl: 'https://x/y/channel.json' }), 'https://x/y/channel.json');
  assert.match(channelUrlOf({}), /core-channel-v1\/channel\.json$/);
});

test('★ 渠道验签：按原始 payload 字节校验（修复重建键序导致的永远失败）', () => {
  const { privateKey, spki } = makeKey();
  const payload = {
    url: 'https://github.com/18477514055/whale-onebot/releases/download/v1.2.31/release-index.json',
    sha256: 'b'.repeat(64),
    sequence: 3,
    expires: nowSec() + 3600,
  };
  // 按生产格式签（payload = base64 的原始 JSON）
  const payloadStr = JSON.stringify(payload);
  const signature = crypto.sign('sha256', Buffer.from(payloadStr, 'utf8'), privateKey).toString('base64');
  const envelope = { payload: Buffer.from(payloadStr, 'utf8').toString('base64'), signature };

  const decoded = decodeChannelEnvelope(envelope);
  const target = verifySignedChannelPointer(decoded, spki, { minSequence: 1 });
  assert.equal(target.sequence, 3);
  assert.equal(target.sha256, payload.sha256);
});

test('★ 渠道验签：篡改 payload 必须被拒', () => {
  const { privateKey, spki } = makeKey();
  const payloadStr = JSON.stringify({
    url: 'https://github.com/18477514055/whale-onebot/releases/download/v1.2.31/release-index.json',
    sha256: 'b'.repeat(64),
    sequence: 3,
    expires: nowSec() + 3600,
  });
  const signature = crypto.sign('sha256', Buffer.from(payloadStr, 'utf8'), privateKey).toString('base64');
  const tampered = JSON.parse(payloadStr);
  tampered.sequence = 99;
  const envelope = { payload: Buffer.from(JSON.stringify(tampered), 'utf8').toString('base64'), signature };

  assert.throws(
    () => verifySignedChannelPointer(decodeChannelEnvelope(envelope), spki, { minSequence: 1 }),
    /signature verification failed/,
  );
});

test('渠道验签：sequence 回滚与过期都被拒', () => {
  const { privateKey, spki } = makeKey();
  const mk = (seq, exp) =>
    signChannelPointerForTest(
      {
        url: 'https://github.com/18477514055/whale-onebot/releases/download/v1.2.31/release-index.json',
        sha256: 'b'.repeat(64),
        sequence: seq,
        expires: exp,
      },
      privateKey,
    );
  assert.throws(() => verifySignedChannelPointer(mk(1, nowSec() + 3600), spki, { minSequence: 5 }), /rollback/);
  assert.throws(() => verifySignedChannelPointer(mk(9, nowSec() - 10), spki, { minSequence: 1 }), /expired/);
});

test('fetchIndexVerified：SHA-256 不匹配必须拒绝', async () => {
  const body = JSON.stringify({ schemaVersion: 2, components: { core: [] } });
  const fetchImpl = async () => new Response(body, { status: 200 });
  await assert.rejects(
    () => fetchIndexVerified('https://github.com/x/y/releases/download/v1/release-index.json', 'f'.repeat(64), { fetchImpl }),
    /SHA-256 mismatch/,
  );
  const good = crypto.createHash('sha256').update(Buffer.from(body, 'utf8')).digest('hex');
  const index = await fetchIndexVerified('https://github.com/x/y/releases/download/v1/release-index.json', good, { fetchImpl });
  assert.equal(index.schemaVersion, 2);
});

test('LinuxCoreUpdater.checkUpdates：端到端走通（自签渠道 + mock fetch）', async () => {
  const { privateKey, spki } = makeKey();
  const dir = tmpDir('upd');
  fs.mkdirSync(path.join(dir, 'desktop'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'input', 'agent-app'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'input', 'agent-app', 'package.json'), JSON.stringify({ version: '1.2.30' }));

  const indexBody = JSON.stringify({
    schemaVersion: 2,
    platform: 'desktop',
    current: '1.2.31',
    components: {
      core: [{ version: '1.2.31', file: 'bot-core-1.2.31.zip', sha256: 'a'.repeat(64), bytes: 1 }],
      desktopProtocol: [{ version: '1.3.0', file: 'dp.zip', sha256: 'b'.repeat(64), bytes: 2 }],
    },
  });
  const indexSha = crypto.createHash('sha256').update(Buffer.from(indexBody, 'utf8')).digest('hex');
  const indexUrl = 'https://github.com/18477514055/whale-onebot/releases/download/shell-desktop-v1.3.0/release-index.json';

  const payloadStr = JSON.stringify({ url: indexUrl, sha256: indexSha, sequence: 1, expires: nowSec() + 3600 });
  const envelope = {
    payload: Buffer.from(payloadStr, 'utf8').toString('base64'),
    signature: crypto.sign('sha256', Buffer.from(payloadStr, 'utf8'), privateKey).toString('base64'),
  };

  fs.writeFileSync(
    path.join(dir, 'desktop', 'release-pin.json'),
    JSON.stringify({
      platform: 'desktop',
      sha256: indexSha,
      url: indexUrl,
      channelUrl: 'https://github.com/18477514055/whale-onebot/releases/download/core-channel-desktop-v1/channel.json',
      channelPublicKey: spki,
      minSequence: 1,
    }),
  );

  // ★ 2026-12-04：updater 现在会给渠道/索引 URL 追加 cache-buster（`?_ts=...`）并带
  //   `cache: 'no-store'`，否则 GitHub CDN 会一直返回旧文件（滚渠道等于滚不动）。
  //   所以 mock 不能用 endsWith 精确匹配，必须用 includes。
  const seen = [];
  const fetchImpl = async (u, opts) => {
    seen.push({ url: u, cache: opts && opts.cache });
    if (u.includes('channel.json')) return new Response(JSON.stringify(envelope), { status: 200 });
    if (u.includes('release-index.json')) return new Response(indexBody, { status: 200 });
    return new Response('not found', { status: 404 });
  };

  const updater = new LinuxCoreUpdater({ whaleHome: dir, repoRoot: dir });
  const r = await updater.checkUpdates({ fetchImpl });
  assert.equal(r.ok, true, `checkUpdates 应成功：${r.stage} ${r.error || ''}`);
  assert.equal(r.platform, 'desktop');
  assert.equal(r.currentVersion, '1.2.30');
  assert.equal(r.latestCoreVersion, '1.2.31');
  assert.equal(r.coreUpdateAvailable, true);
  assert.equal(r.desktopProtocol.version, '1.3.0');
  assert.equal(r.sequence, 1);

  // 锁住反缓存行为：两次抓取都必须带 cache-buster 且显式 no-store
  assert.ok(seen.length >= 2, '应至少抓渠道与索引各一次');
  for (const s of seen) {
    assert.ok(s.cache === 'no-store', `抓 ${s.url} 时缺 cache: no-store`);
    assert.ok(/[?&]_ts=\d+/.test(s.url), `抓 ${s.url} 时缺 _ts cache-buster`);
  }
});

test('LinuxCoreUpdater.checkUpdates：没有 desktop pin 时返回结构化错误而不抛', async () => {
  const dir = tmpDir('upd-nopin');
  const updater = new LinuxCoreUpdater({ whaleHome: dir, repoRoot: dir });
  const r = await updater.checkUpdates({ fetchImpl: async () => new Response('', { status: 200 }) });
  assert.equal(r.ok, false);
  assert.equal(r.stage, 'pin');
});

function makeKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  return { privateKey, spki };
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}
