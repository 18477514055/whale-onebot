// [layer: core-bot] 错误事件轨：每次异常一个观察 ID。SQLite 负责告警去重及处置，
// 不能用去重卡片代替事件。Sink 接单后由 capture 写轨，失败时才由 reporter 兜底。
import fs from 'node:fs';
import path from 'node:path';
import { redactSecretValue } from './redact.js';

export const BOOT_ID = `g-${Date.now().toString(36)}-${process.pid}`;
const THROTTLE_MS = 60_000;
const MAX_LINE_BYTES = 1800;
const lastEmitByKey = new Map();
let seq = 0;
let primaryIncidentSink = null;
let writeFailures = 0;
let pendingWrites = Promise.resolve();

export function setPrimaryIncidentSink(sinkFn) {
  primaryIncidentSink = typeof sinkFn === 'function' ? sinkFn : null;
}

export function resolveHealthDir() {
  const envDir = String(process.env.WHALE_HEALTH_DIR || '').trim();
  if (envDir) return envDir;
  const stateDir = String(process.env.WHALE_STATE_DIR || '').trim();
  if (stateDir) return path.join(stateDir, 'health');
  const defaultDir = '/opt/whale/qq-state/health';
  try {
    if (fs.existsSync(path.dirname(defaultDir))) return defaultDir;
  } catch { /* ignore */ }
  return '';
}

