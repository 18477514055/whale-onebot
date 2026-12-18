/**
 * [layer: protocol] 第一模式统一监测中心事件日志、跨会话账号风险档案与出口 IP 观测器。
 *
 * 原则（2026-12-13 Q2/Q3/Q5/Q8 拍板）：
 * - 绝不因监测或档案强制锁死功能干扰用户使用；
 * - 所有协议报错、下线、被踢、限流、字段自洽偏差、出口 IP 变化与回调观测均翻译为通俗易懂的中文人话，
 *   持久化到 <stateDir> 供 Web 与 Android「监测中心」统一呈现。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MONITOR_EVENT_CATALOG = Object.freeze({
  KICKED_OFFLINE: {
    category: 'offline',
    severity: 'critical',
    title: '账号被服务器踢下线',
    explain: '腾讯服务器主动断开了当前登录态（常见原因：账号风控复核、异地登录冲突或在手机 QQ 手动点了下线）。',
    advice: '请勿短时间内反复扫码硬顶；先观察 24 小时并确认没有在其他设备同号互踢，再手动重新上线。'
  },
  '1006501': {
    category: 'offline',
    severity: 'critical',
    title: 'QQ 安全中心提示登录态失效（1006501）',
    explain: '账号当前登录凭证已被安全中心撤回，通常与近期高频重登、出口 IP 漂移或账号处在安全观察期有关。',
    advice: '已自动停止后台重连防止加重风控；建议静置冷却后再单次扫码登录，期间不要频繁更换设备指纹。'
  },
  '-10004': {
    category: 'offline',
    severity: 'critical',
    title: 'QQ 服务器强制登出（-10004）',
    explain: '底层长连接收到强制登出指令，登录会话已经终止。',
    advice: '检查是否在手机端手动退出或代理出口突变，确认网络稳定后再手动重新扫码。'
  },
  '-10003': {
    category: 'offline',
    severity: 'critical',
    title: 'SSO 票据连续失效（-10003）',
    explain: '虽然底层连接可能仍看似连着，但实际收发身份票据已失效（俗称「假在线」）。',
    advice: '请手动点击一次重新扫码刷新登录态；系统已停止无意义的循环快登。'
  },
  MANUAL_LOGOUT: {
    category: 'offline',
    severity: 'warn',
    title: '检测到手动下线 / 主动退出',
    explain: '你在手机 QQ 或控制台主动结束了本次登录会话。',
    advice: '属正常人工操作；需要恢复时手动重新上线即可。'
  },
  MSF_DISCONNECTED: {
    category: 'offline',
    severity: 'warn',
    title: 'QQ 底层长连接暂时断开',
    explain: '与腾讯服务器的长连接（MSF）发生波动或断网，期间消息收发会暂停。',
    advice: '先等待底层自动重连；若反复断开请检查宿主机网络、路由器或代理稳定性。'
  },
  MSF_RECOVERED: {
    category: 'offline',
    severity: 'info',
    title: 'QQ 底层长连接已恢复在线',
    explain: '网络波动结束后长连接已重新连上，消息收发恢复正常。',
    advice: ''
  },
  QUICK_LOGIN_FAILED: {
    category: 'offline',
    severity: 'warn',
    title: '免扫码快登未通过',
    explain: '本地保存的快速登录票据已过期或不被当前网络环境接受。',
    advice: '已停止自动重试，请手动点击「获取二维码」扫码登录一次。'
  },
  QR_EXPIRED: {
    category: 'offline',
    severity: 'info',
    title: '登录二维码已过期',
    explain: '二维码在有效期内未被扫描，为防风控已停止后台自动续刷。',
    advice: '准备扫码时再手动点击「获取 / 刷新二维码」。'
  },
  SEND_RATE_BLOCKED: {
    category: 'error',
    severity: 'warn',
    title: '发消息触发防风控限流保护（1429）',
    explain: '短时间内发言、贴表情或高危管理操作超出了安全节流阈值，本次发送已被协议端温柔拦截保护账号。',
    advice: '属于保护性拦截；若群里特别活跃可适当放宽配置里的发信频控上限。'
  },
  GROUP_MUTED_120: {
    category: 'error',
    severity: 'warn',
    title: '目标群聊禁言拦截（120）',
    explain: '机器人在该群正处于单人禁言或全员禁言状态，腾讯拒绝本次群发言。',
    advice: '已自动记入懒禁言缓存，解禁前不再重复刷接口。'
  },
  ONEBOT_AUTH_FAILED: {
    category: 'error',
    severity: 'error',
    title: '内部通信鉴权失败（1401 / 1403）',
    explain: '机器人核心与协议端之间的 Token 不一致，导致消息或指令被拒收。',
    advice: '重启一次机器人让控制台自动对齐共享 Token；如为自定义外接核心，请核对 onebotToken。'
  },
  BOT_START_FAILED: {
    category: 'error',
    severity: 'critical',
    title: '协议端进程启动失败或早退',
    explain: 'QQ 协议端进程在启动后短时间内异常退出，常见于原生库依赖缺失或文件不完整。',
    advice: '可在设备页点「体检 (doctor)」查看依赖，或导出脱敏诊断包排查具体报错。'
  },
  LLM_401: {
    category: 'error',
    severity: 'error',
    title: '大模型 API Key 鉴权失败（401）',
    explain: '当前配置的 AI 模型供应商拒绝了你的 API Key 或接口地址。',
    advice: '前往「模型库」检查 API Key 是否过期、填错或余额不足。'
  },
  LLM_429: {
    category: 'error',
    severity: 'warn',
    title: '大模型请求限流或额度耗尽（429）',
    explain: '上游模型渠道返回频率超限或额度不足，导致本轮未能正常出字。',
    advice: '可切换备用模型，或在配置里稍微调低插话频率。'
  },
  PRE_OFFLINE_FORENSICS: {
    category: 'diagnostic',
    severity: 'warn',
    title: '掉线前 5 分钟行为与错误回放',
    explain: '系统在检测到踢下线或票据失效的瞬间，自动保存了此前 5 分钟内的接口调用频次、原生报错码、MSF 闪断次数与进程资源快照，用于持续打磨机器人拟人度。',
    advice: '在监测中心查看高频报错接口或异常动作序列，逐项修正不像正常 QQ 的代码反应。'
  },
  CONSISTENCY_WARN: {
    category: 'diagnostic',
    severity: 'warn',
    title: '客户端上报字段发现不一致',
    explain: '启动自检检测到上报给协议端的系统版本、架构或 UA 存在前后矛盾，可能增加环境识别风险。',
    advice: '不会影响当前正常运行；展开下方明细即可看到具体哪项字段不一致。'
  },
  CONSISTENCY_OK: {
    category: 'diagnostic',
    severity: 'info',
    title: '客户端上报字段自洽体检通过',
    explain: '启动前检查的平台、内核架构、QQ 版本、AppID、UA 与主机名全部保持一致。',
    advice: ''
  },
  RISK_YELLOW: {
    category: 'risk',
    severity: 'warn',
    title: '防风控进入黄色降速观察期',
    explain: '由于处于新设备/新号冷启动期或近期发生过异常事件，协议端已自动放慢发言节奏保护账号。',
    advice: '正常使用即可，持续平稳运行后会自动恢复绿灯。'
  },
  RISK_RED: {
    category: 'risk',
    severity: 'critical',
    title: '检测到高危安全/下线信号',
    explain: '协议端捕获到了踢下线或连续票据失效等严重风控信号。',
    advice: '建议让账号休息一段时间，不要在短时间内频繁重登或更换设备指纹。'
  },
  RISK_HISTORY_ADVISORY: {
    category: 'risk',
    severity: 'warn',
    title: '账号近期存在多次踢号历史',
    explain: '跨会话风险档案记录到该账号近 72 小时内或 30 天内多次被踢下线，当前仍处在敏感观察期。',
    advice: '不会强制拦截你的操作，但强烈建议降低群聊发言频率、保持当前设备指纹不变。'
  },
  EGRESS_IP_CHANGED: {
    category: 'network',
    severity: 'warn',
    title: '检测到网络出口公网 IP 发生变化',
    explain: '当前机器访问外网的公网 IP 与登录时不同（常见于路由器重播、切换代理节点或手机切换 Wi-Fi/流量）。',
    advice: '若跨城市频繁跳变容易触发异地安全复核，建议尽量保持长期固定的家宽或本地静态出口。'
  },
  EGRESS_IP_FLAP: {
    category: 'network',
    severity: 'error',
    title: '30 分钟内公网出口 IP 多次跳变',
    explain: '短时间内公网出口连续切换，腾讯侧可能判定为异常漫游或代理轮换。',
    advice: '请检查是否开启了自动切换节点的代理规则，建议为 QQ 流量锁定固定出口节点或直连家宽。'
  },
  EGRESS_IP_READY: {
    category: 'network',
    severity: 'info',
    title: '已记录本次登录网络出口 IP',
    explain: '系统已记录当前出口 IP 作为本次在线基线，后续如发生出口漂移会在这里提醒你。',
    advice: ''
  },
  CALLBACK_OBSERVED: {
    category: 'diagnostic',
    severity: 'info',
    title: '观测到官方原生模块回调调用',
    explain: '只读探针记录到官方 wrapper.node 触发了引擎或 O3Misc 回调，留作第一模式兼容性分析依据。',
    advice: ''
  },
  CATCHUP_SKIPPED_COLD_START: {
    category: 'diagnostic',
    severity: 'info',
    title: '冷启动首 24 小时已跳过全量群历史补课',
    explain: '为避免新号/新设备刚上线就在 1 分钟内连续拉取几十个群的历史记录，系统已自动跳过本次启动补课。',
    advice: '新收到的实时消息不受影响，满 24 小时后将自动恢复正常补课。'
  }
});

export function desensitizeMonitorText(text) {
  return String(text || '')
    .replace(/(sk-[A-Za-z0-9_-]{8,})/g, 'sk-***REDACTED***')
    .replace(/(Bearer\s+[A-Za-z0-9._~+/=-]{8,})/gi, 'Bearer ***REDACTED***')
    .replace(/((?:SESSDATA|bili_jct|DedeUserID|ac_time_value|cookie|password|token|apiKey|api_key|proxy_auth)["']?\s*[:=]\s*["']?)([^"'\s,;}{]+)/gi, '$1***REDACTED***')
    .replace(/(https?|socks5h?):\/\/([^:@/\s]+):([^@/\s]+)@/gi, '$1://$2:***@');
}

export function translateMonitorEvent(code, rawMessage = '') {
  const key = String(code || '').trim();
  const msg = String(rawMessage || '').trim();
  if (key && MONITOR_EVENT_CATALOG[key]) {
    return { code: key, ...MONITOR_EVENT_CATALOG[key] };
  }
  const combined = `${key} ${msg}`.toLowerCase();
  if (combined.includes('1006501')) return { code: '1006501', ...MONITOR_EVENT_CATALOG['1006501'] };
  if (combined.includes('-10004')) return { code: '-10004', ...MONITOR_EVENT_CATALOG['-10004'] };
  if (combined.includes('-10003') || combined.includes('sso_ticket')) return { code: '-10003', ...MONITOR_EVENT_CATALOG['-10003'] };
  if (combined.includes('kicked')) return { code: 'KICKED_OFFLINE', ...MONITOR_EVENT_CATALOG.KICKED_OFFLINE };
  if (combined.includes('manual_logout')) return { code: 'MANUAL_LOGOUT', ...MONITOR_EVENT_CATALOG.MANUAL_LOGOUT };
  if (combined.includes('1429') || combined.includes('rate_limit') || combined.includes('rate limit')) {
    return { code: 'SEND_RATE_BLOCKED', ...MONITOR_EVENT_CATALOG.SEND_RATE_BLOCKED };
  }
  if (combined.includes('1401') || combined.includes('1403') || combined.includes('unauthorized')) {
    return { code: 'ONEBOT_AUTH_FAILED', ...MONITOR_EVENT_CATALOG.ONEBOT_AUTH_FAILED };
  }
  if (combined.includes('result=120') || combined.includes('muted')) {
    return { code: 'GROUP_MUTED_120', ...MONITOR_EVENT_CATALOG.GROUP_MUTED_120 };
  }
  return {
    code: key || 'RUNTIME_NOTICE',
    category: 'error',
    severity: 'warn',
    title: key ? `运行事件：${key}` : '运行状态提示',
    explain: desensitizeMonitorText(msg).slice(0, 220) || '检测到一条协议或运行端状态记录。',
    advice: '若影响正常收发，可展开详情或导出诊断包进一步排查。'
  };
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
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

/**
 * 持久化人话监测事件流（<stateDir>/monitor-events.jsonl），支持按条数读取与自动截断保体积。
 */
