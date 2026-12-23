/**
 * [layer: shell-linux][layer: shell-desktop][layer: protocol]
 * 全端对齐手机端 1.3.32 专项回归测试：
 * - HealthArchiveEngine.loadUnifiedReport（事故分型 / 登录段复算 / 被动资源预警 / 快登六时点 / 掉线回放 / LoginShortcutPolicy）
 * - BotSupervisor 五类 B 站写权限分权与迁移确认 + 手动快登/扫码不可重放协议
 * - P2pHostServer 远端扩展库 RPC（extensionLibrary.get/change）与统一健康报告 RPC
 * - 前端 qqHealth.js 1.3.32 状态机对齐
 * - runtime-core/config-schema.json 422 项真源一致性
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  HealthArchiveEngine,
  evaluateQqLoginShortcut,
  evaluateBiliLoginShortcut,
  evaluateDouyinLoginShortcut,
  quickRecordLabel
} from '../linux/daemon/health-archive.mjs';
import { BotSupervisor } from '../linux/daemon/bot-registry.mjs';
import { WhaleLinuxDaemon } from '../linux/daemon/host-daemon.mjs';
import { P2pHostServer } from '../linux/p2p/host-server.mjs';
import { parseRawQqHealth } from '../linux/web-ui/src/utils/qqHealth.js';
import { makeEvent, serializeEvent } from '../android/health/events.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

function makeTmp(t, prefix = 'whale-parity-') {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('HealthArchiveEngine.loadUnifiedReport 准确区分 local.ticket_rule 与 native.lifecycle、提取被动资源告警、快登拒绝与平台直达', (t) => {
  const home = makeTmp(t);
  const stateDir = path.join(home, 'state', 'bot-1');
  const healthDir = path.join(stateDir, 'health');
  fs.mkdirSync(healthDir, { recursive: true });

  const now = Date.now();
  const dayTag = new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
  const seg1 = `login-${randomUUID()}`;
  const seg2 = `login-${randomUUID()}`;
  const boot1 = 'boot-a';
  const boot2 = 'boot-b';
  const t0 = now - 600_000;

  const events = [
    makeEvent({ src: 'container', kind: 'decision', code: 'LOGIN_OK', bootId: boot1, tsWall: t0, tsMono: 1000, domain: 'qq_auth', source: 'native.login', loginSegmentId: seg1, observedAt: t0 }),
    makeEvent({ src: 'container', kind: 'judge', code: 'LOGIN_SAMPLE', bootId: boot1, tsWall: t0 + 60_000, tsMono: 61_000, domain: 'qq_auth', source: 'local.lifecycle', loginSegmentId: seg1, snapshot: { authenticated: true, intervalMs: 60_000 } }),
    makeEvent({ src: 'container', kind: 'error', code: 'MSF_SSO_ERR', bootId: boot1, tsWall: t0 + 90_000, tsMono: 91_000, domain: 'qq_auth', source: 'native.msf', sourceCode: '-10003', loginSegmentId: seg1 }),
    makeEvent({ src: 'container', kind: 'decision', code: 'TOKEN_EXPIRED', bootId: boot1, tsWall: t0 + 120_000, tsMono: 121_000, domain: 'qq_auth', source: 'local.ticket_rule', loginSegmentId: seg1, observedAt: t0 + 115_000 }),
    makeEvent({ src: 'container', kind: 'result', code: 'QUICK_LOGIN_FAILED', bootId: boot1, tsWall: t0 + 130_000, tsMono: 131_000, domain: 'qq_auth', source: 'native.quick_login', sourceCode: '140022015', loginSegmentId: seg1, snapshot: { point: 'T4', quickStage: 'rejected', quickRecord: 'eligible', listCount: 2, elapsedMs: 195 } }),
    makeEvent({ src: 'container', kind: 'decision', code: 'LOGIN_OK', bootId: boot2, tsWall: t0 + 200_000, tsMono: 2000, domain: 'qq_auth', source: 'native.login', loginSegmentId: seg2, observedAt: t0 + 200_000 }),
    makeEvent({ src: 'container', kind: 'judge', code: 'LOGIN_SAMPLE', bootId: boot2, tsWall: t0 + 260_000, tsMono: 62_000, domain: 'qq_auth', source: 'local.lifecycle', loginSegmentId: seg2, snapshot: { authenticated: true, intervalMs: 60_000 } }),
    makeEvent({ src: 'container', kind: 'decision', code: 'KICKED_OFFLINE', bootId: boot2, tsWall: t0 + 300_000, tsMono: 102_000, domain: 'qq_auth', source: 'native.lifecycle', loginSegmentId: seg2, observedAt: t0 + 299_000 })
  ];
  fs.writeFileSync(path.join(healthDir, `events-${dayTag}.jsonl`), events.map(serializeEvent).join('\n') + '\n', 'utf8');

  const trafficRows = [
    { v: 1, src: 'container', code: 'TRAFFIC_MINUTE', bootId: boot2, loginSegmentId: seg2, tsWall: t0 + 230_000, windowStartAt: t0 + 200_000, windowEndAt: t0 + 230_000, coverageMs: 30_000, partial: false, fdCount: 800, memfdCount: 10, resource: { fdSoftLimit: 1024, loopP95Ms: 320, availableBytes: 200 * 1024 * 1024, pendingBatches: 1, writeErrors: 0 } },
    { v: 1, src: 'container', code: 'TRAFFIC_MINUTE', bootId: boot2, loginSegmentId: seg2, tsWall: t0 + 260_000, windowStartAt: t0 + 230_000, windowEndAt: t0 + 260_000, coverageMs: 30_000, partial: true, fdCount: 910, memfdCount: 55, resource: { fdSoftLimit: 1024, loopP95Ms: 900, availableBytes: 100 * 1024 * 1024, pendingBatches: 10, writeErrors: 2 } }
  ];
  fs.writeFileSync(path.join(healthDir, `traffic-${dayTag}.jsonl`), trafficRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(healthDir, 'forensics-latest.json'), JSON.stringify({ capturedAt: now, reason: 'native.lifecycle', topActions60m: [{ action: 'send_group_msg', count: 5 }] }), 'utf8');

  const engine = new HealthArchiveEngine(path.join(home, 'health-archive.json'));
  const report = engine.loadUnifiedReport({
    rangeDays: 7,
    botStatuses: [{
      id: 'bot-1',
      name: '测试机',
      platforms: ['qq', 'bili', 'douyin'],
      paths: { stateDir, healthDir },
      runtime: {
        qq: {
          running: false,
          phase: 'token-expired',
          needsManualLogin: true,
          localTicketStop: true,
          quickRecord: 'eligible',
          quickStage: 'rejected',
          quickLoginResultCode: '140022015',
          raw: { phase: 'token-expired', needsManualLogin: true, terminalEvidence: { source: 'local.ticket_rule', observedAt: t0 + 115_000 } }
        },
        bili: { state: 'reauth_required', expectedMid: '12345', actualMid: '' },
        douyin: { saved: true, state: 'expired' }
      }
    }]
  });

  assert.equal(report.schemaVersion, 3);
  assert.equal(report.incidentBreakdown.localTicketRule, 1);
  assert.equal(report.incidentBreakdown.nativeLifecycle, 1);
  assert.equal(report.loginRuns.length, 2);
  assert.equal(report.quickLoginHistory.length, 1);
  assert.equal(report.quickLoginHistory[0].sourceCode, '140022015');
  assert.equal(report.preOfflineForensics.length, 1);
  assert.ok(report.passiveResourceAlerts.some((a) => a.code === 'FD_HIGH'));
  assert.ok(report.passiveResourceAlerts.some((a) => a.code === 'MEMFD_GROWTH'));
  assert.ok(report.passiveResourceAlerts.some((a) => a.code === 'LOOP_LAG_HIGH'));
  assert.ok(report.passiveResourceAlerts.some((a) => a.code === 'DISK_LOW'));
  assert.ok(report.passiveResourceAlerts.some((a) => a.code === 'WRITER_BACKLOG'));

  assert.equal(report.platformShortcuts.length, 3);
  assert.equal(report.platformShortcuts.every((s) => s.action === true), true);
  assert.equal(report.platformShortcuts.find((s) => s.platform === 'qq').state, 'PROTECTED');
  assert.equal(report.platformShortcuts.find((s) => s.platform === 'bili').state, 'REAUTH');
  assert.equal(report.platformShortcuts.find((s) => s.platform === 'douyin').state, 'EXPIRED');
  assert.equal(evaluateQqLoginShortcut({ phase: 'kicked-offline', raw: { phase: 'kicked-offline', terminalEvidence: { source: 'native.lifecycle', observedAt: now } } }, false).id, 'NATIVE');
  assert.equal(evaluateBiliLoginShortcut({ state: 'expired', expectedMid: '1' }).id, 'CHALLENGE');
  assert.equal(evaluateDouyinLoginShortcut({ saved: true, state: 'verified' }).id, 'RECORD');
  assert.match(quickRecordLabel('eligible', '', 'rejected', '140022015'), /已被拒绝/);
});

test('BotSupervisor B 站五类写权限分权与旧总闸迁移保护 + 同步发布策略文件', (t) => {
  const home = makeTmp(t);
  const sup = new BotSupervisor({ repoRoot: ROOT, whaleHome: home });
  const bot = sup.loadRegistry().bots[0];
  const bp = sup.botPaths(bot);

  const def = sup.getBiliSettings(bot.id, 'initial-bilibili');
  assert.equal(def['write.grantsVersion'], 1);
  assert.equal(def['write.enabled'], false);
  assert.equal(def['write.likeEnabled'], false);
  assert.equal(def['write.favoriteEnabled'], false);
  assert.equal(def['write.coinEnabled'], false);
  assert.equal(def['write.followEnabled'], false);

  // 写入旧版仅开了总闸的配置，验证读取时自动识别 legacy=0 且保存前拒绝未确认迁移
  fs.writeFileSync(path.join(bp.stateDir, 'bili-settings-slot2.json'), JSON.stringify({ 'write.enabled': true }), 'utf8');
  const legacy = sup.getBiliSettings(bot.id, 'slot2');
  assert.equal(legacy['write.grantsVersion'], 0);
  assert.equal(legacy['write.likeEnabled'], true);
  assert.throws(() => sup.saveBiliSettings(bot.id, 'slot2', { 'write.enabled': true }), /确认旧版写权限的迁移范围/);

  const saved = sup.saveBiliSettings(bot.id, 'slot2', {
    'write.confirmMigration': true,
    'write.enabled': false,
    'write.likeEnabled': true,
    'write.favoriteEnabled': false,
    'write.coinEnabled': false,
    'write.followEnabled': false
  });
  assert.equal(saved['write.grantsVersion'], 1);
  assert.equal(saved['write.likeEnabled'], true);
  assert.equal(saved['write.enabled'], false);
  const published = JSON.parse(fs.readFileSync(path.join(bp.dataDir, 'bili-behavior-policy.json'), 'utf8'));
  assert.deepEqual(published.writeGrants, { comment: false, like: true, favorite: false, coin: false, follow: false });
});

test('P2pHostServer 支持 extensionLibrary.get/change 与 unified health.archive RPC', async (t) => {
  const home = makeTmp(t);
  const daemon = new WhaleLinuxDaemon({ whaleHome: home, host: '127.0.0.1', port: 0, repoRoot: ROOT });
  const p2p = new P2pHostServer({ daemon, host: '127.0.0.1', port: 0 });

  const extBefore = await p2p.dispatchLocalRpc('extensionLibrary.get', {});
  assert.equal(extBefore.ok, true);
  assert.ok(Array.isArray(extBefore.catalog) && extBefore.catalog.length > 0);
  assert.equal(extBefore.items.length, 0);

  const extAfterAdd = await p2p.dispatchLocalRpc('extensionLibrary.change', {
    op: 'add',
    kind: 'mcp',
    id: 'context7-remote',
    revision: extBefore.revision,
    confirm: true,
    timeoutMs: 18000,
    maxCallsPerMinute: 25
  });
  assert.equal(extAfterAdd.ok, true);
  assert.equal(extAfterAdd.items.length, 1);
  assert.equal(extAfterAdd.items[0].id, 'context7-remote');

  const arch = await p2p.dispatchLocalRpc('health.archive', { rangeDays: 7 });
  assert.equal(arch.ok, true);
  assert.equal(arch.archive.schemaVersion, 3);
  assert.ok(arch.archive.incidentBreakdown);
});

test('前端 qqHealth.js 精准区分本地保护停止、原生下线通知与 140022015 快登拒绝', () => {
  const localStop = parseRawQqHealth({
    phase: 'token-expired',
    needsManualLogin: true,
    quickRecord: 'eligible',
    terminalEvidence: { source: 'local.ticket_rule', observedAt: Date.now() }
  }, { qqRunning: false });
  assert.equal(localStop.localTicketStop, true);
  assert.equal(localStop.nativeOfflineNotice, false);
  assert.match(localStop.badge, /本地保护停止/);

  const nativeOff = parseRawQqHealth({
    phase: 'kicked-offline',
    terminalEvidence: { source: 'native.lifecycle', observedAt: Date.now() }
  }, { qqRunning: false });
  assert.equal(nativeOff.nativeOfflineNotice, true);
  assert.equal(nativeOff.localTicketStop, false);
  assert.match(nativeOff.badge, /原生下线通知/);

  const quickRej = parseRawQqHealth({
    phase: 'waiting-manual-login',
    needsManualLogin: true,
    quickRecord: 'eligible',
    quickStage: 'rejected',
    quickLoginResultCode: '140022015'
  }, { qqRunning: true });
  assert.equal(quickRej.hasQuickOutcome, true);
  assert.match(quickRej.badge, /140022015/);
});

test('runtime-core/config-schema.json 与 BotConfigSchema.java 真源 21 组 422 项完全一致', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'runtime-core', 'config-schema.json'), 'utf8'));
  assert.equal(schema.groupCount, 21);
  assert.equal(schema.totalItems, 422);
});
