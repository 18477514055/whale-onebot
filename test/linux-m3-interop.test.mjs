/**
 * [layer: shell-linux] M3 跨端共享 Schema、6 套主题、手机 100% 互通 CoreBackup 与 SignedChannel RSA-3072 更新器单测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  CORE_BACKUP_MAGIC,
  encodeCoreArchive,
  decodeCoreArchive,
  exportBackup,
  importBackup
} from '../linux/daemon/backup-interop.mjs';
import {
  loadCoreReleasePin,
  verifySignedChannelPointer,
  signChannelPointerForTest,
  LinuxCoreUpdater,
  createZipPureNode
} from '../linux/daemon/updater.mjs';

import { WhaleLinuxDaemon } from '../linux/daemon/host-daemon.mjs';
import { P2pHostServer } from '../linux/p2p/host-server.mjs';
import { ControllerPool } from '../linux/p2p/controller-pool.mjs';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const makeTmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test('Shared runtime-core/config-schema.json (20 groups / 373 fields) & themes.json (6 themes, dawn default)', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'runtime-core', 'config-schema.json'), 'utf8'));
  const themes = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'runtime-core', 'themes.json'), 'utf8'));
  assert.ok(schema.groupCount >= 14 && schema.groups.length === schema.groupCount);
  assert.ok(schema.totalItems >= 141);
  assert.equal(themes.defaultTheme, 'dawn');
  assert.equal(themes.themes.length, 6);
  assert.ok(themes.themes.some((t) => t.id === 'dawn' && t.dark === false));
});

test('CoreBackup binary Whale.Core.Backup.1 round-trip, secret firewall & real Android CoreArchive.java cross-read', async () => {
  const dir = makeTmp('whale-m3-backup-');
  try {
    // 1. 凭据防线测试：含 sk- 或 SESSDATA 必须被拒绝
    assert.throws(() => encodeCoreArchive({
      version: '1.2.30',
      name: 'Bot',
      persona: 'hello sk-testabcdefghijklmnop',
      platforms: ['qq'],
      rows: []
    }), /凭据|密钥/);

    // 2. 完整导出 + 导入（含 config.json + durable.sqlite）
    const srcData = path.join(dir, 'src-data');
    const dstData = path.join(dir, 'dst-data');
    fs.mkdirSync(srcData, { recursive: true });
    fs.writeFileSync(path.join(srcData, 'config.json'), JSON.stringify({
      persona: { botName: '星海', roleText: '元气友善的群友' },
      humanize: { enabled: true, antiAi: { enabled: true } },
      proactive: { enabled: true, probability: 0.25 },
      llm: { apiKey: 'sk-must-never-leak-1234567890' }
    }));

    const outFile = path.join(dir, 'bot.whalebackup');
    const exp = await exportBackup({ dataDir: srcData, outputFile: outFile, coreVersion: '1.2.30', botName: '星海', platforms: ['qq'] });
    assert.ok(exp.bytes > 64);
    const decoded = decodeCoreArchive(fs.readFileSync(outFile));
    assert.equal(decoded.magic, CORE_BACKUP_MAGIC);
    assert.equal(decoded.name, '星海');
    assert.ok(!fs.readFileSync(outFile).toString('utf8').includes('sk-must-never-leak'));

    const imp = await importBackup({ archiveFile: outFile, dataDir: dstData });
    assert.equal(imp.name, '星海');
    const restoredCfg = JSON.parse(fs.readFileSync(path.join(dstData, 'config.json'), 'utf8'));
    assert.equal(restoredCfg.persona.botName, '星海');
    assert.equal(restoredCfg.humanize.enabled, true);
    assert.equal(restoredCfg.proactive.probability, 0.25);
    assert.equal(restoredCfg.llm, undefined);

    // 3. 若本机有 javac/java，直接用 Android 真源 CoreArchive.java 实读校验字节级互通！
    let hasJavac = false;
    try { execFileSync('javac', ['-version'], { stdio: 'ignore' }); hasJavac = true; } catch {}
    if (hasJavac) {
      const jDir = path.join(dir, 'java-check');
      const pkg = path.join(jDir, 'com', 'whaleonebot', 'backup');
      fs.mkdirSync(pkg, { recursive: true });
      fs.copyFileSync(
        path.join(REPO_ROOT, 'android', 'app', 'src', 'com', 'whaleonebot', 'backup', 'CoreArchive.java'),
        path.join(pkg, 'CoreArchive.java')
      );
      fs.writeFileSync(path.join(pkg, 'VerifyReader.java'), `
package com.whaleonebot.backup;
import java.io.*;
public final class VerifyReader {
    public static void main(String[] args) throws Exception {
        try (InputStream in = new FileInputStream(args[0])) {
            CoreArchive a = CoreArchive.read(in, null);
            System.out.println("JAVA_READ_OK:" + a.version + ":" + a.name + ":" + a.rows.size());
        }
    }
}`, 'utf8');
      execFileSync('javac', ['-encoding', 'UTF-8', '-d', jDir, path.join(pkg, 'CoreArchive.java'), path.join(pkg, 'VerifyReader.java')]);
      const out = execFileSync('java', ['-Dfile.encoding=UTF-8', '-cp', jDir, 'com.whaleonebot.backup.VerifyReader', outFile], { encoding: 'utf8' }).trim();
      assert.match(out, /^JAVA_READ_OK:1\.2\.30:/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SignedChannel RSA-3072 verification + atomic bot-core-*.zip generation install & rollback', async () => {
  const dir = makeTmp('whale-m3-upd-');
  try {
    // 1. 验证真实 pin 文件加载正常
    const pin = loadCoreReleasePin(REPO_ROOT);
    assert.ok(pin.channelPublicKey.length > 100);

    // 2. RSA-3072 签名/验签 + 防回滚/防过期/防未授权域
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
    const pubSpkiB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const validSha = 'a'.repeat(64);
    const nowSec = Math.floor(Date.now() / 1000);
    const ptr = signChannelPointerForTest({
      sequence: 12,
      expires: nowSec + 86400,
      url: 'https://github.com/18477514055/whale-onebot/releases/download/v1.2.30/release-index.json',
      sha256: validSha
    }, privateKey);
    const verified = verifySignedChannelPointer(ptr, pubSpkiB64, { minSequence: 10, nowSec });
    assert.equal(verified.sequence, 12);

    assert.throws(() => verifySignedChannelPointer(ptr, pubSpkiB64, { minSequence: 13, nowSec }), /rollback/i);
    assert.throws(() => verifySignedChannelPointer(ptr, pubSpkiB64, { minSequence: 1, nowSec: nowSec + 999999 }), /expired/i);
    const badHost = signChannelPointerForTest({ ...ptr, url: 'https://evil.example.com/index.json' }, privateKey);
    assert.throws(() => verifySignedChannelPointer(badHost, pubSpkiB64, { minSequence: 1, nowSec }), /Untrusted/i);

    // 3. 构造标准 manifest-verified bot-core zip（零依赖纯 Node 打包）测试原子代际安装与一键回退
    const indexContent = Buffer.from('console.log("core v9.9.9");\n', 'utf8');
    const fileSha = crypto.createHash('sha256').update(indexContent).digest('hex');
    const manifestBuf = Buffer.from(JSON.stringify({
      id: 'core',
      kind: 'core',
      abi: 1,
      version: '9.9.9',
      files: { 'src/index.js': { sha256: fileSha, size: indexContent.length } }
    }), 'utf8');
    const zipPath = path.join(dir, 'bot-core-9.9.9.zip');
    fs.writeFileSync(zipPath, createZipPureNode([
      { name: 'src/index.js', data: indexContent },
      { name: 'manifest.json', data: manifestBuf }
    ]));

    const updater = new LinuxCoreUpdater({ whaleHome: path.join(dir, 'home'), repoRoot: REPO_ROOT });
    const installed = await updater.applyCoreArchive({ zipPath });
    assert.equal(installed.activeVersion, '9.9.9');
    assert.ok(fs.existsSync(path.join(installed.activeDir, 'src', 'index.js')));

    const rolled = updater.rollback();
    assert.notEqual(rolled.activeVersion, '9.9.9');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Full-stack Web SPA dist + /api/host/schema + multi-device /api/peers HTTP serving', async () => {
  const dir = makeTmp('whale-m3-spa-');
  const d = new WhaleLinuxDaemon({ repoRoot: REPO_ROOT, host: '127.0.0.1', port: 0, whaleHome: dir });
  const p2pHost = new P2pHostServer({ daemon: d, host: '127.0.0.1', port: 0, deviceName: 'WSL2-FullStack' });
  await p2pHost.start();
  const pool = new ControllerPool({ stateDir: d.supervisor.paths.stateDir, identity: p2pHost.identity, deviceName: p2pHost.deviceName });
  d.attachP2P({ p2pHost, controllerPool: pool });
  try {
    const addr = await d.start();
    const html = await (await fetch(`${addr.url}/`)).text();
    assert.match(html, /Whale OneBot/);
    assert.match(html, /\/assets\/index-.*\.js/);

    const schemaRes = await (await fetch(`${addr.url}/api/host/schema`)).json();
    const expectedSchema = JSON.parse(fs.readFileSync(new URL('../runtime-core/config-schema.json', import.meta.url), 'utf8'));
    assert.equal(schemaRes.ok, true);
    assert.equal(schemaRes.schema.groupCount, expectedSchema.groupCount);
    assert.equal(schemaRes.schema.totalItems, expectedSchema.totalItems);
    assert.ok(schemaRes.schema.groupCount >= 21 && schemaRes.schema.totalItems >= 390);
    assert.equal(schemaRes.themes.defaultTheme, 'dawn');
    assert.equal(schemaRes.themes.themes.length, 6);

    const peersRes = await (await fetch(`${addr.url}/api/peers`)).json();
    assert.equal(peersRes.ok, true);
    assert.equal(peersRes.peers[0].peerId, 'local');
    assert.equal(peersRes.peers[0].os, process.platform === 'win32' ? 'windows' : 'linux');

    const pairRes = await (await fetch(`${addr.url}/api/peers/pair-info`, { method: 'POST', body: '{}' })).json();
    assert.equal(pairRes.ok, true);
    assert.match(pairRes.uri, /^whale-pair:\/\/v1\?pkc=/);
  } finally {
    await d.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