export class MonitorEventLog {
  constructor(stateDir, { botId = 'local', maxEntries = 300 } = {}) {
    this.stateDir = path.resolve(stateDir);
    this.file = path.join(this.stateDir, 'monitor-events.jsonl');
    this.botId = String(botId || 'local');
    this.maxEntries = maxEntries;
    this._writesSinceTrim = 0;
  }

  record({ code = '', message = '', platform = 'qq', meta = null, severity = '', title = '', explain = '', advice = '', category = '' } = {}) {
    const info = translateMonitorEvent(code, message);
    const entry = {
      id: `mev-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      at: Date.now(),
      botId: this.botId,
      platform,
      code: info.code,
      category: category || info.category,
      severity: severity || info.severity,
      title: title || info.title,
      explain: explain || info.explain,
      advice: advice !== '' ? advice : info.advice,
      detail: desensitizeMonitorText(message).slice(0, 400),
      ...(meta && typeof meta === 'object' ? { meta } : {})
    };
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      fs.appendFileSync(this.file, JSON.stringify(entry) + '\n', { mode: 0o600 });
      this._writesSinceTrim += 1;
      if (this._writesSinceTrim >= 40) {
        this._writesSinceTrim = 0;
        this._trim();
      }
    } catch {}
    return entry;
  }

  _trim() {
    try {
      if (!fs.existsSync(this.file)) return;
      const lines = fs.readFileSync(this.file, 'utf8').split(/\r?\n/).filter(Boolean);
      if (lines.length <= this.maxEntries) return;
      const kept = lines.slice(-this.maxEntries).join('\n') + '\n';
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, kept, { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch {}
  }

  readRecent(limit = 100) {
    return readMonitorEventsFile(this.file, limit);
  }
}

export function readMonitorEventsFile(filePath, limit = 100) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
    const out = [];
    for (const line of lines.slice(-Math.max(1, Math.min(500, limit)))) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object') out.push(obj);
      } catch {}
    }
    return out.sort((a, b) => Number(b.at || 0) - Number(a.at || 0));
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

  recordKick({ code = '1006501', msg = '' } = {}) {
    const now = Date.now();
    this.data.kicks.push({
      at: now,
      code: String(code || 'KICKED_OFFLINE'),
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
      recentKicks: this.data.kicks.slice(-8)
    };
  }
}

function maskIpIfNeeded(ip) {
  return String(ip || '').trim();
}

/**
 * 轻量公网出口 IP 观测器（<stateDir>/egress.json）。
 * 每 20 分钟检查一次，发现相对登录 IP 变化或 30 分钟连续抖动时记录进监测中心，不阻断业务。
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
    this.state = this._load();
  }

  _load() {
    const raw = readJsonSafe(this.file, null);
    if (raw && typeof raw === 'object') {
      return {
        loginIp: String(raw.loginIp || ''),
        currentIp: String(raw.currentIp || ''),
        city: String(raw.city || ''),
        isp: String(raw.isp || ''),
        proxyConfigured: Boolean(raw.proxyConfigured),
        lastCheckedAt: Number(raw.lastCheckedAt || 0),
        lastError: String(raw.lastError || ''),
        changes: Array.isArray(raw.changes) ? raw.changes.slice(-30) : []
      };
    }
    return {
      loginIp: '',
      currentIp: '',
      city: '',
      isp: '',
      proxyConfigured: false,
      lastCheckedAt: 0,
      lastError: '',
      changes: []
    };
  }

  _save() {
    try { writeJsonAtomic(this.file, this.state); } catch {}
    if (this.onUpdate) {
      try { this.onUpdate(this.snapshot()); } catch {}
    }
  }

  snapshot() {
    const now = Date.now();
    const recent30m = this.state.changes.filter((c) => now - Number(c.at || 0) <= 30 * 60_000).length;
    return {
      ...this.state,
      changedSinceLogin: Boolean(this.state.loginIp && this.state.currentIp && this.state.loginIp !== this.state.currentIp),
      changesLast30m: recent30m
    };
  }

  async probeOnce({ isLoginBaseline = false, proxyConfigured = false } = {}) {
    const fn = this.fetchImpl || globalThis.fetch;
    if (typeof fn !== 'function') return this.snapshot();
    this.state.proxyConfigured = Boolean(proxyConfigured);
    const isIpv4 = (ip) => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip);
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
        const candidate = maskIpIfNeeded(p.parse(text));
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

    const now = Date.now();
    this.state.lastCheckedAt = now;
    if (!detectedIp) {
      this.state.lastError = lastErr || 'probe_failed';
      this._save();
      return this.snapshot();
    }

    this.state.lastError = '';
    const prevIp = this.state.currentIp;
    if (isLoginBaseline || !this.state.loginIp) {
      this.state.loginIp = detectedIp;
      this.state.currentIp = detectedIp;
      this._save();
      this.monitorLog?.record({
        code: 'EGRESS_IP_READY',
        message: `当前网络出口 IP：${detectedIp}${proxyConfigured ? '（已启用应用层代理）' : '（直连出口）'}`,
        meta: { ip: detectedIp, proxyConfigured }
      });
      return this.snapshot();
    }

    this.state.currentIp = detectedIp;
    const sameIpFamily = Boolean(prevIp && isIpv4(prevIp) === isIpv4(detectedIp));
    if (prevIp && prevIp !== detectedIp && sameIpFamily) {
      this.state.changes.push({ at: now, from: prevIp, to: detectedIp });
      if (this.state.changes.length > 30) this.state.changes = this.state.changes.slice(-30);
      const recent30m = this.state.changes.filter((c) => now - Number(c.at || 0) <= 30 * 60_000).length;
      if (recent30m >= 2) {
        this.monitorLog?.record({
          code: 'EGRESS_IP_FLAP',
          message: `30 分钟内出口 IP 连续跳变 ${recent30m} 次（${prevIp} → ${detectedIp}，登录基线：${this.state.loginIp}）`,
          meta: { from: prevIp, to: detectedIp, loginIp: this.state.loginIp, changesLast30m: recent30m }
        });
      } else {
        this.monitorLog?.record({
          code: 'EGRESS_IP_CHANGED',
          message: `网络出口 IP 从 ${prevIp} 变为 ${detectedIp}（登录基线：${this.state.loginIp}）`,
          meta: { from: prevIp, to: detectedIp, loginIp: this.state.loginIp }
        });
      }
    }
    this._save();
    return this.snapshot();
  }

  start({ proxyConfigured = false } = {}) {
    this.stop();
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
        const preview = args.map((a) => {
          if (a === null || a === undefined) return String(a);
          if (typeof a === 'object') {
            try { return JSON.stringify(a).slice(0, 120); } catch { return `[Object ${Object.keys(a).slice(0, 6).join(',')}]`; }
          }
          return String(a).slice(0, 80);
        });
        this.samples[name] = { firstAt: Date.now(), argc: args.length, preview };
        if (name !== 'Engine.onLog' && !this._reported.has(name)) {
          this._reported.add(name);
          this.monitorLog?.record({
            code: 'CALLBACK_OBSERVED',
            message: `观测到原生回调 ${name}（入参数量 ${args.length}${preview.length ? `，样例：${preview.join(', ')}` : ''}）`,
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

/**
 * 2026-12-18：协议行为与掉线前 5 分钟回放追踪器（服务「长期监测 + 逐步打磨非正常 QQ 反应」）。
 * - 维护 1 分钟窗口（随 TRAFFIC_MINUTE 落盘）与 60 分钟滚动汇总（action 频次 + 原生拒绝码）
 * - 维护最近 5 分钟环形事件流（最多 120 条关键动作/报错/MSF 闪断）
 * - 定期及掉线瞬间原子落盘 <stateDir>/forensics-latest.json，供 Web 与 Android 监测中心直接展示。
 */
export class BehaviorForensicsTracker {
  constructor(stateDir, { maxRing = 120, ringWindowMs = 5 * 60_000 } = {}) {
    this.stateDir = stateDir;
    this.filePath = stateDir ? path.join(stateDir, 'forensics-latest.json') : '';
    this.maxRing = maxRing;
    this.ringWindowMs = ringWindowMs;
    this.ring = [];
    this.minuteActions = {};
    this.minuteRejects = {};
    this.actionEvents60m = [];
    this.msfFlaps5m = [];
    this._lastPersistAt = 0;
  }

  #prune(now) {
    const cut5m = now - this.ringWindowMs;
    while (this.ring.length && this.ring[0].at < cut5m) this.ring.shift();
    while (this.msfFlaps5m.length && this.msfFlaps5m[0] < cut5m) this.msfFlaps5m.shift();
    const cut60m = now - 3600_000;
    while (this.actionEvents60m.length && this.actionEvents60m[0].at < cut60m) this.actionEvents60m.shift();
  }

  recordAction(action, { ok = true, retcode = 0, nativeResult = null, nativeCode = '', now = Date.now() } = {}) {
    const act = String(action || 'unknown').slice(0, 64);
    this.minuteActions[act] = (this.minuteActions[act] || 0) + 1;
    let rejectKey = '';
    if (!ok || (Number(retcode) && Number(retcode) !== 0)) {
      rejectKey = nativeResult != null
        ? `${act}:r${nativeResult}`
        : `${act}:rc${retcode || nativeCode || 'err'}`;
      this.minuteRejects[rejectKey] = (this.minuteRejects[rejectKey] || 0) + 1;
    }
    this.actionEvents60m.push({ at: now, action: act, rejectKey });
    if (this.actionEvents60m.length > 4000) this.actionEvents60m.splice(0, this.actionEvents60m.length - 3000);
    const interesting = !ok || Boolean(rejectKey)
      || /^(send_|mark_|set_|get_forward|fetch_custom_face|add_custom_face|group_poke|friend_poke|delete_msg)/.test(act);
    if (interesting) {
      this.ring.push({
        at: now,
        kind: rejectKey ? 'error' : 'action',
        action: act,
        retcode: Number(retcode) || 0,
        ...(nativeResult != null ? { nativeResult } : {}),
        ...(nativeCode ? { nativeCode: String(nativeCode).slice(0, 32) } : {})
      });
      if (this.ring.length > this.maxRing) this.ring.splice(0, this.ring.length - this.maxRing);
    }
    this.#prune(now);
  }

  recordMsf(status, now = Date.now()) {
    const s = String(status ?? '');
    if (s === '0' || s === '2' || s === 'disconnected') {
      this.msfFlaps5m.push(now);
      this.ring.push({ at: now, kind: 'msf', action: `msf_status_${s}`, retcode: 0 });
      if (this.ring.length > this.maxRing) this.ring.splice(0, this.ring.length - this.maxRing);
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

  buildSnapshot({ reason = 'live', now = Date.now() } = {}) {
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
      capturedAt: now,
      reason: String(reason || 'live'),
      msfFlaps5m: this.msfFlaps5m.length,
      fdCount,
      memfdCount,
      topActions60m,
      topRejects60m,
      last5mTimeline: this.ring.slice(-40)
    };
  }

  saveSnapshot({ reason = 'live', now = Date.now() } = {}) {
    const snap = this.buildSnapshot({ reason, now });
    this._lastPersistAt = now;
    if (!this.filePath) return snap;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(snap, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } catch {}
    return snap;
  }
}
