/**
 * [layer: protocol] 第一模式统一监测中心事件日志、跨会话账号风险档案与出口 IP 观测器。
 *
 * 本地事件名不等于来源返回码。只按精确事件名展示记录；不从日志、耗时或历史解释猜测原因。
 * 监测写入与业务控制分离，失败留下缺口，不改变登录、联网或保护动作。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';

export const MONITOR_EVENT_CATALOG = Object.freeze({
  KICKED_OFFLINE: {
    category: 'offline',
    severity: 'critical',
    title: '收到登录下线通知',
    explain: '记录到下线事件。下线原因以当次通知为准。',
    advice: '核对这次登录的原始通知。'
  },
  '1006501': {
    category: 'offline',
    severity: 'critical',
    title: '本地记录编号 1006501',
    explain: '本地编号不代表平台提供了同一返回码。',
    advice: '核对当次通知的来源和原文。'
  },
  '-10004': {
    category: 'offline',
    severity: 'critical',
    title: '记录编号 -10004',
    explain: '仅凭编号不能确认登录是否结束。',
    advice: '核对同次登录的状态记录。'
  },
  '-10003': {
    category: 'offline',
    severity: 'critical',
    title: '记录编号 -10003',
    explain: '仅凭编号不能确认登录是否结束。',
    advice: '核对同次登录的状态记录。'
  },
  MANUAL_LOGOUT: {
    category: 'offline',
    severity: 'warn',
    title: '收到退出登录记录',
    explain: '记录类型为手动退出，未据此认定操作人。',
    advice: '核对操作记录。'
  },
  MSF_DISCONNECTED: {
    category: 'offline',
    severity: 'warn',
    title: 'MSF 长连接断开',
    explain: '连接状态和登录状态分开记录。',
    advice: '核对后续连接状态。'
  },
  MSF_RECOVERED: {
    category: 'offline',
    severity: 'info',
    title: 'MSF 长连接恢复',
    explain: '此记录只反映连接状态，不确认消息收发。',
    advice: ''
  },
  QUICK_LOGIN_FAILED: {
    category: 'offline',
    severity: 'warn',
    title: '免扫码快登未通过',
    explain: '本次快速登录未成功。',
    advice: '核对当次登录返回信息。'
  },
  QR_EXPIRED: {
    category: 'offline',
    severity: 'info',
    title: '登录二维码已过期',
    explain: '记录到二维码过期状态。',
    advice: '准备扫码时再手动点击「获取 / 刷新二维码」。'
  },
  SEND_RATE_BLOCKED: {
    category: 'error',
    severity: 'warn',
    title: '发送受限记录（本地分类 1429）',
    explain: '本地分类不代表平台返回码。',
    advice: '核对本次操作的提交和返回记录。'
  },
  GROUP_MUTED_120: {
    category: 'error',
    severity: 'warn',
    title: '群消息发送记录',
    explain: '本地分类不能确认群内禁言状态。',
    advice: '核对本次发送返回信息。'
  },
  ONEBOT_AUTH_FAILED: {
    category: 'error',
    severity: 'error',
    title: 'OneBot 鉴权未通过',
    explain: '记录到内部接口鉴权失败。',
    advice: '核对接口鉴权日志。'
  },
  BOT_START_FAILED: {
    category: 'error',
    severity: 'critical',
    title: '协议端进程启动失败或早退',
    explain: '本次启动未完成。',
    advice: '核对进程启动日志和退出状态。'
  },
  LLM_401: {
    category: 'error',
    severity: 'error',
    title: '模型请求记录（401）',
    explain: '仅凭状态编号不能确定凭据状态。',
    advice: '核对模型服务的当次返回。'
  },
  LLM_429: {
    category: 'error',
    severity: 'warn',
    title: '模型请求记录（429）',
    explain: '仅凭状态编号不能确定剩余额度。',
    advice: '核对模型服务的当次返回。'
  },
  PRE_OFFLINE_FORENSICS: {
    category: 'diagnostic',
    severity: 'warn',
    title: '会话结束前的运行快照',
    explain: '快照记录同时段的动作、返回和连接状态，不判定下线原因。',
    advice: '核对快照的时间范围和缺口。'
  },
  CONSISTENCY_WARN: {
    category: 'diagnostic',
    severity: 'warn',
    title: '客户端上报字段发现不一致',
    explain: '本次自检有未通过项。',
    advice: '核对自检明细。'
  },
  CONSISTENCY_OK: {
    category: 'diagnostic',
    severity: 'info',
    title: '客户端上报字段自洽体检通过',
    explain: '本次自检项目通过。',
    advice: ''
  },
  RISK_YELLOW: {
    category: 'risk',
    severity: 'warn',
    title: '本地保护状态：黄灯',
    explain: '这是本地状态，不是平台对账号的判定。',
    advice: '核对本地状态变化记录。'
  },
  RISK_RED: {
    category: 'risk',
    severity: 'critical',
    title: '本地保护状态：红灯',
    explain: '这是本地状态，不是平台对账号的判定。',
    advice: '核对本地状态变化记录。'
  },
  RISK_HISTORY_ADVISORY: {
    category: 'risk',
    severity: 'warn',
    title: '下线历史记录提示',
    explain: '统计来自本地历史档案。',
    advice: '核对各次下线原始通知。'
  },
  EGRESS_IP_CHANGED: {
    category: 'network',
    severity: 'warn',
    title: '公网探针读数变化',
    explain: '相邻两次同地址族的探测结果不同。',
    advice: '核对采样时间和读数。'
  },
  EGRESS_IP_FLAP: {
    category: 'network',
    severity: 'error',
    title: '30 分钟内公网探针读数多次变化',
    explain: '仅统计本次基线建立后的同地址族变化。',
    advice: '核对各次探测记录。'
  },
  EGRESS_IP_READY: {
    category: 'network',
    severity: 'info',
    title: '已记录本次公网探针基线',
    explain: '该读数来自公网探测服务，不代表业务连接的实际路径。',
    advice: ''
  },
  CALLBACK_OBSERVED: {
    category: 'diagnostic',
    severity: 'info',
    title: '记录到原生模块回调',
    explain: '只记录回调名称和参数数量。',
    advice: ''
  },
  CATCHUP_SKIPPED_COLD_START: {
    category: 'diagnostic',
    severity: 'info',
    title: '本次启动跳过群历史补取',
    explain: '此记录仅指历史消息补取。',
    advice: '如需核对实时入站，请查看入站记录。'
  }
});

const REDACTED = '***REDACTED***';
const PRIVATE_KEY = /token|secret|credential|authorization|cookie|password|passwd|apikey|privatekey|accesskey|proxyauth|sessdata|bilijct|dedeuserid|actimevalue|sessionkey|sessionid|ticket|signature|qrcode|qrimage|qrurl|prompt|chattext|messagebody|rawmessage|payload|base64|openid|userid|groupid|messageid|nickname|phone|email|^(?:pwd|auth|key|sig|skey|pskey|sid|uin|uid|qq|account|qr|body|content|text|message|messages|headers|args|preview|chat|media|image|voice|audio|video|file)$|密钥|令牌|密码|二维码|票据|聊天正文|提示词/i;

export function desensitizeMonitorText(text) {
  if (!['string', 'number', 'bigint'].includes(typeof text)) return '';
  return String(text)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/gi, REDACTED)
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, REDACTED)
    .replace(/\b(?:https?|socks5h?|wss?):\/\/[^/\s@]+@/gi, (url) => url.split('://')[0] + '://***@')
    .replace(/data:[^\s,]+;base64,[^\s]+/gi, REDACTED)
    // 头、票据、正文可能带空格、多个 Cookie、转义引号；不尝试仅遮第一个词。
    .replace(/((?:\b[\w-]{0,64}(?:token|secret|cookie|password|passwd|credential|authorization|ticket|signature|prompt|api[_-]?key|proxy[_-]?auth|session[_-]?(?:id|key)|qr(?:[_-]?(?:code|url|image))?|sessdata|bili_jct|dedeuserid|ac_time_value|skey)|\b(?:uid|uin|user_id|group_id|raw_message|message|content|body|pwd|auth|sig|key)|密钥|令牌|密码|二维码|票据|聊天正文|提示词)[\\"']?\s*[:=：]\s*)[\s\S]*/i, '$1' + REDACTED);
}

