#!/usr/bin/env node
// Offline only. Input is untrusted, and may contain *raw* personal data. Project
// numbers and fixed enums only; never print a parsed row, path or exception.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';

const MIN = 60_000, QUARTER = 15 * MIN, MAX_STEP = 2 * MIN, MiB = 1024 ** 2;
const HELP = 'node scripts/verify-login-run.mjs <证据.zip|解压根目录|health目录> [--hours 24|168] [--run N] [--json]';
const LIMITS = '仅核对本地采样覆盖；不证明平台在线、同号、业务送达或原因。请独立核对账号、群量及人证。';
const TRACK = /^health\/(events|traffic|flow)-20\d{6}\.jsonl$/;
const uint = x => Number.isSafeInteger(x) && x >= 0;
const time = x => uint(x) && x > 0 && x < 8.64e15 - 168 * 3600_000;
const id = x => typeof x === 'string' && x.length <= 256 && !!x.trim() && x !== 'null';
const obj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const utf8 = new TextDecoder('utf-8', { fatal: true });
const check = ok => { if (!ok) throw new Error('invalid input'); };
const kind = name => TRACK.exec(name)?.[1] ?? (name === 'health/annotations.jsonl' ? 'annotations' : null);
const wanted = name => kind(name) || name === 'index.json' || name === 'gaps.jsonl';

// Same central-directory approach as linux/daemon/updater.mjs, but that
// extractor writes all files. Here we only inflate selected entries in memory.
// Java ZipOutputStream can put CRC/sizes in a descriptor after the payload.
function zipFiles(buf, add) {
  const u16 = i => buf.readUInt16LE(i), u32 = i => buf.readUInt32LE(i);
  const end = buf.length - 22; // EvidenceBundle emits no comment or ZIP64.
  check(u32(end) === 0x06054b50 && !u16(end + 20) && !u32(end + 4));
  const count = u16(end + 10), dir = u32(end + 16);
  check(count <= 4096 && u16(end + 8) === count && dir + u32(end + 12) === end);
  const seen = new Set();
  let pos = dir;
  for (let n = 0; n < count; n++) {
    check(u32(pos) === 0x02014b50 && !u16(pos + 34));
    const flags = u16(pos + 8), method = u16(pos + 10), crc = u32(pos + 16);
    const packed = u32(pos + 20), size = u32(pos + 24), len = u16(pos + 28), local = u32(pos + 42);
    const name = utf8.decode(buf.subarray(pos + 46, pos + 46 + len));
    check(!(flags & ~0x080e) && [0, 8].includes(method) && (u32(pos + 38) >>> 28) !== 10);
    check(/^[\w.-]+(?:\/[\w.-]+)*\/?$/.test(name) && !name.split('/').some(p => p === '.' || p === '..'));
    check(!seen.has(name.toLowerCase()));
    seen.add(name.toLowerCase());
    pos += 46 + len + u16(pos + 30) + u16(pos + 32);
    check(pos <= end && u32(local) === 0x04034b50 && u16(local + 6) === flags && u16(local + 8) === method);
    check(u16(local + 26) === len && utf8.decode(buf.subarray(local + 30, local + 30 + len)) === name);
    const offset = local + 30 + len + u16(local + 28);
    check(offset + packed <= dir);
    if (!(flags & 8)) check(u32(local + 14) === crc && u32(local + 18) === packed && u32(local + 22) === size);
    if (!wanted(name)) continue;
    add(name, size, () => {
      const data = buf.subarray(offset, offset + packed);
      const raw = method === 0 ? data : inflateRawSync(data, { maxOutputLength: Math.max(1, size) });
      check(raw.length === size && crc32(raw) === crc);
      return raw;
    });
  }
  check(pos === end);
}

