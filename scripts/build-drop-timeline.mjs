// Builds the QQ drop/online timeline from the phone's own health event streams.
// Attribution is strictly evidence-based: first observed symptom vs first local action vs platform notice.
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
const out = process.argv[3];
if (!dir || !out) { console.error('Usage: node scripts/build-drop-timeline.mjs <events-dir> <out.json>'); process.exit(2); }

const LOCAL_ACTIONS = new Set(['LIMITED_GENTLE_WAKE', 'LIMITED_QUICK_REBUILD', 'WATCHDOG_WAKE', 'WATCHDOG_QUICK_RESTART',
  'NATIVE_WATCHDOG_QUICK_RESTART', 'LIMITED_FREEZE_RECOVER', 'LIMITED_FREEZE_GENTLE', 'HOT_RECONNECT_REBUILD',
  'HOT_RECONNECT_CLEAN_REBUILD', 'QQ_PROCESS_STOPPED_AWAITING_USER', 'USER_STOP_QQ', 'USER_START_QQ', 'CLEAN_REINIT_EXIT',
  'SSO_TICKET_STORM_OFFLINE', 'AGENT_EXIT_ABNORMAL', 'BOT_EXIT_ABNORMAL', 'AGENT_CONSOLE_WATCHDOG_KILL']);
const PLATFORM_NOTICE = new Set(['KICKED_OFFLINE']);
const SYMPTOMS = new Set(['MSF_SSO_ERR', 'SSO_ANOMALY_OBSERVED', 'MSF_STATUS_CHANGE', 'PROBE_FAIL', 'OUTBOUND_FAIL',
  'LOCAL_FREEZE', 'SILENT_NO_REPLY', 'INBOUND_STALL_SUSPECT', 'MSF_ZERO_SUSTAINED', 'OUTBOUND_FAIL_STREAK',
  'POST_WAKE_SILENT_OFFLINE']);
const SESSION_END = new Set(['TOKEN_EXPIRED', 'MANUAL_LOGIN_REQUIRED', 'QUICK_LOGIN_FAILED', 'QR_SESSION_FAILED']);
const ONLINE = new Set(['ONLINE_SEGMENT_START']);

const rows = [];
for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()) {
  for (const line of fs.readFileSync(path.join(dir, file), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (typeof ev.tsWall !== 'number' || typeof ev.code !== 'string') continue;
      rows.push({ ts: ev.tsWall, code: ev.code, kind: ev.kind || '', src: ev.src || (file.startsWith('android-') ? 'android' : 'container'),
        evidence: ev.evidence || '', detail: String(ev.detail || '').slice(0, 160), bootId: ev.bootId || '' });
    } catch { /* a truncated line is not evidence */ }
  }
}
rows.sort((a, b) => a.ts - b.ts);

const fmt = (ts) => new Date(ts).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
const segments = [];
let cur = null;
for (const ev of rows) {
  if (ONLINE.has(ev.code)) {
    if (cur) cur.endedAt = ev.ts;
    cur = { startedAt: ev.ts, endedAt: null, symptoms: [], localActions: [], platformNotices: [], sessionEnds: [], firstSymptom: null, firstLocalAction: null };
    segments.push(cur);
    continue;
  }
  if (!cur) continue;
  if (SYMPTOMS.has(ev.code)) { cur.symptoms.push(ev); if (cur.firstSymptom === null) cur.firstSymptom = ev.ts; }
  if (LOCAL_ACTIONS.has(ev.code)) { cur.localActions.push(ev); if (cur.firstLocalAction === null) cur.firstLocalAction = ev.ts; }
  if (PLATFORM_NOTICE.has(ev.code)) cur.platformNotices.push(ev);
  if (SESSION_END.has(ev.code)) cur.sessionEnds.push(ev);
}

const classify = (s) => {
  if (s.platformNotices.length) return 'platform-notice-observed';
  if (s.firstSymptom !== null && (s.firstLocalAction === null || s.firstSymptom <= s.firstLocalAction)) return 'symptom-before-local-action';
  if (s.firstLocalAction !== null && (s.firstSymptom === null || s.firstLocalAction < s.firstSymptom)) return 'local-action-before-symptom';
  return 'no-symptom-or-action';
};

const result = {
  generatedAt: new Date().toISOString(),
  source: path.resolve(dir),
  eventCount: rows.length,
  range: rows.length ? { from: fmt(rows[0].ts), to: fmt(rows[rows.length - 1].ts) } : null,
  segments: segments.map((s) => ({
    startedAt: fmt(s.startedAt),
    durationMin: s.endedAt ? Math.round((s.endedAt - s.startedAt) / 60000) : null,
    classification: classify(s),
    firstSymptom: s.firstSymptom ? { at: fmt(s.firstSymptom), code: s.symptoms[0].code, detail: s.symptoms[0].detail } : null,
    firstLocalAction: s.firstLocalAction ? { at: fmt(s.firstLocalAction), code: s.localActions[0].code, detail: s.localActions[0].detail } : null,
    platformNotices: s.platformNotices.map((e) => ({ at: fmt(e.ts), code: e.code, detail: e.detail })),
    sessionEnds: s.sessionEnds.map((e) => ({ at: fmt(e.ts), code: e.code, detail: e.detail })),
    symptomCount: s.symptoms.length,
    localActionCount: s.localActions.length
  })),
  counts: {
    segments: segments.length,
    platformNotice: segments.filter((s) => classify(s) === 'platform-notice-observed').length,
    symptomBeforeLocal: segments.filter((s) => classify(s) === 'symptom-before-local-action').length,
    localBeforeSymptom: segments.filter((s) => classify(s) === 'local-action-before-symptom').length,
    noSymptom: segments.filter((s) => classify(s) === 'no-symptom-or-action').length
  }
};
fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({ eventCount: result.eventCount, range: result.range, counts: result.counts }, null, 2));
