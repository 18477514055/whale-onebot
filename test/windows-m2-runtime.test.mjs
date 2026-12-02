import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseWindowsQqConfig, selectOfficialWindowsExeUrl } from '../linux/daemon/qq-client.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('M2 Windows official windowsConfig.js IIFE parser', () => {
  const sample = ';(function(){var params= {"version":"9.9.37","updateDate":"2026-11-03","ntDownloadX64Url":"https://qqdl.gtimg.cn/qqfile/QQNTV2/9.9.37/release/a2ca1b61/QQ_9.9.37_261103_x64_01.exe"};this.define&&define(function(){return params});})()';
  const cfg = parseWindowsQqConfig(sample);
  assert.equal(cfg.version, '9.9.37');
  assert.equal(selectOfficialWindowsExeUrl(cfg), 'https://qqdl.gtimg.cn/qqfile/QQNTV2/9.9.37/release/a2ca1b61/QQ_9.9.37_261103_x64_01.exe');
});

test('M2 Windows native loader.node & onebot-node-host.dll + self-contained zip integrity', (t) => {
  const winNativeDir = path.join(REPO_ROOT, 'windows', 'native', 'x64');
  assert.ok(!fs.existsSync(path.join(winNativeDir, 'QQNT.dll')), 'Static QQNT.dll must never be stored in repo');
  if (!fs.existsSync(path.join(winNativeDir, 'loader.node')) || !fs.existsSync(path.join(winNativeDir, 'onebot-node-host.dll'))) {
    t.skip('Prebuilt Windows native binaries not present in clean source checkout (run build-windows-native.mjs to build)');
    return;
  }

  if (process.platform === 'win32') {
    const tmpShim = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-m2-test-shim-'));
    try {
      const out = execFileSync(process.execPath, [
        '-e',
        `const m={exports:{}}; process.dlopen(m, ${JSON.stringify(path.join(winNativeDir, 'loader.node'))}); console.log(JSON.stringify(m.exports));`
      ], { encoding: 'utf8', env: { ...process.env, WHALE_NATIVE_SHIM_DIR: tmpShim } }).trim();
      const parsed = JSON.parse(out);
      assert.equal(parsed.providerLoaded, true);
      assert.equal(parsed.platform, 'win32');
      assert.ok(parsed.shimPath.endsWith('QQNT.dll'));
    } finally {
      fs.rmSync(tmpShim, { recursive: true, force: true });
    }

    const zipPath = path.join(REPO_ROOT, 'dist', 'whale-onebot-win-x64-1.3.0.zip');
    if (fs.existsSync(zipPath)) {
      const list = execFileSync('tar.exe', ['-tf', zipPath], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      assert.ok(list.includes('runtime/node.exe'));
      assert.ok(list.includes('windows/native/x64/onebot-node-host.dll'));
      assert.ok(list.includes('windows/native/x64/loader.node'));
      assert.ok(list.includes('bin/whale.cmd'));
      assert.ok(list.includes('src/service.mjs'));
      assert.ok(!/wrapper\.node/i.test(list), 'Release zip must never include Tencent wrapper.node');
      assert.ok(!/QQNT\.dll/i.test(list), 'Release zip must never include QQNT.dll');
    }
  }
});