function inputFiles(input) {
  const files = new Map();
  let total = 0;
  function add(name, size, read) {
    total += size;
    check(size <= (name === 'index.json' ? 4 : 256) * MiB && total <= 1536 * MiB && files.size < 4096);
    files.set(name, read);
  }
  const stat = fs.lstatSync(input);
  if (stat.isFile()) {
    check(stat.size <= 256 * MiB);
    zipFiles(fs.readFileSync(input), add);
    check(files.has('index.json'));
  } else {
    check(stat.isDirectory());
    const entries = fs.readdirSync(input);
    const nested = entries.includes('health');
    const health = nested ? path.join(input, 'health') : input;
    check(fs.lstatSync(health).isDirectory());
    function register(file, name) {
      const s = fs.lstatSync(file);
      check(s.isFile()); // no symlinks, pipes or junctions
      add(name, s.size, () => {
        const bytes = fs.readFileSync(file);
        check(bytes.length === s.size);
        return bytes;
      });
    }
    for (const name of nested ? fs.readdirSync(health) : entries) {
      if (kind('health/' + name)) register(path.join(health, name), 'health/' + name);
    }
    for (const name of ['index.json', 'gaps.jsonl']) if (entries.includes(name)) register(path.join(input, name), name);
  }
  check([...files.keys()].some(name => kind(name) === 'events') || files.has('index.json'));
  return files;
}

function rows(bytes, onRow, onBad) {
  let count = 0;
  for (let pos = 0; pos < bytes.length;) {
    let end = bytes.indexOf(10, pos);
    if (end < 0) end = bytes.length;
    const line = bytes.subarray(pos, end);
    pos = end + 1;
    count++;
    let row;
    try {
      check(line.length <= 256 * 1024);
      row = JSON.parse(utf8.decode(line));
      check(obj(row));
    } catch { onBad(); continue; }
    onRow(row);
  }
  return count;
}

function archive(files) {
  const index = files.has('index.json') ? JSON.parse(utf8.decode(files.get('index.json')())) : null;
  if (files.has('index.json')) check(index?.schema === 1 && uint(index.fromMs) && time(index.toMs)
    && index.fromMs <= index.toMs && Array.isArray(index.coverage));
  const quality = { indexed: !!index, fromMs: index?.fromMs ?? null, toMs: index?.toMs ?? null,
    invalidRows: { events: 0, traffic: 0, flow: 0, annotations: 0 }, missingManifest: 0,
    eventLoss: 0, businessLoss: 0, filtered: 0, unmatchedSamples: 0 };
  const manifest = new Map(), gapCounts = new Map();
  const loss = (type, n = 1) => { quality[type === 'events' ? 'eventLoss' : 'businessLoss'] += n; };
  const typeOf = source => typeof source === 'string' && (kind(source) || /^health\/(events|traffic|flow)-/.exec(source)?.[1]);
  for (const file of index?.coverage ?? []) {
    const type = typeOf(file?.source);
    if (!type) continue;
    if (file.status !== 'ok' || !files.has(file.source)) loss(type);
    check(!manifest.has(file.source));
    manifest.set(file.source, file);
  }
  if (files.has('gaps.jsonl')) {
    rows(files.get('gaps.jsonl')(), row => {
      const type = typeOf(row.source);
      if (!type) return;
      const n = uint(row.count) && row.count > 0 ? row.count : 1;
      gapCounts.set(row.source, (gapCounts.get(row.source) ?? 0) + n);
      if (['filtered_fields', 'terminal_text_filtered'].includes(row.reason)) quality.filtered += n;
      else if (!['different_segment', 'out_of_range'].includes(row.reason)) loss(type, n);
    }, () => loss('events'));
  } else if (index) quality.missingManifest++;
  for (const [name, file] of manifest) {
    if (!obj(file.reasons)) continue;
    // The exporter excludes only these two reasons from gaps.jsonl. Detect
    // truncated manifests without counting benign projection as row loss.
    let expected = 0;
    for (const [reason, count] of Object.entries(file.reasons)) {
      check(uint(count));
      if (!['different_segment', 'out_of_range'].includes(reason)) expected += count;
    }
    if (expected !== (gapCounts.get(name) ?? 0)) loss(typeOf(name));
  }
  function scan(type, visit) {
    // Keep append order within day: sorting by wall time would hide clock reversals.
    for (const name of [...files.keys()].sort().filter(n => kind(n) === type)) {
      const count = rows(files.get(name)(), row => {
        const t = row.tsWall ?? row.at;
        if (index && time(t) && (t < index.fromMs || t > index.toMs)) { loss(type); return; }
        visit(row);
      }, () => { quality.invalidRows[type]++; loss(type); });
      if (index && count !== manifest.get(name)?.kept) loss(type);
    }
  }
  return { index, quality, scan };
}

