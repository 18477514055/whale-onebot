// 核心观察轨。所有外部输入只用于内存判断，写盘只接受固定枚举、计数和本进程生成的序号。
// 一次消息对应 ref，一批处理对应 run，一次出站操作对应 op；都以 bootId 为命名空间。
import fs from 'node:fs';
import path from 'node:path';
import { BOOT_ID, dayKey, resolveHealthDir } from './health-reporter.js';

const MIN = 60_000, QUARTER = 15 * MIN, WINDOW = 5 * MIN;
const STAGES = `groupIn privateIn history catchup ageUnknown startup echo duplicate allowed denied blocked empty
  missingId selfUnknown effective stored skipped recordOnly throttled forwarded handled processing trigger wakeSkipped
  budgetSkipped notTriggered modelStart modelReturn modelError submit protocolReturn protocolReject messageId
  sendError sendUnknown sendBlocked accountingError ingressError runError toolError incident connected verified disconnected late
  earlierGroupRecordOnly earlierDirect historyStart historySkip historyError historyDuplicatePage historyLiveSkip faceSyncRead faceCapacityRead faceReadError faceReadSkip`.split(/\s+/);
const KEY = new Set(['processing', 'trigger', 'submit', 'protocolReturn', 'protocolReject', 'messageId', 'echo', 'connected', 'verified']);
const ERROR = new Set(['modelError', 'sendError', 'accountingError', 'ingressError', 'runError', 'toolError', 'incident', 'disconnected']);
const GAUGES = `pending leased held deferred oldestAgeMs runActive wakePending ingressChats readPending modelAttempts modelRetries modelFailures
  pendingAgeMs leasedAgeMs heldAgeMs deferredAgeMs deferredTasks ingressPending ingressRunning ingressPeak ingressOldestMs ingressPeakWaitMs`.split(/\s+/);
const floor = (ms, step) => ms - ms % step;
const validId = value => (typeof value === 'string' || Number.isSafeInteger(value)) && !!String(value).trim() && String(value) !== '0';
const counts = () => Object.fromEntries(STAGES.map(key => [key, 0]));
const segmentPattern = /^login-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

// 单写者顺序追加，异步合批；文件慢/满时放弃新行并明示缺口，不反压消息队列。
function writer(dir) {
  const queue = [];
  let draining = null, scheduled = false;
  const stats = { writeErrors: 0, dropped: 0 };
  async function drain() {
    while (queue.length) {
      const { file, lines } = queue.shift();
      try {
        await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
        await fs.promises.appendFile(file, lines.join(''), { mode: 0o600 });
      } catch { stats.writeErrors++; stats.dropped += lines.length; }
    }
  }
  function flush() {
    scheduled = false;
    if (!draining) draining = drain().finally(() => { draining = null; });
    return draining;
  }
  function push(row) {
    const file = path.join(dir, `flow-${dayKey(row.tsWall)}.jsonl`);
    let chunk = queue.at(-1);
    if (chunk?.file !== file || chunk.lines.length >= 256) {
      if (queue.length >= 64) { stats.dropped++; return; }
      chunk = { file, lines: [] };
      queue.push(chunk);
    }
    chunk.lines.push(JSON.stringify(row) + '\n');
    if (!scheduled && !draining) { scheduled = true; setImmediate(flush); }
  }
  return { push, flush, stats };
}

