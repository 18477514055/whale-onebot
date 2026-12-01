import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

test('pack-core.mjs emits ModuleArchive-compatible ZIP attributes and manifest map', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-pack-core-'));
  try {
    const out = execFileSync(
      'node',
      ['scripts/pack-core.mjs', '--ver', '1.2.28', '--out', tmpDir],
      { encoding: 'utf8', cwd: process.cwd() }
    );
    const meta = JSON.parse(out);
    assert.equal(meta.id, 'core');
    assert.equal(meta.kind, 'core');
    assert.equal(meta.abi, 1);
    assert.equal(meta.requiresCoreAbi, null);
    assert.equal(meta.schemaVersion, 1);
    assert.equal(meta.version, '1.2.28');
    assert.ok(meta.bytes > 0);
    assert.ok(meta.fileCount > 200);
    assert.match(meta.sha256, /^[0-9a-f]{64}$/);
    assert.match(meta.manifestSha256, /^[0-9a-f]{64}$/);

    const zipPath = path.join(tmpDir, 'bot-core-1.2.28.zip');
    const manifestPath = path.join(tmpDir, 'bot-core-1.2.28.manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.id, 'core');
    assert.equal(manifest.kind, 'core');
    assert.equal(manifest.abi, 1);
    assert.equal(manifest.requiresCoreAbi, null);
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(typeof manifest.files, 'object');
    assert.ok(!Array.isArray(manifest.files), 'manifest.files must be an object map');
    assert.ok(manifest.files['src/core/platform-modules.js'], 'must contain platform-modules.js');
    assert.ok(manifest.files['LICENSE'], 'must contain LICENSE');
    assert.ok(manifest.files['THIRD_PARTY_NOTICES.md'], 'must contain THIRD_PARTY_NOTICES.md');
    for (const key of Object.keys(manifest.files)) {
      assert.ok(!key.toLowerCase().startsWith('src/platform-modules/'), `core must exclude ${key}`);
      assert.match(manifest.files[key], /^[0-9a-f]{64}$/);
    }

    // Parse central directory directly to assert Unix regular file attr + exact entry count
    const buf = fs.readFileSync(zipPath);
    const eocdAt = buf.length - 22;
    assert.equal(buf.readUInt32LE(eocdAt), 0x06054b50);
    const count = buf.readUInt16LE(eocdAt + 10);
    const cdSize = buf.readUInt32LE(eocdAt + 12);
    const cdPos = buf.readUInt32LE(eocdAt + 16);
    assert.equal(count, Object.keys(manifest.files).length + 1);
    assert.equal(cdPos + cdSize, eocdAt);

    let p = cdPos;
    const names = [];
    for (let i = 0; i < count; i++) {
      assert.equal(buf.readUInt32LE(p), 0x02014b50);
      const extAttr = buf.readUInt32LE(p + 38);
      const mode = (extAttr >>> 16) & 0xffff;
      assert.equal(mode & 0o170000, 0o100000, `entry ${i} must have Unix S_IFREG mode`);
      const nameLen = buf.readUInt16LE(p + 28);
      const extraLen = buf.readUInt16LE(p + 30);
      const commentLen = buf.readUInt16LE(p + 32);
      names.push(buf.subarray(p + 46, p + 46 + nameLen).toString('utf8'));
      p += 46 + nameLen + extraLen + commentLen;
    }
    assert.equal(p, eocdAt);
    assert.ok(names.includes('manifest.json'));
    assert.ok(names.includes('payload/src/core/platform-modules.js'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('container-bot.mjs resets stale manual_logout on startup and die()', () => {
  const src = fs.readFileSync('android/container-bot.mjs', 'utf8');
  assert.match(src, /save\('starting',\s*\{\s*needsManualLogin:\s*false,\s*offlineReason:\s*''/);
  assert.match(src, /function die\(phase, error\)[\s\S]*?offlineReason:\s*phase[\s\S]*?needsManualLogin:\s*false/);
});

test('ContainerService guards against stale bot.json and <10s rc!=0 restart loops', () => {
  const src = fs.readFileSync('android/app/src/com/whaleonebot/ContainerService.java', 'utf8');
  assert.ok(src.includes('writeEarlyCrashBotJson'));
  assert.ok(src.includes('consecutiveEarlyExits >= 3'));
  assert.ok(src.includes('staleBotJson'));
});

test('CoreManagerScreen.safe preserves readable diagnostics and VersionScreen supports one-tap update', () => {
  const cms = fs.readFileSync('android/app/src/com/whaleonebot/ui/CoreManagerScreen.java', 'utf8');
  assert.ok(!cms.includes('"请检查网络或安装源、存储空间、版本兼容性或文件权限后重试。"'),
    'must not swallow all errors into generic useless sentence');
  assert.ok(cms.includes('Untrusted release redirect') || cms.includes('untrusted release redirect'));

  const vs = fs.readFileSync('android/app/src/com/whaleonebot/ui/VersionScreen.java', 'utf8');
  assert.ok(vs.includes('一键更新全部可更新项'));
  assert.ok(vs.includes('CoreInstaller.indexBytes'));
});