const qq = row => row.platform === 'qq' || row.platform === 'QQ';
// The container's native events and traffic deliberately have no platform tag.
const container = row => row.src === 'container' && (!Object.hasOwn(row, 'platform') || qq(row));
const matched = row => !Object.hasOwn(row, '_segmentScope') || row._segmentScope === 'matched';
const identity = ['deviceId', 'slotId', 'botId', 'accountId', 'selfId', 'self_id', 'uin', 'uid'];
function consistent(keys, row) {
  for (const k of identity) if (row[k] != null && row[k] !== '') {
    if (typeof row[k] !== 'string' && !uint(row[k])) return false;
    if (Object.hasOwn(keys, k) && keys[k] !== String(row[k])) return false;
    keys[k] = String(row[k]);
  }
  return true;
}

function loginRuns(bundle, duration, onEvent) {
  const { scan, quality, index } = bundle;
  const runs = [];
  // [layer: diagnostics] A callback can carry newer traffic than the last minute sample.
  // Merge after classifying the tail: late teardown rows must never count as recovery.
  function mergeTraffic(r, row, t) {
    for (const k of ['lastInboundAt','lastOutboundOkAt']) {
      const v = row?.[k];
      if (time(v) && v >= r.startAt && v <= t) r[k] = Math.max(r[k] ?? 0, v);
    }
  }
  let active;
  function stop(reason, at, terminal = false) {
    if (!active) return;
    const r = active.report;
    r.stop = reason;
    r.stopAt = time(at) ? at : null;
    if (terminal && time(at) && at >= r.startAt) {
      r.endGapMs = at - r.through;
      if (at < r.through) r.conflict = true;
      // The terminal row is flushed after bridge shutdown. Restore the last sample
      // and replay only errors strictly before the observed decision, not its write time.
      if (!r.conflict) {
        Object.assign(r, active.sampleTickets);
        for (const ticket of active.tailTickets) {
          const t = ticket.t;
          if (t >= at) { r.terminalWindowErrors++; continue; }
          mergeTraffic(r, ticket, t);
          r.firstTicketErrorAt ??= t;
          r.lastTicketErrorAt = t;
          r.ticketPending = true;
        }
      }
    } else if (terminal || (time(at) && at < r.through)) r.conflict = true;
    active = null;
  }
  scan('events', e => {
    if (!container(e)) return;
    // Optional in-process archive projection only. Keep IDs and raw event
    // fields out of the offline verifier's return value and CLI output.
    onEvent?.(e, active?.report.run);
    const t = e.tsWall, mono = e.tsMono;
    if (e.code === 'BOOT') { stop('process_start', t); return; }
    if (e.domain !== 'qq_auth' && !(!e.domain && qq(e))) return;
    const sample = e.code === 'LOGIN_SAMPLE';
    const terminal = ['KICKED_OFFLINE', 'TOKEN_EXPIRED', 'LOGIN_OBSERVATION_END'].includes(e.code);
    const observed = e.evidence === 'observed' && id(e.bootId) && id(e.loginSegmentId) && matched(e)
      && (!index?.loginSegmentId || e.loginSegmentId === index.loginSegmentId) && time(t);
    if (e.code === 'LOGIN_OK') {
      stop('new_login', t);
      check(runs.length < 4096);
      const report = { run: runs.length + 1, startAt: time(t) ? t : null, through: time(t) ? t : null,
        coveredMs: 0, samples: 0, maxWallMs: 0, maxMonoMs: 0, maxReportedMs: 0, readyAt: null,
        firstTicketErrorAt:null,lastTicketErrorAt:null,ticketPending:false,ticketPendingSamples:0,terminalWindowErrors:0,lastInboundAt:null,lastOutboundOkAt:null,
        targetSampleAt: null, stop: 'unclosed', stopAt: null, endSource: null, endGapMs: null, conflict: false };
      active = { report, segment: e.loginSegmentId, boot: e.bootId, keys: {}, firstMono: mono, mono, seq: e.seq,
        tailTickets:[], sampleTickets:{firstTicketErrorAt:null,lastTicketErrorAt:null,ticketPending:false} };
      runs.push(active);
      if (!observed || e.source !== 'native.login' || !uint(mono) || (e.observedAt != null && e.observedAt !== t)
          || !consistent(active.keys, e)) stop('invalid_start', t);
      return;
    }
    if (!active) { if (sample) quality.unmatchedSamples++; return; }
    const r = active.report;
    if (observed && e.bootId===active.boot && e.loginSegmentId===active.segment && t>=r.startAt) {
      if (e.code==='MSF_SSO_ERR' && e.source==='native.msf' && ['-10004','-10003'].includes(String(e.sourceCode ?? e.rule?.actual))) {
        if (e.snapshot?.closing === true) { r.terminalWindowErrors++; return; }
        if (!consistent({ ...active.keys }, e)) return;
        active.tailTickets.push({t,lastInboundAt:e.snapshot?.lastInboundAt,lastOutboundOkAt:e.snapshot?.lastOutboundOkAt});
        r.firstTicketErrorAt ??= t;
        r.lastTicketErrorAt = t;
        r.ticketPending = true;
      }
      if ((sample && e.source==='local.lifecycle') || (e.code==='SSO_TICKET_STORM_OFFLINE' && e.source==='local.ticket_rule')) {
        mergeTraffic(r,e.snapshot,t);
        if (sample) {
          if (typeof e.snapshot?.ticketPending==='boolean') r.ticketPending=e.snapshot.ticketPending;
          else if (r.ticketPending && Math.max(r.lastInboundAt,r.lastOutboundOkAt)>r.lastTicketErrorAt) r.ticketPending=false;
          if (r.ticketPending) r.ticketPendingSamples++;
        }
      }
    }
    if (!sample && !terminal) {
      if (e.code === 'ONEBOT_READY' && e.source === 'local.protocol' && observed && t >= r.startAt
          && e.bootId === active.boot && e.loginSegmentId === active.segment && consistent({ ...active.keys }, e)) {
        r.readyAt ??= t;
      }
      return;
    }
    if (!observed) { stop('missing_evidence', t); return; }
    if (e.bootId !== active.boot) { stop('boot_change', t); return; }
    if (e.loginSegmentId !== active.segment) { stop('segment_change', t); return; }
    if (!consistent(active.keys, e)) { stop('identity_change', t); return; }
    if (terminal) {
      const at = e.observedAt ?? t;
      if (['native.lifecycle', 'local.ticket_rule', 'local.lifecycle'].includes(e.source)) r.endSource = e.source;
      stop(e.code, time(at) && at <= t ? at : null, true);
      return;
    }
    if (e.source !== 'local.lifecycle' || e.snapshot?.authenticated !== true || !uint(mono)) {
      stop('invalid_sample', t); return;
    }
    const wall = t - r.through, elapsed = mono - active.mono, reported = e.snapshot.intervalMs;
    r.maxWallMs = Math.max(r.maxWallMs, wall);
    r.maxMonoMs = Math.max(r.maxMonoMs, elapsed);
    if (uint(reported)) r.maxReportedMs = Math.max(r.maxReportedMs, reported);
    if (wall <= 0 || elapsed <= 0 || (uint(e.seq) && uint(active.seq) && e.seq <= active.seq)) {
      stop('clock_or_sequence_order', t); return;
    }
    if (wall > MAX_STEP || elapsed > MAX_STEP || (uint(reported) && reported > MAX_STEP)) { stop('sample_gap', t); return; }
    // intervalMs comes from the previous flush, just before makeEvent. Do not
    // accept a lost minute as one long interval when the row reports only 60s.
    if (!uint(reported) || !reported || Math.abs(wall - reported) > 5000) { stop('interval_mismatch', t); return; }
    active.mono = mono;
    active.seq = e.seq;
    r.through = t;
    for (const ticket of active.tailTickets) if (ticket.t <= t) mergeTraffic(r, ticket, ticket.t);
    active.tailTickets.length = 0;
    active.sampleTickets = {firstTicketErrorAt:r.firstTicketErrorAt,lastTicketErrorAt:r.lastTicketErrorAt,ticketPending:r.ticketPending};
    r.samples++;
    r.coveredMs = Math.min(t - r.startAt, mono - active.firstMono);
    if (r.coveredMs >= duration) r.targetSampleAt ??= t;
  });
  for (const { report: r } of runs) {
    if (active?.report === r) for (const ticket of active.tailTickets) mergeTraffic(r, ticket, ticket.t);
    r.tailMs = index && r.stop === 'unclosed' ? index.toMs - r.through : null;
    r.tailGap = r.tailMs > MAX_STEP || r.endGapMs > MAX_STEP;
    r.covered = !!r.targetSampleAt && !r.conflict && !quality.eventLoss && !quality.missingManifest;
  }
  return runs;
}