// 仅在已有健康目录配置的核心启用；不探测网络，不启动连接，不依赖额外服务。
export function createFlowEvidence({ dir = resolveHealthDir(), platform = 'qq', sample, now = Date.now } = {}) {
  if (!dir) return null;
  if (!['qq', 'bilibili', 'douyin'].includes(platform)) platform = 'unknown';
  const out = writer(dir);
  const refs = new Map();
  const ring = [];
  let seq = 0, serial = 0, timer, active = false, segment = '', since, connectedAt = null, verified = false;
  const pending = [];
  let current, quarter, lastTick, maxLag = 0, cpu, modelActive = 0;
  let detailUntil = 0, head = 0, evictedAt = -Infinity, lost = 0;
  const mono = () => Math.round(process.uptime() * 1000);
  function emit(code, tsWall, snapshot, loginSegmentId = segment, tsMono = mono()) {
    out.push({ v: 1, tsWall, tsMono, bootId: BOOT_ID, seq: ++seq, src: 'agent', domain: 'flow',
      platform, loginSegmentId, code, snapshot });
  }
  function alias(type, key) {
    if (!validId(key)) return 0;
    const k = `${type}:${key}`;
    if (!refs.has(k)) {
      if (refs.size >= 16384) refs.delete(refs.keys().next().value);
      refs.set(k, ++serial);
    }
    return refs.get(k);
  }
  function messageRef(chat, mid) {
    return validId(mid) ? alias('message', JSON.stringify([chat, String(mid)])) : 0;
  }
  function detail(stage, at, fields) {
    const snapshot = { stage, ...fields };
    if (KEY.has(stage) || (detailUntil && at <= detailUntil)) emit('FLOW_STAGE', at, snapshot);
    else {
      while (head < ring.length && ring[head].at < at - WINDOW) head++;
      if (ring.length - head >= 8192) { evictedAt = ring[head++].at; lost++; }
      if (head >= 1024) { ring.splice(0, head); head = 0; }
      ring.push({ at, snapshot, tsMono: mono() });
    }
    if (ERROR.has(stage)) openWindow(at, stage);
  }
  function openWindow(at, trigger) {
    for (let i = head; i < ring.length; i++) {
      const r = ring[i];
      if (r.at >= at - WINDOW) emit('FLOW_STAGE', r.at, r.snapshot, segment, r.tsMono);
    }
    ring.length = head = 0;
    detailUntil = at + WINDOW;
    emit('FLOW_WINDOW', at, { trigger, startMs: at - WINDOW, endMs: detailUntil,
      partial: since > at - WINDOW || evictedAt >= at - WINDOW, dropped: evictedAt >= at - WINDOW ? lost : 0 });
    lost = 0;
  }
  function closeWindow(at, reason) {
    if (detailUntil) emit('FLOW_WINDOW', at, { trigger: at >= detailUntil ? 'closed' : reason,
      startMs: detailUntil - WINDOW, endMs: Math.min(at, detailUntil), partial: at < detailUntil });
    detailUntil = 0;
  }
  function begin(at) {
    current = { startMs: at, until: floor(at, MIN) + MIN, counts: counts(), groups: new Set(),
      open: 0, ageMaxMs: 0, connectedMs: 0, last: at };
  }
  function resources() {
    const s = { modelActive, lagMs: maxLag };
    maxLag = 0;
    try {
      const { rss, heapUsed } = process.memoryUsage();
      const usage = process.cpuUsage(cpu);
      cpu = process.cpuUsage();
      Object.assign(s, { rssBytes: rss, heapBytes: heapUsed, cpuMs: Math.round((usage.user + usage.system) / 1000) });
      const external = sample?.();
      for (const field of GAUGES) {
        if (Number.isSafeInteger(external?.[field]) && external[field] >= 0) s[field] = external[field];
        else s.resourceGap = true;
      }
    } catch { s.resourceGap = true; }
    return s;
  }
  function finishQuarter() {
    if (!quarter) return;
    const { startMs, endMs, groups, totals, connectedMs, unresolved, ageMaxMs, values, partial } = quarter;
    const minutes = values.length;
    values.sort((a, b) => a - b);
    const p = n => values[Math.ceil(minutes * n / 100) - 1]; // 最近秩；包含在线零量分钟
    emit('FLOW_15M', endMs - 1, { startMs, endMs, minutes, partial: partial || endMs - startMs !== QUARTER,
      groups: groups.size, connectedMs, ageMaxMs, unresolved, ...totals, ...out.stats,
      peak: p(100), p50: p(50), p95: p(95), p99: p(99) });
    quarter = null;
  }
  function commit(m) {
    m.closed = true;
    const { startMs, endMs, connectedMs, ageMaxMs, open: unresolved } = m;
    const partial = !!m.gap || !!unresolved || endMs - startMs !== MIN || connectedMs !== MIN;
    emit('FLOW_MINUTE', endMs - 1, { startMs, endMs, partial, connectedMs, ageMaxMs, unresolved,
      groups: m.groups.size, ...m.counts, ...m.resources, ...out.stats });
    quarter ||= { startMs, groups: new Set(), totals: counts(), connectedMs: 0, ageMaxMs: 0,
      values: [], unresolved: 0, partial: false };
    quarter.partial ||= partial;
    quarter.endMs = endMs;
    quarter.connectedMs += connectedMs;
    quarter.unresolved += unresolved;
    quarter.ageMaxMs = Math.max(quarter.ageMaxMs, ageMaxMs);
    quarter.values.push(m.counts.effective);
    for (const group of m.groups) quarter.groups.add(group);
    for (const field of STAGES) quarter.totals[field] += m.counts[field];
    if (endMs % QUARTER === 0) finishQuarter();
  }
  function seal(at, gap = false) {
    if (current.startMs === at && !current.open && !STAGES.some(k => current.counts[k])) return;
    if (connectedAt !== null) current.connectedMs += at - current.last;
    current.endMs = Math.max(at, current.startMs + 1);
    current.resources = resources();
    current.gap = gap;
    pending.push(current);
  }
  function advance(at, boundary = '') {
    // 长暂停不补造空闲桶。跨分钟富化最多等 20 秒，逾时写未决量；迟到不挪到下一桶。
    const gap = at >= current.until + MIN || at < current.last;
    if (gap) {
      seal(current.last, true);
      emit('FLOW_WINDOW', at, { trigger: 'gap', startMs: current.last, endMs: at, partial: true });
    } else {
      if (at >= current.until) { const end = current.until; seal(end); begin(end); }
      if (connectedAt !== null) current.connectedMs += at - current.last;
      current.last = at;
      if (boundary) seal(at);
    }
    while (pending.length && (boundary || gap || !pending[0].open || at - pending[0].endMs >= 20_000)) commit(pending.shift());
    if (boundary || gap) {
      finishQuarter();
      // 结束代次只切开聚合桶；后窗仍采集核心自身的匿名明细，不再贴原登录段标签。
      if (boundary !== 'segment' || gap) closeWindow(at, boundary || 'gap');
      ring.length = head = lost = 0;
      evictedAt = -Infinity;
      since = at;
      begin(at);
    } else if (detailUntil && at > detailUntil) closeWindow(at, 'closed');
  }
  function refresh(at) {
    if (platform !== 'qq') return;
    let id = '', split = at, closed = false;
    try {
      const file = path.join(dir, 'login-segment.json');
      const { bootId, loginSegmentId, startedAt, endedAt } = JSON.parse(fs.readFileSync(file, 'utf8'));
      const parentBoot = process.env.WHALE_HEALTH_BOOT_ID;
      if ((!parentBoot || bootId === parentBoot) && typeof loginSegmentId === 'string'
          && segmentPattern.test(loginSegmentId) && Number.isSafeInteger(startedAt) && startedAt > 0 && startedAt <= at) {
        if (endedAt === 0) {
          id = loginSegmentId;
          split = Math.max(startedAt, current.last);
        } else if (loginSegmentId === segment && Number.isSafeInteger(endedAt) && endedAt >= startedAt && endedAt <= at) {
          closed = true;
          split = Math.max(endedAt, current.last);
        }
      }
    } catch { /* 缺代次时保留未知，不沿用上一份 */ }
    if (id === segment) return;
    if (closed) openWindow(split, 'segment');
    advance(Math.min(at, split), 'segment');
    refs.clear();
    segment = id;
  }
  function mark(stage, { ticket, runId, opId, chat, mid, attempt, durationMs, n } = {}) {
    if (!active || !Object.hasOwn(current.counts, stage)) return;
    const at = now();
    advance(at);
    const ref = Number.isSafeInteger(ticket?.ref) ? ticket.ref : messageRef(chat, mid);
    const data = { ref, run: alias('run', runId), op: alias('op', opId) };
    if (Number.isSafeInteger(attempt)) data.attempt = attempt;
    if (Number.isSafeInteger(durationMs)) data.durationMs = Math.max(0, durationMs);
    if (Number.isSafeInteger(n) && n >= 0) data.n = n;
    if (stage === 'modelStart') modelActive++;
    if (stage === 'modelReturn' || stage === 'modelError') modelActive = Math.max(0, modelActive - 1);
    current.counts[stage]++;
    detail(stage, at, data);
  }
  function inbound(event, selfId, historyKind, historyId) {
    if (!active || (!historyKind && !['message', 'message_sent'].includes(event?.post_type))) return;
    const kind = historyKind || event.message_type;
    if (kind !== 'group' && kind !== 'private') return;
    const id = historyId ?? (kind === 'group' ? event.group_id : event.user_id);
    if (id == null) return;
    const chat = `${kind}:${id}`, mid = event?.message_id, sender = event?.sender?.user_id ?? event?.user_id;
    const at = now();
    advance(at);
    const bucket = current, ref = messageRef(chat, mid) || ++serial;
    const rawTime = event?.time;
    const ts = (typeof rawTime === 'number' || (typeof rawTime === 'string' && /^\d+$/.test(rawTime))) ? Number(rawTime) * 1000 : NaN;
    const ageMs = Number.isSafeInteger(ts) && ts > 0 && ts <= at ? at - ts : null;
    const observe = stage => { bucket.counts[stage]++; detail(stage, at, { ref, ageMs }); };
    observe(historyKind ? 'history' : kind === 'group' ? 'groupIn' : 'privateIn');
    if (ageMs == null) observe('ageUnknown');
    else bucket.ageMaxMs = Math.max(bucket.ageMaxMs, ageMs);
    if (!validId(mid)) observe('missingId');
    if (historyKind) return { ref };
    const echo = event.post_type === 'message_sent' || (validId(selfId) && String(sender) === String(selfId));
    if (echo) observe('echo');
    else if (!validId(selfId) || !validId(sender)) observe('selfUnknown');
    // 首分钟不是补投的证据。连接前的消息或年龄超过 60 秒单列为较早到达候选。
    if (connectedAt !== null && at - connectedAt < MIN) observe('startup');
    const older = ageMs != null && (ageMs > MIN || (connectedAt !== null && ts < floor(connectedAt, 1000)));
    if (older) observe('catchup');
    const candidate = kind === 'group' && validId(id) && !echo && validId(selfId) && validId(sender)
      && validId(mid) && ageMs != null && !older && connectedAt !== null;
    if (candidate) bucket.open++;
    return { ref, bucket: candidate ? bucket : null, group: candidate ? String(id) : null };
  }
  function finish(ticket, stage) {
    if (!active || !ticket || ticket.finished) return;
    ticket.finished = true;
    const m = ticket.bucket;
    mark(stage, { ticket });
    if (m && !m.closed) m.open--;
    if (stage !== 'stored') mark('skipped', { ticket });
    else if (m) {
      if (m.closed) { mark('late', { ticket }); return; }
      m.groups.add(ticket.group);
      m.counts.effective++;
      detail('effective', now(), { ref: ticket.ref });
    }
  }
  function receipt(trace, data) {
    const mid = data?.message_id;
    if (validId(mid)) mark('messageId', { ...trace, mid });
  }
  function link(runId, chat, mid) {
    if (validId(mid)) mark('trigger', { runId, chat, mid });
  }
  function connection(connected, identityVerified = false) {
    if (!active) return;
    const at = now();
    if (connected) refresh(at);
    if (connected !== (connectedAt !== null)) {
      advance(at);
      connectedAt = connected ? at : null;
      mark(connected ? 'connected' : 'disconnected');
      if (!connected) refresh(now());
    }
    if (connected && identityVerified && !verified) mark('verified');
    verified = connected && identityVerified;
  }
  function tick() {
    if (!active) return;
    const at = now();
    maxLag = Math.max(maxLag, at - lastTick - 5000);
    lastTick = at;
    refresh(at);
    advance(at);
  }
  function start() {
    if (active) return;
    since = lastTick = now();
    cpu = process.cpuUsage();
    begin(since);
    active = true;
    refresh(since);
    timer = setInterval(guard(tick), 5000);
    timer.unref?.();
  }
  function stop() {
    clearInterval(timer);
    if (active) {
      const at = now();
      refresh(at);
      advance(at, 'stop');
      active = false;
      connectedAt = null;
      verified = false;
      refs.clear();
    }
    return out.flush();
  }
  // 观察失败绝不改变一次回复的分支、重试或异常；不打印异常本身。
  function guard(fn) {
    return (...args) => {
      try { return fn(...args); } catch { out.stats.dropped++; }
    };
  }
  return Object.fromEntries(Object.entries({ start, stop, inbound, finish, mark, connection, receipt, link, tick })
    .map(([k, fn]) => [k, guard(fn)]));
}
