import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BehaviorForensicsTracker, CallbackObserver, EgressIpMonitor, MonitorEventLog,
  RiskProfileStore, readMonitorEventsFile, translateMonitorEvent
} from '../src/protocol/monitor-telemetry.mjs';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-evidence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function rows(file) {
  return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
}

function track(dir, prefix) {
  const health = path.join(dir, 'health');
  return fs.readdirSync(health).filter(name => name.startsWith(prefix + '-')).sort().flatMap(name => rows(path.join(health, name)));
}

test('只有精确事件名参与展示；无子串、原型属性、跨来源数字码和自填解释误译', t => {
  const log = new MonitorEventLog(temp(t));
  for (const [code, message] of [
    ['', 'duration_ms=1403'], ['NOT_KICKED', ''], ['', 'result=1200'], ['1429', 'model'], ['MODEL', '1429'],
    ['ACK', 'kicked 1006501, -10004/-10003, manual_logout, sso_ticket, unauthorized, muted, rate limit'],
    ['constructor', ''], ['__proto__', ''], ['AGENT_LLM_FAIL', '1401'], ['0', 'unknown']
  ]) {
    const translated = translateMonitorEvent(code, message);
    assert.equal(translated.code, code || 'RUNTIME_NOTICE');
    assert.equal(translated.category, 'diagnostic');
    assert.doesNotMatch(translated.title + translated.explain, /鉴权失败|被踢|禁言|发送受限|限流/);
  }
  const entry = log.record({ code: 'AGENT_LLM_FAIL', source: 'model', sourceCode: 1429,
    message: 'status 1429', title: '猜测', advice: '静置冷却', explain: '额度耗尽' });
  assert.equal(entry.code, 'AGENT_LLM_FAIL');
  assert.equal(entry.sourceCode, 1429);
  assert.equal(entry.evidence, 'unknown');
  assert.doesNotMatch(JSON.stringify(entry), /猜测|冷却|额度耗尽|发送受限/);
});

test('下线通知不合成平台码，证据和登录段逐事件读取；风险档案不再默认数字码', t => {
  const dir = temp(t);
  let segment = 'seg-1';
  const log = new MonitorEventLog(dir, { botId: 'a', bootId: 'boot-a', getSessionId: () => segment });
  const facts = { code: 'KICKED_OFFLINE', source: 'native', evidence: 'observed', incidentId: 'inc-1',
    evidenceRef: 'events:123', message: '登录已失效', unknown: '未提供数值码', meta: { kickType: null, sameDevice: false } };
  const first = log.record(facts);
  assert.equal(first.v, 2);
  assert.equal(first.sessionId, 'seg-1');
  assert.equal(first.sourceCode, '');
  assert.doesNotMatch(JSON.stringify(first), /1006501|异地登录|风控|冷却|静置/);
  segment = 'seg-2';
  const second = log.record({ ...facts, sourceCode: 0 });
  assert.equal(second.loginSegmentId, 'seg-2');
  assert.equal(second.sourceCode, 0);
  assert.deepEqual(track(dir, 'monitor'), [first, second]);
  assert.deepEqual(log.readRecent(), [second, first]);
  const profile = new RiskProfileStore(dir);
  assert.equal(profile.recordKick().recentKicks[0].code, 'KICKED_OFFLINE');
  assert.doesNotMatch(fs.readFileSync(profile.file, 'utf8'), /1006501/);
  log.getSessionId = () => { throw new Error('not ready'); };
  const missing = log.record({ code: 'UNKNOWN', evidence: 'inferred', source: 'sample' });
  assert.equal(missing.loginSegmentId, '');
  assert.equal(missing.evidence, 'unknown');
  assert.ok(missing.unknown);
});

test('历史摘要只读纠偏，旧标题、正文、分类和错误建议不作为新事实，坏行不占条数', t => {
  const dir = temp(t);
  const log = new MonitorEventLog(dir, { maxEntries: 2 });
  const old = { at: 42, id: 'old', code: '1006501', title: '被风控', explain: '异地登录',
    detail: '历史猜测', advice: '冷却', meta: { token: 'old-marker' } };
  const initial = JSON.stringify(old) + '\n{bad\n';
  fs.writeFileSync(log.file, initial);
  const [read] = readMonitorEventsFile(log.file, 1);
  assert.equal(read.legacyCode, '1006501');
  assert.equal(read.sourceCode, '');
  assert.equal(read.code, 'HISTORICAL_RECORD');
  assert.equal(read.source, 'unknown');
  assert.equal(read.evidence, 'unknown');
  assert.doesNotMatch(JSON.stringify(read), /风控|异地登录|猜测|冷却|old-marker/);
  assert.equal(fs.readFileSync(log.file, 'utf8'), initial);
  for (let i = 0; i < 40; i++) log.record({ code: 'BOOT' });
  assert.ok(fs.readFileSync(log.file, 'utf8').startsWith(initial));
});