const phases = ['groupIn', 'effective', 'history', 'catchup', 'duplicate', 'startup', 'ageUnknown', 'denied', 'trigger',
  'modelStart', 'modelReturn', 'modelError', 'submit', 'protocolReturn', 'protocolReject', 'messageId', 'echo',
  'sendError', 'sendUnknown', 'sendBlocked', 'connected', 'disconnected', 'verified', 'earlierGroupRecordOnly',
  'earlierDirect', 'historyStart', 'historySkip', 'historyError', 'historyDuplicatePage', 'historyLiveSkip', 'faceSyncRead', 'faceCapacityRead', 'faceReadError', 'faceReadSkip'];
const windowFields = [...phases, 'minutes', 'groups', 'connectedMs', 'peak', 'p50', 'p95', 'p99', 'unresolved', 'dropped', 'writeErrors'];
const protocol = ['rssBytes', 'heapBytes', 'fdCount', 'memfdCount', 'fdSoftLimit', 'loopP95Ms', 'loopResolutionMs',
  'availableBytes', 'pendingBatches', 'writeErrors', 'unconfirmedLines'];
const core = ['rssBytes', 'heapBytes', 'cpuMs', 'lagMs', 'pending', 'leased', 'held', 'deferred', 'oldestAgeMs',
  'modelActive', 'runActive', 'wakePending', 'ingressChats', 'readPending', 'modelAttempts', 'modelRetries',
  'modelFailures', 'ingressPending', 'ingressRunning', 'ingressPeak', 'ingressOldestMs', 'ingressPeakWaitMs',
  'deferredTasks', 'pendingAgeMs', 'leasedAgeMs', 'heldAgeMs', 'deferredAgeMs', 'writeErrors', 'dropped'];

