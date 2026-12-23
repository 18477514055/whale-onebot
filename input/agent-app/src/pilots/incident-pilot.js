import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDatabase } from '../core/sqlite.js';
import { redactText } from '../core/redact.js';
import { resolveErrorReceiver } from '../core/admin-registry.js';
import {
  agentHealthWriteFailures, appendHealthObservation, cleanDiagnostic,
  createHealthObservation, evidenceLevel, evidenceLocator, flushHealthObservations
} from '../core/health-reporter.js';

const DB_NAME = 'incident-pilot.sqlite';
const INCIDENT_STATES = new Set(['open', 'acknowledged', 'resolved']);
const CHAT_MODES = new Set(['auto', 'blocked', 'continue']);
const SEVERITY_ORDER = { info: 0, warning: 1, error: 2, critical: 3 };

// 兼容原有通知级别、收件渠道、告警去重桶和恢复动作。legacyKey 是内部策略键，
// 不是诊断结论；不得用它填充 title、semanticCode、来源、阶段或证据等级。
function legacyPolicy({ code = '', category = '', source = '', message = '', severity = '' } = {}) {
  const c = String(code || '').trim();
  const src = String(source || '').trim();
  const msg = String(message || '').trim();
  const blob = `${c} ${msg}`;

  const inferPlatform = (fallback = 'agent') => {
    if (src.includes('bilibili') || src === 'tool:share_bilibili' || /【B站】|bilibili/i.test(msg)) return 'bilibili';
    if (src.includes('douyin') || /抖音|douyin/i.test(msg)) return 'douyin';
    if (
      src === 'sender'
      || src === 'onebot-ingress'
      || src === 'identity-pilot'
      || src === 'tool:read_forward'
      || src === 'tool:get_message_images'
      || src === 'tool:send_message'
      || src === 'tool:send_sticker'
      || src === 'tool:collect_sticker'
      || src === 'tool:list_group_files'
      || /OneBot|LOCAL_ACCOUNT_GUARD|get_forward_msg|send_group_msg|send_private_msg/i.test(blob)
    ) {
      return 'qq';
    }
    return fallback;
  };

  const policy = (legacyKey, priority = null, route = inferPlatform()) => ({ legacyKey, priority, route });
  if (
    c === 'TIME_CONTROL_INACTIVE'
    || c === 'CHAT_BLOCKED'
    || c === 'EXPECTED_LIMIT'
    || /^(Run cancelled|Daily moments stopped)$/i.test(msg)
    || /今天已经分享\s*\d+\s*次|已达.*?(上限|限额)|冷却中|时间控制未激活|明天再继续/.test(msg)
  ) {
    return policy('EXPECTED_LIMIT', 'info');
  }

  if (/getaddrinfo\s+EAI_AGAIN|read\s+ECONNABORTED|ETIMEDOUT/i.test(msg)) {
    return policy('TRANSIENT_NETWORK_BLIP', 'info');
  }

  if (
    c === 'ONEBOT_AUTH_FAILED'
    || /OneBot authentication failed|Authentication required|retcode=1401\b|retcode=1403\b|OneBot\s+\S+\s+HTTP\s+40[13]\b/i.test(blob)
  ) {
    return policy('ONEBOT_AUTH_FAILED', 'error', 'qq');
  }

  if (c === 'LOCAL_ACCOUNT_GUARD' || c === 'LOCAL_ACCOUNT_MISMATCH' || /Local account guard/i.test(msg)) {
    const isMismatch = c === 'LOCAL_ACCOUNT_MISMATCH' || /account mismatch|not the fixed expected account|不是固定允许的机器人账号/i.test(msg);
    if (isMismatch) {
      return policy('LOCAL_ACCOUNT_MISMATCH', 'error', 'qq');
    }
    const isReconnectGrace = /reconnect.?grace|重连过渡期|重连缓冲期/i.test(msg);
    return policy('LOCAL_ACCOUNT_GUARD', isReconnectGrace ? 'info' : null, 'qq');
  }

  // 3. OneBot HTTP / Retcode 细化
  const httpM = /OneBot\s+\S+\s+HTTP\s+(\d{3})/i.exec(msg);
  if (httpM) {
    const status = httpM[1];
    return policy(`ONEBOT_HTTP_${status}`, status === '504' ? 'critical' : null, 'qq');
  }
  const retM = /retcode=(\-?\d+)/i.exec(msg);
  if (retM) {
    const rc = retM[1];
    return rc === '1429' ? policy('SEND_RATE_BLOCKED', 'warning', 'qq') : policy(`ONEBOT_RET_${rc}`, null, 'qq');
  }

  // 4. 传输层 socket 断连与超时（含 undici / 裸数字码 23）
  if (/UND_ERR_SOCKET|other side closed|ECONNRESET|ECONNREFUSED|socket hang up/i.test(blob)) {
    return policy('SEND_SOCKET_CLOSED', null, 'qq');
  }
  if (c === '23' || c === 'TimeoutError' || c === 'AbortError' || /aborted due to timeout|The operation was aborted|E_TIMEOUT|超时/i.test(blob)) {
    const isTool = src.startsWith('tool:') || category === 'tool';
    return policy(isTool ? 'TOOL_TIMEOUT' : 'SEND_TIMEOUT', null, inferPlatform(isTool ? 'agent' : 'qq'));
  }

  // 5. 媒体与转发拆包错误
  if (/ffmpeg|ffprobe|抽帧失败/i.test(msg)) {
    return policy('FFMPEG_MISSING', null, 'qq');
  }
  if (/Run deadline exceeded/i.test(msg)) {
    return policy('RUN_DEADLINE', null, 'agent');
  }

  // 6. 大模型 / 记忆 / 限流
  if (c === 'AGENT_LLM_FAIL' || src === 'llm' || /模型.*?失败|模型请求|rate limit|429|quota|余额|insufficient/i.test(blob)) {
    const isRate = /429|rate.?limit|频繁|限流/i.test(blob);
    const isAuth = /401|402|403|key|余额|quota|insufficient/i.test(blob);
    return policy(isRate ? 'LLM_RATE_LIMIT' : (isAuth ? 'LLM_QUOTA_OR_AUTH' : 'LLM_UPSTREAM_FAIL'), isAuth ? 'error' : null, 'agent');
  }
  if (c === 'AGENT_SEND_BLOCKED' || /发送频率超限|rate.?limit.*send|限流保护/i.test(blob)) {
    return policy('SEND_RATE_BLOCKED', 'warning', 'qq');
  }
  if (c === 'AGENT_MEMORY_ERR' || src === 'living-memory') {
    return policy('MEMORY_OR_KB_ERR', null, 'agent');
  }

  // 7. 跨平台工具错误（B 站 / 抖音）
  const pf = inferPlatform('agent');
  if (pf === 'bilibili') return policy('BILI_TOOL_ERR', null, pf);
  if (pf === 'douyin') return policy('DOUYIN_TOOL_ERR', null, pf);

  // 8. 通用发送/工具兜底
  if (c === 'OneBotActionError' || src === 'sender') {
    return policy('QQ_SEND_ERROR', null, 'qq');
  }
  if (src.startsWith('tool:') || category === 'tool') {
    const toolName = src.replace(/^tool:/, '') || 'tool';
    return policy(`TOOL_${toolName.toUpperCase()}`);
  }
  return policy(c && c !== 'Error' ? c : 'AGENT_RUNTIME_ERROR', severity || null, pf);
}

