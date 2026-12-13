/**
 * [layer: shell-linux] 双轨全栈健康档案引擎（与 Android HealthArchiveEngine 同口径同语义）。
 *
 * 功能对齐需求报告 L7：
 * - 双语故障翻译字典（-10004 / -10003 票据风暴 / 401 / 429 / ECONNREFUSED / TIMEOUT / MANUAL_LOGOUT 等）；
 * - 双口径在线分段统计（协议端在线时长 vs AI 完整响应在线时长）；
 * - 4 类人工归因标注（manual_logout / network_drop / platform_risk / other）；
 * - 一键导出脱敏全栈诊断包（绝不输出密钥/Cookie/Token）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const FAULT_DICTIONARY = Object.freeze({
  '-10004': {
    code: '-10004',
    title: 'QQ 服务器强制登出 / 异地或风控踢线',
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
    title: 'SSO 票据连续失效（假在线盲区）',
    en: 'Continuous SSO ticket invalid (-10003)',
    severity: 'critical',
    advice: '虽底层通道可能仍显示绿灯，但业务收发已中断；需要手动重新扫码刷新登录态。'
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

export function translateFault(codeOrMessage) {
  const s = String(codeOrMessage || '').trim();
  if (!s) return null;
  if (FAULT_DICTIONARY[s]) return FAULT_DICTIONARY[s];
  const low = s.toLowerCase();
  if (low.includes('1006501')) return FAULT_DICTIONARY['1006501'];
  if (low.includes('-10004')) return FAULT_DICTIONARY['-10004'];
  if (low.includes('-10003') || low.includes('sso')) return FAULT_DICTIONARY['-10003'];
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

  annotateEvent(eventId, labelId, note = '') {
    const valid = ANNOTATION_LABELS.some((l) => l.id === labelId);
    if (!valid) throw new Error(`Invalid annotation label: ${labelId}`);
    const ev = this._state.events.find((e) => e.id === eventId);
    if (!ev) throw new Error(`Event not found: ${eventId}`);
    ev.annotation = { labelId, note: desensitizeText(note).slice(0, 200), at: Date.now() };
    this._save();
    return ev;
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
        protocolUptimePct: totalMs > 0 ? Number(((protocolOnlineMs / totalMs) * 100).toFixed(2)) : 100,
        aiUptimePct: totalMs > 0 ? Number(((aiResponsiveMs / totalMs) * 100).toFixed(2)) : 100
      },
      annotationLabels: ANNOTATION_LABELS
    };
  }

  exportDesensitizedBundle({ doctor, bots, logs = {}, agentSnapshots = {} } = {}) {
    const SECRET_KEY_RE = /(?:token|secret|apikey|api_key|password|passwd|cookie|sessdata|bili_jct|authorization|providerkeys|privatekey|refresh_token)/i;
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
      schema: 'whale-health-diag-v2',
      doctor: sanitizeNode(doctor),
      bots: sanitizeNode(bots),
      agentSnapshots: sanitizeNode(agentSnapshots),
      archive: sanitizeNode(this.summary({ limit: 200 })),
      logs: Object.fromEntries(
        Object.entries(logs).map(([k, arr]) => [k, (Array.isArray(arr) ? arr : []).map(desensitizeText)])
      )
    };
    return JSON.stringify(bundle, null, 2);
  }
}