function resource(list, boot, at, fields, s, partial) {
  if (!list.has(boot)) {
    check(list.size < 1024);
    list.set(boot, { process: list.size + 1, rows: 0, partial: 0, firstAt: at, lastAt: at, metrics: {} });
  }
  const group = list.get(boot);
  group.rows++;
  if (partial) group.partial++;
  group.firstAt = Math.min(group.firstAt, at);
  group.lastAt = Math.max(group.lastAt, at);
  for (const field of fields) {
    const v = s[field];
    const m = group.metrics[field] ??= { n: 0, first: null, last: null, min: null, max: null };
    if (!uint(v)) continue;
    if (!m.n || at < m.firstAt) { m.firstAt = at; m.first = v; }
    if (!m.n || at >= m.lastAt) { m.lastAt = at; m.last = v; }
    m.min = Math.min(m.min ?? v, v);
    m.max = Math.max(m.max ?? v, v);
    m.n++;
  }
}

function business({ scan }, run, duration) {
  const windows = [], traffic = new Map(), agent = new Map();
  const notes = { delivery_observed: 0, delivery_not_seen: 0, unlinked: 0 };
  const from = run?.report.startAt ?? 0;
  const to = Math.max(from, Math.min(from + duration, run?.report.through ?? 0, run?.report.stopAt ?? Infinity));
  const inside = t => from < to && time(t) && t >= from && t <= to;
  const linked = e => !!run && matched(e) && id(run.segment) && e.loginSegmentId === run.segment
    && consistent({ ...run.keys }, e);
  const ignored = { malformedWindow: 0, crossesBoundary: 0, overlap: 0 };
  scan('annotations', e => {
    if (!['delivery_observed', 'delivery_not_seen'].includes(e.label) || (e.platform && !qq(e))) return;
    if (inside(e.at) && linked(e) && qq(e)) notes[e.label]++;
    else notes.unlinked++;
  });
  scan('traffic', e => {
    if (!container(e) || e.code !== 'TRAFFIC_MINUTE' || !inside(e.tsWall) || !linked(e) || e.bootId !== run.boot) return;
    resource(traffic, e.bootId, e.tsWall, protocol,
      { ...e.resource, fdCount: e.fdCount, memfdCount: e.memfdCount }, e.partial || !obj(e.resource) || e.resource.partial);
  });
  scan('flow', e => {
    if (!qq(e) || e.src !== 'agent' || !linked(e) || !id(e.bootId) || !['FLOW_MINUTE', 'FLOW_15M'].includes(e.code)) return;
    const s = e.snapshot, start = s?.startMs, end = s?.endMs;
    if (!time(start) || !time(end) || start >= end || e.tsWall !== end - 1) { ignored.malformedWindow++; return; }
    if (end <= from || start >= to) return;
    if (start < from || end > to) { ignored.crossesBoundary++; return; }
    if (e.code === 'FLOW_MINUTE') {
      resource(agent, e.bootId, end, core, s, s.partial !== false || s.resourceGap || end - start !== MIN);
      return;
    }
    check(windows.length < 4096);
    const item = { start, end, partial: s.partial !== false, overlap: false };
    for (const key of windowFields) item[key] = uint(s[key]) ? s[key] : null;
    item.complete = !item.partial && end - start === QUARTER && item.minutes === 15 && item.connectedMs === QUARTER
      && item.dropped === 0 && item.writeErrors === 0 && item.unresolved === 0
      && ['effective', 'groups', 'peak', 'p50', 'p95', 'p99'].every(k => item[k] !== null);
    windows.push(item);
  });
  windows.sort((a, b) => a.start - b.start || a.end - b.end);
  let last;
  for (const w of windows) {
    if (last && w.start < last.end) {
      last.overlap = w.overlap = true;
      last.complete = w.complete = false;
    }
    if (!last || w.end > last.end) last = w;
  }
  ignored.overlap = windows.filter(w => w.overlap).length;
  const complete = windows.filter(w => w.complete);
  const totals = {};
  for (const k of phases) {
    const values = complete.map(w => w[k]).filter(uint);
    totals[k] = { n: values.length, sum: values.length ? values.reduce((a, b) => a + b) : null };
  }
  return { from: from || null, to: to || null, completeWindows: complete.length,
    withoutCompleteWindowMs: to > from ? to - from - complete.length * QUARTER : null,
    totals, ignored, windows, protocol: [...traffic.values()], core: [...agent.values()], annotations: notes,
    delivery: 'manual_review' };
}

