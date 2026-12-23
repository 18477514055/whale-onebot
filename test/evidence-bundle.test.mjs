// Execute the production Java 8 exporter in a host JVM. Only Android package metadata is stubbed off-SDK.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

test('Android evidence: real ZIP, cross-day and segment selection, privacy, gaps, quick report', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-evidence-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk');
  const jar = path.join(sdk, 'platforms', 'android-36', 'android.jar');
  const src = 'android/app/src/com/whaleonebot/';
  const files = ['EvidenceBundle', 'EvidenceRedactor', 'HealthBundle', 'ui/BotConfigJson', 'ui/FlowWindowSelector'].map(f => src + f + '.java');
  if (!fs.existsSync(jar)) {
    for (const [file, source] of Object.entries({
      Context: 'package android.content; public abstract class Context { public abstract java.io.File getExternalFilesDir(String s); public abstract String getPackageName(); public abstract android.content.pm.PackageManager getPackageManager(); }',
      PackageInfo: 'package android.content.pm; public abstract class PackageInfo { public String versionName; public abstract long getLongVersionCode(); }',
      PackageManager: 'package android.content.pm; public abstract class PackageManager { public abstract PackageInfo getPackageInfo(String s, int flags); }',
      Build: 'package android.os; public class Build { public static class VERSION { public static int SDK_INT; } }',
    })) {
      files.push(path.join(base, file + '.java'));
      fs.writeFileSync(files.at(-1), source);
    }
  }
  for (const [bin, args] of [
    ['javac', ['--release', '8', '-Xlint:-options', '-encoding', 'UTF-8', '-cp', fs.existsSync(jar) ? jar : base, '-d', base, ...files, 'test/EvidenceBundleTest.java', 'test/FlowWindowSelectorTest.java']],
    ['java', ['-Xmx64m', '-cp', base, 'com.whaleonebot.ui.FlowWindowSelectorTest', path.join(base, 'flow-case')]],
    ['java', ['-Xmx64m', '-cp', base + path.delimiter + jar, 'com.whaleonebot.EvidenceBundleTest', path.join(base, 'case')]],
  ]) {
    const r = spawnSync(bin, args, { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || String(r.error));
    if (r.stdout.trim()) t.diagnostic(r.stdout.trim());
  }
});
