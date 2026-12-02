// [layer: core-bot] AI 核心高价值故障统一上报器（v1.2.26 · 双轨档案同源接入）
//
// 设计原则：
// 1. 零依赖、永不抛出、永不阻塞聊天主循环（失败静默吞掉）；
// 2. 与容器侧 events.mjs / Android 侧 HealthEventWriter 同构五元组与 FNV-1a 指纹；
// 3. 写入独立文件 agent-events-YYYYMMDD.jsonl（位于 WHALE_HEALTH_DIR 或 /opt/whale/qq-state/health）；
// 4. 内置同指纹 60 秒节流 + 自动脱敏，绝不把 API Key / Token / Cookie 落盘。

import fs from 'node:fs';
import path from 'node:path';

const BOOT_ID = `g-${Date.now().toString(36)}-${process.pid}`;
const THROTTLE_MS = 60_000;
const MAX_LINE_BYTES = 1800;
const SECRET_RE = /(sk-[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._-]{12,}|"(?:token|apiKey|api_key|password|secret|cookie)"\s*:\s*"[^"]*")/gi;

const lastEmitByKey = new Map();
let seq = 0;
let primaryIncidentSink = null;

/**
 * 注册上游 IncidentPilot 主库吸收器（v1.2.27 消除两套账）：
 * 一旦注入且主库激活，AI 核心错误直接进 incident-pilot.sqlite，不再双写 agent-events-*.jsonl。
 */
export function setPrimaryIncidentSink(sinkFn) {
  primaryIncidentSink = typeof sinkFn === 'function' ? sinkFn : null;
}

function resolveHealthDir() {
  const envDir = String(process.env.WHALE_HEALTH_DIR || '').trim();
  if (envDir) return envDir;
  const defaultDir = '/opt/whale/qq-state/health';
  try {
    if (fs.existsSync(path.dirname(defaultDir))) return defaultDir;
  } catch { /* ignore */ }
  return '';
}

function dayKey(now = Date.now()) {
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

function sanitizeText(raw, maxLen = 220) {
  return String(raw ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(SECRET_RE, '***')
    .trim()
    .slice(0, maxLen);
}

/**
 * 向统一高价值事故轨上报一条 AI 核心故障（O(1) 异步落盘，同指纹 60s 节流）。
 * @param {object} opts
 * @param {string} opts.code - AGENT_LLM_FAIL / AGENT_TOOL_FAIL / AGENT_MEMORY_ERR / AGENT_SEND_BLOCKED / AGENT_SEND_FAIL
 * @param {string} [opts.ruleId]
 * @param {string} [opts.detail]
 * @param {object} [opts.snapshot]
 * @param {string} [opts.evidence='observed']
 * @param {string} [opts.evidenceRef='']
 * @param {number} [opts.throttleMs=60000]
 * @param {string} [opts.healthDir] - 可选覆盖目录（单测用）
 */
export function reportAgentHealthError({
  code,
  ruleId = '',
  detail = '',
  snapshot = null,
  evidence = 'observed',
  evidenceRef = '',
  throttleMs = THROTTLE_MS,
  healthDir = ''
} = {}) {
  try {
    const cleanCode = String(code || '').trim();
    if (!cleanCode) return false;
    // 优先经由主库 IncidentPilot 统一下沉，避免同时落进两套系统产生重复记录
    if (primaryIncidentSink) {
      try {
        const handled = primaryIncidentSink({
          code: cleanCode,
          ruleId,
          detail: sanitizeText(detail, 260),
          snapshot: snapshot && typeof snapshot === 'object' ? snapshot : {}
        });
        if (handled) return true;
      } catch { /* fallback to local file */ }
    }
    const dir = String(healthDir || resolveHealthDir()).trim();
    if (!dir) return false;

    const now = Date.now();
    const fp = fingerprint(cleanCode, ruleId, 'agent');
    const tKey = `${fp}:${String(snapshot?.tool || snapshot?.model || snapshot?.chatKey || '')}`;
    const prevAt = lastEmitByKey.get(tKey) || 0;
    if (throttleMs > 0 && now - prevAt < throttleMs) return false;
    lastEmitByKey.set(tKey, now);
    if (lastEmitByKey.size > 256) {
      const oldest = lastEmitByKey.keys().next().value;
      if (oldest) lastEmitByKey.delete(oldest);
    }

    seq += 1;
    const ev = {
      v: 1,
      seq,
      id: `${BOOT_ID}-${now.toString(36)}-${seq.toString(36)}`,
      tsWall: now,
      tsMono: Math.round(process.uptime() * 1000),
      bootId: BOOT_ID,
      src: 'agent',
      domain: 'agent',
      kind: 'error',
      code: cleanCode,
      fp,
      rule: ruleId ? { id: String(ruleId).slice(0, 60), threshold: null, actual: null } : null,
      snapshot: snapshot && typeof snapshot === 'object' ? snapshot : { phase: 'agent-running' },
      decision: null,
      action: null,
      result: null,
      evidence: evidence === 'inferred' && !evidenceRef ? 'unknown' : evidence,
      evidenceRef: String(evidenceRef || '').slice(0, 120),
      reasonClass: '',
      unknown: evidence === 'inferred' && !evidenceRef ? '推断缺少出处' : '',
      detail: sanitizeText(detail, 260)
    };

    let line = JSON.stringify(ev);
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
      ev.detail = sanitizeText(detail, 120);
      ev.snapshot = { phase: 'agent-running' };
      line = JSON.stringify(ev);
    }

    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `agent-events-${dayKey(now)}.jsonl`);
    fs.appendFile(file, `${line}\n`, { mode: 0o600 }, () => {});
    return true;
  } catch {
    return false;
  }
}

export function resetAgentHealthThrottleForTest() {
  lastEmitByKey.clear();
}