export function dayKey(now = Date.now()) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function fingerprint(code, ruleId = '', phase = '') {
  const raw = `${code || ''}|${ruleId || ''}|${phase || ''}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < raw.length; i += 1) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

// 所有自由文本（包括证据引用和旧记录）先去凭据，再截断。事件轨不接收请求体、
// 参数、聊天标识、提示词或媒体；动态文本批次只保留可分离的诊断后缀。
export function cleanDiagnostic(value, maxLen = 1000) {
  return redactSecretValue(String(value ?? '').slice(0, 4096))
    .replace(/\[redacted\]/gi, '***')
    .replace(/(?:[\w-]{0,40}(?:token|cookie|secret|password|ticket|sessionid|skey|api[_-]?key|authorization|signature|qrcode|prompt|messages?|content|body|chatKey|user[_-]?id|group[_-]?id|uin|chat[_-]?text|raw[_-]?text)|聊天正文|提示词|消息内容|二维码)['"]?\s*[:=：][^\r\n]*/gi, '***')
    .replace(/(?:data:[^\s;]+;base64,|\[CQ:|https?:\/\/)[^\s]*/gi, '***')
    .replace(/[\w.+-]{1,128}@[\w.-]+\.[a-z]{2,}/gi, '***')
    .replace(/(?:第\d+条)?「[^」]*(?:」|$)/g, '***')
    .replace(/\b(?:group|private):\d+\b|\b\d{5,}\b/g, '***')
    .replace(/[\r\n\0]+/g, ' ')
    .trim().slice(0, maxLen);
}

// 证据引用允许文件行号、事件 ID 等短定位符；不把 URL 参数、路径中的身份信息带上轨。
export function evidenceLocator(value) {
  if (typeof value !== 'string') return '';
  const ref = String(value ?? '').trim();
  if (!/^[\w./:#-]{1,120}$/.test(ref) || /:\/\/|\.\.|^\/|(?:group|private|token|secret|cookie|password|key|authorization):/i.test(ref)) return '';
  if (/^g-[a-z0-9]{7,12}-\d{1,10}-[a-z0-9]{7,12}-[a-z0-9]+$/.test(ref)) return ref;
  const pathPart = ref.replace(/(?:^|-)20\d{6}(?=\.jsonl)/, '').replace(/[:#]\d+$/, '');
  if (/(?:^|\D)\d{5,}(?:\D|$)/.test(pathPart)) return '';
  return redactSecretValue(ref) === ref ? ref : '';
}

function tag(value, max = 80) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const s = String(value ?? '').trim();
  return s.length <= max && /^[\w.:/-]+$/.test(s) && cleanDiagnostic(s) === s ? s : '';
}

function snapshotFields(input) {
  const result = {};
  for (const key of ['phase', 'tool', 'model', 'type', 'purpose', 'scenario', 'outcome', 'action', 'postType', 'messageType', 'noticeType']) {
    const value = tag(input?.[key]);
    if (value) result[key] = value;
  }
  for (const key of ['retcode', 'httpStatus', 'rounds', 'sentCount', 'durationMs']) {
    const value = input?.[key];
    if ((typeof value === 'number' || typeof value === 'string') && /^-?\d{1,10}$/.test(String(value))) result[key] = Number(value);
  }
  return result;
}

export function evidenceLevel(value, ref) {
  return value === 'observed' || (value === 'inferred' && ref) ? value : 'unknown';
}

// 只有已注册的上报入口才能声明来源；不从第三方异常正文推测调用方。
const REPORTERS = new Map([
  ['AGENT_LLM_FAIL', ['llm', 'model']], ['AGENT_MEMORY_ERR', ['living-memory', 'memory']],
  ['AGENT_SEND_FAIL', ['sender', 'send']], ['AGENT_SEND_BLOCKED', ['sender', 'send']],
  ['AGENT_TOOL_FAIL', ['tool', 'tool']], ['AGENT_PLUGIN_FAIL', ['plugins', 'plugin']]
]);

export function createHealthObservation(opts = {}, previous) {
  // 已由 reporter 分配的同一次观察复用编号、发生时间；不因为主库落盘制造序号缺口。
  const reuse = previous?.bootId === BOOT_ID && Number.isSafeInteger(previous.seq)
    && Number.isSafeInteger(previous.tsWall) && Number.isSafeInteger(previous.tsMono)
    && previous.id === `${BOOT_ID}-${previous.tsWall.toString(36)}-${previous.seq.toString(36)}`;
  const now = reuse ? previous.tsWall : (Number.isSafeInteger(opts.tsWall) ? opts.tsWall : Date.now());
  const snapshot = snapshotFields(opts.snapshot);
  const code = tag(opts.code, 100) || 'UNKNOWN_ERROR';
  const [origin, stage] = REPORTERS.get(code) || ['unknown', 'unknown'];
  const source = tag(opts.source, 100) || (origin === 'tool' && snapshot.tool ? `tool:${snapshot.tool}` : origin);
  const evidenceRef = evidenceLocator(opts.evidenceRef);
  const evidence = evidenceLevel(opts.evidence ?? 'observed', evidenceRef);
  const raw = cleanDiagnostic(opts.detail, 261);
  const gaps = [];
  if (opts.evidenceRef && !evidenceRef) gaps.push('引用已过滤');
  if (evidence === 'unknown') gaps.push('证据等级或出处不足');
  if (raw.length > 260) gaps.push('诊断已截断');
  if (raw.includes('***') || Object.entries(opts.snapshot || {}).some(([k, v]) => v != null && v !== '' && !Object.hasOwn(snapshot, k))) gaps.push('已过滤字段');
  const serial = reuse ? previous.seq : ++seq;
  return {
    id: `${BOOT_ID}-${now.toString(36)}-${serial.toString(36)}`, seq: serial,
    tsWall: now, tsMono: reuse ? previous.tsMono : Math.round(process.uptime() * 1000), bootId: BOOT_ID,
    code, ruleId: tag(opts.ruleId, 60), source, stage: tag(opts.stage) || stage,
    platform: tag(opts.platform) || '', snapshot, evidence, evidenceRef,
    detail: raw.slice(0, 260), unknown: reuse && previous.unknown ? cleanDiagnostic(previous.unknown, 100) : gaps.join('；')
  };
}

export function agentHealthWriteFailures() { return writeFailures; }
export function flushHealthObservations() { return pendingWrites; }

// 仅接收 createHealthObservation 产生的白名单观察值。不传播调用方对象或异常对象。
export function appendHealthObservation(obs, dir = resolveHealthDir()) {
  if (!dir) return false;
  try {
    const { id, seq, tsWall, tsMono, bootId, code, source, stage, platform, ruleId, snapshot,
      evidence, evidenceRef, detail, unknown } = obs;
    const ev = {
      v: 1, seq, id, tsWall, tsMono, bootId, src: 'agent', domain: 'agent', kind: 'error',
      // 防止插件/工具碰巧抛出 KICKED_OFFLINE 等同名 code，污染平台原生记录。
      code: REPORTERS.has(code) ? code : 'AGENT_INCIDENT', localCode: code,
      source, stage, platform: platform || 'unknown', fp: fingerprint(code, ruleId, 'agent'),
      rule: ruleId ? { id: ruleId, threshold: null, actual: null } : null,
      snapshot, decision: null, action: null, result: null,
      evidence, evidenceRef, reasonClass: '', unknown, detail
    };
    if (Buffer.byteLength(JSON.stringify(ev)) > MAX_LINE_BYTES) {
      ev.unknown = [unknown, '诊断已截断'].filter(Boolean).join('；');
      ev.detail = detail.slice(0, 100);
    }
    if (Buffer.byteLength(JSON.stringify(ev)) > MAX_LINE_BYTES) {
      ev.unknown += '；快照已缩减';
      ev.snapshot = { httpStatus: snapshot.httpStatus, retcode: snapshot.retcode, outcome: snapshot.outcome };
    }
    const line = JSON.stringify(ev);
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) { writeFailures++; return false; }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `agent-events-${dayKey(tsWall)}.jsonl`);
    pendingWrites = pendingWrites.then(() => fs.promises.appendFile(file, `${line}\n`, { mode: 0o600 }))
      .catch(() => { writeFailures++; });
    return true;
  } catch {
    writeFailures++;
    return false;
  }
}

export function reportAgentHealthError(opts = {}) {
  try {
    if (!String(opts.code || '').trim()) return false;
    const obs = createHealthObservation(opts);
    if (primaryIncidentSink) {
      try {
        // chatKey 仅用于既有本地处置索引，不得进入独立事件文件。
        const chatKey = String(opts.snapshot?.chatKey || '');
        const snapshot = { ...obs.snapshot };
        if (/^(group|private):\d+$/.test(chatKey)) snapshot.chatKey = chatKey;
        if (primaryIncidentSink({ ...obs, snapshot })) return true;
      } catch { /* 主库不可用，沿用同一观察 ID 兜底 */ }
    }
    const dir = String(opts.healthDir || resolveHealthDir()).trim();
    if (!dir) return false;
    // 60 秒节流仅影响原调用方的告警返回值，不影响逐次异常的事件保全。
    const { code, ruleId, snapshot, tsWall } = obs;
    const tKey = `${fingerprint(code, ruleId, 'agent')}:${snapshot.tool || snapshot.model || opts.snapshot?.chatKey || ''}`;
    const prevAt = lastEmitByKey.get(tKey) || 0;
    const throttleMs = opts.throttleMs ?? THROTTLE_MS;
    if (!appendHealthObservation(obs, dir)) return false;
    if (throttleMs > 0 && tsWall - prevAt < throttleMs) return false;
    lastEmitByKey.set(tKey, tsWall);
    if (lastEmitByKey.size > 256) lastEmitByKey.delete(lastEmitByKey.keys().next().value);
    return true;
  } catch {
    return false;
  }
}

export function resetAgentHealthThrottleForTest() {
  lastEmitByKey.clear();
}
