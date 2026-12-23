/**
 * [layer: shell-linux] M1 Linux 宿主管家、0600 保险箱、官方 QQ .deb 解析、5 项自检、双轨健康档案与 WSL2 实测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveWhalePaths } from '../runtime-core/paths.mjs';
import { acquireInstanceLock, releaseInstanceLock } from '../runtime-core/instance-lock.mjs';
import { CredentialVault } from '../linux/daemon/vault.mjs';
import { parseLinuxQqConfig, selectOfficialDebUrl, extractDataTarFromDeb } from '../linux/daemon/qq-client.mjs';
import { runLinuxDoctor, renderSystemdUnit } from '../linux/daemon/network-and-doctor.mjs';
import { HealthArchiveEngine, translateFault, desensitizeText } from '../linux/daemon/health-archive.mjs';
import { WhaleLinuxDaemon } from '../linux/daemon/host-daemon.mjs';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('runtime-core paths & atomic fs.linkSync instance lock', () => {
  const dir = makeTempDir('whale-m1-lock-');
  try {
    const p = resolveWhalePaths({ home: dir, runtime: 'linux' });
    assert.equal(p.runtime, 'linux');
    assert.equal(p.home, path.resolve(dir));
    const lockFile = path.join(dir, 'bot.lock');
    const lock1 = acquireInstanceLock(lockFile, { pid: process.pid });
    assert.equal(lock1.acquired, true);
    assert.ok(fs.existsSync(lockFile));
    // 另一个活进程 PID 尝试抢锁时应返回 acquired=false（同 PID 重入返回 true，故测 1 号进程 PID 不匹配冲突）
    const lockConflict = acquireInstanceLock(lockFile, { pid: process.pid + 1 });
    assert.equal(lockConflict.acquired, false);
    assert.equal(lockConflict.ownerPid, process.pid);
    releaseInstanceLock(lockFile, process.pid);
    assert.ok(!fs.existsSync(lockFile));
    const lock2 = acquireInstanceLock(lockFile, { pid: process.pid });
    assert.equal(lock2.acquired, true);
    releaseInstanceLock(lockFile, process.pid);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CredentialVault AES-256-GCM round-trip, 0600 permissions & masked summary', () => {
  const dir = makeTempDir('whale-m1-vault-');
  try {
    const vault = new CredentialVault(path.join(dir, 'secrets'), { seed: 'unit-test-seed-1234' });
    vault.set('qq:bot-1', { uin: '10001', pwd: 'super-secret-value' });
    const tok = vault.getOrCreateToken('daemon:token');
    assert.ok(tok.length >= 24);
    assert.equal(vault.getOrCreateToken('daemon:token'), tok);

    // 重新实例读取校验持久化解密
    const vault2 = new CredentialVault(path.join(dir, 'secrets'), { seed: 'unit-test-seed-1234' });
    assert.deepEqual(vault2.get('qq:bot-1'), { uin: '10001', pwd: 'super-secret-value' });

    const sum = vault2.summary();
    assert.equal(sum.slotCount, 2);
    assert.ok(!JSON.stringify(sum).includes('super-secret-value'));
    assert.ok(!JSON.stringify(sum).includes(tok));
    if (process.platform === 'linux') {
      assert.equal(sum.fileMode, '600');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('QQ .deb official config parser & pure-Node ar data.tar extractor', () => {
  const sampleJs = `var params = {
    "version": "3.2.15-31650",
    "updateDate": "2026-11-20",
    "x64DownloadUrl": "https://dldir1.qq.com/qqfile/qq/QQNT/Linux/QQ_3.2.15_261120_amd64_01.deb",
    "armDownloadUrl": "https://dldir1.qq.com/qqfile/qq/QQNT/Linux/QQ_3.2.15_261120_arm64_01.deb"
  };`;
  const cfg = parseLinuxQqConfig(sampleJs);
  assert.equal(cfg.version, '3.2.15-31650');
  assert.match(selectOfficialDebUrl(cfg, 'x64'), /amd64/);
  assert.match(selectOfficialDebUrl(cfg, 'arm64'), /arm64/);

  // 构造最小合规 POSIX ar (.deb) 归档测试纯 Node 提取 data.tar.gz
  const dir = makeTempDir('whale-m1-deb-');
  try {
    const payload = Buffer.from('FAKE_TAR_GZ_PAYLOAD_123456', 'utf8');
    const padHeader = (name, size) =>
      name.padEnd(16, ' ') + '0'.padEnd(12, ' ') + '0'.padEnd(6, ' ') + '0'.padEnd(6, ' ') +
      '100644'.padEnd(8, ' ') + String(size).padEnd(10, ' ') + '`\n';
    const debBuf = Buffer.concat([
      Buffer.from('!<arch>\n', 'ascii'),
      Buffer.from(padHeader('debian-binary', 4), 'ascii'),
      Buffer.from('2.0\n', 'ascii'),
      Buffer.from(padHeader('data.tar.gz', payload.length), 'ascii'),
      payload,
      payload.length % 2 === 1 ? Buffer.from('\n') : Buffer.alloc(0)
    ]);
    const debPath = path.join(dir, 'test.deb');
    fs.writeFileSync(debPath, debBuf);
    const extracted = extractDataTarFromDeb(debPath, path.join(dir, 'out'));
    assert.equal(extracted.memberName, 'data.tar.gz');
    assert.equal(extracted.size, payload.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HealthArchiveEngine bilingual fault dictionary, dual-track uptime, 4-label annotations & desensitization', () => {
  const dir = makeTempDir('whale-m1-archive-');
  try {
    const eng = new HealthArchiveEngine(path.join(dir, 'archive.json'));
    const f1 = translateFault('-10003');
    assert.equal(f1.code, '-10003');
    assert.equal(f1.severity, 'critical');
    const ev = eng.recordEvent({ botId: 'bot-1', platform: 'qq', code: '-10004', message: 'kicked with sk-secret1234567890' });
    assert.ok(!ev.detail.includes('sk-secret1234567890'));
    assert.ok(ev.detail.includes('REDACTED'));
    eng.annotateEvent(ev.id, 'platform_risk', 'test note');
    eng.recordHeartbeat({ botId: 'bot-1', protocolOnline: true, aiResponsive: true });
    const sum = eng.summary({ botId: 'bot-1' });
    assert.equal(sum.totalEvents, 1);
    assert.equal(sum.events[0].annotation.labelId, 'platform_risk');
    assert.equal(sum.annotationLabels.length, 4);
    assert.ok(desensitizeText('Bearer abcdef1234567890').includes('REDACTED'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Linux doctor including split GUI, systemd unit template & Host Daemon live HTTP + Token enforcement', async () => {
  const dir = makeTempDir('whale-m1-daemon-');
  const d = new WhaleLinuxDaemon({
    repoRoot: REPO_ROOT,
    host: '127.0.0.1',
    port: 0,
    whaleHome: dir,
    requireToken: true
  });
  try {
    const doc = runLinuxDoctor({
      whaleHome: dir,
      repoRoot: REPO_ROOT,
      nativeDir: path.join(REPO_ROOT, 'linux', 'native', process.arch === 'arm64' ? 'arm64' : 'x64')
    });
    assert.deepEqual(doc.checks.map((c) => c.id), ['systemd', 'linger', 'filesystem', 'network', 'runtime', 'split-gui']);

    const unit = renderSystemdUnit({ nodeBin: '/usr/bin/node', daemonScript: '/opt/whale/host-daemon.mjs', whaleHome: dir });
    assert.match(unit, /WHALE_RUNTIME=linux/);
    assert.match(unit, /Restart=always/);

    const addr = await d.start();
    // 未带 Token 应返回 401
    const unauth = await fetch(`${addr.url}/api/host/info`);
    assert.equal(unauth.status, 401);

    // 带 Bearer Token 正常访问
    const headers = { Authorization: `Bearer ${d.daemonToken}` };
    const info = await (await fetch(`${addr.url}/api/host/info`, { headers })).json();
    assert.equal(info.ok, true);
    // ★ 宿主 Daemon 现在如实上报真实 platform（Windows 上就是 'windows'），
    //   所以这里不能硬编码 'linux'，否则本机（Windows）跑测试必红。
    assert.equal(info.os, process.platform === 'win32' ? 'windows' : 'linux');

    const bots = await (await fetch(`${addr.url}/api/host/bots`, { headers })).json();
    assert.equal(bots.ok, true);
    assert.ok(bots.bots.length >= 1);

    const ka = await (await fetch(`${addr.url}/api/host/keepalive`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'limited' })
    })).json();
    assert.equal(ka.keepAliveMode, 'limited');
    const kaCompat = await (await fetch(`${addr.url}/api/host/keepalive`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'enhanced' })
    })).json();
    assert.equal(kaCompat.keepAliveMode, 'limited');
    assert.equal(kaCompat.legacyModeMigrated, true);
    const kaFull = await (await fetch(`${addr.url}/api/host/keepalive`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'full' })
    })).json();
    assert.equal(kaFull.keepAliveMode, 'full');
    assert.equal(kaFull.legacyModeMigrated, false);
    await (await fetch(`${addr.url}/api/host/keepalive`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'limited' })
    })).json();

    // 在 Linux / WSL2 上进一步实测拉起内置 Agent 核心并打通 /api/console/status
    if (process.platform === 'linux' && fs.existsSync(path.join(REPO_ROOT, 'input', 'agent-app', 'src', 'index.js'))) {
      const startRes = await (await fetch(`${addr.url}/api/host/bots/${bots.activeBotId}/start`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'agent' })
      })).json();
      assert.equal(startRes.ok, true);
      assert.ok(startRes.started.agent.pid > 0);
      let liveStatus = null;
      for (let i = 0; i < 25; i++) {
        await new Promise((r) => setTimeout(r, 250));
        try {
          const r = await fetch(`${addr.url}/api/console/status`, { headers });
          if (r.ok) { liveStatus = await r.json(); break; }
        } catch {}
      }
      assert.ok(liveStatus, 'agent-app console /api/status should respond on Linux/WSL2');
    }
  } finally {
    await d.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M1 real linuxConfig IIFE parser, terminal QR renderer, /healthz, qq/cmd & external coreMode', async () => {
  const { renderQrTerminal } = await import('../runtime-core/qr-terminal.mjs');
  const qrText = renderQrTerminal('https://txz.qq.com/p?k=TEST123&f=1600001615', { title: 'Test QR' });
  assert.ok(qrText.includes('Test QR') && qrText.includes('█') && qrText.includes('URI: https://txz.qq.com/p?k=TEST123'));

  const liveSample = ';(function(){var params= {"version":"3.2.35","x64DownloadUrl":{"deb":"https://qqdl.gtimg.cn/qqfile/QQNTV2/9.9.37/release/816b3c79/QQ_3.2.35_261103_amd64_01.deb","appimage":"https://qqdl.gtimg.cn/a.AppImage"},"armDownloadUrl":{"deb":"https://qqdl.gtimg.cn/arm.deb"}};this.define&&define(function(){return params});})()';
  const parsed = parseLinuxQqConfig(liveSample);
  assert.equal(parsed.version, '3.2.35');
  assert.equal(selectOfficialDebUrl(parsed, 'x64'), 'https://qqdl.gtimg.cn/qqfile/QQNTV2/9.9.37/release/816b3c79/QQ_3.2.35_261103_amd64_01.deb');
  assert.equal(selectOfficialDebUrl(parsed, 'arm64'), 'https://qqdl.gtimg.cn/arm.deb');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-m1-ext-'));
  const d = new WhaleLinuxDaemon({ repoRoot: REPO_ROOT, whaleHome: dir, host: '127.0.0.1', port: 0, requireToken: true });
  try {
    const addr = await d.start();
    // /healthz 无需 Bearer Token 也应返回 200
    const hz = await fetch(`${addr.url}/healthz`);
    assert.equal(hz.status, 200);
    const hzJson = await hz.json();
    assert.equal(hzJson.ok, true);
    assert.equal(hzJson.service, 'whale-onebot-daemon');

    const headers = { Authorization: `Bearer ${d.daemonToken}`, 'Content-Type': 'application/json' };
    const created = await (await fetch(`${addr.url}/api/host/bots`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'ExtBot', coreMode: 'external', onebotToken: '1234567890abcdef1234' })
    })).json();
    assert.equal(created.ok, true);
    assert.equal(created.bot.coreMode, 'external');

    // external 模式下启动 agent 应优雅跳过而非报错
    const startExt = await (await fetch(`${addr.url}/api/host/bots/${created.bot.id}/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ role: 'agent' })
    })).json();
    assert.equal(startExt.ok, true);
    assert.equal(startExt.started.agent.skipped, true);

    // Never spawn a live QQ runtime during HTTP contract tests.
    const intents = [];
    d.supervisor.startQq = (id,opts) => {intents.push({id,opts});return {alreadyRunning:false};};
    const cmdRes = await (await fetch(`${addr.url}/api/host/bots/${created.bot.id}/qq/cmd`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'request_qr' })
    })).json();
    assert.equal(cmdRes.ok, true);
    assert.equal(cmdRes.sent, true);
    assert.equal(intents.length,1);
    assert.equal(intents[0].id,created.bot.id);
    assert.ok(cmdRes.intentId);
    assert.equal(intents[0].opts.manualQrId,cmdRes.intentId);
  } finally {
    await d.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
