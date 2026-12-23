import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ZipWriter } from '../scripts/lib/zip-store.mjs';

const cli = fileURLToPath(new URL('../scripts/verify-login-run.mjs', import.meta.url));
const T = Date.UTC(2026, 11, 17, 23, 45), M = 60_000, DAY = 1440;
const bootId = 'fixture-private-boot', loginSegmentId = 'fixture-private-segment';
const lines = rows => rows.map(row => JSON.stringify(row) + '\n').join('');
const event = (minute, extra = {}) => ({ src: 'container', domain: 'qq_auth', bootId, loginSegmentId,
  tsWall: T + minute * M, tsMono: minute * M + 500, seq: minute + 1, evidence: 'observed',
  ...(minute ? { source: 'local.lifecycle', code: 'LOGIN_SAMPLE', snapshot: { authenticated: true, intervalMs: M } }
    : { source: 'native.login', code: 'LOGIN_OK', observedAt: T, detail: 'fixture-private-detail' }), ...extra });
const samples = (end = DAY) => Array.from({ length: end + 1 }, (_, i) => event(i));
const flow = (start, minutes, fields = {}, extra = {}) => ({ src: 'agent', platform: 'qq', bootId: 'fixture-private-core',
  loginSegmentId, domain: 'flow', code: minutes === 1 ? 'FLOW_MINUTE' : 'FLOW_15M', tsWall: T + (start + minutes) * M - 1,
  snapshot: { startMs: T + start * M, endMs: T + (start + minutes) * M, minutes, partial: false, groups: 2,
    connectedMs: minutes * M, peak: 3, p50: 0, p95: 3, p99: 3, effective: 4, dropped: 0, writeErrors: 0,
    unresolved: 0, submit: 2, protocolReturn: 1, protocolReject: 1, messageId: 1, echo: 0, ...fields }, ...extra });

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-private-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function invoke(input, args = [], expected = 1) {
  const r = spawnSync(process.execPath, [cli, input, ...args], { encoding: 'utf8' });
  assert.doesNotMatch(r.stdout + r.stderr, /fixture-private|anon-|918273645|source-line|stack trace/i);
  assert.equal(r.status, expected, r.stderr || r.stdout.slice(0, 256));
  if (expected === 2) { assert.equal(r.stdout, ''); assert.match(r.stderr, /格式异常/); return; }
  assert.equal(r.stderr, '');
  return args.includes('--json') ? JSON.parse(r.stdout) : r.stdout;
}
const run = (dir, expected = 1, ...args) => invoke(dir, ['--json', ...args], expected);
const raw = (dir, events, name = 'events-20261217.jsonl') => fs.writeFileSync(path.join(dir, name), lines(events));

test('eight daily files: 168h sampled locally, no inference from open end, no business or identity claim', t => {
  const dir = temp(t);
  const days = new Map();
  for (const e of samples(7 * DAY)) {
    const day = new Date(e.tsWall).toISOString().slice(0, 10).replaceAll('-', '');
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(e);
  }
  for (const [day, events] of [...days].reverse()) raw(dir, events, `events-${day}.jsonl`);
  assert.equal(days.size, 8);
  const r = run(dir, 0, '--hours', '168');
  assert.equal(r.covered, true);
  assert.equal(r.runs[0].samples, 10080);
  assert.equal(r.runs[0].stop, 'unclosed');
  assert.equal(r.business.delivery, 'manual_review');
  assert.equal(r.business.totals.effective.sum, null);
  assert.equal(r.business.withoutCompleteWindowMs, 168 * 3600_000);
  const text = invoke(dir, [], 0);
  assert.match(text, /不证明平台在线/);
  assert.match(text, /无资源样本/);
});