const STAGES = Object.freeze({
  model: '模型调用', tool: '工具执行', plugin: '插件执行', send: '发送阶段', ingress: '入站处理',
  api: '接口处理', memory: '记忆处理', session: '会话处理', module: '模块运行',
  protocol: '协议调用', unknown: '未分阶段的'
});
const SOURCE_STAGES = new Map([
  ['llm', 'model'], ['model', 'model'], ['living-memory', 'memory'], ['sender', 'send'],
  ['onebot-ingress', 'ingress'], ['onebot', 'protocol'], ['http', 'api'], ['api', 'api'],
  ['orchestrator', 'session'], ['plugins', 'plugin'], ['plugin', 'plugin'], ['mcp', 'tool'], ['tool', 'tool']
]);
const PLATFORMS = new Set(['qq', 'bilibili', 'douyin', 'agent', 'unknown']);

// 来源是实际记录者，不等同于业务出错环节，更不是故障责任方。故意不读取 message。
export function normalizeIncidentSemantics({ source, category, code, platform, stage, retcode, httpStatus, outcome } = {}) {
  const src = String(source || '').trim().toLowerCase();
  const kind = src.split(':', 1)[0];
  const missing = !src || src === 'application' || src === 'unknown';
  const origin = missing ? 'unknown' : cleanDiagnostic(source, 100);
  let pf = PLATFORMS.has(platform) ? platform : '';
  if (!pf) {
    if (/^(?:tool:(?:share_)?|platform:)?bilibili(?:[:_-]|$)/.test(src)) pf = 'bilibili';
    else if (/^(?:tool:(?:share_)?|platform:)?douyin(?:[:_-]|$)/.test(src)) pf = 'douyin';
    else if (/^(?:qq|platform:qq|qzone-interactions|tool:(?:read_forward|get_message_images|send_sticker|collect_sticker|list_group_files))$/.test(src)) pf = 'qq';
    else if (missing || ['sender', 'onebot', 'onebot-ingress', 'tool:send_message'].includes(src)) pf = 'unknown';
    else pf = 'agent';
  }
  const step = typeof stage === 'string' && Object.hasOwn(STAGES, stage) ? stage : SOURCE_STAGES.get(kind)
    || (typeof category === 'string' && Object.hasOwn(STAGES, category) ? category : 'unknown');
  const isProtocol = pf === 'qq' && ['sender', 'onebot', 'onebot-ingress', 'tool:send_message'].includes(src);
  const scalar = (value) => typeof value === 'string' || typeof value === 'number';
  const http = scalar(httpStatus) && /^[1-5]\d\d$/.test(String(httpStatus)) ? Number(httpStatus) : null;
  const rc = scalar(retcode) && /^-?\d{1,10}$/.test(String(retcode)) ? Number(retcode) : null;
  const facts = [];
  if (http !== null) facts.push(`HTTP ${http}`);
  if (rc !== null) facts.push(`retcode=${rc}`);
  if (outcome === 'unknown') facts.push('操作结果未知');
  if (outcome === 'failed') facts.push('记录结果为失败');
  let semanticCode = `${step.toUpperCase()}_ERROR`;
  if (isProtocol && code === 'LOCAL_ACCOUNT_GUARD') semanticCode = 'LOCAL_ACCOUNT_GUARD';
  else if (isProtocol && http !== null) semanticCode = `ONEBOT_HTTP_${http}`;
  else if (isProtocol && rc !== null) semanticCode = `ONEBOT_RET_${rc}`;
  return {
    source: origin, stage: step, platform: pf, semanticCode, httpStatus: http, retcode: rc,
    titleZh: `${STAGES[step]}异常记录${facts.length ? `（${facts.join('；')}）` : ''}`,
    severityOverride: null,
    adviceZh: '核对本次记录的来源、时间和对应的调用记录。'
  };
}

const cleanText = redactText;

function policyForRow(row) {
  return legacyPolicy({ ...row, message: row.safe_message });
}

