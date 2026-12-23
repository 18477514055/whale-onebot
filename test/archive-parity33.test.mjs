// [layer: shell-linux][layer: shell-android] No device, account or evidence ZIP required.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HealthArchiveEngine, serializeArchiveV2 } from '../linux/daemon/health-archive.mjs';
import { P2pHostServer } from '../linux/p2p/host-server.mjs';
import { aggregateHealthArchives, normalizeHealthArchive, quickReceiptText } from '../linux/web-ui/src/utils/healthArchive.js';
import { BehaviorForensicsTracker } from '../src/protocol/monitor-telemetry.mjs';
import { makeEvent, serializeEvent } from '../android/health/events.mjs';
import { verifyTracks } from '../scripts/verify-login-run.mjs';

const day = at => new Date(at).toISOString().slice(0, 10).replaceAll('-', '');
const web = reply => aggregateHealthArchives([{ connected: true, peer: { name: 'fixture', peerId: 'peer' },
  archive: normalizeHealthArchive(reply) }]);

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-parity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const health = path.join(dir, 'health');
  fs.mkdirSync(health);
  const now = Date.now() - 1000;
  const name = `events-${day(now)}.jsonl`;
  const file = path.join(health, name);
  const engine = new HealthArchiveEngine(path.join(dir, 'daemon.json'));
  function load(events) {
    if (events) fs.writeFileSync(file, events.map(serializeEvent).join('\n') + '\n');
    return engine.loadUnifiedReport({ botStatuses: [{ id: 'bot', paths: { stateDir: dir } }] });
  }
  return { dir, now, health, file, name, load };
}

function events(now) {
  const end = now - 7000;
  const emit = (code, source, tsWall, extra = {}) => makeEvent({ src: 'container', kind: 'result', code,
    source, tsWall, tsMono: tsWall - end + 100000, domain: 'qq_auth', bootId: 'before-boot', loginSegmentId: 'segment-a', ...extra });
  const quick = (code, source, at, snapshot, extra = {}) => emit(code, source, at, { bootId: 'fresh-boot',
    loginSegmentId: '', operationId: 'request-a', snapshot: { previousSegmentId: 'segment-a', previousIncidentId: 'incident-a',
      previousEndedAt: end, ...snapshot }, ...extra });
  return [
    emit('LOGIN_OK', 'native.login', end - 90000),
    emit('LOGIN_SAMPLE', 'local.lifecycle', end - 30000, { snapshot: { authenticated: true, intervalMs: 60000 } }),
    emit('QUICK_LOGIN_OBSERVATION', 'native.login_list', end - 1000, { snapshot: { point: 'T3', quickFlag: 'enabled' } }),
    emit('TOKEN_EXPIRED', 'local.ticket_rule', end + 1200, { observedAt: end, incidentId: 'incident-a' }),
    quick('QUICK_LOGIN_OBSERVATION', 'native.login_list', end + 3000,
      { point: 'T4', quickFlag: 'enabled', quickRecord: 'eligible', count: 2, clickElapsedMs: 1053 }),
    quick('QUICK_LOGIN_STAGE', 'native.quick_login', end + 3200,
      { quickStage: 'rejected', nativeElapsedMs: 195, clickElapsedMs: 1253 }, { sourceCode: '140022015' }),
    quick('QUICK_LOGIN_FAILED', 'native.quick_login', end + 3201,
      { quickStage: 'rejected', nativeElapsedMs: 195, clickElapsedMs: 1253 }, { sourceCode: '140022015' }),
    quick('QUICK_LOGIN_OBSERVATION', 'local.lifecycle', end + 3300,
      { point: 'T5' }, { evidence: 'unknown', unknown: 'unread' })
  ];
}

test('load cards preserve zero, missing counters, medians and per-device scope',()=>{
  const row={botId:'first',completeWindows:2,selectedRun:1,medianGroups:4.5,medianEffective:37.5,
    totals:{groupIn:{n:2,sum:90},effective:{n:2,sum:75},submit:{n:2,sum:0},messageId:{n:1,sum:0}}};
  const a=web({schemaVersion:3,loginRuns:[],botTrackSummaries:[row,{...row,listenerOnly:true}]});
  assert.equal(a.workloads.length,1);
  const w=a.workloads[0];assert.equal(w.groups,4.5);assert.equal(w.effective,37.5);
  assert.equal(w.submitted,0);assert.equal(w.receipts,null);assert.equal(w.valid,75);
});