test('latest run by default; no joining across replacement, terminal, end, gap, or business-only events', t => {
  const d = temp(t);
  raw(d, [event(0, { code: 'ONEBOT_READY' }), event(1, { code: 'ONLINE_SEGMENT_START' }), event(2)]);
  assert.equal(run(d).selected, null);
  for (const [code, source] of [['LOGIN_OBSERVATION_END', 'local.lifecycle'], ['TOKEN_EXPIRED', 'local.ticket_rule'],
    ['TOKEN_EXPIRED', 'local.lifecycle'], ['KICKED_OFFLINE', 'native.lifecycle']]) {
    const rows = samples();
    rows[720] = event(720, { code, source, observedAt: T + 720 * M - 500 });
    raw(d, rows);
    const r = run(d);
    assert.equal(r.runs[0].stop, code);
    assert.equal(r.runs[0].endSource, source);
    assert.equal(r.runs[0].endGapMs, M - 500);
    assert.equal(r.runs[0].through, T + 719 * M);
    assert.equal(r.quality.unmatchedSamples, 720);
  }
  const later = T + (DAY + 2) * M;
  raw(d, [...samples(), event(0, { tsWall: later, observedAt: later, loginSegmentId: 'anon-new' })]);
  assert.equal(run(d).selected, 2);
  assert.equal(run(d, 0, '--run', '1').runs[0].stop, 'new_login');
  const conflict = [...samples(), event(DAY + 1, { code: 'KICKED_OFFLINE', observedAt: T + (DAY - 1) * M })];
  raw(d, conflict);
  assert.equal(run(d).runs[0].conflict, true);
  raw(d, [...samples(DAY - 1), event(DAY + 10, { code: 'LOGIN_OBSERVATION_END' })]);
  assert.equal(run(d).runs[0].endGapMs, 11 * M);
});

test('order is append order; intervals, credentials of evidence and observed identities fail closed', t => {
  const d = temp(t);
  const rows = samples();
  const cases = [
    [{ tsWall: T }, 'clock_or_sequence_order'], [{ tsMono: 500 }, 'clock_or_sequence_order'],
    [{ seq: 1 }, 'clock_or_sequence_order'], [{ tsMono: 500 + 2 * M + 1 }, 'sample_gap'],
    [{ tsWall: T + 120001 }, 'sample_gap'], [{ tsMono: undefined }, 'invalid_sample'],
    [{ snapshot: { authenticated: false, intervalMs: M } }, 'invalid_sample'],
    [{ snapshot: { authenticated: true, intervalMs: 120001 } }, 'sample_gap'],
    [{ snapshot: { authenticated: true } }, 'interval_mismatch'], [{ bootId: 'anon-other' }, 'boot_change'],
    [{ loginSegmentId: 'anon-other' }, 'segment_change'], [{ selfId: '918273645' }, 'identity_change'],
    [{ evidence: 'unknown' }, 'missing_evidence'], [{ _segmentScope: 'time_only' }, 'missing_evidence'],
    [{ code: 'BOOT' }, 'process_start'],
  ];
  for (const [extra, reason] of cases) {
    raw(d, [event(0, { selfId: 'fixture-private-account' }), event(1, extra), ...rows.slice(2)]);
    assert.equal(run(d).runs[0].stop, reason);
  }
  raw(d, [event(0, { source: 'local.lifecycle' }), ...rows.slice(1)]);
  assert.equal(run(d).runs[0].stop, 'invalid_start');
  raw(d, rows.filter((_, i) => i !== 1)); // measured 120s, row claims only 60s
  assert.equal(run(d).runs[0].stop, 'interval_mismatch');
  raw(d, [event(0), event(2, { snapshot: { authenticated: true, intervalMs: 2 * M } }), ...rows.slice(3)]);
  assert.equal(run(d, 0).runs[0].maxWallMs, 120000);
  raw(d, rows.map(e => ({ ...e, tsMono: e.tsMono - e.seq + 1 })));
  assert.equal(run(d).runs[0].coveredMs, DAY * (M - 1));
});