function incidentView(row, withOriginal = false) {
  if (!row) return null;
  let details = {};
  try { details = JSON.parse(row.details_json || '{}') || {}; } catch { /* 旧快照缺损 */ }
  const current = details.observationVersion === 1;
  const evidenceRef = evidenceLocator(details.evidenceRef);
  const sem = normalizeIncidentSemantics({
    code: current ? details.localCode : row.code, source: row.source, category: row.category,
    platform: details.platform, stage: details.stage, retcode: details.retcode,
    httpStatus: details.httpStatus, outcome: details.outcome
  });
  return {
    id: row.id,
    fingerprint: row.fingerprint,
    ...sem,
    code: sem.semanticCode,
    evidence: evidenceLevel(details.evidence, evidenceRef), evidenceRef,
    eventId: current ? details.eventId : '', bootId: current ? details.bootId : '',
    ruleId: current ? details.ruleId : '',
    category: row.category,
    severity: row.severity,
    chatKey: row.chat_key || '',
    sessionId: row.session_id || '',
    operationId: row.operation_id || '',
    state: row.state,
    count: Number(row.count) || 0,
    firstAt: Number(row.first_at) || 0,
    lastAt: Number(row.last_at) || 0,
    message: sem.titleZh,
    details: current ? details : {},
    ...(withOriginal ? { original: {
      label: current ? '本地异常原文（已脱敏，非原因结论）' : '历史原文（可能含旧推断及本地合成码）',
      localCode: cleanDiagnostic(current ? details.localCode : row.code, 100),
      message: cleanDiagnostic(row.safe_message, 2000)
    } } : {}),
    stackHash: row.stack_hash || '',
    notifyState: row.notify_state || 'none',
    notifiedAt: Number(row.notified_at) || 0,
    notifyError: row.notify_error || '',
    acknowledgedAt: Number(row.acknowledged_at) || 0,
    resolvedAt: Number(row.resolved_at) || 0,
    resolution: row.resolution || '',
    version: Number(row.version) || 1
  };
}

function chatControlView(row, chatKey = '') {
  return row
    ? {
        chatKey: row.chat_key,
        mode: row.mode,
        reason: row.reason || '',
        updatedAt: Number(row.updated_at) || 0,
        updatedBy: row.updated_by || '',
        version: Number(row.version) || 1
      }
    : {
        chatKey: String(chatKey || ''),
        mode: 'auto',
        reason: '',
        updatedAt: 0,
        updatedBy: '',
        version: 0
      };
}

function normalizedSeverity(value) {
  return Object.hasOwn(SEVERITY_ORDER, value) ? value : 'error';
}

/**
 * 错误消息 + cause 链。undici 一类网络库的外层 message 恒为 "fetch failed"，内层异常嵌在
 * error.cause 里 —— 落库只存外层的话，面板上永远只剩一句无法定位的 "fetch failed"
 *（Issue #21 实测：报告者能看到异常却看不到 ECONNRESET，排查被卡死在第一步）。
 * 这里最多解 3 层 cause 拼在后面，每层与外层走同一套 redactText 脱敏。
 */
function errorMessageWithCauses(error) {
  const base = cleanText(error?.message ?? error ?? '未知异常');
  const causes = [];
  let cursor = error && typeof error === 'object' ? error.cause : null;
  for (let hop = 0; cursor != null && hop < 3; hop += 1) {
    const text = cleanText(
      String(cursor?.code ? `${cursor.code} ${cursor.message ?? ''}` : (cursor?.message ?? cursor))
    ).trim();
    if (text && text !== base && !causes.includes(text)) causes.push(text);
    cursor = cursor && typeof cursor === 'object' ? cursor.cause : null;
  }
  return causes.length
    ? `${base}（异常链: ${causes.join(' ← ')}）`.slice(0, 2000)
    : base;
}

function classifyError(error, context = {}) {
  const message = errorMessageWithCauses(error);
  const outcome = String(context.outcome || error?.outcome || '');
  let severity = normalizedSeverity(context.severity);
  let category = cleanText(context.category || 'internal', 80);
  let code = cleanText(context.code || error?.code || error?.name || 'UNEXPECTED_ERROR', 100);
  if (
    error?.code === 'TIME_CONTROL_INACTIVE'
    || error?.code === 'CHAT_BLOCKED'
    || /^(Run cancelled|Daily moments stopped)$/.test(message)
  ) {
    severity = 'info';
    category = 'lifecycle';
    code = error?.code || 'EXPECTED_CANCELLATION';
  } else if (outcome === 'unknown') {
    severity = 'critical';
    category = context.category || 'external_write';
  } else if (outcome === 'failed' && !context.severity) {
    severity = 'error';
    category = context.category || 'external_write';
  }
  return { message, outcome, severity, category, code };
}

export function incidentDatabasePath(dataDir) {
  return path.join(dataDir, DB_NAME);
}

export function inactiveIncidentPilotStatus({ enabled = false, error = '' } = {}) {
  return {
    enabled,
    active: false,
    exists: false,
    error: String(error || ''),
    counts: { open: 0, acknowledged: 0, resolved: 0, critical: 0 },
    pendingNotifications: 0,
    chatControls: 0
  };
}

export class IncidentPilotManager {
  constructor({
    dataDir,
    config,
    notify = null,
    notifyAvailable = () => true,
    emit = null,
    now = () => Date.now(),
    log = console.log
  }) {
    this.dataDir = dataDir;
    this.config = config;
    this.notify = notify;
    this.notifyAvailable = notifyAvailable;
    this.emit = typeof emit === 'function' ? emit : () => {};
    this.now = now;
    this.log = log;
    this.db = null;
    this.lastError = '';
    this.captureWriteFailures = 0;
    this.notifyChain = Promise.resolve();
  }

  get active() {
    return Boolean(this.db) && this.config()?.incidentPilot?.enabled === true;
  }

  get available() {
    return Boolean(this.db);
  }