// 只拷贝数据字段，不调用输入对象的 getter/toJSON，不原地修改调用方的 meta。
function cleanMeta(meta, seen = new WeakSet(), depth = 0) {
  if (meta == null || typeof meta === 'boolean' || typeof meta === 'number') return meta;
  if (typeof meta !== 'object') return desensitizeMonitorText(meta);
  if (depth > 16 || seen.has(meta) || ArrayBuffer.isView(meta)) return REDACTED;
  seen.add(meta);
  const out = Array.isArray(meta) ? [] : {};
  for (const key of Object.keys(meta)) {
    if (['__proto__', 'constructor', 'prototype', 'toJSON'].includes(key)) continue;
    const desc = Object.getOwnPropertyDescriptor(meta, key);
    out[desensitizeMonitorText(key)] = PRIVATE_KEY.test(key.replace(/[^a-z\d\u4e00-\u9fff]/gi, '')) || !Object.hasOwn(desc, 'value')
      ? REDACTED : cleanMeta(desc.value, seen, depth + 1);
  }
  seen.delete(meta);
  return out;
}

export function translateMonitorEvent(code, rawMessage = '') {
  // 保留旧签名，但原文只进入 detail，不再当作代码、解释或归因依据。
  const key = desensitizeMonitorText(code).trim();
  if (Object.hasOwn(MONITOR_EVENT_CATALOG, key)) return { code: key, ...MONITOR_EVENT_CATALOG[key] };
  return {
    code: key || 'RUNTIME_NOTICE',
    category: 'diagnostic',
    severity: 'info',
    title: /^[A-Z0-9_.:-]{1,80}$/i.test(key) ? `运行记录：${key}` : '运行记录',
    explain: '未根据记录内容推定原因。',
    advice: '核对记录来源与当次原文。'
  };
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJsonSafe(file, fallback = null) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function appendLine(file, entry) {
  const line = JSON.stringify(entry) + '\n';
  // 上次中断可能只留下半行；隔开尾行，避免下一条有效记录也被 JSON 解析器丢弃。
  const fd = fs.openSync(file, 'a+', 0o600);
  try {
    const { size } = fs.fstatSync(fd);
    const tail = Buffer.alloc(1);
    if (size) fs.readSync(fd, tail, 0, 1, size - 1);
    fs.writeFileSync(fd, size && tail[0] !== 10 ? '\n' + line : line);
  } finally { fs.closeSync(fd); }
}

function appendDaily(stateDir, track, entry) {
  const d = new Date(entry.tsWall);
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const dir = path.join(stateDir, 'health');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendLine(path.join(dir, `${track}-${day}.jsonl`), entry);
}

function identity(context, fields = {}) {
  let segment = fields.loginSegmentId ?? fields.sessionId;
  if (segment == null && typeof context.getSessionId === 'function') {
    try { segment = context.getSessionId(); } catch { /* 启动早期尚无登录段 */ }
  }
  const sessionId = desensitizeMonitorText(segment);
  return {
    botId: desensitizeMonitorText(fields.botId ?? context.botId),
    bootId: desensitizeMonitorText(fields.bootId ?? context.bootId),
    sessionId, loginSegmentId: sessionId,
    incidentId: desensitizeMonitorText(fields.incidentId),
    ...(fields.operationId != null ? { operationId: desensitizeMonitorText(fields.operationId) } : {})
  };
}

function evidenceFields(fields) {
  const source = desensitizeMonitorText(fields.source).trim() || 'unknown';
  const evidenceRef = desensitizeMonitorText(fields.evidenceRef).trim();
  const evidence = source !== 'unknown' && (fields.evidence === 'observed' || (fields.evidence === 'inferred' && evidenceRef))
    ? fields.evidence : 'unknown';
  const unknown = desensitizeMonitorText(fields.unknown).trim()
    || (evidence === 'unknown' ? (source === 'unknown' ? '记录来源未知' : '缺少有效证据等级或引用') : '');
  // 不能用事件名、标题或原文替来源补码；显式返回的 0 也是有效读数。
  const sourceCode = Number.isFinite(fields.sourceCode) ? fields.sourceCode : desensitizeMonitorText(fields.sourceCode);
  return {
    source, sourceCode, evidence, evidenceRef, unknown,
    ...(Number.isFinite(fields.occurredAt) ? { occurredAt: fields.occurredAt } : {})
  };
}

function presentation(fields) {
  const info = translateMonitorEvent(fields.code);
  if (['offline', 'error', 'diagnostic', 'risk', 'network', 'platform'].includes(fields.category)) info.category = fields.category;
  if (['info', 'warn', 'error', 'critical'].includes(fields.severity)) info.severity = fields.severity;
  return info;
}

function summaryOf(entry) {
  return entry.detail.length <= 400 ? entry : { ...entry, detail: entry.detail.slice(0, 400), detailTruncated: true };
}

function readEntry(row) {
  const legacy = row.v !== 2;
  const entry = {
    v: legacy ? 1 : 2, id: desensitizeMonitorText(row.id),
    at: Number(row.at ?? row.tsWall) || 0, tsWall: Number(row.tsWall ?? row.at) || 0,
    ...(Number.isFinite(row.observedAt) ? { observedAt: row.observedAt } : {}),
    tsMono: Number.isFinite(row.tsMono) ? row.tsMono : null,
    ...identity({}, row), platform: desensitizeMonitorText(row.platform) || 'unknown',
    ...evidenceFields(row), ...presentation(row), detail: desensitizeMonitorText(row.detail),
    ...(row.meta && typeof row.meta === 'object' ? { meta: cleanMeta(row.meta) } : {}),
    ...(row.detailTruncated ? { detailTruncated: true } : {}),
    ...(row.archiveFailed ? { archiveFailed: true } : {})
  };
  // v1 会从正文子串生成分类、数字码乃至整段原因；不能逆向猜测当时输入。
  if (legacy) {
    Object.assign(entry, {
      legacy: true, legacyCode: entry.code, code: 'HISTORICAL_RECORD', sourceCode: '',
      category: 'diagnostic', severity: 'info', title: '历史监测记录',
      explain: '旧分类和文案未经核实。', advice: '核对历史原档与同期通知。', detail: '',
      evidence: 'unknown', unknown: '旧记录的分类与来源对应关系未知'
    });
    delete entry.meta;
  }
  return summaryOf(entry);
}

/** 全量轨按本地自然日追加；monitor-events.jsonl 只作可重建的兼容摘要。 */
export class MonitorEventLog {
  constructor(stateDir, { botId = 'local', maxEntries = 300, bootId = '', getSessionId = null } = {}) {
    this.stateDir = path.resolve(stateDir);
    this.file = path.join(this.stateDir, 'monitor-events.jsonl');
    this.botId = String(botId || 'local');
    this.bootId = bootId;
    this.getSessionId = getSessionId;
    this.maxEntries = Math.max(1, Math.floor(Number(maxEntries)) || 300);
    this._writesSinceTrim = 0;
    this.writeFailures = { archive: 0, summary: 0 };
  }

  record(fields = {}) {
    const at = Date.now();
    const entry = {
      v: 2, id: `mev-${at.toString(36)}-${crypto.randomBytes(6).toString('hex')}`,
      at, observedAt: at, tsWall: at, tsMono: Number(process.hrtime.bigint() / 1000000n),
      ...identity(this, fields), platform: desensitizeMonitorText(fields.platform) || 'qq',
      ...evidenceFields(fields), ...presentation(fields),
      detail: desensitizeMonitorText(fields.message ?? fields.detail)
    };
    if (fields.meta && typeof fields.meta === 'object') {
      try { entry.meta = cleanMeta(fields.meta); } catch { entry.meta = { unavailable: true }; }
    }
    try { appendDaily(this.stateDir, 'monitor', entry); }
    catch { entry.archiveFailed = true; this.writeFailures.archive++; }
    const summary = entry.archiveFailed ? entry : summaryOf(entry);
    try {
      fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
      appendLine(this.file, summary);
      this._writesSinceTrim += 1;
      if (this._writesSinceTrim >= 40) {
        this._writesSinceTrim = 0;
        this._trim();
      }
    } catch { summary.summaryFailed = true; this.writeFailures.summary++; }
    return summary;
  }

  _trim() {
    try {
      if (!fs.existsSync(this.file)) return;
      const lines = fs.readFileSync(this.file, 'utf8').split(/\r?\n/).filter(Boolean);
      if (lines.length <= this.maxEntries) return;
      // 原有 v1、无法解析和原档失败的行没有副本，不能按摘要淘汰。
      const kept = lines.filter((line, index) => index >= lines.length - this.maxEntries || !hasArchiveCopy(line)).join('\n') + '\n';
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, kept, { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch { this.writeFailures.summary++; }
  }

  rebuildSummary() {
    const history = fs.existsSync(this.file) ? fs.readFileSync(this.file, 'utf8').split(/\r?\n/).filter(Boolean) : [];
    const rows = readDailySummaries(this.stateDir, this.maxEntries);
    if (!rows.length) return false;
    const retained = history.filter(line => !hasArchiveCopy(line));
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, [...retained, ...rows.map(row => JSON.stringify(row))].join('\n') + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    return true;
  }

  readRecent(limit = 100) {
    return readMonitorEventsFile(this.file, limit);
  }
}

function hasArchiveCopy(line) {
  try {
    const row = JSON.parse(line);
    return row?.v === 2 && !row.archiveFailed;
  } catch { return false; }
}

function parseRecent(lines, limit) {
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    if (!lines[i]) continue;
    try {
      const row = JSON.parse(lines[i]);
      if (row && typeof row === 'object' && !Array.isArray(row)) out.push(readEntry(row));
    } catch { /* 跳过坏行，不占用有效条数 */ }
  }
  return out.reverse();
}

function readDailySummaries(stateDir, limit) {
  const dir = path.join(stateDir, 'health');
  if (!fs.existsSync(dir)) return [];
  const rows = [];
  const days = fs.readdirSync(dir).filter(name => /^monitor-\d{8}\.jsonl$/.test(name)).sort().reverse();
  for (const name of days) {
    const lines = fs.readFileSync(path.join(dir, name), 'utf8').split(/\r?\n/);
    rows.unshift(...parseRecent(lines, limit - rows.length));
    if (rows.length >= limit) break;
  }
  return rows;
}

export function readMonitorEventsFile(filePath, limit = 100) {
  try {
    const n = Math.max(1, Math.min(500, Math.floor(Number(limit)) || 1));
    let out = fs.existsSync(filePath) ? parseRecent(fs.readFileSync(filePath, 'utf8').split(/\r?\n/), n) : [];
    if (!out.length && path.basename(filePath) === 'monitor-events.jsonl') out = readDailySummaries(path.dirname(filePath), n);
    return out.reverse().sort((a, b) => b.at - a.at);
  } catch {
    return [];
  }
}

/**
 * 跨会话账号风险档案（<stateDir>/risk-profile.json）。
 * 按 Q3 拍板：只做完整沉淀与监测中心提醒，绝不强锁功能干扰用户正常使用。
 */
export class RiskProfileStore {
  constructor(stateDir) {
    this.file = path.join(path.resolve(stateDir), 'risk-profile.json');
    this.data = this._load();
  }

  _load() {
    const raw = readJsonSafe(this.file, null);
    if (raw && typeof raw === 'object') {
      return {
        uinMask: String(raw.uinMask || ''),
        firstBoundAt: Number(raw.firstBoundAt || 0),
        totalOnlineMs: Number(raw.totalOnlineMs || 0),
        lastOnlineAt: Number(raw.lastOnlineAt || 0),
        lastKickAt: Number(raw.lastKickAt || 0),
        kicks: Array.isArray(raw.kicks) ? raw.kicks.slice(-50) : [],
        updatedAt: Number(raw.updatedAt || Date.now())
      };
    }
    return {
      uinMask: '',
      firstBoundAt: 0,
      totalOnlineMs: 0,
      lastOnlineAt: 0,
      lastKickAt: 0,
      kicks: [],
      updatedAt: Date.now()
    };
  }

  _save() {
    this.data.updatedAt = Date.now();
    try { writeJsonAtomic(this.file, this.data); } catch {}
  }

  noteLogin(uin = '') {
    const now = Date.now();
    const s = String(uin || '').trim();
    if (s) {
      const mask = s.length > 4 ? `${s.slice(0, 3)}***${s.slice(-2)}` : '***';
      if (!this.data.firstBoundAt) this.data.firstBoundAt = now;
      this.data.uinMask = mask;
    }
    this.data.lastOnlineAt = now;
    this._save();
    return this.summary(now);
  }

  recordOnlineTick(deltaMs = 60_000) {
    if (deltaMs > 0 && deltaMs < 3_600_000) {
      this.data.totalOnlineMs += deltaMs;
      this.data.lastOnlineAt = Date.now();
      this._save();
    }
  }

  recordKick({ code = 'KICKED_OFFLINE', msg = '' } = {}) {
    const now = Date.now();
    this.data.kicks.push({
      at: now,
      code: desensitizeMonitorText(code) || 'KICKED_OFFLINE',
      msg: desensitizeMonitorText(msg).slice(0, 200)
    });
    if (this.data.kicks.length > 50) this.data.kicks = this.data.kicks.slice(-50);
    this.data.lastKickAt = now;
    this._save();
    return this.summary(now);
  }

  summary(now = Date.now()) {
    const d72h = now - 72 * 3_600_000;
    const d30d = now - 30 * 24 * 3_600_000;
    const recentKicks72h = this.data.kicks.filter((k) => Number(k.at || 0) >= d72h).length;
    const recentKicks30d = this.data.kicks.filter((k) => Number(k.at || 0) >= d30d).length;
    const advisoryLevel = recentKicks72h > 0
      ? 'high'
      : (recentKicks30d >= 3 ? 'elevated' : 'normal');
    return {
      uinMask: this.data.uinMask,
      firstBoundAt: this.data.firstBoundAt,
      totalOnlineHours: Math.round((this.data.totalOnlineMs / 3_600_000) * 10) / 10,
      lastKickAt: this.data.lastKickAt,
      recentKicks72h,
      recentKicks30d,
      totalKicks: this.data.kicks.length,
      advisoryLevel,
      recentKicks: this.data.kicks.slice(-8).map(k => ({
        at: k.at,
        ...(String(k.code) === '1006501' ? { code: 'KICKED_OFFLINE', legacy: true, evidence: 'unknown', msg: '' }
          : { code: desensitizeMonitorText(k.code), msg: desensitizeMonitorText(k.msg) })
      }))
    };
  }
}

/**
 * 轻量公网出口 IP 观测器（<stateDir>/egress.json）。
 * 每 20 分钟检查一次；只比较当前登录段内同地址族的成功探测结果。
 */
export class EgressIpMonitor {
  constructor(stateDir, {
    monitorLog = null,
    fetchImpl = null,
    intervalMs = 20 * 60_000,
    onUpdate = null
  } = {}) {
    this.file = path.join(path.resolve(stateDir), 'egress.json');
    this.monitorLog = monitorLog;
    this.fetchImpl = fetchImpl;
    this.intervalMs = Math.max(60_000, Number(intervalMs) || 20 * 60_000);
    this.onUpdate = typeof onUpdate === 'function' ? onUpdate : null;
    this._timer = null;
    this._initialTimer = null;
    this._generation = 0;
    this._resetBaseline();
  }

  _resetBaseline(proxyConfigured = false) {
    // 旧文件只是上次的快照，不证明这次登录使用同一出口。
    this._generation++;
    this.state = {
      loginIp: '',
      currentIp: '',
      city: '',
      isp: '',
      proxyConfigured: Boolean(proxyConfigured),
      baselineAt: 0,
      sampleAt: 0,
      lastCheckedAt: 0,
      lastError: '',
      changes: []
    };
  }

  _save() {
    try { writeJsonAtomic(this.file, this.snapshot()); } catch {}
    if (this.onUpdate) {
      try { this.onUpdate(this.snapshot()); } catch {}
    }
  }

  snapshot() {
    const now = Date.now();
    const recent30m = this.state.changes.filter(c => c.at <= now && now - c.at <= 30 * 60_000).length;
    const { loginIp, currentIp, lastError } = this.state;
    const baselineComparable = !lastError && !!isIP(loginIp) && isIP(loginIp) === isIP(currentIp);
    return {
      ...this.state,
      baselineComparable,
      changedSinceLogin: baselineComparable && loginIp !== currentIp,
      changesLast30m: recent30m
    };
  }

  async probeOnce({ isLoginBaseline = false, proxyConfigured = false } = {}) {
    if (isLoginBaseline) this._resetBaseline(proxyConfigured);
    const generation = this._generation;
    const fn = this.fetchImpl || globalThis.fetch;
    if (typeof fn !== 'function') return this.snapshot();
    this.state.proxyConfigured = Boolean(proxyConfigured);
    // 优先使用纯 IPv4 探测端点，避免家庭宽带 IPv4/IPv6 双栈下同一宽带反复误报「出口 IP 跳变」
    const probes = [
      { url: 'https://api4.ipify.org?format=json', parse: (txt) => JSON.parse(txt)?.ip || '' },
      { url: 'https://ipv4.icanhazip.com', parse: (txt) => txt.trim() },
      { url: 'https://4.ipw.cn', parse: (txt) => txt.trim() },
      { url: 'https://api.ipify.org?format=json', parse: (txt) => JSON.parse(txt)?.ip || '' }
    ];
    let detectedIp = '';
    let lastErr = '';
    for (const p of probes) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 5000);
      try {
        const res = await fn(p.url, {
          method: 'GET',
          signal: ac.signal,
          headers: { 'User-Agent': 'curl/8.5.0', Accept: 'application/json, text/plain' }
        });
        if (!res?.ok) { lastErr = `HTTP ${res?.status || 0}`; continue; }
        const text = await res.text();
        const candidate = String(p.parse(text) || '').trim();
        // 沿用原来的端点轮询与停止条件，只在统计时校验读数。
        if (/^(?:\d{1,3}\.){3}\d{1,3}$|^[0-9a-f:]{4,}$/i.test(candidate)) {
          detectedIp = candidate;
          break;
        }
      } catch (err) {
        lastErr = err?.message || String(err);
      } finally {
        clearTimeout(timer);
      }
    }

    // 旧段晚到的探测响应不能覆盖新段基线。
    if (generation !== this._generation) return this.snapshot();
    const now = Date.now();
    this.state.lastCheckedAt = now;
    if (!isIP(detectedIp)) {
      this.state.lastError = desensitizeMonitorText(lastErr) || 'probe_failed';
      this._save();
      this.monitorLog?.record({ code: 'EGRESS_PROBE_FAILED', source: 'egress-probe', evidence: 'observed',
        category: 'network', severity: 'warn', message: this.state.lastError, unknown: '本次公网探针读数未知' });
      return this.snapshot();
    }

    if (isIP(detectedIp) === 6) detectedIp = new URL(`http://[${detectedIp}]`).hostname.slice(1, -1);
    this.state.lastError = '';
    this.state.sampleAt = now;
    const prevIp = this.state.currentIp;
    if (isLoginBaseline || !this.state.loginIp) {
      this.state.baselineAt = now;
      this.state.loginIp = detectedIp;
      this.state.currentIp = detectedIp;
      this._save();
      this.monitorLog?.record({
        code: 'EGRESS_IP_READY', source: 'egress-probe', evidence: 'observed',
        message: `首次成功探测：${detectedIp}`,
        meta: { ip: detectedIp, proxyConfigured }
      });
      return this.snapshot();
    }

    this.state.currentIp = detectedIp;
    const sameIpFamily = isIP(prevIp) === isIP(detectedIp);
    if (prevIp && prevIp !== detectedIp && sameIpFamily) {
      this.state.changes.push({ at: now, from: prevIp, to: detectedIp });
      if (this.state.changes.length > 30) this.state.changes = this.state.changes.slice(-30);
      const recent30m = this.snapshot().changesLast30m;
      if (recent30m >= 2) {
        this.monitorLog?.record({
          code: 'EGRESS_IP_FLAP', source: 'egress-probe', evidence: 'observed',
          message: `30 分钟内探针读数变化 ${recent30m} 次（${prevIp} → ${detectedIp}）`,
          meta: { from: prevIp, to: detectedIp, loginIp: this.state.loginIp, changesLast30m: recent30m }
        });
      } else {
        this.monitorLog?.record({
          code: 'EGRESS_IP_CHANGED', source: 'egress-probe', evidence: 'observed',
          message: `公网探针读数从 ${prevIp} 变为 ${detectedIp}`,
          meta: { from: prevIp, to: detectedIp, loginIp: this.state.loginIp }
        });
      }
    }
    this._save();
    return this.snapshot();
  }

  start({ proxyConfigured = false } = {}) {
    this.stop();
    this._resetBaseline(proxyConfigured);
    this._save();
    this._initialTimer = setTimeout(() => {
      void this.probeOnce({ isLoginBaseline: !this.state.loginIp, proxyConfigured });
    }, 8000);
    this._initialTimer.unref?.();
    this._timer = setInterval(() => {
      void this.probeOnce({ isLoginBaseline: false, proxyConfigured });
    }, this.intervalMs);
    this._timer.unref?.();
  }

  stop() {
    this._generation++;
    if (this._initialTimer) { clearTimeout(this._initialTimer); this._initialTimer = null; }
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
  }
}