test('QQ only; closure of business does not reset login; flow windows and resources use distinct process generations', t => {
  const d = temp(t);
  raw(d, [event(0), event(1, { code: 'ONEBOT_READY', source: 'local.protocol' }), event(1, { code: 'ONLINE_SEGMENT_END' }),
    event(1, { code: 'KICKED_OFFLINE', platform: 'bilibili' }), event(0, { platform: 'douyin' }), ...samples().slice(1)]);
  const newStages = { earlierGroupRecordOnly: 4, earlierDirect: 5, historyStart: 2, historySkip: 1, historyError: 0,
    faceSyncRead: 2, faceCapacityRead: 0, faceReadError: 1, faceReadSkip: 3 };
  raw(d, [flow(0, 15, newStages), flow(15, 15, { partial: true }), flow(30, 15, { unresolved: 1 }),
    flow(45, 15), flow(45, 15), flow(60, 15, { writeErrors: 1 }), flow(75, 15, { dropped: 1 }),
    flow(90, 15, { effective: 0, groups: 0, submit: undefined, peak: 0, p95: 0, p99: 0 }),
    flow(DAY - 5, 15), flow(105, 15, {}, { code: 'FLOW_STAGE' }),
    ...[{ platform: 'douyin' }, { platform: 'bilibili' }, { platform: undefined }, { loginSegmentId: '' },
      { loginSegmentId: 'anon-other' }, { _segmentScope: 'time_only' }].map(x => flow(0, 15, { effective: 918273645 }, x)),
    flow(0, 1, { rssBytes: 10, ingressPending: 1, ingressPeakWaitMs: 212 }),
    flow(1, 1, { rssBytes: 20, resourceGap: true }), flow(2, 1, { rssBytes: 11 }, { bootId: 'fixture-private-next' })], 'flow-20261217.jsonl');
  const traffic = { src: 'container', bootId, loginSegmentId, code: 'TRAFFIC_MINUTE', tsWall: T + M, fdCount: 10, resource: { rssBytes: 3 } };
  raw(d, [traffic, { ...traffic, tsWall: T + M * 2, fdCount: 11 }, { ...traffic, platform: 'douyin' },
    { ...traffic, bootId: 'anon-other' }, { ...traffic, loginSegmentId: 'anon-other' }], 'traffic-20261217.jsonl');
  const note = { at: T + M, label: 'delivery_observed', incidentKey: 'fixture-private-note' };
  raw(d, [note, { ...note, platform: 'qq', loginSegmentId }, { ...note, platform: 'qq', loginSegmentId, label: 'delivery_not_seen' },
    { ...note, platform: 'douyin', loginSegmentId }], 'annotations.jsonl');
  const r = run(d, 0);
  assert.equal(r.runs.length, 1);
  assert.equal(r.runs[0].readyAt, T + M);
  const b = r.business;
  assert.equal(b.windows.length, 8);
  assert.equal(b.completeWindows, 2);
  assert.equal(b.ignored.overlap, 2);
  assert.equal(b.ignored.crossesBoundary, 1);
  assert.deepEqual(b.totals.effective, { n: 2, sum: 4 });
  assert.deepEqual(b.totals.submit, { n: 1, sum: 2 });
  for (const [key, sum] of Object.entries(newStages)) {
    assert.deepEqual(b.totals[key], { n: 1, sum });
    assert.equal(b.windows.at(-1)[key], null);
  }
  assert.equal(b.totals.echo.sum, 0);
  assert.equal(b.windows[0].p95, 3);
  assert.equal(b.core.length, 2);
  assert.equal(b.core[0].metrics.rssBytes.last, 20);
  assert.equal(b.core[0].metrics.ingressPending.n, 1);
  assert.equal(b.core[0].metrics.ingressPeakWaitMs.max, 212);
  assert.equal(b.core[1].metrics.pendingAgeMs.first, null);
  assert.equal(b.protocol[0].rows, 2);
  assert.equal(b.protocol[0].metrics.fdCount.last, 11);
  assert.deepEqual(b.annotations, { delivery_observed: 1, delivery_not_seen: 1, unlinked: 1 });
});

function bundle() {
  const data = samples().map(e => ({ ...e, _segmentScope: 'matched', loginSegmentId: 'anon-fixture-private', bootId: 'anon-container' }));
  const tracks = { 'health/events-20261217.jsonl': data.slice(0, 15), 'health/events-20261218.jsonl': data.slice(15) };
  const index = { schema: 1, loginSegmentId: data[0].loginSegmentId, fromMs: T, toMs: T + DAY * M,
    coverage: Object.entries(tracks).map(([source, records]) => ({ source, status: 'ok', kept: records.length })) };
  return { ...Object.fromEntries(Object.entries(tracks).map(([name, records]) => [name, lines(records)])),
    'gaps.jsonl': lines([{ source: index.coverage[0].source, count: 2, reason: 'filtered_fields' }]),
    'index.json': JSON.stringify(index), 'logs/bot.log': 'fixture-private-log', 'cache/monitor-events.jsonl': lines(samples(1)) };
}
function zip(entries) {
  const writer = new ZipWriter();
  for (const [name, text] of Object.entries(entries)) writer.add(name, text, { deflate: name.endsWith('.jsonl') });
  return writer.finish();
}