function format(result) {
  const { hours, selected, runs, quality, business: b } = result;
  const stamp = t => t ? new Date(t).toISOString() : '—';
  const lines = [`${hours}h 本地连续采样：${result.covered ? '已覆盖' : '待核'}；所选段 ${selected ?? '无'}`, LIMITS,
    `索引=${quality.indexed} 事件缺口=${quality.eventLoss} 缺清单=${quality.missingManifest} 未关联采样=${quality.unmatchedSamples} 业务缺口=${quality.businessLoss}`];
  for (const r of runs) {
    lines.push(`#${r.run} ${stamp(r.startAt)} → ${stamp(r.through)}；${(r.coveredMs / 3600_000).toFixed(4)}h，${r.samples} 次；${r.covered ? '已覆盖' : '待核'}`,
      `  协议就绪 ${stamp(r.readyAt)}；最大间隔(墙钟/单调/自报)=${r.maxWallMs}/${r.maxMonoMs}/${r.maxReportedMs}ms；${r.stop} ${r.endSource ?? ''} ${stamp(r.stopAt)}${r.conflict ? ' 时间冲突' : ''}${r.tailGap ? ' 尾部缺测' : ''}`);
    if (r.terminalWindowErrors) lines.push(`  终止时或之后另有 ${r.terminalWindowErrors} 次 MSF 票据错误，不计作先兆`);
  }
  lines.push(`业务区间 ${stamp(b.from)} → ${stamp(b.to)}；完整窗口 ${b.completeWindows}/${b.windows.length}；未被完整窗口覆盖 ${b.withoutCompleteWindowMs ?? '—'}ms；仅完整窗已知值合计：`,
    Object.entries(b.totals).map(([k, v]) => `${k}=${v.sum ?? '—'}(${v.n}窗)`).join(' '),
    '窗口 UTC 起止｜有效群消息 群数 峰值 p50 p95 p99 断连次数｜质量');
  for (const w of b.windows) {
    const counts = [w.effective, w.groups, w.peak, w.p50, w.p95, w.p99, w.disconnected];
    lines.push(`${stamp(w.start)} → ${stamp(w.end)} | ${counts.map(x => x ?? '—').join(' ')} | ${w.complete ? '完整' : w.overlap ? '重叠' : '不完整'}`);
  }
  for (const source of ['protocol', 'core']) {
    if (!b[source].length) lines.push(`${source} 无资源样本`);
    for (const group of b[source]) {
      lines.push(`${source} #${group.process} ${group.rows} 行（不完整 ${group.partial}）；首→末 / 最大 / 可用行数：`);
      for (const [k, m] of Object.entries(group.metrics)) if (m.n) lines.push(`  ${k} ${m.first}→${m.last} / ${m.max} / ${m.n}`);
    }
  }
  lines.push(`人证标注行：收到 ${b.annotations.delivery_observed}，未见 ${b.annotations.delivery_not_seen}，未关联 ${b.annotations.unlinked}；需人工抽查。`);
  return lines.join('\n');
}

