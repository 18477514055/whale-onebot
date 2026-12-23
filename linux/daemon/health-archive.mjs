/**
 * [layer: shell-linux] 双轨健康档案与事故分型引擎（另提供 Android 紧凑档案的有限投影）。
 *
 * 核心能力：
 * - 双语故障翻译字典（覆盖 local.ticket_rule / native.lifecycle / 140022015 / -10004 / -10003 / 1006501 / B站重授权 / 抖音失效等）；
 * - 统一读取各 Bot `<stateDir>/health/` 下的真实 events-*.jsonl、traffic-*.jsonl、flow-*.jsonl、forensics-latest.json、annotations.jsonl；
 * - 复用 scripts/verify-login-run.mjs 的 `verifyTracks` 口径：登录段关联、终止路径分离（本地票据规则 vs 原生下线通知）、清理期回调剔除；
 * - 分钟双轨（TRAFFIC_MINUTE + FLOW_MINUTE）汇总 + 被动资源告警（FD / memfd / 循环 P95 / 磁盘 / 写入异常 / 队列积压）；
 * - 快登六时点（T0~T5）与 140022015 拒绝证据 + 掉线前 5 分钟行为回放（PRE_OFFLINE_FORENSICS）；
 * - 全平台登录状态机（与 Android LoginShortcutPolicy.java 同口径），输出各平台是否需异常直达登录页；
 * - 一键导出脱敏全栈诊断包（绝不输出密钥/Cookie/Token/真实账号）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { verifyTracks } from '../../scripts/verify-login-run.mjs';

export const FAULT_DICTIONARY = Object.freeze({
  LOCAL_TICKET_STOP: {
    code: 'LOCAL_TICKET_STOP',
    title: '本地票据规则保护停止（不等于注销凭据）',
    en: 'Stopped by local ticket rule (local.ticket_rule)',
    severity: 'critical',
    advice: '本地检测到连续票据错误后已主动保护停止并退出 42；保留免扫码快登入口，建议先核对快登资格或手动重新扫码。'
  },
  NATIVE_KICKED_OFFLINE: {
    code: 'NATIVE_KICKED_OFFLINE',
    title: '收到 QQ 原生明确下线通知（native.lifecycle）',
    en: 'QQ native offline notice (native.lifecycle)',
    severity: 'critical',
    advice: '属于原生回调下线通知（非本地票据规则触发）；避免并发登录或高频重试，先留证再手动登录。'
  },
  QUICK_LOGIN_REJECTED_140022015: {
    code: 'QUICK_LOGIN_REJECTED_140022015',
    title: '手动快登已被原生拒绝（140022015）',
    en: 'Manual quick login rejected by native (140022015)',
    severity: 'warn',
    advice: '当前凭据已被拒绝，不再重复点击快登，请改用手动扫码重新登录。'
  },
  QUICK_LOGIN_NOT_ELIGIBLE: {
    code: 'QUICK_LOGIN_NOT_ELIGIBLE',
    title: '本机快登列表未确认可快登',
    en: 'Quick login entry not eligible',
    severity: 'warn',
    advice: '列表缺少可快登标志或未匹配机器人账号，请直接扫码登录。'
  },
  '-10004': {
    code: '-10004',
    title: 'QQ 服务器强制登出 / 异地或风控踢线（-10004）',
    en: 'Kicked offline by server (-10004)',
    severity: 'critical',
    advice: '请勿高频重试，检查是否在其他设备登录或触发代理 IP 异地风控，等待后重新扫码。'
  },
  '1006501': {
    code: '1006501',
    title: 'QQ 安全中心提示登录态失效（1006501）',
    en: 'Security center invalidated login session (1006501)',
    severity: 'critical',
    advice: '已自动停止后台重连防止加重风控；建议静置冷却后再单次扫码登录，期间不要频繁更换设备指纹。'
  },
  SEND_RATE_BLOCKED: {
    code: 'SEND_RATE_BLOCKED',
    title: '发消息触发防风控限流保护（1429）',
    en: 'Outbound send rate limited (1429)',
    severity: 'warn',
    advice: '属于保护性拦截；若群聊活跃度较高，可在 QQ 配置里适当调高发信频控上限。'
  },
  GROUP_MUTED_120: {
    code: 'GROUP_MUTED_120',
    title: '目标群聊禁言拦截（120）',
    en: 'Group mute rejected message (120)',
    severity: 'warn',
    advice: '机器人在该群已被禁言或全员禁言，已自动记入懒禁言缓存。'
  },
  ONEBOT_AUTH_FAILED: {
    code: 'ONEBOT_AUTH_FAILED',
    title: '内部通信鉴权失败（1401 / 1403）',
    en: 'OneBot internal token mismatch (1401/1403)',
    severity: 'error',
    advice: '请重启一次机器人对齐共享 Token，或核对自定义外接核心的 accessToken。'
  },
  CONSISTENCY_WARN: {
    code: 'CONSISTENCY_WARN',
    title: '客户端上报字段发现不一致',
    en: 'Client reported fields inconsistency detected',
    severity: 'warn',
    advice: '不会影响当前使用，可在监测中心展开查看具体哪项平台/架构/版本字段不一致。'
  },
  EGRESS_IP_CHANGED: {
    code: 'EGRESS_IP_CHANGED',
    title: '网络出口公网 IP 发生变化',
    en: 'Public egress IP changed since login',
    severity: 'warn',
    advice: '跨城或频繁切换出口易触发异地安全复核，建议保持固定家宽或固定节点。'
  },
  EGRESS_IP_FLAP: {
    code: 'EGRESS_IP_FLAP',
    title: '30 分钟内公网出口 IP 多次跳变',
    en: 'Frequent egress IP flapping within 30m',
    severity: 'error',
    advice: '请检查代理是否开启了自动轮换节点，建议锁定单一出口节点。'
  },
  RISK_YELLOW: {
    code: 'RISK_YELLOW',
    title: '防风控进入黄色降速观察期',
    en: 'Anti-risk entered yellow slow-down mode',
    severity: 'warn',
    advice: '正常使用即可，持续平稳运行后会自动恢复绿灯。'
  },
  RISK_RED: {
    code: 'RISK_RED',
    title: '检测到高危安全/下线信号',
    en: 'High-risk security or offline event detected',
    severity: 'critical',
    advice: '建议让账号休息一段时间，不要短时间内反复扫码或换设备指纹。'
  },
  '-10003': {
    code: '-10003',
    title: 'SSO 票据连续失效（-10003）',
    en: 'Continuous SSO ticket invalid (-10003)',
    severity: 'critical',
    advice: '虽底层通道可能仍显示绿灯，但业务收发已中断；需核对是否已转入本地保护并手动登录。'
  },
  WRITER_DEGRADED: {
    code: 'WRITER_DEGRADED',
    title: '监测落盘队列发生降级或写错',
    en: 'Health event writer degraded',
    severity: 'warn',
    advice: '检查宿主机磁盘余量与目录权限，避免监测证据缺失。'
  },
  BILI_REAUTH_REQUIRED: {
    code: 'BILI_REAUTH_REQUIRED',
    title: 'B 站账号需要重新授权',
    en: 'Bilibili account requires reauthorization',
    severity: 'error',
    advice: '跳转至对应 B 站绑定页重新扫码授权，切勿误删其他槽位登录态。'
  },
  BILI_CHALLENGE_EXPIRED: {
    code: 'BILI_CHALLENGE_EXPIRED',
    title: 'B 站本次扫码二维码已过期',
    en: 'Bilibili login QR expired',
    severity: 'warn',
    advice: '仅本次扫码超时，不代表已保存登录失效；可按需重新发起一次扫码。'
  },
  DOUYIN_SESSION_EXPIRED: {
    code: 'DOUYIN_SESSION_EXPIRED',
    title: '抖音登录态已失效或需重新核验',
    en: 'Douyin session expired',
    severity: 'error',
    advice: '前往抖音平台页重新导入或核验会话。'
  },
  MANUAL_LOGOUT: {
    code: 'MANUAL_LOGOUT',
    title: '账号已在手机或其他客户端手动下线',
    en: 'Manual logout detected',
    severity: 'warn',
    advice: '需要用户手动确认后重新登录，系统已主动停止后台无效重试。'
  },
  BOT_START_FAILED: {
    code: 'BOT_START_FAILED',
    title: '协议端进程早崩（启动后 10 秒内非 0 退出）',
    en: 'Protocol host early crash',
    severity: 'critical',
    advice: '检查 QQ wrapper.node 依赖（ldd）与原生扩展完整性，查看 bot.log 末行报错。'
  },
  LLM_401: {
    code: 'LLM_401',
    title: '上游模型 API Key 鉴权失败（HTTP 401）',
    en: 'Upstream LLM authentication failed',
    severity: 'error',
    advice: '检查当前主模型的 API Key 或 Base URL 是否有效。'
  },
  LLM_429: {
    code: 'LLM_429',
    title: '上游模型限流或余额不足（HTTP 429）',
    en: 'Upstream LLM rate limited or quota exhausted',
    severity: 'warn',
    advice: '可切换备用模型供应商或适当调低群聊回复频率。'
  },
  ECONNREFUSED: {
    code: 'ECONNREFUSED',
    title: '本地或上游端口连接被拒',
    en: 'Connection refused',
    severity: 'error',
    advice: '确认目标进程（Agent 核心 / QQ 协议端 / B站宿主）已启动且端口未被占用。'
  },
  TIMEOUT: {
    code: 'TIMEOUT',
    title: '网络或接口请求超时',
    en: 'Request timeout',
    severity: 'warn',
    advice: '检查宿主机网络连通性或代理/TUN 配置。'
  }
});

export const ANNOTATION_LABELS = Object.freeze([
  { id: 'manual_logout', label: '我手动下线 / 异地操作' },
  { id: 'network_drop', label: '网络波动 / 路由器或代理断开' },
  { id: 'platform_risk', label: '疑似平台风控 / 验证码拦截' },
  { id: 'other', label: '其他原因' }
]);

export const DELIVERY_ANNOTATION_LABELS = Object.freeze([
  { id: 'delivery_observed', label: '人证确认：群/私聊已看到消息' },
  { id: 'delivery_not_seen', label: '人证确认：对端未见到消息' }
]);

// 与 Android LoginShortcutPolicy.java 1:1 对应的平台登录状态机
const SHORTCUT_STATES = Object.freeze({
  OFF: { id: 'OFF', label: '未启', action: false },
  STOPPED: { id: 'STOPPED', label: '未启动', action: false },
  UNKNOWN: { id: 'UNKNOWN', label: '待核验', action: false },
  PENDING: { id: 'PENDING', label: '待登录', action: false },
  SAVED: { id: 'SAVED', label: '已保存', action: false },
  RECORD: { id: 'RECORD', label: '核验记录', action: false },
  ONLINE: { id: 'ONLINE', label: '在线', action: false },
  MANUAL: { id: 'MANUAL', label: '待人工登录', action: true },
  VERIFY: { id: 'VERIFY', label: '待验证', action: true },
  QUICK: { id: 'QUICK', label: '快登未完成', action: true },
  PROTECTED: { id: 'PROTECTED', label: '本地保护停止', action: true },
  NATIVE: { id: 'NATIVE', label: '收到下线通知', action: true },
  ENDED: { id: 'ENDED', label: '下线记录', action: true },
  MISSING: { id: 'MISSING', label: '进程待核', action: true },
  EXPIRED: { id: 'EXPIRED', label: '登录已失效', action: true },
  REAUTH: { id: 'REAUTH', label: '需重新授权', action: true },
  CHALLENGE: { id: 'CHALLENGE', label: '授权码过期', action: true },
  MISMATCH: { id: 'MISMATCH', label: '账号不符', action: true },
  DISCONNECTED: { id: 'DISCONNECTED', label: '连接断开', action: true },
  NETWORK: { id: 'NETWORK', label: '网络待核', action: true },
  CHECK: { id: 'CHECK', label: '状态待核', action: true },
  TRAFFIC: { id: 'TRAFFIC', label: '收发待核', action: true },
  TICKET: { id: 'TICKET', label: '票据异常', action: true },
  FAILED: { id: 'FAILED', label: '运行异常', action: true },
  AUTH_FAILED: { id: 'AUTH_FAILED', label: '授权未完成', action: true }
});

function connectionState(state) {
  switch (String(state || '').trim()) {
    case 'offline':
    case 'disconnected':
      return SHORTCUT_STATES.DISCONNECTED;
    case 'network_error':
    case 'network_unavailable':
      return SHORTCUT_STATES.NETWORK;
    case 'error':
    case 'failed':
      return SHORTCUT_STATES.FAILED;
    case 'session_unconfirmed':
    case 'degraded':
    case 'stale':
      return SHORTCUT_STATES.CHECK;
    default:
      return SHORTCUT_STATES.UNKNOWN;
  }
}

export function evaluateQqLoginShortcut(qq = {}, live = false) {
  if (!qq || typeof qq !== 'object') return SHORTCUT_STATES.UNKNOWN;
  const raw = qq.raw || qq;
  const phase = String(qq.phase || raw.phase || qq.state || '').trim();
  const uin = String(qq.uin || raw.uin || '').trim();
  const needsManual = Boolean(qq.needsManualLogin ?? raw.needsManualLogin);
  const offlineReason = String(qq.offlineReason || raw.offlineReason || '').trim();
  const termSource = String(raw.terminalEvidence?.source || '').trim();
  const termAt = Number(raw.terminalEvidence?.observedAt || 0);
  const localTicketStop = Boolean(
    qq.localTicketStop
    || (phase === 'token-expired' && termSource === 'local.ticket_rule' && termAt > 0)
    || (needsManual && (phase === 'token-expired' || phase === 'recovering')
      && (offlineReason === 'sso_ticket_revoked_-10003' || offlineReason === 'sso_ticket_revoked_-10004'))
  );
  const nativeOfflineNotice = Boolean(
    qq.nativeOfflineNotice
    || (phase === 'kicked-offline' && termSource === 'native.lifecycle' && termAt > 0)
  );
  const quickStage = String(qq.quickStage || raw.quickStage || '').trim();
  const quickCode = raw.quickLoginResultCode != null ? String(raw.quickLoginResultCode).trim() : '';
  const hasQuickOutcome = Boolean(
    (needsManual && (phase === 'token-expired' || phase === 'waiting-manual-login') && /^-?[0-9]{1,9}$/.test(quickCode))
    || (needsManual && phase === 'waiting-manual-login'
      && /^(not_submitted|cancelled|unavailable|channel_timeout|identity_rejected|exception|verification|rejected)$/.test(quickStage))
  );
  const hasConfirmedEnd = localTicketStop || (!hasQuickOutcome && (phase === 'token-expired' || phase === 'kicked-offline'));
  const fatalPhases = new Set([
    'bot-start-failed', 'uncaught', 'unhandled-rejection', 'connect-failed',
    'session-init-threw', 'getMsgService-threw', 'invalid-session-id',
    'machine-guid-unavailable', 'machine-guid-invalid', 'agent-failed', 'failed', 'error'
  ]);
  const onlinePhases = new Set(['onebot-ready', 'agent-started', 'agent-running']);
  const initPhases = new Set(['starting', 'connecting', 'authenticating', 'authenticated', 'initializing', 'recovering']);

  if (localTicketStop) return SHORTCUT_STATES.PROTECTED;
  if (nativeOfflineNotice) return SHORTCUT_STATES.NATIVE;
  if (hasQuickOutcome) return SHORTCUT_STATES.QUICK;
  if (hasConfirmedEnd) return phase === 'kicked-offline' ? SHORTCUT_STATES.ENDED : SHORTCUT_STATES.EXPIRED;
  if (fatalPhases.has(phase)) return SHORTCUT_STATES.FAILED;
  if (qq.snapshotStale) return live || uin ? SHORTCUT_STATES.CHECK : SHORTCUT_STATES.STOPPED;
  if (qq.ssoTicketInvalid) return SHORTCUT_STATES.TICKET;
  const msfLow = String(qq.msfStatus || raw.msfStatus || '').trim().toLowerCase();
  if (['2', 'disconnected', 'kdisconnected', 'login-disconnected'].includes(msfLow) || phase === 'disconnected' || phase === 'offline') {
    return SHORTCUT_STATES.DISCONNECTED;
  }
  if (!live) return (onlinePhases.has(phase) || initPhases.has(phase)) ? SHORTCUT_STATES.MISSING : SHORTCUT_STATES.STOPPED;
  if (phase === 'verify-required') return SHORTCUT_STATES.VERIFY;
  if (phase === 'qr-ready' || phase === 'scanned') return SHORTCUT_STATES.PENDING;
  if (needsManual || phase === 'waiting-manual-login') return SHORTCUT_STATES.MANUAL;
  if (qq.anomalyDegraded || Number(raw.unconfirmedSinceTraffic || 0) >= 2) return SHORTCUT_STATES.TRAFFIC;
  if (phase === 'degraded' || Number(raw.health?.sso?.ticketErrorCount || 0) > 0) return SHORTCUT_STATES.CHECK;
  if (onlinePhases.has(phase) && uin) return SHORTCUT_STATES.ONLINE;
  return (!phase || initPhases.has(phase)) ? SHORTCUT_STATES.UNKNOWN : SHORTCUT_STATES.PENDING;
}

export function evaluateBiliLoginShortcut(bili = {}) {
  const state = String(bili?.state || bili?.raw?.state || '').trim();
  const expected = String(bili?.expectedMid || bili?.raw?.expectedMid || bili?.mid || bili?.raw?.mid || '').trim();
  const actual = String(bili?.actualMid || bili?.raw?.actualMid || bili?.selfId || bili?.raw?.selfId || bili?.mid || bili?.raw?.mid || '').trim();
  if (!expected) return SHORTCUT_STATES.PENDING;
  if (state === 'verified' && actual && expected === actual) return SHORTCUT_STATES.ONLINE;
  switch (state) {
    case 'verified':
      return !actual ? SHORTCUT_STATES.CHECK : SHORTCUT_STATES.MISMATCH;
    case 'identity_mismatch':
      return SHORTCUT_STATES.MISMATCH;
    case 'reauth_required':
    case 'authorization_required':
      return SHORTCUT_STATES.REAUTH;
    case 'session_expired':
      return SHORTCUT_STATES.EXPIRED;
    case 'expired':
      return SHORTCUT_STATES.CHALLENGE;
    case 'authorization_failed':
      return SHORTCUT_STATES.AUTH_FAILED;
    case 'stopped':
    case 'cancelled':
      return SHORTCUT_STATES.STOPPED;
    default:
      return connectionState(state);
  }
}

export function evaluateDouyinLoginShortcut(douyin = {}) {
  const saved = Boolean(douyin?.saved || douyin?.hasSession || douyin?.accountId || douyin?.cookieCount > 0);
  const state = String(douyin?.state || '').trim();
  if (!saved) return SHORTCUT_STATES.PENDING;
  switch (state) {
    case 'expired':
    case 'session_expired':
      return SHORTCUT_STATES.EXPIRED;
    case 'reauth_required':
      return SHORTCUT_STATES.REAUTH;
    case 'verified':
      return SHORTCUT_STATES.RECORD;
    case 'saved_unconfirmed':
    case 'unverified':
      return SHORTCUT_STATES.CHECK;
    default: {
      const issue = connectionState(state);
      return issue.action ? issue : SHORTCUT_STATES.SAVED;
    }
  }
}

export function quickRecordLabel(quickRecord, quickFlag = '', quickStage = '', quickCode = '') {
  switch (String(quickRecord || '').trim()) {
    case 'eligible':
      return quickStage === 'rejected' && String(quickCode) === '140022015'
        ? '有记录，本次快登已被拒绝'
        : '已匹配，可尝试';
    case 'missing':
      return '列表为空';
    case 'not_eligible':
      switch (String(quickFlag || '').trim()) {
        case 'disabled': return '有记录，快登标志为否';
        case 'absent': return '有记录，未返回快登标志';
        case 'non_boolean': return '有记录，快登标志格式未知';
        case 'mixed': return '多条记录的快登标志不一致';
        default: return '有记录，未确认可快登';
      }
    case 'mismatch': return '未匹配机器人';
    case 'ambiguous': return '无法唯一确认账号';
    case 'read_error': return '读取异常';
    case 'read_timeout': return '读取超时';
    case 'unavailable': return '列表接口不可用';
    default: return '未核验';
  }
}

export function translateFault(codeOrMessage) {
  const s = String(codeOrMessage || '').trim();
  if (!s) return null;
  if (FAULT_DICTIONARY[s]) return FAULT_DICTIONARY[s];
  const low = s.toLowerCase();
  if (low.includes('local.ticket_rule') || low.includes('local_ticket_stop')) return FAULT_DICTIONARY.LOCAL_TICKET_STOP;
  if (low.includes('native.lifecycle') || low.includes('native_kicked')) return FAULT_DICTIONARY.NATIVE_KICKED_OFFLINE;
  if (low.includes('140022015')) return FAULT_DICTIONARY.QUICK_LOGIN_REJECTED_140022015;
  if (low.includes('not_eligible')) return FAULT_DICTIONARY.QUICK_LOGIN_NOT_ELIGIBLE;
  if (low.includes('1006501')) return FAULT_DICTIONARY['1006501'];
  if (low.includes('-10004')) return FAULT_DICTIONARY['-10004'];
  if (low.includes('-10003') || low.includes('sso')) return FAULT_DICTIONARY['-10003'];
  if (low.includes('writer_degraded')) return FAULT_DICTIONARY.WRITER_DEGRADED;
  if (low.includes('reauth_required') || low.includes('bili_session_expired')) return FAULT_DICTIONARY.BILI_REAUTH_REQUIRED;
  if (low.includes('douyin_session_expired')) return FAULT_DICTIONARY.DOUYIN_SESSION_EXPIRED;
  if (low.includes('1429') || low.includes('rate_limit')) return FAULT_DICTIONARY.SEND_RATE_BLOCKED;
  if (low.includes('result=120') || low.includes('muted')) return FAULT_DICTIONARY.GROUP_MUTED_120;
  if (low.includes('1401') || low.includes('1403')) return FAULT_DICTIONARY.ONEBOT_AUTH_FAILED;
  if (low.includes('consistency')) return FAULT_DICTIONARY.CONSISTENCY_WARN;
  if (low.includes('egress_ip_flap')) return FAULT_DICTIONARY.EGRESS_IP_FLAP;
  if (low.includes('egress_ip_changed')) return FAULT_DICTIONARY.EGRESS_IP_CHANGED;
  if (low.includes('manual_logout')) return FAULT_DICTIONARY.MANUAL_LOGOUT;
  if (low.includes('bot-start-failed') || low.includes('early crash')) return FAULT_DICTIONARY.BOT_START_FAILED;
  if (low.includes('401') || low.includes('unauthorized')) return FAULT_DICTIONARY.LLM_401;
  if (low.includes('429') || low.includes('rate limit')) return FAULT_DICTIONARY.LLM_429;
  if (low.includes('econnrefused')) return FAULT_DICTIONARY.ECONNREFUSED;
  if (low.includes('timeout') || low.includes('etimedout')) return FAULT_DICTIONARY.TIMEOUT;
  return { code: 'UNKNOWN', title: s.slice(0, 80), en: s.slice(0, 80), severity: 'info', advice: '可导出脱敏诊断包进一步排查。' };
}

export function desensitizeText(text) {
  return String(text || '')
    .replace(/(sk-[A-Za-z0-9_-]{8,})/g, 'sk-***REDACTED***')
    .replace(/(Bearer\s+[A-Za-z0-9._~+/=-]{8,})/gi, 'Bearer ***REDACTED***')
    .replace(/((?:SESSDATA|bili_jct|DedeUserID|ac_time_value|cookie|password|token|apiKey|api_key)["']?\s*[:=]\s*["']?)([^"'\s,;}{]+)/gi, '$1***REDACTED***');
}

function safeReadJsonlTail(filePath, maxBytes = 512 * 1024) {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.size === 0) return { rows: [], badLines: 0, limited: !st.isFile() };
    const readLen = Math.min(st.size, maxBytes);
    const startPos = Math.max(0, st.size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    const fd = fs.openSync(filePath, 'r');
    try { if (fs.readSync(fd, buf, 0, readLen, startPos) !== readLen) throw new Error('short read'); } finally { fs.closeSync(fd); }
    let text = buf.toString('utf8');
    if (startPos > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    const rows = [];
    let badLines = 0;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rows.push(parsed);
        else badLines += 1;
      } catch {
        badLines += 1;
      }
    }
    return { rows, badLines, limited: startPos > 0 };
  } catch {
    return { rows: [], badLines: 0, limited: true };
  }
}

function collectHealthFilesMap(healthDir, rangeDays, quality) {
  const files = new Map();
  if (!healthDir || !fs.existsSync(healthDir)) return files;
  const cutoff = Date.now() - Math.max(1, Number(rangeDays) || 7) * 86_400_000;
  const minDay = new Date(cutoff - 86_400_000).toISOString().slice(0, 10).replace(/-/g, '');
  let names = [];
  try { names = fs.readdirSync(healthDir).sort(); } catch { quality.partial = true; return files; }
  const maxDay = new Date(Date.now() + DAY_MS).toISOString().slice(0, 10).replace(/-/g, '');
  for (const name of names) {
    const m = /^(events|traffic|flow|forensics)-(\d{8})\.jsonl$/.exec(name);
    const isAnnot = name === 'annotations.jsonl';
    if (!m && !isAnnot) continue;
    if (m && (m[2] < minDay || m[2] > maxDay)) continue;
    const full = path.join(healthDir, name);
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || (m?.[1] !== 'forensics' && st.size > 32 * 1024 * 1024)) { quality.partial = true; continue; }
      files.set(`health/${name}`, m?.[1] === 'forensics' ? () => safeReadJsonlTail(full) : () => fs.readFileSync(full));
    } catch { quality.partial = true; }
  }
  return files;
}

function buildPassiveResourceAlerts(business = {}, botId = 'local') {
  const alerts = [];
  const MiB = 1024 * 1024;
  for (const group of business.protocol || []) {
    const m = group.metrics || {};
    const fdMax = m.fdCount?.max;
    const fdSoft = m.fdSoftLimit?.min;
    if (Number.isFinite(fdMax) && Number.isFinite(fdSoft) && fdSoft > 0 && fdMax / fdSoft >= 0.7) {
      alerts.push({
        botId,
        track: 'protocol',
        severity: fdMax / fdSoft >= 0.85 ? 'critical' : 'warn',
        code: 'FD_HIGH',
        title: `协议进程 FD 占比偏高 (${fdMax}/${fdSoft})`,
        detail: `首→末 ${m.fdCount?.first ?? '—'}→${m.fdCount?.last ?? '—'}，峰值 ${fdMax}，软限最低 ${fdSoft}`
      });
    }
    if (Number.isFinite(m.memfdCount?.first) && Number.isFinite(m.memfdCount?.last) && m.memfdCount.last - m.memfdCount.first >= 30) {
      alerts.push({
        botId,
        track: 'protocol',
        severity: 'warn',
        code: 'MEMFD_GROWTH',
        title: `memfd 持续增长 (${m.memfdCount.first}→${m.memfdCount.last})`,
        detail: `峰值 ${m.memfdCount.max}，需关注长期运行容量风险`
      });
    }
    if (Number.isFinite(m.loopP95Ms?.max) && m.loopP95Ms.max >= 250) {
      alerts.push({
        botId,
        track: 'protocol',
        severity: m.loopP95Ms.max >= 800 ? 'critical' : 'warn',
        code: 'LOOP_LAG_HIGH',
        title: `协议事件循环 P95 延迟高 (${m.loopP95Ms.max} ms)`,
        detail: `样本行数 ${m.loopP95Ms.n}`
      });
    }
    if (Number.isFinite(m.availableBytes?.min) && m.availableBytes.min < 512 * MiB) {
      alerts.push({
        botId,
        track: 'protocol',
        severity: m.availableBytes.min < 128 * MiB ? 'critical' : 'warn',
        code: 'DISK_LOW',
        title: `磁盘可用空间偏低 (${Math.round(m.availableBytes.min / MiB)} MiB)`,
        detail: '可能影响健康事件落盘与媒体缓存'
      });
    }
    if ((m.writeErrors?.max || 0) > 0 || (m.pendingBatches?.max || 0) >= 8) {
      alerts.push({
        botId,
        track: 'protocol',
        severity: 'warn',
        code: 'WRITER_BACKLOG',
        title: `健康落盘存在积压或写错 (错 ${m.writeErrors?.max || 0} / 待写批 ${m.pendingBatches?.max || 0})`,
        detail: '请检查磁盘与权限，避免监测证据缺口'
      });
    }
  }
  for (const group of business.core || []) {
    const m = group.metrics || {};
    if ((m.pending?.max || 0) >= 20 || (m.oldestAgeMs?.max || 0) >= 60_000) {
      alerts.push({
        botId,
        track: 'core',
        severity: 'warn',
        code: 'CORE_QUEUE_BACKLOG',
        title: `核心队列峰值偏高 (待处理 ${m.pending?.max ?? 0} / 最老 ${Math.round((m.oldestAgeMs?.max || 0) / 1000)}s)`,
        detail: `入口积压峰 ${m.ingressPending?.max ?? 0}，循环延迟峰 ${m.lagMs?.max ?? 0} ms`
      });
    }
    if ((m.writeErrors?.max || 0) > 0 || (m.dropped?.max || 0) > 0) {
      alerts.push({
        botId,
        track: 'core',
        severity: 'warn',
        code: 'CORE_FLOW_LOSS',
        title: `核心监控写入异常 (丢弃 ${m.dropped?.max || 0} / 写错 ${m.writeErrors?.max || 0})`,
        detail: '部分核心分钟桶可能不完整'
      });
    }
  }
  return alerts;
}

const DAY_MS = 86_400_000;
const metric = x => Number.isSafeInteger(x) && x >= 0 ? x : null;
const ident = x => typeof x === 'string' && /^[\w.:-]{1,128}$/.test(x) && x !== 'null' ? x : '';
const classified = r => r.pathType === 'native_lifecycle' || r.pathType === 'local_ticket_rule';

function replayCollector(bot, output, quality, since, now) {
  // Daily records can be longer than the 40-action latest snapshot. Keep one
  // bounded, allow-listed copy; never pass the raw file or event payload to RPC.
  const seen = new Map();
  function add(doc) {
    if (!doc || typeof doc !== 'object' || (doc.platform && String(doc.platform).toLowerCase() !== 'qq')) return;
    if (doc._segmentScope && doc._segmentScope !== 'matched') return;
    const at = metric(doc.capturedAt ?? doc.at ?? doc.tsWall);
    if (!at || at < since || at > now || ['live', 'periodic_5m'].includes(doc.reason)) return;
    const reason = ident(doc.reason) || '原因未记录';
    const bootId = ident(doc.bootId), loginSegmentId = ident(doc.loginSegmentId), incidentId = ident(doc.incidentId);
    const key = JSON.stringify([bootId, loginSegmentId, incidentId, at, reason]);
    const summary = {};
    for (const k of ['fdCount', 'memfdCount', 'msfFlaps5m', 'tailCount']) if (metric(doc[k]) != null) summary[k] = doc[k];
    for (const k of ['timelineTruncated', 'actionsTruncated', 'archiveFailed']) if (typeof doc[k] === 'boolean') summary[k] = doc[k];
    for (const [list, key] of [['topActions60m', 'action'], ['topRejects60m', 'key']]) {
      if (Array.isArray(doc[list])) summary[list] = doc[list].slice(0, 12)
        .filter(item => ident(item?.[key]) && metric(item?.count) != null)
        .map(item => ({ [key]: item[key], count: item.count }));
    }
    const tail = Array.isArray(doc.last5mTimeline) ? doc.last5mTimeline : doc.tail;
    if (Array.isArray(tail)) {
      if (tail.length > 120) summary.timelineTruncated = true;
      if (tail === doc.tail) {
        // Historical anonymized archives have compact tuples, not action times.
        summary.tail = tail.slice(-120).filter(Array.isArray).map(row => row.slice(0, 3)
          .map(value => Number.isSafeInteger(value) ? value : ident(value)));
      } else {
        summary.last5mTimeline = tail.slice(-120).filter(row => ident(row?.action) && metric(row.at) && row.at <= at && row.at >= at - 300_000)
          .map(row => ({ at: row.at, kind: ident(row.kind), action: row.action,
            retcode: Number.isSafeInteger(row.retcode) ? row.retcode : null,
            nativeResult: Number.isSafeInteger(row.nativeResult) ? row.nativeResult : null }));
      }
    }
    if (!Object.keys(summary).length && !ident(doc.reason)) return;
    const size = (summary.last5mTimeline?.length ?? summary.tail?.length ?? 0) * 100 + Object.keys(summary).length;
    if (seen.get(key)?.size >= size) return;
    seen.set(key, { size, row: { botId: bot.id, botName: bot.name || bot.id, at, reason, bootId, loginSegmentId, incidentId, summary } });
    if (seen.size > 12) {
      quality.partial = true;
      const oldest = [...seen].reduce((a, b) => a[1].row.at <= b[1].row.at ? a : b);
      seen.delete(oldest[0]);
    }
  }
  function finish(files, stateDir, healthDir) {
    for (const [name, read] of files) if (name.startsWith('health/forensics-')) {
      const { rows, limited, badLines } = read();
      quality.badLines += badLines;
      quality.partial ||= limited || !!badLines;
      rows.forEach(add);
    }
    for (const dir of [stateDir, healthDir]) {
      const file = path.join(dir, 'forensics-latest.json');
      try {
        const st = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!st) continue;
        if (!st.isFile() || st.size > 256 * 1024) { quality.partial = true; continue; }
        add(JSON.parse(fs.readFileSync(file, 'utf8')));
      } catch { quality.badLines++; quality.partial = true; }
    }
    for (const { row } of seen.values()) output.push(row);
  }
  return { add, finish };
}

function loginEvidence(bot, replay, quality) {
  const starts = [], terminals = new Map(), quick = [];
  const ref = (...parts) => JSON.stringify(parts);
  function onEvent(e, activeRun) {
    if (e.code === 'PRE_OFFLINE_FORENSICS') {
      replay.add({ ...e, ...e.snapshot });
      return;
    }
    if (e.domain !== 'qq_auth' && !(!e.domain && e.platform?.toLowerCase() === 'qq')) return;
    const identity = { bootId: ident(e.bootId), loginSegmentId: ident(e.loginSegmentId), incidentId: ident(e.incidentId) };
    const scope = ref(e.deviceId ?? '', e.botId ?? '', e.slotId ?? '');
    if (e.code === 'LOGIN_OK') { starts.push({ ...identity, scope }); return; }
    if (activeRun && ['TOKEN_EXPIRED', 'KICKED_OFFLINE'].includes(e.code)) {
      terminals.set(activeRun, { ...identity, scope, writtenAt: e.tsWall });
      return;
    }
    if (!['QUICK_LOGIN_OBSERVATION', 'QUICK_LOGIN_STAGE', 'QUICK_LOGIN_FAILED'].includes(e.code)
        || !metric(e.tsWall) || (e._segmentScope && e._segmentScope !== 'matched')) return;
    const s = e.snapshot || {};
    const nativeElapsedMs = metric(s.nativeElapsedMs) ?? metric(s.elapsedMs);
    const entry = { ...identity, botId: bot.id, botName: bot.name || bot.id, at: e.tsWall,
      code: e.code, source: ident(e.source), sourceCode: /^-?\d{1,9}$/.test(e.sourceCode) ? String(e.sourceCode) : null,
      evidence: ident(e.evidence), operationId: ident(e.operationId), point: ident(s.point),
      stage: ident(s.quickStage || s.stage), record: ident(s.quickRecord || s.record), flag: ident(s.quickFlag || s.flag),
      listCount: metric(s.count) ?? metric(s.listCount), elapsedMs: nativeElapsedMs, nativeElapsedMs,
      clickElapsedMs: metric(s.clickElapsedMs), previousSegmentId: ident(s.previousSegmentId),
      previousIncidentId: ident(s.previousIncidentId), previousEndedAt: metric(s.previousEndedAt) };
    if (quick.length >= 512) { quality.partial = true; quick.shift(); }
    quick.push({ scope, entry });
  }
  function attach(runs) {
    const bySegment = new Map(), endings = new Map(), lastOp = new Map();
    const register = (map, key, r) => map.set(key, map.has(key) ? null : r);
    for (const r of runs) {
      const start = starts[r.run - 1], terminal = terminals.get(r.run);
      if (!start?.bootId || !start.loginSegmentId || r.stop === 'invalid_start') continue;
      r.bootId = start.bootId;
      r.loginSegmentId = start.loginSegmentId;
      r.points = Array(6).fill('');
      register(bySegment, ref(start.scope, r.bootId, r.loginSegmentId), r);
      if (!classified(r) || !terminal || terminal.scope !== start.scope) continue;
      r.terminalWrittenAt = terminal.writtenAt;
      r.incidentId = terminal.incidentId;
      if (r.incidentId) register(endings, ref(start.scope, r.loginSegmentId, r.incidentId, r.stopAt), r);
    }
    for (const { scope, entry: q } of quick) {
      const measured = q.evidence === 'observed';
      const point = /^T[0-5]$/.test(q.point) ? Number(q.point[1]) : -1;
      const flag = measured && q.source === 'native.login_list' ? q.flag || 'unknown' : 'unread';
      if (point >= 0 && point <= 3 && q.code === 'QUICK_LOGIN_OBSERVATION') {
        const r = bySegment.get(ref(scope, q.bootId, q.loginSegmentId));
        if (r && q.at >= r.startAt && (!r.stopAt || q.at <= r.stopAt || (r.incidentId && q.incidentId === r.incidentId))) {
          q.linkedRun = r.run;
          r.points[point] = flag;
        }
        continue;
      }
      // A fresh boot normally has no segment. Don't rewrite its raw segment ID
      // or associate it by proximity: require all references and a unique end.
      const r = endings.get(ref(scope, q.previousSegmentId, q.previousIncidentId, q.previousEndedAt));
      if (!r || !q.operationId || !q.bootId || q.at < r.stopAt || q.at - r.stopAt > DAY_MS
          || (q.loginSegmentId && q.loginSegmentId !== r.loginSegmentId)) continue;
      const op = ref(q.bootId, q.operationId);
      if (lastOp.get(r) !== op) {
        if (!measured || !['native.login_list', 'local.lifecycle', 'native.quick_login'].includes(q.source)) continue;
        lastOp.set(r, op);
        r.points[4] = r.points[5] = '';
        r.quickAt = r.nativeMs = null;
        r.quickCode = r.quickStage = '';
      }
      q.linkedRun = r.run;
      if (q.code === 'QUICK_LOGIN_OBSERVATION') {
        if (point === 4 || point === 5) r.points[point] = flag;
      } else if (measured && ['native.quick_login', 'local.lifecycle'].includes(q.source)) {
        r.quickAt = q.at;
        r.nativeMs = q.nativeElapsedMs;
        r.quickStage = q.stage;
        r.quickCode = q.source === 'native.quick_login' ? q.sourceCode : '';
      }
    }
    return quick.map(q => q.entry);
  }
  return { onEvent, attach };
}

// Android fromCompactJson reads the v2 field names, and interprets absent
// numeric diagnostics as unavailable. Do not manufacture zeros or map gaps,
// restarts, quick refusals and daemon alerts to confirmed session endings.
export function serializeArchiveV2(report) {
  const generatedAt = report.generatedAt || Date.now();
  const dayStart = new Date(generatedAt).setHours(0, 0, 0, 0);
  const runs = (report.loginRuns || []).filter(r => !r.listenerOnly && r.startAt && r.stop !== 'invalid_start');
  const segments = runs.slice(0, 40).map(r => {
    const closed = classified(r);
    const endAt = closed ? r.stopAt : 0;
    const lastObservedAt = endAt || r.through || r.startAt;
    return {
      status: closed ? 'closed' : r.pathType === 'unclosed' ? 'pending' : 'unknown', active: false,
      loginSegmentId: ident(r.loginSegmentId), bootId: ident(r.bootId), startCode: 'LOGIN_OK',
      startAt: r.startAt, lastObservedAt, endAt, endSource: closed ? r.endSource : '',
      endReason: closed ? translateFault(r.endSource).title : '缺少可核对的下线终点',
      mainDurationMs: Math.max(0, lastObservedAt - r.startAt), protocolReadyAt: r.readyAt,
      sampleCount: r.samples, sampleGaps: r.tailGap || r.stop === 'sample_gap' ? 1 : 0,
      firstTicketErrorAt: r.firstTicketErrorAt, lastInboundAt: r.lastInboundAt, lastOutboundOkAt: r.lastOutboundOkAt,
      ticketPendingSamples: r.ticketPendingSamples, terminalWindowErrors: r.terminalWindowErrors,
      quickAt: r.quickAt, quickStage: r.quickStage, quickCode: r.quickCode,
      nativeMs: metric(r.nativeMs), points: r.points
    };
  });
  const incidents = runs.filter(classified).map(r => {
    const fault = translateFault(r.endSource);
    const raw = { src: 'container', source: r.endSource, evidence: 'observed', code: r.stop,
      incidentId: ident(r.incidentId), loginSegmentId: ident(r.loginSegmentId), bootId: ident(r.bootId),
      tsWall: r.terminalWrittenAt || r.stopAt, observedAt: r.stopAt };
    return { ...raw, incidentKey: `run:${r.botId}:${r.run}:${r.startAt}`, titleZh: fault.title, adviceZh: fault.advice,
      domain: 'qq_auth', attribution: 'unknown', severity: 'fatal', isOffline: true, isError: true,
      firstAt: raw.tsWall, lastAt: raw.tsWall, count: 1, rawEvents: [raw] };
  });
  const durations = segments.filter(s => s.status === 'closed' && s.mainDurationMs > 0)
    .map(s => s.mainDurationMs).sort((a, b) => a - b);
  const middle = Math.floor(durations.length / 2);
  const today = incidents.filter(i => i.lastAt >= dayStart).length;
  const week = incidents.filter(i => i.lastAt >= generatedAt - 7 * DAY_MS).length;
  const total = incidents.length;
  // Always partial: this projection includes verified terminal events, not
  // Android's complete raw diagnostics, annotations or per-code statistics.
  const summary = { partial: true, unreadableRecords: report.dataQuality?.badLines || 0,
    totalEvents: total, totalIncidents: total, totalOffline: total, totalErrors: total,
    todayOffline: today, todayErrors: today, todayFatal: today, weekOffline: week, weekErrors: week,
    byDomain: { qq_auth: total }, byAttribution: { unknown: total }, maxOnlineMs: durations.at(-1) || 0,
    medianOnlineMs: durations.length ? Math.floor((durations[middle] + durations[(durations.length - 1) >> 1]) / 2) : 0 };
  return JSON.stringify({ archiveVersion: 2, generatedAt, rangeDays: report.rangeDays, summary,
    segments, incidents, codeStats: [], unmatchedAnnotations: [] });
}

export class HealthArchiveEngine {
  constructor(archiveFile) {
    this.file = path.resolve(archiveFile);
    this._state = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.file)) {
        const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (data && typeof data === 'object') {
          return {
            events: Array.isArray(data.events) ? data.events : [],
            segments: Array.isArray(data.segments) ? data.segments : []
          };
        }
      }
    } catch {}
    return { events: [], segments: [] };
  }

  _save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this._state, null, 2));
    fs.renameSync(tmp, this.file);
  }

  recordEvent({ botId = 'local', platform = 'qq', code = '', message = '', meta = {} } = {}) {
    const info = translateFault(code || message);
    const ev = {
      id: `ev-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      at: Date.now(),
      botId,
      platform,
      code: info?.code || code || 'INFO',
      title: info?.title || message || code,
      en: info?.en || '',
      severity: info?.severity || 'info',
      advice: info?.advice || '',
      detail: desensitizeText(message).slice(0, 400),
      annotation: null,
      meta
    };
    this._state.events.push(ev);
    if (this._state.events.length > 500) {
      this._state.events = this._state.events.slice(-500);
    }
    this._save();
    return ev;
  }

  recordHeartbeat({ botId = 'local', protocolOnline = false, aiResponsive = false } = {}) {
    const now = Date.now();
    const last = this._state.segments[this._state.segments.length - 1];
    if (last && last.botId === botId && last.protocolOnline === protocolOnline && last.aiResponsive === aiResponsive && (now - last.endAt) < 120_000) {
      last.endAt = now;
    } else {
      this._state.segments.push({ botId, protocolOnline, aiResponsive, startAt: now, endAt: now });
      if (this._state.segments.length > 1000) {
        this._state.segments = this._state.segments.slice(-1000);
      }
    }
    this._save();
  }

  annotateEvent(eventId, labelId, note = '', { healthDir = '', loginSegmentId = '', platform = 'qq', code = '' } = {}) {
    const valid = ANNOTATION_LABELS.some((l) => l.id === labelId) || DELIVERY_ANNOTATION_LABELS.some((l) => l.id === labelId);
    if (!valid) throw new Error(`Invalid annotation label: ${labelId}`);
    const cleanNote = desensitizeText(note).slice(0, 200);
    const now = Date.now();
    // 若同时提供了 healthDir，按 Android HealthArchiveEngine 口径同步追加到 health/annotations.jsonl
    if (healthDir) {
      try {
        fs.mkdirSync(healthDir, { recursive: true });
        const row = {
          at: now,
          incidentKey: String(eventId || '').slice(0, 120),
          code: String(code || '').slice(0, 64),
          label: labelId,
          note: cleanNote,
          source: 'desktop',
          platform,
          ...(loginSegmentId ? { loginSegmentId } : {})
        };
        fs.appendFileSync(path.join(healthDir, 'annotations.jsonl'), `${JSON.stringify(row)}\n`, 'utf8');
      } catch {}
    }
    const ev = this._state.events.find((e) => e.id === eventId);
    if (ev) {
      ev.annotation = { labelId, note: cleanNote, at: now };
      this._save();
      return ev;
    }
    if (healthDir) {
      return { id: eventId, annotation: { labelId, note: cleanNote, at: now } };
    }
    throw new Error(`Event not found: ${eventId}`);
  }

  summary({ botId, limit = 80 } = {}) {
    const events = (botId ? this._state.events.filter((e) => e.botId === botId) : this._state.events).slice(-limit).reverse();
    const segs = botId ? this._state.segments.filter((s) => s.botId === botId) : this._state.segments;
    let totalMs = 0;
    let protocolOnlineMs = 0;
    let aiResponsiveMs = 0;
    for (const s of segs) {
      const dur = Math.max(0, (s.endAt || s.startAt) - s.startAt);
      totalMs += dur;
      if (s.protocolOnline) protocolOnlineMs += dur;
      if (s.aiResponsive) aiResponsiveMs += dur;
    }
    return {
      totalEvents: events.length,
      events,
      dualTrackStats: {
        totalMs,
        protocolOnlineMs,
        aiResponsiveMs,
        protocolUptimePct: totalMs > 0 ? Number(((protocolOnlineMs / totalMs) * 100).toFixed(2)) : null,
        aiUptimePct: totalMs > 0 ? Number(((aiResponsiveMs / totalMs) * 100).toFixed(2)) : null
      },
      annotationLabels: ANNOTATION_LABELS,
      deliveryAnnotationLabels: DELIVERY_ANNOTATION_LABELS
    };
  }

  /**
   * 统一读取真实容器健康轨（events-*.jsonl / traffic-*.jsonl / flow-*.jsonl / forensics-latest.json）
   * 与本机守护事件档案，输出与 Android 1.3.32 监测中心完全对齐的分型视图。
   */
  loadUnifiedReport({ botStatuses = [], rangeDays = 7, botId = '', hours = 24 } = {}) {
    const base = this.summary({ botId: botId || undefined, limit: 120 });
    const targetBots = botId
      ? botStatuses.filter((b) => b.id === botId)
      : botStatuses;

    const loginRuns = [];
    const incidentBreakdown = {
      localTicketRule: 0,
      nativeLifecycle: 0,
      localLifecycle: 0,
      unclosed: 0,
      other: 0
    };
    const quickLoginHistory = [];
    const passiveResourceAlerts = [];
    const preOfflineForensics = [];
    const platformShortcuts = [];
    const botTrackSummaries = [];
    const qualityTotals = { eventLoss: 0, businessLoss: 0, badLines: 0, unmatchedSamples: 0, partial: false };
    rangeDays = Math.min(30, Math.max(1, Number(rangeDays) || 7));
    const generatedAt = Date.now();

    for (const bot of targetBots) {
      const qqRt = bot?.runtime?.qq || {};
      const split = qqRt.runMode === 'split-gui';
      const root = bot?.paths?.stateDir || '';
      const stateDir = split && root ? path.join(root,'listener') : root;
      const healthDir = stateDir ? path.join(stateDir, 'health') : '';
      const biliRt = bot?.runtime?.bili || {};
      const douyinRt = bot?.runtime?.douyin || {};

      // 1. 平台登录直达策略（与 Android LoginShortcutPolicy.java 同口径）
      const plats = Array.isArray(bot.platforms) ? bot.platforms : ['qq'];
      if (plats.includes('qq')) {
        const st = evaluateQqLoginShortcut(qqRt, Boolean(qqRt.running));
        platformShortcuts.push({
          botId: bot.id,
          botName: bot.name || bot.id,
          platform: 'qq',
          bindingId: 'initial-qq',
          state: st.id,
          label: st.label,
          action: st.action,
          canQuickLogin: Boolean(qqRt.canQuickLogin),
          quickRecord: qqRt.quickRecord || 'unknown',
          quickRecordLabel: quickRecordLabel(qqRt.quickRecord, qqRt.quickFlag, qqRt.quickStage, qqRt.quickLoginResultCode),
          quickStage: qqRt.quickStage || 'idle',
          quickLoginResultCode: qqRt.quickLoginResultCode ?? null,
          detail: qqRt.offlineMessage || qqRt.offlineReason || qqRt.phase || ''
        });
      }
      if (plats.includes('bili') || plats.includes('bilibili')) {
        const st = evaluateBiliLoginShortcut(biliRt);
        platformShortcuts.push({
          botId: bot.id,
          botName: bot.name || bot.id,
          platform: 'bili',
          bindingId: biliRt.bindingId || 'initial-bilibili',
          state: st.id,
          label: st.label,
          action: st.action,
          detail: biliRt.raw?.lastError || biliRt.raw?.stage || biliRt.state || ''
        });
      }
      if (plats.includes('douyin')) {
        const st = evaluateDouyinLoginShortcut(douyinRt);
        platformShortcuts.push({
          botId: bot.id,
          botName: bot.name || bot.id,
          platform: 'douyin',
          bindingId: 'initial-douyin',
          state: st.id,
          label: st.label,
          action: st.action,
          detail: douyinRt.detail || douyinRt.state || ''
        });
      }

      if (!healthDir) continue;

      // 2. 复用 scripts/verify-login-run.mjs 的实盘分钟轨与登录段复算
      const filesMap = collectHealthFilesMap(healthDir, rangeDays, qualityTotals);
      const replay = replayCollector(bot, preOfflineForensics, qualityTotals, generatedAt - rangeDays * DAY_MS, generatedAt);
      const evidence = loginEvidence(bot, replay, qualityTotals);
      if ([...filesMap.keys()].some((k) => k.startsWith('health/events-'))) {
        try {
          const verified = verifyTracks(filesMap, { hours: hours === 168 ? 168 : 24, onEvent: evidence.onEvent });
          qualityTotals.eventLoss += verified.quality?.eventLoss || 0;
          qualityTotals.businessLoss += verified.quality?.businessLoss || 0;
          qualityTotals.unmatchedSamples += verified.quality?.unmatchedSamples || 0;
          const badCount = Object.values(verified.quality?.invalidRows || {}).reduce((a, b) => a + (Number(b) || 0), 0);
          qualityTotals.badLines += badCount;

          const botRuns = [];
          for (const r of verified.runs || []) {
            const pathType = r.stop === 'unclosed' ? 'unclosed'
              : !r.stopAt || r.conflict ? 'other'
                : r.stop === 'TOKEN_EXPIRED' && r.endSource === 'local.ticket_rule' ? 'local_ticket_rule'
                  : r.stop === 'KICKED_OFFLINE' && r.endSource === 'native.lifecycle' ? 'native_lifecycle'
                    : r.endSource === 'local.lifecycle' ? 'local_lifecycle' : 'other';
            if (pathType === 'local_ticket_rule') incidentBreakdown.localTicketRule += 1;
            else if (pathType === 'native_lifecycle') incidentBreakdown.nativeLifecycle += 1;
            else if (pathType === 'local_lifecycle') incidentBreakdown.localLifecycle += 1;
            else if (pathType === 'unclosed') incidentBreakdown.unclosed += 1;
            else incidentBreakdown.other += 1;

            botRuns.push({
              botId: bot.id,
              botName: (bot.name || bot.id) + (split ? ' · 仅听筒号' : ''),
              listenerOnly: split,
              pathType,
              ...r
            });
          }

          quickLoginHistory.push(...evidence.attach(botRuns));
          loginRuns.push(...botRuns);
          const alerts = buildPassiveResourceAlerts(verified.business, bot.id);
          passiveResourceAlerts.push(...alerts);
          const windows = (verified.business?.windows || []).filter(w => w.complete);
          const median = key => {
            const values = windows.map(w => w[key]).sort((a,b) => a-b);
            const mid = Math.floor(values.length / 2);
            return !values.length ? null : (values.length % 2 ? values[mid] : (values[mid-1]+values[mid])/2);
          };
          botTrackSummaries.push({
            botId: bot.id,
            botName: bot.name || bot.id,
            listenerOnly: split,
            covered: !split && verified.covered,
            hours:verified.hours,
            medianGroups:median('groups'),
            medianEffective:median('effective'),
            selectedRun: verified.selected,
            completeWindows: verified.business?.completeWindows || 0,
            totalWindows: verified.business?.windows?.length || 0,
            totals: verified.business?.totals || {},
            protocolResources: verified.business?.protocol || [],
            coreResources: verified.business?.core || [],
            annotations: verified.business?.annotations || { delivery_observed: 0, delivery_not_seen: 0, unlinked: 0 }
          });
        } catch { qualityTotals.eventLoss++; qualityTotals.partial = true; }
      } else if (plats.includes('qq')) {
        qualityTotals.partial = true;
      }
      replay.finish(filesMap, stateDir, healthDir);
    }

    loginRuns.sort((a, b) => (b.startAt || 0) - (a.startAt || 0));
    quickLoginHistory.sort((a, b) => (b.at || 0) - (a.at || 0));
    preOfflineForensics.sort((a, b) => (b.at || 0) - (a.at || 0));
    let replayBytes = 0;
    const boundedReplay = [];
    for (const item of preOfflineForensics) {
      replayBytes += Buffer.byteLength(JSON.stringify(item));
      if (boundedReplay.length >= 12 || replayBytes > 160 * 1024) { qualityTotals.partial = true; break; }
      boundedReplay.push(item);
    }
    qualityTotals.partial ||= loginRuns.length > 60 || quickLoginHistory.length > 80 || passiveResourceAlerts.length > 40;

    return {
      ...base,
      schemaVersion: 3,
      generatedAt,
      rangeDays,
      incidentBreakdown,
      loginRuns: loginRuns.slice(0, 60),
      quickLoginHistory: quickLoginHistory.slice(0, 80),
      passiveResourceAlerts: passiveResourceAlerts.slice(0, 40),
      preOfflineForensics: boundedReplay,
      platformShortcuts,
      botTrackSummaries,
      dataQuality: qualityTotals
    };
  }

  exportDesensitizedBundle({ doctor, bots, logs = {}, agentSnapshots = {}, unifiedReport = null } = {}) {
    const SECRET_KEY_RE = /(?:token|secret|apikey|api_key|password|passwd|cookie|sessdata|bili_jct|authorization|providerkeys|privatekey|refresh_token|ac_time_value|dedeuserid)/i;
    const sanitizeNode = (val, depth = 0) => {
      if (depth > 10 || val === null || val === undefined) return val;
      if (typeof val === 'string') return desensitizeText(val);
      if (Array.isArray(val)) return val.map((item) => sanitizeNode(item, depth + 1));
      if (typeof val === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(val)) {
          if (SECRET_KEY_RE.test(k)) {
            if (v && typeof v === 'object' && !Array.isArray(v)) {
              out[k] = Object.fromEntries(Object.keys(v).map((sub) => [sub, v[sub] ? '[REDACTED]' : '']));
            } else {
              out[k] = v ? '[REDACTED]' : '';
            }
          } else {
            out[k] = sanitizeNode(v, depth + 1);
          }
        }
        return out;
      }
      return val;
    };
    const bundle = {
      exportedAt: new Date().toISOString(),
      schema: 'whale-health-diag-v3',
      doctor: sanitizeNode(doctor),
      bots: sanitizeNode(bots),
      agentSnapshots: sanitizeNode(agentSnapshots),
      archive: sanitizeNode(unifiedReport || this.summary({ limit: 200 })),
      logs: Object.fromEntries(
        Object.entries(logs).map(([k, arr]) => [k, (Array.isArray(arr) ? arr : []).map(desensitizeText)])
      )
    };
    return JSON.stringify(bundle, null, 2);
  }
}