// Equivalent to ZipOutputStream's signed data descriptor for the first entry.
function javaDescriptor(buf) {
  const end = buf.length - 22, dir = buf.readUInt32LE(end + 16);
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50);
  buf.copy(descriptor, 4, 14, 26);
  const offset = 30 + buf.readUInt16LE(26) + buf.readUInt32LE(18);
  buf.writeUInt16LE(0x808, 6); buf.writeUInt16LE(0x808, dir + 8);
  buf.fill(0, 14, 26);
  for (let p = dir; p < end; p += 46 + buf.readUInt16LE(p + 28)) {
    if (p !== dir) buf.writeUInt32LE(buf.readUInt32LE(p + 42) + 16, p + 42);
  }
  buf.writeUInt32LE(dir + 16, end + 16);
  return Buffer.concat([buf.subarray(0, offset), descriptor, buf.subarray(offset)]);
}

test('Android-style ZIP with data descriptor, STORE + DEFLATE and unpacked index agree; gaps counted, no extraction', t => {
  const d = temp(t), file = path.join(d, 'fixture-private.zip'), entries = bundle();
  fs.writeFileSync(file, javaDescriptor(zip(entries)));
  const result = run(file, 0);
  assert.deepEqual(fs.readdirSync(d), ['fixture-private.zip']);
  assert.equal(result.quality.filtered, 2);
  for (const [name, data] of Object.entries(entries)) {
    fs.mkdirSync(path.dirname(path.join(d, name)), { recursive: true });
    fs.writeFileSync(path.join(d, name), data);
  }
  assert.deepEqual(run(d, 0), result);
  fs.appendFileSync(path.join(d, 'gaps.jsonl'), lines([{ source: 'health/events-20261217.jsonl', count: 1, reason: 'mixed_risk' }]));
  assert.equal(run(d).quality.eventLoss, 1);
  fs.writeFileSync(path.join(d, 'gaps.jsonl'), '');
  const index = JSON.parse(entries['index.json']);
  index.coverage[0].status = 'changed';
  fs.writeFileSync(path.join(d, 'index.json'), JSON.stringify(index));
  assert.equal(run(d).quality.eventLoss, 1);
  fs.appendFileSync(path.join(d, 'health/events-20261217.jsonl'), 'source-line\n');
  assert.equal(run(d).quality.invalidRows.events, 1);
});

test('malformed, oversized, path traversal and CRC fail without echoing raw input or paths', t => {
  const d = temp(t), file = path.join(d, 'fixture-private.zip');
  const good = zip(bundle());
  const dir = good.readUInt32LE(good.length - 6);
  for (const mutate of [b => b.subarray(0, b.length - 3), b => {
    b.write('../', 30); b.write('../', dir + 46); return b;
  }, b => {
    b.writeUInt32LE(0, 14); b.writeUInt32LE(0, dir + 16); return b;
  }, b => {
    b.writeUInt32LE(0x40000000, 22); b.writeUInt32LE(0x40000000, dir + 24); return b;
  }]) {
    fs.writeFileSync(file, mutate(Buffer.from(good)));
    run(file, 2);
  }
  run(path.join(d, 'fixture-private-missing'), 2);
  run(file, 2, '--hours', '1');
});

test('index bounds, gap manifest and tail are checked independently of elapsed time', t => {
  const d = temp(t), file = path.join(d, 'evidence.zip'), entries = bundle();
  const index = JSON.parse(entries['index.json']);
  function verify(status) {
    entries['index.json'] = JSON.stringify(index);
    fs.writeFileSync(file, zip(entries));
    return run(file, status);
  }
  index.coverage[0].reasons = { filtered_fields: 2, different_segment: 4, out_of_range: 3 };
  index.toMs += 10 * M;
  const r = verify(0);
  assert.equal(r.runs[0].tailGap, true);
  assert.equal(r.runs[0].coveredMs, DAY * M);
  index.coverage[0].reasons.malformed_json = 1;
  assert.equal(verify(1).quality.eventLoss, 1);
  delete index.coverage[0].reasons.malformed_json;
  index.toMs = T + DAY * M - 1;
  assert.equal(verify(1).runs[0].samples, DAY - 1);
  index.toMs++;
  index.loginSegmentId = 'anon-other';
  assert.equal(verify(1).runs[0].stop, 'invalid_start');
});