  start() {
    if (this.config()?.incidentPilot?.enabled !== true) return this.status();
    if (this.db) return this.status();
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.db = openDatabase(incidentDatabasePath(this.dataDir));
    // 与 relationship-pilot-store 同一口径：库里是 safe_message/chat_key 这类隐私，收紧到 0600
    try { fs.chmodSync(incidentDatabasePath(this.dataDir), 0o600); } catch { /* 尽力而为，不阻断启动 */ }
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS incidents (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        code TEXT NOT NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL,
        source TEXT NOT NULL,
        chat_key TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL DEFAULT '',
        operation_id TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL DEFAULT 'open',
        count INTEGER NOT NULL DEFAULT 1,
        first_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        safe_message TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        stack_hash TEXT NOT NULL DEFAULT '',
        notify_state TEXT NOT NULL DEFAULT 'none',
        notified_at INTEGER NOT NULL DEFAULT 0,
        notify_error TEXT NOT NULL DEFAULT '',
        acknowledged_at INTEGER NOT NULL DEFAULT 0,
        resolved_at INTEGER NOT NULL DEFAULT 0,
        resolution TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS incidents_recent
        ON incidents(state, severity, last_at DESC);
      CREATE INDEX IF NOT EXISTS incidents_fingerprint
        ON incidents(fingerprint, last_at DESC);
      CREATE INDEX IF NOT EXISTS incidents_operation
        ON incidents(fingerprint, session_id, operation_id, last_at DESC);
      CREATE TABLE IF NOT EXISTS chat_runtime_controls (
        chat_key TEXT PRIMARY KEY,
        mode TEXT NOT NULL DEFAULT 'auto',
        reason TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 1
      );
    `);
    this.db.prepare(`
      UPDATE incidents SET notify_state='unknown',
        notify_error='服务在告警发送期间重启，结果未知，不会自动重试',
        version=version+1
      WHERE notify_state='sending'
    `).run();
    this.pruneResolvedIncidents();
    // 库文件（含 safe_message/chat_key 等内部数据）与 WAL/SHM 收敛到 0600。
    // 必须放在 exec(journal_mode=WAL) 之后：-wal/-shm 是这时才落盘的，放在
    // new DatabaseSync 紧后面会因文件不存在被静默跳过，落回 umask 0644。
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.chmodSync(incidentDatabasePath(this.dataDir) + suffix, 0o600); } catch { /* 尚未创建不强求 */ }
    }
    this.lastError = '';
    this.resumeNotifications();
    return this.status();
  }

  /**
   * 已了结事件的保留期清理：删掉 retentionDays 之前 resolved 的 incidents。
   * 抽成方法（原来这段只在 start() 里内联跑一次）是为了让**常驻进程**也能周期调用 ——
   * 服务不重启时那段 DELETE 永远不执行，表会无界增长（2026-10-09 复审）。
   * 保留期继续按 incidentPilot.retentionDays 配置读，与原来完全一致。
   */
  pruneResolvedIncidents() {
    if (!this.db) return;
    const retentionDays = Math.min(
      3650,
      Math.max(1, Number(this.config()?.incidentPilot?.retentionDays) || 90)
    );
    try {
      this.db.prepare(`
        DELETE FROM incidents WHERE state='resolved' AND resolved_at>0 AND resolved_at<?
      `).run(this.now() - retentionDays * 86400000);
    } catch { /* 清理失败不影响运行 */ }
  }

  openExisting() {
    if (this.db) return this.status();
    const file = incidentDatabasePath(this.dataDir);
    if (!fs.existsSync(file)) return this.status();
    this.db = openDatabase(file);
    this.db.exec('PRAGMA busy_timeout=5000;');
    // 重开既有库时同样收敛权限（可能是旧版本按宽松 umask 建出来的）。
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.chmodSync(file + suffix, 0o600); } catch { /* 尚未创建不强求 */ }
    }
    return this.status();
  }

  async stop() {
    const db = this.db;
    this.db = null;
    await this.notifyChain.catch(() => {});
    await flushHealthObservations();
    try { db?.close(); } catch { /* ignore */ }
  }

  status() {
    const enabled = this.config()?.incidentPilot?.enabled === true;
    if (!this.db) return inactiveIncidentPilotStatus({ enabled, error: this.lastError });
    const rows = this.db.prepare(`
      SELECT state, severity, COUNT(*) AS count FROM incidents GROUP BY state, severity
    `).all();
    const counts = { open: 0, acknowledged: 0, resolved: 0, critical: 0 };
    for (const row of rows) {
      counts[row.state] = (counts[row.state] || 0) + Number(row.count || 0);
      if (row.severity === 'critical' && row.state !== 'resolved') {
        counts.critical += Number(row.count || 0);
      }
    }
    return {
      enabled,
      active: enabled,
      exists: true,
      error: this.lastError,
      captureWriteFailures: this.captureWriteFailures,
      eventWriteFailures: agentHealthWriteFailures(),
      counts,
      pendingNotifications: Number(this.db.prepare(`
        SELECT COUNT(*) AS count FROM incidents WHERE notify_state='pending'
      `).get().count) || 0,
      chatControls: Number(this.db.prepare(`
        SELECT COUNT(*) AS count FROM chat_runtime_controls WHERE mode!='auto'
      `).get().count) || 0
    };
  }

  capture(error, context = {}) {
    if (!this.active) return null;
    const normalized = classifyError(error, context);
    const source = cleanDiagnostic(context.source || 'application', 100);
    const chatKey = /^(group|private):\d+$/.test(String(context.chatKey || ''))
      ? String(context.chatKey)
      : '';
    const sessionId = cleanText(context.sessionId, 100);
    const operationId = cleanText(context.operationId, 100);
    const now = this.now();
    const sem = normalizeIncidentSemantics({
      ...context, source, code: normalized.code, outcome: normalized.outcome,
      platform: context.platform ?? context.details?.platform,
      stage: context.stage ?? context.details?.stage,
      retcode: context.retcode ?? error?.retcode ?? context.details?.retcode,
      httpStatus: context.httpStatus ?? error?.httpStatus ?? context.details?.httpStatus
    });
    const obs = createHealthObservation({
      source: sem.source, stage: sem.stage, platform: sem.platform, tsWall: now,
      code: normalized.code, detail: normalized.message,
      evidence: context.evidence ?? context.details?.evidence,
      evidenceRef: context.evidenceRef ?? context.details?.evidenceRef,
      ruleId: context.ruleId ?? context.details?.ruleId,
      snapshot: {
        ...context.details, action: error?.action ?? context.details?.action,
        retcode: sem.retcode, httpStatus: sem.httpStatus,
        outcome: normalized.outcome || context.details?.outcome
      }
    }, context.healthObservation);
    const details = {
      ...obs.snapshot, observationVersion: 1, localCode: obs.code, stage: obs.stage,
      platform: obs.platform, ruleId: obs.ruleId, evidence: obs.evidence, evidenceRef: obs.evidenceRef,
      eventId: obs.id, bootId: obs.bootId, tsWall: obs.tsWall, tsMono: obs.tsMono, unknown: obs.unknown
    };
    const policy = legacyPolicy({ ...normalized, source });
    if (policy.priority && context.outcome !== 'unknown') {
      normalized.severity = policy.priority;
      if (policy.legacyKey === 'EXPECTED_LIMIT') normalized.category = 'lifecycle';
    }
    const stackHash = error?.stack
      ? crypto.createHash('sha256').update(String(error.stack)).digest('hex').slice(0, 16)
      : '';
    // 保留原通知去重桶。桶计数不等于已证实的同一事故，逐条观察另存事件轨。
    const fpChatScope = policy.legacyKey === 'LOCAL_ACCOUNT_GUARD' ? '' : chatKey;
    const fingerprint = crypto.createHash('sha256').update([
      policy.legacyKey,
      normalized.category,
      source,
      fpChatScope
    ].join('\0')).digest('hex');
    // 同语义码去重窗默认提升为 60 分钟（老配置未显式改小时），防止 2 周膨胀成 2000+ 散行
    const cfgWin = Number(this.config()?.incidentPilot?.duplicateWindowMinutes);
    const winMins = Number.isFinite(cfgWin) && cfgWin > 0 ? Math.max(cfgWin, 60) : 60;
    const windowMs = Math.min(24 * 60, winMins) * 60000;
    let incident;
    // 写库失败不改变原业务结果。reporter 自行回落；直接 capture 仍保留独立事件。
    const noteWriteFailure = () => {
      this.captureWriteFailures++;
      if (!context.healthObservation) appendHealthObservation(obs);
    };
    let inTransaction = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      inTransaction = true;
    } catch {
      noteWriteFailure();
      return null;
    }
    try {
      const candidates = this.db.prepare(`
        SELECT * FROM incidents
        WHERE fingerprint=? AND session_id=? AND operation_id=? AND state!='resolved' AND last_at>=?
        ORDER BY last_at DESC
      `).iterate(fingerprint, sessionId, operationId, now - windowMs);
      // 通知桶可以相同，业务记录不能拿一次操作的 ID 标注另一操作，或跨平台/阶段覆盖。
      let existing = null;
      for (const row of candidates) {
        const prior = incidentView(row);
        if (prior.platform !== sem.platform || prior.stage !== sem.stage) continue;
        if (prior.httpStatus !== sem.httpStatus || prior.retcode !== sem.retcode) continue;
        existing = row;
        break;
      }
      if (existing) {
        const severity = SEVERITY_ORDER[normalized.severity] > SEVERITY_ORDER[existing.severity]
          ? normalized.severity
          : existing.severity;
        this.db.prepare(`
          UPDATE incidents SET severity=?, count=count+1, last_at=?,
            safe_message=?, details_json=?, version=version+1
          WHERE id=?
        `).run(
          severity,
          now,
          cleanDiagnostic(normalized.message, 2000),
          JSON.stringify(details),
          existing.id
        );
        incident = this.get(existing.id);
      } else {
        const id = `inc_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
        const shouldNotify = this.#shouldNotify(normalized.severity) && !this.db.prepare(`
          SELECT 1 FROM incidents WHERE fingerprint=? AND state!='resolved' AND last_at>=? LIMIT 1
        `).get(fingerprint, now - windowMs);
        this.db.prepare(`
          INSERT INTO incidents (
            id, fingerprint, code, category, severity, source,
            chat_key, session_id, operation_id, state, count,
            first_at, last_at, safe_message, details_json, stack_hash,
            notify_state, version
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?, ?, ?, ?, ?, 1)
        `).run(
          id,
          fingerprint,
          normalized.code,
          normalized.category,
          normalized.severity,
          source,
          chatKey,
          sessionId,
          operationId,
          now,
          now,
          cleanDiagnostic(normalized.message, 2000),
          JSON.stringify(details),
          stackHash,
          shouldNotify ? 'pending' : 'none'
        );
        incident = this.get(id);
      }
      this.db.exec('COMMIT');
    } catch (captureError) {
      if (inTransaction) { try { this.db.exec('ROLLBACK'); } catch { /* 已回滚 */ } }
      noteWriteFailure();
      this.lastError = String(captureError?.message ?? captureError);
      this.log(`[incident-pilot] 异常记录失败：${this.lastError}`);
      return null;
    }
    appendHealthObservation(obs);
    this.emit('incident-pilot-update', { id: incident.id, chatKey, state: incident.state });
    if (incident.notifyState === 'pending') this.#queueNotification(incident.id);
    return incident;
  }

  list({ state = '', severity = '', chatKey = '', query = '', limit = 100 } = {}) {
    if (!this.db) return [];
    const clauses = [];
    const params = [];
    const text = String(query || '').trim().slice(0, 100);
    if (text) {
      const like = `%${text.replace(/[%_]/g, (ch) => `\\${ch}`)}%`;
      clauses.push("(safe_message LIKE ? ESCAPE '\\' OR code LIKE ? ESCAPE '\\' OR chat_key LIKE ? ESCAPE '\\' OR source LIKE ? ESCAPE '\\')");
      params.push(like, like, like, like);
    }
    if (INCIDENT_STATES.has(state)) {
      clauses.push('state=?');
      params.push(state);
    }
    if (Object.hasOwn(SEVERITY_ORDER, severity)) {
      clauses.push('severity=?');
      params.push(severity);
    }
    if (/^(group|private):\d+$/.test(chatKey)) {
      clauses.push('chat_key=?');
      params.push(chatKey);
    }
    params.push(Math.min(500, Math.max(1, Number(limit) || 100)));
    return this.db.prepare(`
      SELECT * FROM incidents
      ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
      ORDER BY last_at DESC LIMIT ?
    `).all(...params).map((row) => incidentView(row));
  }

  // 展示分组不是事故认定。先统计全部符合条件的记录，再截取首屏分组和样本。
  listGrouped({
    platform = '',
    state = '',
    severity = '',
    query = '',
    days = 0,
    includeInfo = false,
    limit = 60
  } = {}) {
    const empty = {
      status: this.status(),
      summary: { totalGroups: 0, totalHits: 0, openGroups: 0, openHits: 0, criticalHits: 0, byPlatform: { qq: 0, bilibili: 0, douyin: 0, agent: 0, unknown: 0 } },
      groups: [],
      chatControls: []
    };
    if (!this.db) return empty;
    const minTs = Number(days) > 0 ? this.now() - Number(days) * 86400000 : 0;
    const qLower = String(query || '').trim().toLowerCase();
    const rows = this.db.prepare(`
      SELECT * FROM incidents
      ${minTs > 0 ? 'WHERE last_at >= ?' : ''}
      ORDER BY last_at DESC
    `).iterate(...(minTs > 0 ? [minTs] : []));

    const byKey = new Map();
    const byPlatform = { qq: 0, bilibili: 0, douyin: 0, agent: 0, unknown: 0 };
    let totalHits = 0;
    let openHits = 0;
    let criticalHits = 0;

    for (const row of rows) {
      const view = incidentView(row);
      if (!view) continue;
      if (!includeInfo && view.severity === 'info') continue;
      if (INCIDENT_STATES.has(state) && view.state !== state) continue;
      if (Object.hasOwn(SEVERITY_ORDER, severity) && view.severity !== severity) continue;

      if (qLower) {
        const hay = `${view.semanticCode} ${view.titleZh} ${view.code} ${view.source} ${view.chatKey} ${view.message}`.toLowerCase();
        if (!hay.includes(qLower)) continue;
      }

      const hits = Math.max(1, Number(view.count) || 1);
      if (view.state !== 'resolved') {
        byPlatform[view.platform] = (byPlatform[view.platform] || 0) + hits;
      }
      if (platform && platform !== 'all' && view.platform !== platform) continue;

      totalHits += hits;
      if (view.state === 'open') openHits += hits;
      if (view.severity === 'critical' && view.state !== 'resolved') criticalHits += hits;

      const gk = `${view.platform}|${view.semanticCode}|${view.source}|${view.stage}|${view.state === 'resolved' ? 'resolved' : 'active'}`;
      let grp = byKey.get(gk);
      if (!grp) {
        grp = {
          groupKey: gk,
          semanticCode: view.semanticCode,
          // 组内不同记录的返回值和交付结果可能不同，绝不拿最新一条覆盖整组。
          titleZh: `${STAGES[view.stage]}异常记录`,
          platform: view.platform,
          source: view.source,
          stage: view.stage,
          category: view.category,
          severity: view.severity,
          state: view.state,
          adviceZh: view.adviceZh,
          rowCount: 0,
          totalHits: 0,
          openCount: 0,
          acknowledgedCount: 0,
          resolvedCount: 0,
          criticalCount: 0,
          firstAt: view.firstAt,
          lastAt: view.lastAt,
          latestId: view.id,
          latestMessage: view.message,
          chatKeys: [],
          sampleIds: [],
          samples: []
        };
        byKey.set(gk, grp);
      }
      grp.rowCount += 1;
      grp.totalHits += hits;
      if (view.state === 'open') grp.openCount += hits;
      else if (view.state === 'acknowledged') grp.acknowledgedCount += hits;
      else grp.resolvedCount += hits;
      if (view.severity === 'critical') grp.criticalCount += hits;
      if (SEVERITY_ORDER[view.severity] > SEVERITY_ORDER[grp.severity]) grp.severity = view.severity;
      if (view.firstAt > 0 && (grp.firstAt === 0 || view.firstAt < grp.firstAt)) grp.firstAt = view.firstAt;
      if (view.lastAt > grp.lastAt) {
        grp.lastAt = view.lastAt;
        grp.latestId = view.id;
        grp.latestMessage = view.message;
      }
      if (view.chatKey && !grp.chatKeys.includes(view.chatKey) && grp.chatKeys.length < 15) {
        grp.chatKeys.push(view.chatKey);
      }
      if (grp.sampleIds.length < 30) grp.sampleIds.push(view.id);
      if (grp.samples.length < 5) {
        grp.samples.push({
          id: view.id,
          code: view.code,
          eventId: view.eventId,
          bootId: view.bootId,
          evidence: view.evidence,
          evidenceRef: view.evidenceRef,
          chatKey: view.chatKey,
          state: view.state,
          severity: view.severity,
          count: hits,
          lastAt: view.lastAt,
          message: view.message
        });
      }
    }

    const groups = [...byKey.values()].sort((a, b) => {
      const activeDiff = (a.state === 'resolved' ? 1 : 0) - (b.state === 'resolved' ? 1 : 0);
      if (activeDiff !== 0) return activeDiff;
      const critDiff = (b.criticalCount > 0 ? 1 : 0) - (a.criticalCount > 0 ? 1 : 0);
      if (critDiff !== 0) return critDiff;
      return b.lastAt - a.lastAt;
    });
    const maxG = Math.min(200, Math.max(1, Number(limit) || 60));
    const chatControls = this.listChatControls();
    return {
      status: this.status(),
      summary: {
        totalGroups: groups.length,
        totalHits,
        openGroups: groups.filter((g) => g.state === 'open').length,
        openHits,
        criticalHits,
        byPlatform
      },
      groups: groups.slice(0, maxG),
      chatControls
    };
  }

  listChatControls() {
    if (!this.db) return [];
    return this.db.prepare(`
      SELECT * FROM chat_runtime_controls WHERE mode != 'auto' ORDER BY updated_at DESC LIMIT 100
    `).all().map((row) => chatControlView(row, row.chat_key));
  }

  /**
   * 批量处置历史堆积或同码报错（Q2/Q6：支持一键确认/解决历史 2132 条堆积或按语义码/来源批量忽略）。
   */
  bulkTransition({
    action = 'acknowledge',
    ids = null,
    semanticCode = '',
    source = '',
    platform = '',
    fromState = 'open',
    olderThanMs = 0,
    resolution = '管理员批量归档处置'
  } = {}) {
    if (!this.active && !this.db) {
      throw Object.assign(new Error('异常库不可用'), { httpStatus: 409 });
    }
    const targetState = action === 'resolve' ? 'resolved' : 'acknowledged';
    const now = this.now();
    const note = cleanText(resolution || (targetState === 'resolved' ? '管理员批量解决' : '管理员批量确认'), 300);

    let candidates;
    if (Array.isArray(ids) && ids.length > 0) {
      const cleanIds = ids.map((x) => String(x || '').trim()).filter((x) => /^inc_[a-f0-9]{16}$/i.test(x));
      if (!cleanIds.length) return { ok: true, updated: 0 };
      const placeholders = cleanIds.map(() => '?').join(',');
      candidates = this.db.prepare(`SELECT * FROM incidents WHERE id IN (${placeholders})`).all(...cleanIds);
    } else {
      const clauses = [];
      const params = [];
      if (INCIDENT_STATES.has(fromState)) {
        clauses.push('state=?');
        params.push(fromState);
      } else {
        clauses.push("state != 'resolved'");
      }
      if (Number(olderThanMs) > 0) {
        clauses.push('last_at <= ?');
        params.push(now - Number(olderThanMs));
      }
      candidates = this.db.prepare(`
        SELECT * FROM incidents ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
      `).all(...params);
    }

    const matchedIds = [];
    for (const row of candidates) {
      const sem = incidentView(row);
      if (source && sem.source !== source) continue;
      if (semanticCode && sem.semanticCode !== semanticCode) continue;
      if (platform && platform !== 'all' && sem.platform !== platform) continue;
      matchedIds.push(row.id);
    }
    if (!matchedIds.length) return { ok: true, updated: 0, state: targetState };

    const updateStmt = this.db.prepare(`
      UPDATE incidents SET state=?,
        acknowledged_at=CASE WHEN acknowledged_at=0 THEN ? ELSE acknowledged_at END,
        resolved_at=CASE WHEN ?='resolved' THEN ? ELSE resolved_at END,
        resolution=CASE WHEN ?='resolved' THEN ? ELSE resolution END,
        version=version+1
      WHERE id=?
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of matchedIds) {
        updateStmt.run(targetState, now, targetState, now, targetState, note, id);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    this.emit('incident-pilot-update', { bulk: true, updated: matchedIds.length, state: targetState });
    return { ok: true, updated: matchedIds.length, state: targetState };
  }

  get(id) {
    if (!this.db) return null;
    return incidentView(this.db.prepare('SELECT * FROM incidents WHERE id=?').get(String(id || '')), true);
  }

  acknowledge(id) {
    return this.#transition(id, 'acknowledged');
  }

  resolve(id, resolution = '') {
    const note = cleanText(resolution, 500);
    if (!note) throw Object.assign(new Error('解决异常必须填写处理结果'), { httpStatus: 400 });
    return this.#transition(id, 'resolved', note);
  }

  delete(id) {
    if (!this.active) throw Object.assign(new Error('异常处理实验未启用'), { httpStatus: 409 });
    const incident = this.get(id);
    if (!incident) return false;
    if (incident.state !== 'resolved') {
      throw Object.assign(new Error('只能删除已解决的异常日志'), { httpStatus: 409 });
    }
    this.db.prepare('DELETE FROM incidents WHERE id=?').run(incident.id);
    this.emit('incident-pilot-update', { id: incident.id, deleted: true, chatKey: incident.chatKey });
    return true;
  }

  getChatControl(chatKey) {
    if (!this.db) return chatControlView(null, chatKey);
    return chatControlView(this.db.prepare(
      'SELECT * FROM chat_runtime_controls WHERE chat_key=?'
    ).get(String(chatKey || '')), chatKey);
  }

  setChatControl(chatKey, {
    mode,
    reason = '',
    expectedVersion = null,
    updatedBy = 'console'
  } = {}) {
    if (!this.active) throw Object.assign(new Error('异常处理实验未启用'), { httpStatus: 409 });
    const key = String(chatKey || '');
    if (!/^(group|private):\d+$/.test(key)) {
      throw Object.assign(new Error('会话标识无效'), { httpStatus: 400 });
    }
    if (!CHAT_MODES.has(mode)) {
      throw Object.assign(new Error('会话模式必须是 auto、blocked 或 continue'), { httpStatus: 400 });
    }
    const current = this.getChatControl(key);
    if (expectedVersion != null && Number(expectedVersion) !== current.version) {
      throw Object.assign(new Error('会话控制状态已被其他操作更新，请刷新后重试'), {
        code: 'INCIDENT_CONTROL_VERSION_CONFLICT',
        httpStatus: 409
      });
    }
    const now = this.now();
    const version = current.version + 1;
    this.db.prepare(`
      INSERT INTO chat_runtime_controls(chat_key, mode, reason, updated_at, updated_by, version)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_key) DO UPDATE SET
        mode=excluded.mode, reason=excluded.reason, updated_at=excluded.updated_at,
        updated_by=excluded.updated_by, version=excluded.version
    `).run(
      key,
      mode,
      cleanText(reason, 300),
      now,
      cleanText(updatedBy, 80),
      version
    );
    const control = this.getChatControl(key);
    this.emit('incident-pilot-update', { chatKey: key, control });
    return control;
  }

  chatDecision(chatKey, { held = 0 } = {}) {
    const control = this.getChatControl(chatKey);
    if (!this.active) {
      return {
        allowed: Number(held) === 0,
        mode: 'legacy',
        effectiveState: Number(held) > 0 ? 'blocked' : 'normal',
        reason: Number(held) > 0 ? '存在发送结果待确认' : '',
        control
      };
    }
    if (control.mode === 'blocked') {
      return {
        allowed: false,
        mode: control.mode,
        effectiveState: 'blocked',
        reason: control.reason || '管理员已阻塞该会话',
        control
      };
    }
    const unknownBlocks = this.config()?.incidentPilot?.unknownWritesBlockChat === true;
    if (Number(held) > 0 && unknownBlocks && control.mode !== 'continue') {
      return {
        allowed: false,
        mode: control.mode,
        effectiveState: 'blocked',
        reason: '存在发送结果待确认',
        control
      };
    }
    return {
      allowed: true,
      mode: control.mode,
      effectiveState: Number(held) > 0 ? 'degraded' : 'normal',
      reason: Number(held) > 0 ? '旧写入待核对；不会自动重试，可继续处理新消息' : '',
      control
    };
  }

  contextForChat(chatKey, meta = {}) {
    const decision = this.chatDecision(chatKey, meta);
    if (decision.effectiveState !== 'degraded') return '';
    return [
      '【异常隔离】此前存在结果待核对的外部操作。',
      '不要重试、复述或补发旧操作；只处理本次新消息。管理员会单独核对旧结果。'
    ].join('\n');
  }

  resumeNotifications() {
    if (!this.active || !this.notifyAvailable()) return;
    const pending = this.db.prepare(`
      SELECT id FROM incidents WHERE notify_state='pending' ORDER BY first_at LIMIT 50
    `).all();
    for (const row of pending) this.#queueNotification(row.id);
  }

  async waitForIdle() {
    await this.notifyChain.catch(() => {});
  }

  /**
   * 通道恢复自愈：当 OneBot 重新连接且已成功拿到账号身份（selfId 非空）时，
   * 自动将历史 open 状态的守卫/鉴权/断连类事故收敛为 resolved，避免旧报错永久挂在看板。
   */
  autoResolveByCodes(semanticCodes = [], resolution = '通道已恢复并完成身份验身，系统自动收敛') {
    if (!this.active || !this.db) return 0;
    const targets = new Set((Array.isArray(semanticCodes) ? semanticCodes : []).map((s) => String(s || '').trim()).filter(Boolean));
    if (!targets.size) return 0;
    const openRows = this.db.prepare(
      `SELECT id, code, category, source, safe_message, severity FROM incidents WHERE state = 'open'`
    ).all();
    const now = this.now();
    let count = 0;
    const stmt = this.db.prepare(`
      UPDATE incidents SET state='resolved', resolved_at=?, resolution=?, version=version+1
      WHERE id=? AND state='open'
    `);
    for (const row of openRows) {
      if (targets.has(policyForRow(row).legacyKey) || targets.has(row.code)) {
        const res = stmt.run(now, String(resolution || '').slice(0, 240), row.id);
        if (res.changes > 0) count += 1;
      }
    }
    if (count > 0) this.emit('incident-pilot-update', { autoResolved: count });
    return count;
  }

  #transition(id, state, resolution = '') {
    if (!this.active) throw Object.assign(new Error('异常处理实验未启用'), { httpStatus: 409 });
    if (!INCIDENT_STATES.has(state)) throw new Error(`无效异常状态：${state}`);
    const incident = this.get(id);
    if (!incident) return null;
    const now = this.now();
    this.db.prepare(`
      UPDATE incidents SET state=?, acknowledged_at=CASE
        WHEN ?='acknowledged' AND acknowledged_at=0 THEN ? ELSE acknowledged_at END,
        resolved_at=CASE WHEN ?='resolved' THEN ? ELSE resolved_at END,
        resolution=CASE WHEN ?='resolved' THEN ? ELSE resolution END,
        version=version+1
      WHERE id=?
    `).run(state, state, now, state, now, state, resolution, incident.id);
    const updated = this.get(incident.id);
    this.emit('incident-pilot-update', {
      id: updated.id,
      chatKey: updated.chatKey,
      state: updated.state
    });
    return updated;
  }