test('split listener never inherits a previous single-account run, and Bili shortcut keeps its slot',t=>{
  const {dir,now,load,name}=fixture(t);
  load(events(now));
  const engine=new HealthArchiveEngine(path.join(dir,'daemon.json'));
  const bot={id:'bot',platforms:['qq','bili'],paths:{stateDir:dir},runtime:{qq:{runMode:'split-gui'},
    bili:{state:'verified',bindingId:'secondary',expectedMid:'654321',selfId:'654321'}}};
  const report=()=>engine.loadUnifiedReport({botStatuses:[bot]});
  assert.equal(report().loginRuns.length,0);
  const health=path.join(dir,'listener','health');fs.mkdirSync(health,{recursive:true});
  fs.writeFileSync(path.join(health,name),events(now-1000).map(serializeEvent).join('\n')+'\n');
  const a=report();assert.equal(a.loginRuns.length,1);assert.equal(a.loginRuns[0].listenerOnly,true);
  assert.equal(JSON.parse(serializeArchiveV2(a)).segments.length,0);
  assert.equal(a.botTrackSummaries[0].covered,false);assert.match(web(a).warnings.join(' '),/仅显示听筒号/);
  const sc=a.platformShortcuts.find(x=>x.platform==='bili');assert.equal(sc.bindingId,'secondary');assert.equal(sc.state,'ONLINE');
});

test('production events retain both clocks, count and explicit previous references without inventing a new segment', t => {
  const { load, now, file, name } = fixture(t);
  const rows = events(now);
  const report = load(rows);
  const failed = report.quickLoginHistory.find(e => e.code === 'QUICK_LOGIN_FAILED');
  assert.equal(failed.nativeElapsedMs, 195);
  assert.equal(failed.elapsedMs, 195);
  assert.equal(failed.clickElapsedMs, 1253);
  assert.equal(failed.previousSegmentId, 'segment-a');
  assert.equal(failed.previousIncidentId, 'incident-a');
  assert.equal(failed.previousEndedAt, rows[3].observedAt);
  assert.equal(failed.loginSegmentId, '');
  assert.equal(failed.linkedRun, 1);
  assert.equal(report.quickLoginHistory.find(e => e.point === 'T4').listCount, 2);
  assert.equal(report.loginRuns[0].nativeMs, 195);
  assert.deepEqual(report.loginRuns[0].points, ['', '', '', 'enabled', 'enabled', 'unread']);
  assert.equal(report.loginRuns[0].stopAt, rows[3].observedAt);
  assert.equal(report.loginRuns.length, 1);
  assert.equal(report.incidentBreakdown.localTicketRule, 1);
  const publicResult = verifyTracks(new Map([[`health/${name}`, () => fs.readFileSync(file)]]));
  assert.doesNotMatch(JSON.stringify(publicResult), /before-boot|segment-a|incident-a|request-a/);
  const old = rows[6];
  old.snapshot = { elapsedMs: 0, listCount: 0 };
  const legacy = load([old]).quickLoginHistory[0];
  assert.equal(legacy.listCount, 0);
  assert.equal(legacy.elapsedMs, 0);
});