// Reuse exactly the offline coverage rules on a bounded set of in-memory tracks.
// A live reader must pin both process and segment, never silently select a previous run.
export function verifyTracks(files, {hours = 24, number, marker, onEvent} = {}) {
  check(hours === 24 || hours === 168);
  const duration = hours * 3600_000, bundle = archive(files);
  const all = loginRuns(bundle, duration, onEvent);
  const selected = number ?? (all.length || null);
  const chosen = all[selected - 1];
  check(number == null || chosen);
  if (marker) check(chosen && chosen.boot === marker.bootId && chosen.segment === marker.loginSegmentId
    && chosen.report.startAt === marker.startedAt);
  return { hours, selected, covered: chosen?.report.covered ?? false, limits: LIMITS, quality: bundle.quality,
    runs: all.map(r => r.report), business: business(bundle, chosen, duration) };
}

function main(args) {
  if (args.length === 1 && ['-h', '--help'].includes(args[0])) { console.log(HELP + '\n' + LIMITS); return; }
  let input, hours = 24, number, json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') json = true;
    else if (arg === '--hours') { check(['24', '168'].includes(args[++i])); hours = Number(args[i]); }
    else if (arg === '--run') { check(/^[1-9]\d*$/.test(args[++i])); number = Number(args[i]); }
    else { check(!arg.startsWith('-') && !input); input = arg; }
  }
  check(input);
  const result = verifyTracks(inputFiles(input), {hours, number});
  console.log(json ? JSON.stringify(result) : format(result));
  if (!result.covered) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { main(process.argv.slice(2)); }
  catch {
    console.error(`输入、参数或格式异常，已停止核对。\n${HELP}`);
    process.exitCode = 2;
  }
}