  #shouldNotify(severity) {
    if (severity === 'critical' || severity === 'error') return true;
    return severity === 'warning'
      && this.config()?.incidentPilot?.notifyWarnings === true;
  }

  #queueNotification(id) {
    this.notifyChain = this.notifyChain
      .then(() => this.#notifyIncident(id))
      .catch((error) => {
        this.lastError = String(error?.message ?? error);
        this.log(`[incident-pilot] 管理员告警失败：${this.lastError}`);
      });
  }

  async #notifyIncident(id) {
    if (!this.active || !this.notify || !this.notifyAvailable()) return;
    const row = this.db.prepare('SELECT * FROM incidents WHERE id=?').get(id);
    const incident = incidentView(row);
    if (!incident || incident.notifyState !== 'pending') return;
    // Q11：统一走跨平台管理员与报错分流（默认静默，不往私聊发报错；仅开启开关或填了独立 errorReceiver 才发送）
    const __notifyCfg = this.config() || {};
    const receiver = resolveErrorReceiver(__notifyCfg, policyForRow(row).route || 'qq');
    if (!receiver || !receiver.accountId) {
      this.db.prepare(`
        UPDATE incidents SET notify_state='skipped', notify_error='报错私聊已关闭（仅监测中心记录）', version=version+1
        WHERE id=? AND notify_state='pending'
      `).run(incident.id);
      return;
    }
    const targetArg = receiver.platform === 'qq' ? receiver.accountId : receiver;
    this.db.prepare(`
      UPDATE incidents SET notify_state='sending', notify_error='', version=version+1
      WHERE id=? AND notify_state='pending'
    `).run(incident.id);
    try {
      await this.notify(incident, targetArg);
      if (!this.db) return;
      this.db.prepare(`
        UPDATE incidents SET notify_state='sent', notified_at=?, notify_error='',
          version=version+1 WHERE id=? AND notify_state='sending'
      `).run(this.now(), incident.id);
    } catch (error) {
      if (!this.db) return;
      const state = error?.beforeWrite === true
        ? 'pending'
        : error?.outcome === 'failed'
          ? 'failed'
          : 'unknown';
      this.db.prepare(`
        UPDATE incidents SET notify_state=?, notify_error=?, version=version+1
        WHERE id=? AND notify_state='sending'
      `).run(state, cleanText(error?.message ?? error, 1000), incident.id);
    }
    this.emit('incident-pilot-update', { id: incident.id });
  }
}