test('摘要和全量轨递归脱敏，无回调入参，既保留数值诊断又不修改原对象', t => {
  const dir = temp(t);
  const log = new MonitorEventLog(dir);
  const marker = 'fixture-only-marker';
  const meta = { nativeResult: 0, kickType: null, sameDevice: false,
    nested: [{ token: marker, password: marker, api_key: marker, accessToken: marker,
      Cookie: `x=1; y=${marker}`, credentials: { value: marker }, proxy_auth: marker,
      ticket: marker, qrCode: marker, prompt: marker, raw_message: marker, headers: { Authorization: marker },
      detail: `socks5://user:${marker}@example.invalid`, note: `Bearer ${marker}` }] };
  meta.self = meta;
  Object.defineProperty(meta, 'danger', { enumerable: true, get() { throw new Error('getter invoked'); } });
  const entry = log.record({ code: 'KICKED_OFFLINE', message: `cookie: a=1; b=${marker}\ntoken="${marker} tail"`, meta });
  assert.equal(entry.meta.nativeResult, 0);
  assert.equal(entry.meta.sameDevice, false);
  assert.equal(entry.meta.kickType, null);
  assert.equal(meta.nested[0].token, marker);
  const obs = new CallbackObserver(log);
  const wrapped = obs.wrap('demo', x => x);
  assert.equal(wrapped(marker), marker);
  for (const value of [entry, obs.snapshot(), rows(log.file), track(dir, 'monitor'), log.readRecent()]) {
    assert.ok(!JSON.stringify(value).includes(marker));
  }
});

test('本地跨午夜全量追加，摘要截断可辨、淘汰和重建不丢原文或关联字段', t => {
  const dir = temp(t);
  const log = new MonitorEventLog(dir, { botId: 'bot', bootId: 'boot', getSessionId: () => 'seg', maxEntries: 3 });
  const start = new Date(2026, 11, 18, 23, 59, 59, 998).getTime();
  let i = 0;
  t.mock.method(Date, 'now', () => start + i);
  const summaries = [];
  for (; i < 40; i++) summaries.push(log.record({ code: 'SAMPLE', source: 'test', evidence: 'observed',
    incidentId: 'incident', message: 'a'.repeat(512) + i, meta: { i } }));
  const all = track(dir, 'monitor');
  assert.equal(all.length, 40);
  assert.equal(rows(path.join(dir, 'health', 'monitor-20261218.jsonl')).length, 2);
  assert.equal(rows(path.join(dir, 'health', 'monitor-20261219.jsonl')).length, 38);
  assert.deepEqual(all.map(e => e.id), summaries.map(e => e.id));
  assert.ok(all.every(e => e.detail === 'a'.repeat(512) + e.meta.i && e.bootId === 'boot' && e.loginSegmentId === 'seg'));
  assert.equal(summaries[0].detailTruncated, true);
  assert.deepEqual(rows(log.file), summaries.slice(-3));
  fs.unlinkSync(log.file);
  assert.equal(log.readRecent(40).length, 40);
  assert.equal(log.rebuildSummary(), true);
  assert.deepEqual(rows(log.file), summaries.slice(-3));
  assert.deepEqual(track(dir, 'monitor'), all);
});

test('中断后摘要和原档的残行不吞下一条记录', t => {
  const dir = temp(t);
  const log = new MonitorEventLog(dir);
  t.mock.method(Date, 'now', () => new Date(2026, 11, 18, 12).getTime());
  const archive = path.join(dir, 'health', 'monitor-20261218.jsonl');
  fs.mkdirSync(path.dirname(archive));
  for (const file of [archive, log.file]) fs.writeFileSync(file, '{unfinished');
  const entry = log.record({ code: 'BOOT', operationId: 'op-1', occurredAt: 1234 });
  for (const file of [archive, log.file]) {
    assert.deepEqual(readMonitorEventsFile(file), [entry]);
    assert.equal(entry.operationId, 'op-1');
    assert.equal(entry.occurredAt, 1234);
    assert.equal(entry.observedAt, entry.at);
  }
});