test('do not join by time, segment alone, ambiguous reference, foreign scope or stale operation', t => {
  const { load, now } = fixture(t);
  for (const change of [q => delete q.operationId, q => delete q.snapshot.previousIncidentId,
    q => q.snapshot.previousEndedAt++, q => q.snapshot.previousSegmentId = 'segment-b',
    q => q.tsWall += 86400000, q => q.deviceId = 'different-device', q => q.loginSegmentId = 'segment-b']) {
    const rows = events(now);
    change(rows[6]);
    const result = load([...rows.slice(0, 4), rows[6]]);
    assert.equal(result.quickLoginHistory[0].linkedRun, undefined);
    assert.equal(result.loginRuns[0].quickAt, undefined);
  }
  const rows = events(now);
  const ambiguous = load([...rows.slice(0, 4), ...rows]);
  assert.ok(ambiguous.loginRuns.every(r => !r.quickAt));
  const next = structuredClone(rows[4]);
  next.operationId = 'request-b'; next.tsWall = now;
  const second = load([...rows, next]).loginRuns[0];
  assert.equal(second.quickCode, '');
  assert.equal(second.nativeMs, null);
  assert.equal(second.points[5], '');
});

test('JVM production compact archive ↔ Web and Linux health.archive RPC → JVM; v3 wins a dual-format reply', async t => {
  const { load, now, dir, health } = fixture(t);
  load(events(now));
  const bot = { id: 'bot', paths: { stateDir: dir } };
  const daemon = { archive: new HealthArchiveEngine(path.join(dir, 'daemon.json')),
    supervisor: { getBot: () => bot, listBots: () => [bot] } };
  const reply = await P2pHostServer.prototype.dispatchLocalRpc.call({ daemon }, 'health.archive', { botId: 'bot' });
  assert.equal(reply.ok, true);
  assert.equal(reply.archive.schemaVersion, 3);
  const v2 = reply.archiveJson;
  assert.equal(typeof v2, 'string');
  const ui = path.resolve(import.meta.dirname, '../android/app/src/com/whaleonebot/ui');
  const java = path.join(dir, 'Bridge.java');
  fs.writeFileSync(java, `import com.whaleonebot.ui.HealthArchiveEngine;
import java.io.File;
import java.nio.file.*;
public final class Bridge {
  public static void main(String[] args) throws Exception {
    HealthArchiveEngine.Report r = args.length == 2
      ? HealthArchiveEngine.loadFromDir(new File(args[0]), 7, Long.parseLong(args[1]))
      : HealthArchiveEngine.fromCompactJson(new String(Files.readAllBytes(Paths.get(args[0])), "UTF-8"));
    System.out.write(HealthArchiveEngine.toCompactJson(r,80,40,40).getBytes("UTF-8"));
    System.out.flush();
  }
}`);
  execFileSync('javac', ['--release', '8', '-Xlint:-options', '-encoding', 'UTF-8', '-d', dir,
    path.join(ui, 'BotConfigJson.java'), path.join(ui, 'HealthArchiveEngine.java'), java]);
  const bridge = (...args) => execFileSync('java', ['-cp', dir, 'Bridge', ...args], { encoding: 'utf8' });
  const androidJson = bridge(health, String(now));
  const projected = web({ ok: true, archiveJson: androidJson });
  assert.equal(projected.breakdown.localTicketRule, 1);
  assert.equal(projected.runs.length, 1);
  assert.equal(projected.runs[0].spanMs, 90000);
  assert.equal(projected.runs[0].samples, 1);
  assert.equal(projected.quickHistory[0].nativeElapsedMs, 195);
  assert.equal(projected.quickHistory[0].sourceCode, '140022015');
  assert.equal(projected.quickHistory[0].points[4], 'enabled');
  assert.equal(projected.quickHistory[0].listCount, undefined);
  const out = path.join(dir, 'projected.json');
  fs.writeFileSync(out, v2);
  const back = JSON.parse(bridge(out));
  assert.equal(back.summary.partial, true);
  assert.equal(back.summary.totalOffline, 1);
  assert.equal(back.incidents[0].isOffline, true);
  assert.equal(back.segments[0].endSource, 'local.ticket_rule');
  assert.equal(back.segments[0].mainDurationMs, 90000);
  assert.equal(back.segments[0].nativeMs, 195);
  assert.deepEqual(back.segments[0].points, JSON.parse(androidJson).segments[0].points);
  assert.equal(web(reply).quickHistory.find(q => q.point === 'T4').listCount, 2);
});