/**
 * 观测官方 wrapper.node 回调调用（只读记录，绝不瞎编返回值）。
 */
export class CallbackObserver {
  constructor(monitorLog = null) {
    this.monitorLog = monitorLog;
    this.counts = {};
    this.samples = {};
    this._reported = new Set();
  }

  wrap(name, impl = null) {
    return (...args) => {
      this.counts[name] = (this.counts[name] || 0) + 1;
      if (!this.samples[name]) {
        this.samples[name] = { firstAt: Date.now(), argc: args.length, preview: [] };
        if (name !== 'Engine.onLog' && !this._reported.has(name)) {
          this._reported.add(name);
          this.monitorLog?.record({
            code: 'CALLBACK_OBSERVED', source: 'callback-observer', evidence: 'observed',
            message: `观测到原生回调 ${name}（入参数量 ${args.length}）`,
            meta: { callback: name, argc: args.length }
          });
        }
      }
      if (typeof impl === 'function') return impl(...args);
      return undefined;
    };
  }

  snapshot() {
    return {
      counts: { ...this.counts },
      samples: { ...this.samples }
    };
  }
}

function numericReading(value) {
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) value = Number(value);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * 协议行为与会话结束前 5 分钟回放追踪器。
 * - 维护 1 分钟窗口（随 TRAFFIC_MINUTE 落盘）与 60 分钟滚动汇总（action 频次 + 原生拒绝码）
 * - 维护最近 5 分钟环形事件流（最多 120 条关键动作/报错/MSF 闪断）
 * - 定期及掉线瞬间原子落盘 <stateDir>/forensics-latest.json，供 Web 与 Android 监测中心直接展示。
 */