test('一轨写失败不影响另一轨；失败有标记，未归档行不被自动淘汰', t => {
  const dir = temp(t);
  const log = new MonitorEventLog(dir, { maxEntries: 1 });
  fs.writeFileSync(path.join(dir, 'health'), 'blocked');
  const failed = log.record({ code: 'BOOT', message: 'a'.repeat(501) });
  assert.equal(failed.archiveFailed, true);
  assert.equal(failed.detail.length, 501);
  assert.equal(log.writeFailures.archive, 1);
  fs.unlinkSync(path.join(dir, 'health'));
  for (let i = 0; i < 39; i++) log.record({ code: 'SAMPLE' });
  assert.equal(rows(log.file)[0].id, failed.id);
  const secondDir = temp(t);
  const second = new MonitorEventLog(secondDir);
  fs.mkdirSync(second.file);
  const event = second.record({ code: 'BOOT' });
  assert.equal(event.summaryFailed, true);
  assert.equal(track(secondDir, 'monitor')[0].id, event.id);
});

test('终态快照保全全环；摘要仍为最近 40 条，未知原生值不填 0', t => {
  const dir = temp(t);
  const tracker = new BehaviorForensicsTracker(dir, { botId: 'bot', maxRing: 45 });
  const end = Date.now();
  for (let i = 0; i < 44; i++) tracker.recordAction('send_group_msg', { ok: false, now: end - 44 + i });
  tracker.recordAction('send_group_msg', { nativeResult: 0, retcode: 0, now: end });
  const snapshot = tracker.saveSnapshot({ reason: 'native_kicked_offline', bootId: 'boot', loginSegmentId: 'seg', incidentId: 'inc', now: end });
  assert.equal(snapshot.last5mTimeline.length, 40);
  assert.equal(snapshot.timelineTruncated, true);
  tracker.recordMsf(0, end + 1);
  tracker.saveSnapshot({ reason: 'sso_ticket_revoked_-10003', now: end + 2 });
  tracker.saveSnapshot({ reason: 'periodic_5m', now: end + 3 });
  const archive = track(dir, 'forensics');
  assert.equal(archive.length, 2);
  assert.equal(archive[0].last5mTimeline.length, 45);
  assert.equal(archive[0].timelineTruncated, false);
  assert.equal(archive[0].last5mTimeline[0].nativeResult, null);
  assert.equal(archive[0].last5mTimeline[0].retcode, null);
  assert.equal(archive[0].last5mTimeline.at(-1).nativeResult, 0);
  assert.equal(archive[0].bootId, 'boot');
  assert.equal(archive[0].sessionId, 'seg');
  assert.equal(archive[0].incidentId, 'inc');
  assert.equal(archive[1].timelineTruncated, true);
  assert.equal(JSON.parse(fs.readFileSync(tracker.filePath, 'utf8')).reason, 'periodic_5m');
});

test('公网探针不复用上次登录的基线、变化计数或晚到响应，跨族和失败读数不可比', async t => {
  const dir = temp(t);
  fs.writeFileSync(path.join(dir, 'egress.json'), JSON.stringify({ loginIp: '192.0.2.8', currentIp: '192.0.2.9', changes: [{ at: Date.now() }] }));
  const log = new MonitorEventLog(dir);
  const response = ip => ({ ok: true, text: async () => JSON.stringify({ ip }) });
  const readings = ['192.0.2.1', '192.0.2.2', '2001:db8::1', '192.0.2.3'];
  const monitor = new EgressIpMonitor(dir, { monitorLog: log, fetchImpl: async () => response(readings.shift()) });
  t.after(() => monitor.stop());
  const initial = await monitor.probeOnce();
  assert.equal(initial.loginIp, '192.0.2.1');
  assert.equal(initial.changesLast30m, 0);
  assert.equal((await monitor.probeOnce()).changesLast30m, 1);
  assert.equal((await monitor.probeOnce()).baselineComparable, false);
  const next = await monitor.probeOnce({ isLoginBaseline: true });
  assert.equal(next.changesLast30m, 0);
  assert.equal(next.changedSinceLogin, false);
  monitor.fetchImpl = async () => ({ ok: false, status: 503 });
  assert.equal((await monitor.probeOnce()).baselineComparable, false);
  const late = Promise.withResolvers();
  monitor.fetchImpl = () => late.promise;
  const pending = monitor.probeOnce();
  monitor.start({ proxyConfigured: true });
  late.resolve(response('192.0.2.77'));
  assert.equal((await pending).loginIp, '');
  assert.equal(JSON.parse(fs.readFileSync(monitor.file, 'utf8')).baselineComparable, false);
  assert.ok(!log.readRecent().some(e => e.code === 'EGRESS_IP_FLAP'));
});