test('production daily + root + legacy + event replay deduplicate; old compact tails survive, periodic and stale do not', t => {
  const { load, dir, health, now } = fixture(t);
  const tracker = new BehaviorForensicsTracker(dir, { botId: 'bot', bootId: 'start', getSessionId: () => 'segment-a' });
  for (let i = 0; i < 50; i++) tracker.recordAction('send_group_msg', { now: now - 100 + i });
  const snapshot = tracker.saveSnapshot({ now, reason: 'native_kicked_offline', incidentId: 'incident' });
  fs.copyFileSync(path.join(dir, 'forensics-latest.json'), path.join(health, 'forensics-latest.json'));
  const event = makeEvent({ src: 'container', bootId: 'start', code: 'PRE_OFFLINE_FORENSICS', tsWall: now + 1,
    snapshot: { ...snapshot, unexpected: 'SHOULD_NOT_LEAK' } });
  const report = load([event]);
  assert.equal(report.preOfflineForensics.length, 1);
  assert.equal(report.preOfflineForensics[0].summary.last5mTimeline.length, 50);
  assert.doesNotMatch(JSON.stringify(report), /SHOULD_NOT_LEAK/);
  const daily = fs.readdirSync(health).find(name => /^forensics-\d{8}\.jsonl$/.test(name));
  fs.unlinkSync(path.join(health, daily));
  fs.unlinkSync(path.join(health, 'forensics-latest.json'));
  fs.unlinkSync(path.join(health, `events-${day(now)}.jsonl`));
  fs.rmdirSync(health);
  assert.equal(load().preOfflineForensics[0].summary.last5mTimeline.length, 40);
  fs.mkdirSync(health);
  tracker.saveSnapshot({ now, reason: 'periodic_5m' });
  fs.writeFileSync(path.join(health, daily), [{ tsWall: now - 10, tail: [['action', 'send_group_msg', 1]], payload: 'SHOULD_NOT_LEAK' },
    { tsWall: now - 9 * 86400000, tail: [] }].map(v => JSON.stringify(v)).join('\n'));
  const old = load().preOfflineForensics;
  assert.equal(old.length, 1);
  assert.equal(old[0].summary.tail[0][1], 'send_group_msg');
  assert.doesNotMatch(JSON.stringify(old), /SHOULD_NOT_LEAK/);
});

test('bounded replay reads and RPC projection flag truncation; no healthy defaults for missing evidence', t => {
  const { load, now, health } = fixture(t);
  const empty = load();
  assert.equal(empty.dualTrackStats.protocolUptimePct, null);
  assert.equal(web({ archive: empty }).breakdown, null);
  assert.equal(web({ archiveJson: 'invalid' }).breakdown, null);
  const doc = { archiveVersion: 2, summary: { totalOffline: 3, partial: true }, segments: [] };
  assert.match(web(doc).warnings.join(' '), /3 次下线/);
  const pending = load(events(now).slice(0, 2));
  const compact = JSON.parse(serializeArchiveV2(pending));
  assert.equal(compact.segments[0].active, false);
  compact.segments[0].active = true;
  const view = web(compact);
  assert.equal(view.breakdown.unclosed, 1);
  assert.equal(view.runs[0].stopAt, null);
  assert.equal(view.runs[0].active, undefined);
  assert.equal(web({ archive: pending }).warnings.some(s => s.includes('未采集')), true);
  const entries = Array.from({ length: 20 }, (_, n) => JSON.stringify({ tsWall: now - n, tail: [], fdCount: n }));
  fs.writeFileSync(path.join(health, `forensics-${day(now)}.jsonl`), 'x'.repeat(600000) + '\n' + entries.join('\n'));
  fs.writeFileSync(path.join(health, 'forensics-latest.json'), 'x'.repeat(300000));
  const bounded = load();
  assert.equal(bounded.dataQuality.partial, true);
  assert.equal(bounded.preOfflineForensics.length, 12);
  assert.equal(bounded.preOfflineForensics[0].at, now);
  assert.match(quickReceiptText({ ok: true, accepted: false, busy: true }), /正忙/);
  assert.match(quickReceiptText({ ok: false }), /未受理/);
  assert.match(quickReceiptText({ ok: true }), /是否成功/);
});