export class BehaviorForensicsTracker {
  constructor(stateDir, { maxRing = 120, ringWindowMs = 5 * 60_000, botId = 'local', bootId = '', getSessionId = null } = {}) {
    this.stateDir = stateDir;
    this.botId = botId;
    this.bootId = bootId;
    this.getSessionId = getSessionId;
    this.filePath = stateDir ? path.join(stateDir, 'forensics-latest.json') : '';
    this.maxRing = maxRing;
    this.ringWindowMs = ringWindowMs;
    this.ring = [];
    this.minuteActions = {};
    this.minuteRejects = {};
    this.actionEvents60m = [];
    this.msfFlaps5m = [];
    this._lastPersistAt = 0;
    this._ringDroppedAt = null;
    this._actionsDroppedAt = null;
  }

  #prune(now) {
    const cut5m = now - this.ringWindowMs;
    while (this.ring.length && this.ring[0].at < cut5m) this.ring.shift();
    if (this.ring.length > this.maxRing) {
      this._ringDroppedAt = this.ring.splice(0, this.ring.length - this.maxRing).at(-1)?.at;
    }
    while (this.msfFlaps5m.length && this.msfFlaps5m[0] < cut5m) this.msfFlaps5m.shift();
    const cut60m = now - 3600_000;
    while (this.actionEvents60m.length && this.actionEvents60m[0].at < cut60m) this.actionEvents60m.shift();
    if (this.actionEvents60m.length > 4000) {
      this._actionsDroppedAt = this.actionEvents60m.splice(0, this.actionEvents60m.length - 3000).at(-1)?.at;
    }
  }

  recordAction(action, { ok = true, retcode = null, nativeResult = null, nativeCode = '', now = Date.now() } = {}) {
    const act = desensitizeMonitorText(action).slice(0, 64) || 'unknown';
    retcode = numericReading(retcode);
    nativeResult = numericReading(nativeResult);
    nativeCode = desensitizeMonitorText(nativeCode).slice(0, 32);
    this.minuteActions[act] = (this.minuteActions[act] || 0) + 1;
    let rejectKey = '';
    if (!ok || (retcode != null && retcode !== 0)) {
      rejectKey = nativeResult != null
        ? `${act}:r${nativeResult}`
        : `${act}:rc${retcode || nativeCode || 'err'}`;
      this.minuteRejects[rejectKey] = (this.minuteRejects[rejectKey] || 0) + 1;
    }
    this.actionEvents60m.push({ at: now, action: act, rejectKey });
    const interesting = !ok || Boolean(rejectKey)
      || /^(send_|mark_|set_|get_forward|fetch_custom_face|add_custom_face|group_poke|friend_poke|delete_msg)/.test(act);
    if (interesting) {
      this.ring.push({
        at: now,
        kind: rejectKey ? 'error' : 'action',
        action: act,
        retcode, nativeResult,
        ...(nativeCode ? { nativeCode } : {})
      });
    }
    this.#prune(now);
  }

  recordMsf(status, now = Date.now()) {
    const s = String(status ?? '');
    if (s === '0' || s === '2' || s === 'disconnected') {
      this.msfFlaps5m.push(now);
      this.ring.push({ at: now, kind: 'msf', action: `msf_status_${s}`, retcode: null });
    }
    this.#prune(now);
  }

  sampleProcessFds() {
    if (process.platform !== 'linux') return { fdCount: null, memfdCount: null };
    try {
      const entries = fs.readdirSync('/proc/self/fd');
      let memfdCount = 0;
      for (const fd of entries) {
        try {
          const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
          if (target.includes('memfd:')) memfdCount += 1;
        } catch {}
      }
      return { fdCount: entries.length, memfdCount };
    } catch {
      return { fdCount: null, memfdCount: null };
    }
  }

  consumeMinuteSummary(now = Date.now()) {
    const actionCounts = { ...this.minuteActions };
    const nativeRejects = { ...this.minuteRejects };
    this.minuteActions = {};
    this.minuteRejects = {};
    const { fdCount, memfdCount } = this.sampleProcessFds();
    if (now - this._lastPersistAt >= 5 * 60_000) {
      this.saveSnapshot({ reason: 'periodic_5m', now });
    }
    return { actionCounts, nativeRejects, fdCount, memfdCount };
  }

  buildSnapshot({ reason = 'live', now = Date.now(), ...context } = {}) {
    this.#prune(now);
    const acts60 = {};
    const rejs60 = {};
    for (const ev of this.actionEvents60m) {
      acts60[ev.action] = (acts60[ev.action] || 0) + 1;
      if (ev.rejectKey) rejs60[ev.rejectKey] = (rejs60[ev.rejectKey] || 0) + 1;
    }
    const topActions60m = Object.entries(acts60)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([action, count]) => ({ action, count }));
    const topRejects60m = Object.entries(rejs60)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([key, count]) => ({ key, count }));
    const { fdCount, memfdCount } = this.sampleProcessFds();
    return {
      v: 1,
      ...identity(this, context), platform: 'qq', source: 'behavior-forensics', evidence: 'observed',
      capturedAt: now, at: now, tsWall: now, tsMono: Number(process.hrtime.bigint() / 1000000n),
      reason: reason === 'kicked_1006501' ? 'native_kicked_offline' : desensitizeMonitorText(reason) || 'live',
      timelineTruncated: this.ring.length > 40 || (this._ringDroppedAt != null && this._ringDroppedAt >= now - this.ringWindowMs),
      actionsTruncated: this._actionsDroppedAt != null && this._actionsDroppedAt >= now - 3600_000,
      msfFlaps5m: this.msfFlaps5m.length,
      fdCount,
      memfdCount,
      topActions60m,
      topRejects60m,
      last5mTimeline: this.ring.slice(-40)
    };
  }

  saveSnapshot({ reason = 'live', now = Date.now(), ...context } = {}) {
    const snap = this.buildSnapshot({ reason, now, ...context });
    this._lastPersistAt = now;
    if (!this.filePath) return snap;
    if (snap.reason !== 'live' && snap.reason !== 'periodic_5m') {
      try {
        appendDaily(this.stateDir, 'forensics', {
          ...snap, last5mTimeline: this.ring,
          timelineTruncated: this._ringDroppedAt != null && this._ringDroppedAt >= now - this.ringWindowMs
        });
      } catch { snap.archiveFailed = true; }
    }
    try {
      writeJsonAtomic(this.filePath, snap);
    } catch { snap.summaryFailed = true; }
    return snap;
  }
}
