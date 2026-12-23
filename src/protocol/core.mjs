import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { BridgeError } from '../bridge/error.mjs';

function resolveAppVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../protocol/package.json', import.meta.url), 'utf8'));
    if (pkg?.version) return String(pkg.version).trim();
  } catch {}
  return '1.1.0';
}
// 对外报的版本号（优先同步读取 protocol/package.json，兜底与最新协议端版本一致）
const APP_VERSION = resolveAppVersion();
const LOCAL_ACTIONS=['get_login_info','get_status','get_version_info','get_supported_actions','can_send_image','can_send_record'];
const READ_FAILURES = new Map([
  [1400, 'Invalid query parameters or response'],
  [1403, 'Query not permitted'],
  [1404, 'Requested data unavailable'],
  [1500, 'Native query rejected'],
  [1502, 'Native query did not complete'],
]);
// ★ P4（PRINCIPLES.md）：**发送类动作的成败由我们协议端负责，运行端的运行绝不能被发送状态锁死。**
//   原生 `sendMsg` 返回 result:0 就已经是「已接受」，QQ 的回执只是确认。拿不到确认时，我们回
//   「成功 + message_id:null」而不是「未知（1504）」——否则运行端会写 `outbox.state='unknown'`
//   → 该会话被 `held` → 后续消息一律不再发送（用户反复遇到的「静默」）。
//   报错信息仍然记账（`metrics.unknownOutcomes` / `lastUnknownAction`），运行端需要时查得到。
//   **非发送类写动作（踢人/改名等）不套用这条**：它们不进 outbox、不会产生 held，
//   对它们谎报成功才是真的危险。
//   实验拍一拍共用出站观测与非闩锁保护，但不走消息临时接受分支，未确认时单独返回 1504。
const ACCEPT_WITHOUT_RECEIPT = action => typeof action === 'string' &&
  (['send_msg', 'send_private_msg', 'send_group_msg', 'send_forward_msg',
    'send_group_forward_msg', 'send_private_forward_msg'].includes(action) || action.endsWith('_poke'));

// 高危写动作（群管/加好友/删人等）：需要比普通聊天更长的随机抖动间隔（3~8s）与每日安全配额
const HIGH_RISK_WRITE_ACTIONS = new Set([
  'set_group_kick', 'set_group_kick_members', 'set_group_ban', 'set_group_whole_ban',
  'set_group_admin', 'set_group_special_title', 'set_group_leave',
  'set_group_add_request', 'set_friend_add_request', 'delete_friend'
]);
// 轻状态同步类写动作：不计入全局发信配额，不刷新发信抖动间隔锁，单独走轻量限频（防止自动标已读/贴表情饿死正常发信）
const LIGHT_STATE_ACTIONS = new Set([
  'mark_msg_as_read', 'mark_group_msg_as_read', 'mark_private_msg_as_read',
  'set_online_status', 'set_input_status', 'set_msg_emoji_like', 'set_group_reaction'
]);
// 读侧媒体下载/重取动作：需要触发 NTQQ 原生 downloadRichMedia 落盘，默认 10s 超时容易把稍大图/视频直接截杀
const MEDIA_VIDEO_READ_ACTIONS = new Set(['get_message_videos']);
function forwardResultStage(data,retcode,fault) {
  if (retcode === 0) {
    const list = data?.message ?? data?.messages;
    return !Array.isArray(list) ? 'forwardMalformed' : list.length ? 'forwardNodes' : 'forwardEmpty';
  }
  switch (fault) {
    case 'FORWARD_OUTER_REJECTED': return 'forwardOuterRejected';
    case 'FORWARD_INNER_REJECTED': return 'forwardInnerRejected';
    case 'FORWARD_NOT_FOUND': case 'MESSAGE_NOT_FOUND': return 'forwardMissing';
    case 'UNSUPPORTED_NESTED_FORWARD': return 'forwardNested';
    case 'UNSUPPORTED_FORWARD_CONTENT': return 'forwardUnsupported';
    case 'INVALID_NATIVE_RESPONSE': return 'forwardMalformed';
    case 'TIMEOUT': return 'forwardTimeout';
    default: return 'forwardUnavailable';
  }
}
// Describe only what the protocol returned. A URL is not proof of a successful download.
function mediaResultStage(action, data, retcode, fault) {
  if (retcode !== 0) {
    switch (fault) {
      case 'MESSAGE_NOT_FOUND': return 'indexMiss';
      case 'MEDIA_MESSAGE_NOT_FOUND': return 'readbackUnverified';
      case 'MEDIA_NO_VIDEO': return 'noVideo';
      case 'VIDEO_TRANSFER_FAILED': return 'transferFailed';
      case 'TIMEOUT': return 'mediaTimeout';
      case 'MEDIA_INDEX_CHANGED': return 'mediaIndexChanged';
      case 'CANCELLED': case 'STALE_SESSION': return 'mediaCancelled';
      default: return 'mediaRejected';
    }
  }
  const rows = action === 'get_message_videos' ? data?.videos : data;
  if (!Array.isArray(rows) || !rows.length) return 'mediaEmpty';
  const shapes = new Set(rows.slice(0, 16).map(row => {
    const item = row?.data ?? row;
    if ([item?.url, item?.file].some(s => typeof s === 'string' && s.startsWith('base64://'))) return 'mediaInline';
    if (item?.path) return 'mediaPath';
    if (typeof item?.url === 'string' && /^https?:\/\//i.test(item.url)) return 'mediaLink';
    return 'mediaNoLocator';
  }));
  return shapes.size === 1 ? [...shapes][0] : 'mediaMixed';
}
const MEDIA_READ_ACTIONS = new Set(['get_message_images', 'get_msg', 'get_image', 'get_record', 'get_file']);
// 高成本原生只读查询：防重登/群友批量查询瞬间扫爆 MSF 长连接（温和节流，不影响正常聊天）
const HEAVY_NATIVE_READ_ACTIONS = new Set([
  'get_group_msg_history', 'get_friend_msg_history',
  'get_group_member_list', 'get_friend_list', 'get_group_list',
  'get_stranger_info', 'get_group_member_info'
]);
const SEND_DEDUP_ACTIONS = new Set([
  'send_msg', 'send_private_msg', 'send_group_msg',
  'send_group_forward_msg', 'send_private_forward_msg', 'send_forward_msg'
]);
const RISK_DEFENSE_LEVELS = new Set(['green', 'yellow', 'red']);

function shanghaiDayKey(nowMs = Date.now()) {
  // 统一按北京时间（UTC+8）切日，避免海外/UTC 宿主机在早上 08:00 误清零高危写日配额
  return new Date(nowMs + 8 * 3_600_000).toISOString().slice(0, 10);
}

function shortHash(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
}

function extractMessageFingerprintForDedup(params) {
  if (!params || typeof params !== 'object') return '';
  if (Array.isArray(params.messages) && params.messages.length > 0) {
    try {
      return `fwd:${shortHash(JSON.stringify(params.messages))}`;
    } catch {
      return '';
    }
  }
  const msg = params.message;
  if (typeof msg === 'string') {
    const text = msg.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 240);
    return text.length >= 6 ? text : '';
  }
  if (!Array.isArray(msg)) return '';
  const textParts = [];
  const mediaParts = [];
  for (const seg of msg) {
    if (!seg || typeof seg !== 'object') continue;
    const type = String(seg.type || '');
    const data = seg.data && typeof seg.data === 'object' ? seg.data : {};
    if (type === 'text' && typeof data.text === 'string') {
      textParts.push(data.text);
    } else if (type === 'image' || type === 'video' || type === 'record') {
      const ref = String(data.md5 || data.url || data.file || '').trim();
      if (ref) mediaParts.push(`${type}:${ref.length > 48 ? shortHash(ref) : ref}`);
    } else if (type === 'json' || type === 'xml' || type === 'share' || type === 'forward') {
      const payload = String(data.data || data.url || data.id || data.title || '').trim();
      if (payload) mediaParts.push(`${type}:${shortHash(payload)}`);
    }
  }
  const normText = textParts.join('').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 240);
  if (mediaParts.length > 0) {
    return `${normText ? `${normText}|` : ''}${mediaParts.join(',')}`.slice(0, 280);
  }
  return normText.length >= 6 ? normText : '';
}

export class OfflineBridge extends EventEmitter {
  capabilities() { return []; }
  async probe() { return {online:false}; }
  async call() { throw new Error('Bridge offline'); }
}
export class OneBotCore extends EventEmitter {
  #bridge; #profile; #readOnly; #statusFromBackground; #authorizationPolicy; #conversationPolicy; #sessionAuthorized = false; #onlineKnown = false; #uid;
  #epoch = 0; #session; #selfId; #online = false; #uncertain = false; #closed = false; #freezeOnUnknown = false;
  #controllers = new Set();
  #eventContexts = new WeakMap();
  #asyncJobs = new Set(); #asyncBytes = 0;
  #rateQueue = []; #rateJobs = new Set(); #rateBytes = 0; #rateTimer; #rateRunning = false; #lastRateEnd = -Infinity;
  #active = 0; #mutatingChats = new Set(); #lastWrite = -Infinity; #nextWriteGapMs = 0; #verifiedAt = -Infinity; #seen = new Map(); #onEvent; #onOffline;
  #onOutbound;
  #refreshPending = 0;
  #probeSequence = 0;
  #observationSeq = 0;
  #acceptedProbe = 0;
  // P1/P3 防风控：全局出站速率桶、轻状态同步独立速率桶、跨会话 10 分钟相似内容去重闸门、高危写动作限流、三级自动降级状态机与冷启动速率倍率
  #globalWriteMinute = [];
  #globalWriteHour = [];
  #lightStateMinute = [];
  #lightStatePerGroup5Min = new Map();
  #heavyReadMinute = [];
  #activeHeavyReads = 0;
  #dedupRecords = new Map(); // fingerprint -> Map<chatKey, lastTs>
  #lastHighRiskWrite = -Infinity;
  #highRiskDayKey = '';
  #highRiskDayCount = 0;
  #riskDefenseLevel = 'green';
  #rateScale = 1.0;
  #coldStartFirstDay = false;
  #writePaceChain = Promise.resolve();
  #lastPaceAt = -Infinity;
  constructor({profile, bridge = new OfflineBridge(), timeoutMs = 10000, minimumWriteIntervalMs = 850, writeJitterMaxMs, maxWritePaceWaitMs, globalMaxPerMinute, globalMaxPerHour, lightStateMaxPerMinute, lightStateMaxPerGroup5Min: options_lightStateMaxPerGroup5Min, heavyReadMaxPerMinute, maxConcurrentHeavyReads, dedupWindowMs = 600000, dedupMaxTargets, highRiskWriteMinGapMs, highRiskDailyCap, maxConcurrent = 16, proofMaxAgeMs = 30000, maxAsyncPending = 64, maxAsyncBytes = 8 * 1024 * 1024, rateLimitIntervalMs = 500, maxRatePending = 64, maxRateBytes = 8 * 1024 * 1024, maxRateWaitMs = 60000, clock, outcomeStore, statusFromBackground = false, readOnly = false, freezeOnUnknown = false, authorizationPolicy = 'online-proof', conversationPolicy = 'protected', onOutbound, onHealthEvent} = {}) {
    super();
    const hasCustomClock = typeof clock === 'function';
    const resolvedClock = hasCustomClock ? clock : () => performance.now();
    if (!profile?.actions || typeof profile.validateParams !== 'function' || typeof profile.acceptIdentity !== 'function')
      throw new TypeError('A OneBot 11 adapter profile is required');
    this.#profile = profile;
    if (!['online-proof', 'native-session'].includes(authorizationPolicy)) throw new TypeError('Invalid authorization policy');
    this.#authorizationPolicy = authorizationPolicy;
    if (!['protected', 'original'].includes(conversationPolicy) ||
        (conversationPolicy === 'original' && authorizationPolicy !== 'native-session')) throw new TypeError('Invalid conversation policy');
    this.#conversationPolicy = conversationPolicy;
    if (typeof readOnly !== 'boolean') throw new TypeError('Invalid read-only mode');
    this.#readOnly = readOnly;
    this.#statusFromBackground = statusFromBackground;
    for (const n of [timeoutMs,maxConcurrent,proofMaxAgeMs]) if(!Number.isSafeInteger(n)||n<1) throw new TypeError('Invalid core limit');
    if(!Number.isSafeInteger(minimumWriteIntervalMs)||minimumWriteIntervalMs<0) throw new TypeError('Invalid write interval');
    if(!Number.isSafeInteger(maxAsyncPending)||maxAsyncPending<1||maxAsyncPending>1024||!Number.isSafeInteger(maxAsyncBytes)||maxAsyncBytes<1||maxAsyncBytes>32*1024*1024) throw new TypeError('Invalid async limit');
    this.maxAsyncPending=maxAsyncPending; this.maxAsyncBytes=maxAsyncBytes;
    if(!Number.isSafeInteger(rateLimitIntervalMs)||rateLimitIntervalMs<0||rateLimitIntervalMs>3600000||!Number.isSafeInteger(maxRatePending)||maxRatePending<1||maxRatePending>1024||!Number.isSafeInteger(maxRateBytes)||maxRateBytes<1||maxRateBytes>32*1024*1024||!Number.isSafeInteger(maxRateWaitMs)||maxRateWaitMs<1||maxRateWaitMs>3600000)throw new TypeError('Invalid rate queue limit');
    Object.assign(this,{rateLimitIntervalMs,maxRatePending,maxRateBytes,maxRateWaitMs});
    this.#bridge = bridge; this.timeoutMs = timeoutMs; this.minimumWriteIntervalMs = minimumWriteIntervalMs; this.maxConcurrent = maxConcurrent; this.clock = resolvedClock; this.proofMaxAgeMs = proofMaxAgeMs;
    // P1 防风控默认参数：writeJitterMaxMs 默认为 0 保持确定性单测行为；生产入口（container-bot / protocol-standalone）显式传入 950ms（850~1800ms 抖动）。
    this.writeJitterMaxMs = Number.isSafeInteger(writeJitterMaxMs) && writeJitterMaxMs >= 0 ? writeJitterMaxMs : 0;
    // 跨群发信撞抖动窗时平滑排队等待上限：真实时钟默认 5000ms（不再因 1.5s 跨群并发直接 1429 拒发）；虚拟时钟单测默认 0 保持确定性同步返回。
    this.maxWritePaceWaitMs = Number.isSafeInteger(maxWritePaceWaitMs) && maxWritePaceWaitMs >= 0
      ? maxWritePaceWaitMs
      : (!hasCustomClock && minimumWriteIntervalMs > 0 ? 5000 : 0);
    this.globalMaxPerMinute = Number.isSafeInteger(globalMaxPerMinute) && globalMaxPerMinute >= 0
      ? globalMaxPerMinute
      : (minimumWriteIntervalMs > 0 ? 12 : 0);
    this.globalMaxPerHour = Number.isSafeInteger(globalMaxPerHour) && globalMaxPerHour >= 0
      ? globalMaxPerHour
      : (minimumWriteIntervalMs > 0 ? 120 : 0);
    this.lightStateMaxPerMinute = Number.isSafeInteger(lightStateMaxPerMinute) && lightStateMaxPerMinute >= 0
      ? lightStateMaxPerMinute
      : (minimumWriteIntervalMs > 0 ? 60 : 0);
    // 单群 5 分钟内轻状态写上限（防多个 2000 人大群贴表情/标已读风暴；默认 12 次/5分，0=关闭）
    this.lightStateMaxPerGroup5Min = Number.isSafeInteger(options_lightStateMaxPerGroup5Min) && options_lightStateMaxPerGroup5Min >= 0
      ? options_lightStateMaxPerGroup5Min
      : (minimumWriteIntervalMs > 0 ? 12 : 0);
    // 原生重型只读查询温和限流（防刚上线 catchup/扫成员瞬间把 MSF 打到 1502；默认 45/min、并发 4，0=关闭）
    this.heavyReadMaxPerMinute = Number.isSafeInteger(heavyReadMaxPerMinute) && heavyReadMaxPerMinute >= 0
      ? heavyReadMaxPerMinute
      : (minimumWriteIntervalMs > 0 ? 45 : 0);
    this.maxConcurrentHeavyReads = Number.isSafeInteger(maxConcurrentHeavyReads) && maxConcurrentHeavyReads >= 0
      ? maxConcurrentHeavyReads
      : (minimumWriteIntervalMs > 0 ? 4 : 0);
    this.dedupWindowMs = Number.isSafeInteger(dedupWindowMs) && dedupWindowMs >= 0 ? dedupWindowMs : 600000;
    this.dedupMaxTargets = Number.isSafeInteger(dedupMaxTargets) && dedupMaxTargets >= 0
      ? dedupMaxTargets
      : (minimumWriteIntervalMs > 0 ? 3 : 0);
    this.highRiskWriteMinGapMs = Number.isSafeInteger(highRiskWriteMinGapMs) && highRiskWriteMinGapMs >= 0
      ? highRiskWriteMinGapMs
      : (minimumWriteIntervalMs > 0 ? 3000 : 0);
    this.highRiskDailyCap = Number.isSafeInteger(highRiskDailyCap) && highRiskDailyCap >= 0
      ? highRiskDailyCap
      : (minimumWriteIntervalMs > 0 ? 20 : 0);
    this.#nextWriteGapMs = minimumWriteIntervalMs;
    this.outcomeStore=outcomeStore; this.#uncertain=outcomeStore?.pending===true;
    // ★ 是否在「上一次写结果未知」时冻结全部写入（fail-closed）。
    //   默认 **关**（用户 2026-11-19 口径：外发优先，真发不出才记账）。
    //   开 = 严格的「宁可不说也不重复说」，适合对幂等要求极高的管理动作。
    this.#freezeOnUnknown = freezeOnUnknown === true;
    this.metrics = {calls:0, blocked:0, failures:0, unknownOutcomes:0, lastUnknownAction:null, lastUnknownLatching:false, lastActionFailure:null, events:0, droppedEvents:0, asyncAccepted:0, asyncCompleted:0, asyncFailed:0, asyncCancelled:0,rateAccepted:0,rateCompleted:0,rateFailed:0,rateCancelled:0,rateExpired:0, riskBlocked:0, dedupBlocked:0};
    this.#onEvent = event => this.#receive(event);
    this.#onOffline = () => this.invalidate();
    bridge.on('event',this.#onEvent); bridge.on('offline',this.#onOffline);
    // ★ D290（健康事件契约 §5）：出站计数只能经**构造注入**的回调上报，签名 (code, extra) => void。
    //   core.mjs 内不写文件、不 import fs；未注入时保持 undefined，打点静默跳过。
    //   `onHealthEvent` 是同一职责的别名，方便 lead 侧统一接线；两者都注入时以 onOutbound 为准。
    const healthOutbound = typeof onOutbound === 'function' ? onOutbound
      : (typeof onHealthEvent === 'function' ? onHealthEvent : undefined);
    this.#onOutbound = typeof healthOutbound === 'function' ? healthOutbound : undefined;
  }
  /** P3 风险自动降级档位：green(正常) / yellow(发信频率减半、抖动加倍) / red(仅允许读与心跳，冻结全部群发写动作)。 */
  setRiskDefenseLevel(level) {
    const normalized = String(level || 'green').trim().toLowerCase();
    if (!RISK_DEFENSE_LEVELS.has(normalized)) return this.#riskDefenseLevel;
    this.#riskDefenseLevel = normalized;
    return this.#riskDefenseLevel;
  }
  getRiskDefenseLevel() {
    return this.#riskDefenseLevel;
  }
  /** 冷启动预热或外部策略动态缩放发信配额与抖动间隔（0.1 ~ 1.0）。 */
  setRateScale(scale) {
    const n = Number(scale);
    if (!Number.isFinite(n) || n <= 0) return this.#rateScale;
    this.#rateScale = Math.max(0.1, Math.min(1.0, n));
    return this.#rateScale;
  }
  getRateScale() {
    return this.#rateScale;
  }
  /** 冷启动首 24 小时冻结全部高危群管/好友写操作（48h/168h 档均适用）。 */
  setColdStartFirstDay(active) {
    this.#coldStartFirstDay = active === true;
    return this.#coldStartFirstDay;
  }
  isColdStartFirstDay() {
    return this.#coldStartFirstDay;
  }
  #effectiveRateScale() {
    const riskScale = this.#riskDefenseLevel === 'yellow' ? 0.5 : 1.0;
    return Math.min(riskScale, this.#rateScale);
  }
  #rollNextWriteGap() {
    const base = this.minimumWriteIntervalMs;
    const jitter = this.writeJitterMaxMs > 0 ? Math.floor(Math.random() * (this.writeJitterMaxMs + 1)) : 0;
    const rateScale = this.#effectiveRateScale();
    const gapScale = rateScale < 1 ? Math.min(2.5, 1 / rateScale) : 1;
    this.#nextWriteGapMs = Math.round((base + jitter) * gapScale);
  }
  #checkAntiRiskWrite(action, params, writeKey, now) {
    // 红灯最高优先级：冻结全部外发写动作（含标已读/输入态/贴表情等轻状态同步，杜绝红灯漏发）
    if (this.#riskDefenseLevel === 'red') {
      this.metrics.riskBlocked++;
      return { blocked: true, retcode: 1429, wording: 'Risk defense RED active; outbound writes paused to protect account' };
    }
    if (LIGHT_STATE_ACTIONS.has(action)) {
      if (this.lightStateMaxPerMinute > 0) {
        this.#lightStateMinute = this.#lightStateMinute.filter((t) => now - t < 60_000);
        if (this.#lightStateMinute.length >= this.lightStateMaxPerMinute) {
          this.metrics.riskBlocked++;
          return { blocked: true, retcode: 1429, wording: `Light state sync rate cap reached (${this.lightStateMaxPerMinute}/min)` };
        }
      }
      if (this.lightStateMaxPerGroup5Min > 0 && writeKey && writeKey.startsWith('group:')) {
        const list = (this.#lightStatePerGroup5Min.get(writeKey) || []).filter((t) => now - t < 300_000);
        if (list.length) this.#lightStatePerGroup5Min.set(writeKey, list);
        else this.#lightStatePerGroup5Min.delete(writeKey);
        if (list.length >= this.lightStateMaxPerGroup5Min) {
          this.metrics.riskBlocked++;
          return { blocked: true, retcode: 1429, wording: `Group light state cap reached (${this.lightStateMaxPerGroup5Min}/5min)` };
        }
      }
      return { blocked: false };
    }
    const scale = this.#effectiveRateScale();
    if (this.globalMaxPerMinute > 0) {
      const capMin = Math.max(1, Math.floor(this.globalMaxPerMinute * scale));
      this.#globalWriteMinute = this.#globalWriteMinute.filter((t) => now - t < 60_000);
      if (this.#globalWriteMinute.length >= capMin) {
        this.metrics.riskBlocked++;
        return { blocked: true, retcode: 1429, wording: `Global outbound rate cap reached (${capMin}/min)` };
      }
    }
    if (this.globalMaxPerHour > 0) {
      const capHr = Math.max(1, Math.floor(this.globalMaxPerHour * scale));
      this.#globalWriteHour = this.#globalWriteHour.filter((t) => now - t < 3_600_000);
      if (this.#globalWriteHour.length >= capHr) {
        this.metrics.riskBlocked++;
        return { blocked: true, retcode: 1429, wording: `Global outbound hourly cap reached (${capHr}/hr)` };
      }
    }
    if (HIGH_RISK_WRITE_ACTIONS.has(action)) {
      if (this.#coldStartFirstDay) {
        this.metrics.riskBlocked++;
        return { blocked: true, retcode: 1429, wording: 'Cold-start first-24h guard active; high-risk write action frozen' };
      }
      const gap = this.highRiskWriteMinGapMs * (this.#riskDefenseLevel === 'yellow' ? 2 : 1);
      if (gap > 0 && now - this.#lastHighRiskWrite < gap) {
        this.metrics.riskBlocked++;
        return { blocked: true, retcode: 1429, wording: 'High-risk moderation write throttled for anti-risk safety' };
      }
      if (this.highRiskDailyCap > 0) {
        const dayKey = shanghaiDayKey();
        if (dayKey !== this.#highRiskDayKey) {
          this.#highRiskDayKey = dayKey;
          this.#highRiskDayCount = 0;
        }
        const effectiveDailyCap = Math.max(1, Math.floor(this.highRiskDailyCap * scale));
        if (this.#highRiskDayCount >= effectiveDailyCap) {
          this.metrics.riskBlocked++;
          return { blocked: true, retcode: 1429, wording: `High-risk daily write cap reached (${effectiveDailyCap}/day)` };
        }
      }
    }
    if (this.dedupMaxTargets > 0 && this.dedupWindowMs > 0 && SEND_DEDUP_ACTIONS.has(action) && writeKey) {
      const norm = extractMessageFingerprintForDedup(params);
      if (norm) {
        let targets = this.#dedupRecords.get(norm);
        if (targets) {
          for (const [k, ts] of targets) {
            if (now - ts >= this.dedupWindowMs) targets.delete(k);
          }
          if (!targets.size) this.#dedupRecords.delete(norm);
        }
        if (targets && !targets.has(writeKey) && targets.size >= this.dedupMaxTargets) {
          this.metrics.dedupBlocked++;
          return { blocked: true, retcode: 1429, wording: 'Cross-chat duplicate broadcast blocked by anti-risk gate' };
        }
      }
    }
    return { blocked: false };
  }
  #recordAntiRiskWrite(action, params, writeKey, now) {
    if (LIGHT_STATE_ACTIONS.has(action)) {
      if (this.lightStateMaxPerMinute > 0) this.#lightStateMinute.push(now);
      if (this.lightStateMaxPerGroup5Min > 0 && writeKey && writeKey.startsWith('group:')) {
        const list = (this.#lightStatePerGroup5Min.get(writeKey) || []).filter((t) => now - t < 300_000);
        list.push(now);
        this.#lightStatePerGroup5Min.set(writeKey, list);
      }
      return;
    }
    if (this.globalMaxPerMinute > 0) this.#globalWriteMinute.push(now);
    if (this.globalMaxPerHour > 0) this.#globalWriteHour.push(now);
    if (HIGH_RISK_WRITE_ACTIONS.has(action)) {
      this.#lastHighRiskWrite = now;
      const dayKey = shanghaiDayKey();
      if (dayKey !== this.#highRiskDayKey) {
        this.#highRiskDayKey = dayKey;
        this.#highRiskDayCount = 0;
      }
      this.#highRiskDayCount += 1;
    }
    if (this.dedupMaxTargets > 0 && this.dedupWindowMs > 0 && SEND_DEDUP_ACTIONS.has(action) && writeKey) {
      const norm = extractMessageFingerprintForDedup(params);
      if (norm) {
        let targets = this.#dedupRecords.get(norm);
        if (!targets) {
          targets = new Map();
          this.#dedupRecords.set(norm, targets);
          if (this.#dedupRecords.size > 512) {
            this.#dedupRecords.delete(this.#dedupRecords.keys().next().value);
          }
        }
        targets.set(writeKey, now);
      }
    }
  }
  // ★ D290：出站打点唯一出口。只上报，不改控制流；回调自身抛错也不得影响发送路径。
  #healthOutbound(code, extra) {
    try {
      if (typeof this.#onOutbound === 'function') this.#onOutbound(code, extra);
    } catch {}
  }
  /**
   * （已删除）幽灵锁自愈 `#healPhantomLatch`。
   *
   * ★ 2026-11-19 · P3/P4：它原本是叠在崩溃安全之上的一层补偿（内存闩锁在、磁盘记录没了 ⇒ 永远发不出话）。
   *   现在：①默认模式下 `#uncertain` 不再关闭写闸；②重启遗留记录由 `OutcomeStore.adoptForeign` 隔离；
   *   ③陈旧记录由 `begin()` 的 `superseded` 隔离。三条覆盖了它原本的全部场景 ⇒ 删掉，不再留第二层。
   */

  status = () => {
    if (this.#authorizationPolicy === 'native-session') {
      // Session permission has an explicit lifecycle, not a human-message lease.
      // Online telemetry remains independent, and stale telemetry becomes unknown.
      const ready = this.#sessionAuthorized && !this.#closed;
      const msfDown = this.#bridge?.msfDisconnected === true;
      const probeDown = this.#bridge?.probeDegraded === true;
      // A missing send receipt is not an executed native connectivity probe.
      const degradedState = probeDown && this.#bridge?.probeDegradedReason === 'outbound_unconfirmed'
        ? 'outbound_unconfirmed' : 'native_probe_failed';
      const known = ready && this.#onlineKnown && this.clock()-this.#verifiedAt<this.proofMaxAgeMs;
      const platformOnline = known && this.#online;
      // ★ `online` 在 native-session 模式下按 OneBot 惯例 = **机器人此刻能不能干活**
      //   （会话已授权、未关闭，且既未 MSF 明确断链、也未陷入「MSF 假在线但 SSO 连续探活超时」僵尸态）。
      //   如实返回 online:false 与真实 platform_state，彻底消除假绿灯失明窗口。
      const online = ready && !msfDown && !probeDown;
      return { online, good: online, service_ready: ready, session_authorized: ready,
        // ★ 外发优先（用户 2026-11-19 口径）：未知结果只记账，不再关闭写闸。
        //   以前的 `!this.#uncertain` 让一次拿不到回执的发送把整个机器人静默到重启为止，
        //   代价（永久不说话）远大于重复一条。未知仍记录在 metrics 与 runtime/outcomes 里留证。
        write_ready: online && !this.#readOnly && (!this.#freezeOnUnknown || !this.#uncertain),
        online_known: ready,
        platform_state: msfDown
          ? 'msf_disconnected'
          : (probeDown ? degradedState : (!known ? 'unknown' : platformOnline ? 'online' : 'offline')),
        // Which action froze the write gate. Without it the only visible symptom is
        // write_ready:false, which does not say what to reconcile.
        lastUnknownAction: this.metrics.lastUnknownAction,
        lastUnknownLatching: this.metrics.lastUnknownLatching };
    }
    const online=this.#online && !this.#closed && this.clock()-this.#verifiedAt<this.proofMaxAgeMs;
    return {online,good:online && (!this.#freezeOnUnknown || !this.#uncertain)};
  };
  #blocksAction(action, params) {
    if (this.#conversationPolicy === 'original' && typeof this.#profile.blocksOriginalConversationAction === 'function')
      return this.#profile.blocksOriginalConversationAction(action, params);
    return this.#profile.blocksAction?.(action, params);
  }
  #serviceReady() { return this.#authorizationPolicy === 'native-session' ? this.status().service_ready : this.status().online; }
  #ingressReady() { return this.#authorizationPolicy === 'native-session' ? this.status().service_ready : this.status().good; }
  #cancelQueued(shouldCancel) {
    for (const job of this.#asyncJobs) {
      if (job.handle === null || !shouldCancel(job)) continue;
      clearImmediate(job.handle);
      this.#asyncJobs.delete(job);
      this.#asyncBytes -= job.bytes;
      this.metrics.asyncCancelled++;
    }
    clearTimeout(this.#rateTimer);
    this.#rateQueue = this.#rateQueue.filter(job => {
      if (!shouldCancel(job)) return true;
      this.#rateJobs.delete(job);
      this.#rateBytes -= job.bytes;
      this.metrics.rateCancelled++;
      return false;
    });
  }
  invalidate() { this.#epoch++; this.#online = false; this.#onlineKnown = false; this.#sessionAuthorized = false; this.#uid = undefined; this.#session = undefined; this.#selfId = undefined; this.#seen.clear(); for(const controller of this.#controllers)controller.abort(); this.#cancelQueued(() => true); }
  close() { this.#closed=true; this.invalidate(); this.#bridge.off('event',this.#onEvent); this.#bridge.off('offline',this.#onOffline); }
  // Explicit operator reconciliation for a latched unknown write. It verifies the
  // current native identity FIRST (so a dead session is never silently reopened),
  // then drops the unresolved record and clears the in-memory latch. It never
  // resends the uncertain action and is only reachable from the trusted host
  // control channel, never from a OneBot action.
  async reconcileUnknownOutcome({ reason = '' } = {}) {
    if (this.#closed) return { reconciled: false, reason: 'service_closed' };
    const controller = new AbortController();
    const identity = await this.refreshIdentity(controller.signal);
    if (!identity) return { reconciled: false, reason: 'identity_unavailable' };
    let cleared = null;
    try { cleared = this.outcomeStore?.discard(reason) ?? null; }
    catch (error) { return { reconciled: false, reason: 'discard_failed' }; }
    this.#uncertain = false;
    return { reconciled: true, cleared: cleared?.cleared === true,
      previousAction: cleared?.previous?.action ?? null,
      previousState: cleared?.previous?.state ?? null,
      previousTime: cleared?.previous?.time ?? null };
  }
  // Internal host refresh shares identity checks with requests, without
  // consuming a request slot or appearing in client action metrics.
  async refreshIdentity(signal) {
    if (this.#closed || signal.aborted || this.#refreshPending >= 2) return null;
    const epoch = this.#epoch;
    const sequence = ++this.#probeSequence;
    const deadline = new AbortController();
    const probeSignal = AbortSignal.any([signal, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), this.timeoutMs);
    let abort;
    const interrupted = new Promise((_, reject) => {
      abort = () => reject(probeSignal.reason);
      probeSignal.addEventListener('abort', abort, { once: true });
    });
    this.#refreshPending++;
    // An adapter may ignore cancellation. Keep that work charged until it
    // settles so repeated refreshes cannot accumulate an unbounded backlog.
    const work = this.#verify(probeSignal, sequence, true).finally(() => { this.#refreshPending--; });
    try {
      return await Promise.race([work, interrupted]);
    } catch {
      if (!signal.aborted && epoch === this.#epoch && !this.#closed && sequence > this.#acceptedProbe)
        this.invalidate();
      return null;
    } finally {
      clearTimeout(timer);
      probeSignal.removeEventListener('abort', abort);
    }
  }
  #quickValid(guard) { return !this.#closed && guard.epoch===this.#epoch && this.clock()<guard.deadline && !guard.signal?.aborted; }
  // Only an actual event object emitted by this core can create a one-shot
  // handler. Context is captured before listeners can mutate the event copy.
  prepareQuickOperation = event => {
    const context=this.#eventContexts.get(event);
    if(!context)return null;
    this.#eventContexts.delete(event);
    let used=false;
    return (operation,{signal}={})=>{
      if(used)return {accepted:false,reason:'already_used',queued:0};used=true;
      const guard={epoch:context.epoch,deadline:context.deadline,signal};
      if(!this.#quickValid(guard))return {accepted:false,reason:'stale_event',queued:0};
      let jobs;
      try{jobs=this.#profile.quickOperations.plan(context.event,operation).map(job=>({...job,bytes:Buffer.byteLength(JSON.stringify(job.params))}));}
      catch{return {accepted:false,reason:'invalid_operations',queued:0};}
      if(!jobs.length)return {accepted:true,queued:0};
      if(this.#readOnly&&jobs.some(job=>this.#profile.actions[job.action]?.mutates))return {accepted:false,reason:'read_only',queued:0};
      if(this.#freezeOnUnknown&&this.#uncertain)return {accepted:false,reason:'unknown_previous_outcome',queued:0};
      const capabilities=this.#bridge.capabilities();
      if(jobs.some(job=>!Object.hasOwn(this.#profile.actions,job.action)||!capabilities.includes(job.action)))return {accepted:false,reason:'unsupported_operation',queued:0};
      if(jobs.some(job=>this.#blocksAction(job.action,job.params)))return {accepted:false,reason:'protected_target',queued:0};
      const total=jobs.reduce((sum,job)=>sum+job.bytes,0);
      if(this.#rateJobs.size+jobs.length>this.maxRatePending||this.#rateBytes+total>this.maxRateBytes)
        return {accepted:false,reason:'capacity',queued:0};
      // No await in preflight or insertion: a multi-operation response is either
      // wholly accepted or wholly rejected. Completion remains per operation.
      for(const item of jobs){
        const job={...item,epoch:this.#epoch,guard,deadline:Math.min(guard.deadline,this.clock()+this.maxRateWaitMs)};
        this.#rateQueue.push(job);this.#rateJobs.add(job);this.#rateBytes+=job.bytes;this.metrics.rateAccepted++;
      }
      this.#scheduleRate();
      return {accepted:true,queued:jobs.length};
    };
  };
  // 写动作的串行键：同一个会话（群 / 私聊）一把锁，跨会话互不影响。
  #writeKey(action, params) {
    if (params && typeof params === 'object') {
      if (params.group_id !== undefined && params.group_id !== null) return 'group:' + String(params.group_id);
      if (params.user_id !== undefined && params.user_id !== null && !Array.isArray(params.user_id)) return 'user:' + String(params.user_id);
      if (params.user_id !== undefined) return action;
    }
    return action;
  }
  #scheduleRate() {
    clearTimeout(this.#rateTimer);
    if(this.#closed||this.#rateRunning||!this.#rateQueue.length)return;
    const job=this.#rateQueue[0],now=this.clock();
    const busy=this.#active>=this.maxConcurrent||(this.#profile.actions[job.action].mutates&&this.#mutatingChats.has(this.#writeKey(job.action,job.params)));
    const due=Math.max(this.#lastRateEnd+this.rateLimitIntervalMs,this.#profile.actions[job.action].mutates?this.#lastWrite+this.#nextWriteGapMs:-Infinity);
    // Capacity release wakes this scheduler in dispatch.finally. When occupied,
    // only the absolute queue deadline needs a timer; there is no busy polling.
    const delay=Math.max(0,Math.min(job.deadline-now,busy?job.deadline-now:due-now));
    this.#rateTimer=setTimeout(()=>{void this.#runRate();},delay);
  }
  async #runRate() {
    if(this.#closed||this.#rateRunning)return;
    while(this.#rateQueue.length&&this.#rateQueue[0].deadline<=this.clock()){
      const expired=this.#rateQueue.shift();this.#rateJobs.delete(expired);this.#rateBytes-=expired.bytes;this.metrics.rateExpired++;
    }
    const job=this.#rateQueue[0];if(!job)return;
    const now=this.clock(),mutation=this.#profile.actions[job.action].mutates;
    if(this.#active>=this.maxConcurrent||(mutation&&this.#mutatingChats.has(this.#writeKey(job.action,job.params)))||now-this.#lastRateEnd<this.rateLimitIntervalMs||(mutation&&now-this.#lastWrite<this.#nextWriteGapMs)){this.#scheduleRate();return;}
    this.#rateQueue.shift();this.#rateRunning=true;
    try{
      if(job.epoch!==this.#epoch||this.#closed){this.metrics.rateCancelled++;return;}
      // This is a first dispatch after waiting for capacity, never a retry of an
      // already-submitted operation. Same proof, crash latch and guards apply.
      const response=await this.#dispatch({action:job.action,params:job.params},job.guard);
      if(response.retcode===0)this.metrics.rateCompleted++;else this.metrics.rateFailed++;
    }catch{this.metrics.rateFailed++;}
    // Preparation/confirmation time cannot consume the next operation's gap.
    finally{this.#lastRateEnd=this.clock();this.#rateJobs.delete(job);this.#rateBytes-=job.bytes;this.#rateRunning=false;this.#scheduleRate();}
  }
  // Only a trusted bridge observation can establish identity; no API can set it.
  async #verify(signal, sequence, background = false) {
    const epoch = this.#epoch;
    const proof = await this.#bridge.probe({signal});
    if (signal.aborted || epoch !== this.#epoch || this.#closed) throw new Error('Session changed');
    if (sequence < this.#acceptedProbe) {
      if (background) return null;
      throw new Error('Identity check superseded');
    }
    const nativeSession = this.#authorizationPolicy === 'native-session';
    const authorized = nativeSession
      ? proof?.authenticated === true && proof?.sessionAuthorized === true &&
        typeof proof.uid === 'string' && /^u_[A-Za-z0-9_-]{1,125}$/.test(proof.uid) &&
        (proof.online_known !== true || typeof proof.online === 'boolean')
      : proof?.online === true;
    if (!authorized || typeof proof.sessionId !== 'string' || !proof.sessionId) {
      this.invalidate(); throw new Error('Identity unavailable');
    }
    const identity = this.#profile.acceptIdentity(proof);
    const id = identity?.user_id;
    if (!(typeof id === 'string' && id.length > 0 && id.length <= 256) && !(Number.isSafeInteger(id) && id > 0)) {
      this.invalidate(); throw new Error('Identity unavailable');
    }
    const selfId = String(id);
    if (this.#session && (this.#session !== proof.sessionId || this.#selfId !== selfId ||
        (nativeSession && this.#uid !== proof.uid))) {
      this.invalidate(); throw new Error('Session changed');
    }
    this.#session = proof.sessionId; this.#selfId = selfId;
    this.#sessionAuthorized = nativeSession;
    this.#uid = nativeSession ? proof.uid : undefined;
    this.#onlineKnown = nativeSession ? proof.online_known === true : true;
    this.#online = nativeSession ? this.#onlineKnown && proof.online === true : true;
    this.#verifiedAt=this.clock();
    this.#acceptedProbe = Math.max(this.#acceptedProbe, sequence);
    this.#bridge.identityAccepted?.(proof);
    if (epoch !== this.#epoch || this.#closed) throw new Error('Session changed during event publication commit');
    return identity;
  }
  #receive(event) {
    const isLifecycleDisable = event?.post_type === 'meta_event'
      && event.meta_event_type === 'lifecycle'
      && event.sub_type === 'disable';
    const isStandardEvent = ['message', 'message_sent', 'notice', 'request'].includes(event?.post_type);
    if (!this.#ingressReady() || !event || String(event.self_id) !== this.#selfId || Object.hasOwn(event, 'echo') || (!isStandardEvent && !isLifecycleDisable)) {
      this.metrics.droppedEvents++;
      return;
    }
    const ingressEpoch = this.#epoch, deadline = this.clock() + this.proofMaxAgeMs;
    let incoming;
    try { incoming = structuredClone(event); } catch { this.metrics.droppedEvents++; return; }
    if (!isLifecycleDisable && this.#profile.allowsEvent?.(incoming) === false) { this.metrics.droppedEvents++; return; }
    if ((event.post_type === 'message' || event.post_type === 'message_sent') && event.message_id !== undefined) {
      const key = `${this.#session}:${event.post_type}:${event.message_type}:${event.group_id ?? event.user_id}:${event.message_id}`;
      if (this.#seen.has(key)) { this.metrics.droppedEvents++; return; }
      this.#seen.set(key, true); if (this.#seen.size > 4096) this.#seen.delete(this.#seen.keys().next().value);
    }
    this.metrics.events++;
    // Isolate listeners: a broken subscriber must not break the native callback.
    for (const listener of this.rawListeners('event')) { try {
      // A preceding synchronous listener can invalidate the session. Never
      // relabel this older event with the new epoch or continue its delivery.
      if (ingressEpoch !== this.#epoch || !this.#ingressReady()) break;
      const copy = structuredClone(incoming);
      if (this.#profile.quickOperations && ['message', 'request'].includes(incoming.post_type))
        this.#eventContexts.set(copy, { epoch: ingressEpoch, deadline, event: this.#profile.quickOperations.snapshot(incoming) });
      listener.call(this, copy);
    } catch { this.metrics.failures++; } }
    // 被踢下线事件广播给所有下游（WS/Webhook/独立协议端）后，立即作废当前会话代际
    if (isLifecycleDisable && incoming.reason === 'kicked_offline' && ingressEpoch === this.#epoch) {
      this.invalidate();
    }
  }
  dispatch = async request => { this.metrics.calls++; return this.#dispatch(request); };
  #dispatch = async (request,quickGuard) => {
    let echo;
    let sendObservation, mediaAction, mediaFault, forwardCode;
    const result = (retcode,data=null,wording='') => {
      if (mediaAction) {
        try {
          if (mediaAction === 'get_forward_msg') {
            this.#healthOutbound('FORWARD_READ_RESULT',{action:mediaAction,retcode,
              stage:forwardResultStage(data,retcode,mediaFault),nativeResult:forwardCode});
          } else this.#healthOutbound('MEDIA_READ_RESULT', { action:mediaAction, retcode,
            stage:mediaResultStage(mediaAction, data, retcode, mediaFault) });
        } catch { /* diagnostics never change the response */ }
      }
      // Record the actual public return separately from bridge errors. Never forward params, IDs or echo.
      if (sendObservation) {
        try {
          this.#healthOutbound('OUTBOUND_RESULT', { ...sendObservation, retcode,
            hasMessageId: data?.message_id != null, acceptedWithoutReceipt: data?.accepted_without_receipt === true });
        } catch { /* instrumentation cannot change the result */ }
      }
      return {status:retcode===0?'ok':'failed',retcode,data,...(wording ? {message:wording,wording}:{}),...(echo!==undefined?{echo}:{})};
    };
    const unavailableAction = () => this.#bridge.isReattaching?.()
      ? result(1503, null, 'Bridge reattachment awaiting identity verification; action not submitted')
      : result(1404, null, 'Bridge capability unavailable');
    if(quickGuard&&!this.#quickValid(quickGuard))return result(1503,null,'Quick operation context expired');
    if (!request || typeof request !== 'object' || Array.isArray(request)) return result(1400,null,'Invalid request');
    echo = request.echo;
    const asynchronous = typeof request.action==='string' && request.action.endsWith('_async');
    const rateLimited = typeof request.action==='string' && request.action.endsWith('_rate_limited');
    const requestedAction = asynchronous ? request.action.slice(0,-6) : rateLimited ? request.action.slice(0,-13) : request.action;
    const { actions: ACTIONS, aliases: ALIASES = {}, localActions = {}, validateParams } = this.#profile;
    const action = Object.hasOwn(ALIASES,requestedAction) ? ALIASES[requestedAction] : requestedAction;
    if (typeof action !== 'string' || !Object.hasOwn(ACTIONS,action)) return result(1404,null,'Unsupported action');
    if (!asynchronous && !rateLimited && ['get_message_images','get_message_videos','get_forward_msg'].includes(action)) mediaAction = action;
    if (ACCEPT_WITHOUT_RECEIPT(action) && !asynchronous && !rateLimited) {
      sendObservation = {action, operationId:`out-${this.#epoch}-${++this.#observationSeq}`, bridgeCalled:false};
    }
    if (this.#closed) return result(1503,null,'Service closed');
    const mutation = ACTIONS[action].mutates;
    const nonLatching = this.#profile.nonLatchingActions?.has?.(action) === true;
    const latching = mutation && !nonLatching;
    if (this.#readOnly && mutation) return result(1403, null, 'Service is read-only');
    const outsideScope = params => this.#profile.allowsAction?.(action, params) === false;
    if (outsideScope()) return result(1403, null, 'Action is outside the read-only test group');
    if (asynchronous||rateLimited) {
      let params, bytes;
      try {params=validateParams(action,request.params);bytes=Buffer.byteLength(JSON.stringify(params));} catch {return result(1400,null,'Invalid action parameters');}
      if (outsideScope(params)) return result(1403, null, 'Action is outside the read-only test group');
      if(this.#blocksAction(action,params)) {this.metrics.blocked++;return result(1403,null,'Protected account');}
      if(!LOCAL_ACTIONS.includes(action)&&!Object.hasOwn(localActions,action)&&!this.#bridge.capabilities().includes(action)) return unavailableAction();
      if(this.#freezeOnUnknown&&this.#uncertain&&ACTIONS[action].mutates) return result(1503,null,'Previous action outcome unknown; operator reconciliation required');
      if(rateLimited){
        if(this.#rateJobs.size>=this.maxRatePending||this.#rateBytes+bytes>this.maxRateBytes)return result(1429,null,'Rate queue capacity reached; action not accepted');
        const job={action,params,bytes,epoch:this.#epoch,deadline:this.clock()+this.maxRateWaitMs};
        this.#rateQueue.push(job);this.#rateJobs.add(job);this.#rateBytes+=bytes;this.metrics.rateAccepted++;this.#scheduleRate();
        return {status:'async',retcode:1,data:null,...(echo!==undefined?{echo}:{})};
      }
      if(this.#asyncJobs.size>=this.maxAsyncPending||this.#asyncBytes+bytes>this.maxAsyncBytes) return result(1429,null,'Async capacity reached; action not accepted');
      const job={action,handle:null,bytes,epoch:this.#epoch};
      this.#asyncJobs.add(job);this.#asyncBytes+=bytes;this.metrics.asyncAccepted++;
      job.handle=setImmediate(async()=>{
        job.handle=null;
        try {
          if(this.#closed||job.epoch!==this.#epoch){this.metrics.asyncCancelled++;return;}
          // The same dispatcher revalidates identity, capabilities, rate limits
          // and durable outcome state at execution. No retry or persistence queue.
          const response=await this.#dispatch({action,params});
          if(response.retcode===0)this.metrics.asyncCompleted++;else this.metrics.asyncFailed++;
        } catch {this.metrics.asyncFailed++;}
        finally {this.#asyncJobs.delete(job);this.#asyncBytes-=bytes;}
      });
      return {status:'async',retcode:1,data:null,...(echo!==undefined?{echo}:{})};
    }
    if (action==='get_version_info') return result(0,{app_name:'whale-onebot',app_version:APP_VERSION,protocol_version:'v11',version:APP_VERSION});
    if (action==='get_supported_actions') {
      const available = this.#serviceReady() ? this.#bridge.capabilities() : [];
      const actions = new Set([...LOCAL_ACTIONS, ...Object.keys(localActions), ...available]);
      return result(0, [...actions].filter(name => Object.hasOwn(ACTIONS, name) &&
        this.#profile.allowsAction?.(name) !== false &&
        (!ACTIONS[name].mutates || (!this.#readOnly && (!this.#freezeOnUnknown || !this.#uncertain)))));
    }
    if (action==='can_send_image'||action==='can_send_record') {
      const writable=this.status().online && !this.#readOnly && this.#riskDefenseLevel!=='red' &&
        (!this.#freezeOnUnknown || !this.#uncertain);
      let yes=false;
      if (writable) try {
        const supported = this.#bridge.capabilities();
        const canMessage = ['send_group_msg','send_private_msg','send_msg'].some(name => supported.includes(name) &&
          Object.hasOwn(ACTIONS,name) && this.#profile.allowsAction?.(name)!==false);
        yes=canMessage && this.#bridge.supportsMediaSend?.(action==='can_send_image'?'image':'record')===true;
      } catch { /* unknown is not affirmative */ }
      return result(0,{yes});
    }
    let params;
    try { params=validateParams(action,request.params); } catch { return result(1400,null,'Invalid action parameters'); }
    if (outsideScope(params)) return result(1403, null, 'Action is outside the read-only test group');
    if (Object.hasOwn(localActions,action) && !ACTIONS[action].mutates) return result(0,localActions[action](params));
    if (action === 'get_status' && this.#statusFromBackground) return result(0, this.status());
    if (this.#blocksAction(action,params)) { this.metrics.blocked++; return result(1403,null,'Protected account'); }
    if (action!=='get_login_info' && action!=='get_status' && !this.#bridge.capabilities().includes(action)) return unavailableAction();
    // ★ 严格模式（freezeOnUnknown）才拦写；默认放行（P4：写闸不许因发送状态关闭）。
    if (this.#freezeOnUnknown && this.#uncertain && latching) {
      this.metrics.blocked++;
      return result(1503,null,'Previous action outcome unknown; operator reconciliation required');
    }
    // ★ 2026-11-19：写锁从「全局一把」改成「按会话一把」。
    //   原来是 `#mutating` 一个布尔：A 群在等 QQ 回执时，B/C/D 群的所有写都被 1429 挡掉，
    //   最长挡满整个等待窗口 ⇒ 多群同时活跃就像卡死。同群仍然串行（保序 + 防重复），跨群并行。
    const writeKey = mutation ? this.#writeKey(action, params) : '';
    const isLightState = mutation && LIGHT_STATE_ACTIONS.has(action);
    const isHeavyRead = !mutation && HEAVY_NATIVE_READ_ACTIONS.has(action);
    if (this.#active >= this.maxConcurrent || (mutation && !isLightState && this.#mutatingChats.has(writeKey))) {
      return result(1429, null, 'Busy; action not submitted');
    }
    let dispatchNow = this.clock();
    if (isHeavyRead) {
      if (this.maxConcurrentHeavyReads > 0 && this.#activeHeavyReads >= this.maxConcurrentHeavyReads) {
        this.metrics.riskBlocked++;
        return result(1429, null, `Native read concurrency cap reached (${this.maxConcurrentHeavyReads})`);
      }
      if (this.heavyReadMaxPerMinute > 0) {
        const readCap = Math.max(4, Math.floor(this.heavyReadMaxPerMinute * this.#effectiveRateScale()));
        this.#heavyReadMinute = this.#heavyReadMinute.filter((t) => dispatchNow - t < 60_000);
        if (this.#heavyReadMinute.length >= readCap) {
          this.metrics.riskBlocked++;
          return result(1429, null, `Native read rate cap reached (${readCap}/min)`);
        }
        this.#heavyReadMinute.push(dispatchNow);
      }
    }
    if (mutation) {
      const antiRiskPre = this.#checkAntiRiskWrite(action, params, writeKey, dispatchNow);
      if (antiRiskPre.blocked) return result(antiRiskPre.retcode, null, antiRiskPre.wording);
    }
    if (mutation && !isLightState) {
      const lastRef = Math.max(this.#lastWrite, this.#lastPaceAt);
      if (this.maxWritePaceWaitMs > 0 && this.#nextWriteGapMs > 0) {
        // 真实时钟并发发信时统一串行预约节拍槽位，防止 Promise.all 并发绕过间隔或撞窗 1429
        const deadline = dispatchNow + this.maxWritePaceWaitMs;
        let releasePace;
        const prevPace = this.#writePaceChain;
        this.#writePaceChain = new Promise((resolve) => { releasePace = resolve; });
        try {
          await prevPace;
          while (!this.#closed) {
            dispatchNow = this.clock();
            const ref = Math.max(this.#lastWrite, this.#lastPaceAt);
            const remain = Math.ceil(this.#nextWriteGapMs - (dispatchNow - ref));
            if (remain <= 0) break;
            if (dispatchNow + remain > deadline) {
              return result(1429, null, 'Busy; action not submitted');
            }
            await new Promise((resolve) => {
              const t = setTimeout(resolve, Math.min(remain, 500));
              t.unref?.();
            });
          }
          if (this.#closed) return result(1503, null, 'Service closed');
          if (this.#active >= this.maxConcurrent || this.#mutatingChats.has(writeKey)) {
            return result(1429, null, 'Busy; action not submitted');
          }
          dispatchNow = this.clock();
          const antiRiskPost = this.#checkAntiRiskWrite(action, params, writeKey, dispatchNow);
          if (antiRiskPost.blocked) return result(antiRiskPost.retcode, null, antiRiskPost.wording);
          this.#lastPaceAt = dispatchNow;
        } finally {
          releasePace();
        }
      } else if (dispatchNow - lastRef < this.#nextWriteGapMs) {
        return result(1429, null, 'Busy; action not submitted');
      }
    }
    this.#active++; if (mutation && !isLightState) this.#mutatingChats.add(writeKey); if (isHeavyRead) this.#activeHeavyReads++;
    const controller=new AbortController();
    this.#controllers.add(controller);
    const abortQuick=()=>controller.abort();
    quickGuard?.signal?.addEventListener('abort',abortQuick,{once:true});
    const capabilityWithdrawn = Symbol('capability-withdrawn');
    let timer, submitted=false, timedOut=false, reading=false, persistenceFailed=false, operationPromise;
    // Only a local bridge can positively identify the pre-nudge window. IPC or
    // other bridges that report no phase retain their unknown-outcome semantics.
    let nudgePreparing = false;
    const epoch=this.#epoch;
    const probeSequence=++this.#probeSequence;
    let verifying=true;
    const hasMediaSegment = Array.isArray(params?.message) &&
      params.message.some(seg => seg && ['image', 'record', 'video'].includes(seg.type));
    let mediaSubmittedToNative = false;
    let antiRiskRecorded = false;
    const commitWriteAccounting = () => {
      if (antiRiskRecorded || !mutation) return;
      antiRiskRecorded = true;
      const writeTs = this.clock();
      if (!isLightState) {
        this.#lastWrite = writeTs;
        this.#rollNextWriteGap();
      }
      this.#recordAntiRiskWrite(action, params, writeKey, writeTs);
    };
    try {
      const operation=async()=>{
        const identity=await this.#verify(controller.signal,probeSequence);
        verifying=false;
        if (controller.signal.aborted || epoch!==this.#epoch) throw new Error('Cancelled');
        if(quickGuard&&!this.#quickValid(quickGuard))throw new BridgeError('STALE_QUICK_OPERATION','Quick operation context expired',{retcode:1503});
        if(action==='get_login_info') return identity;
        if(action==='get_status') return this.status();
        if (!this.#bridge.capabilities().includes(action)) return capabilityWithdrawn;
        if(mutation) {
          // A non-latching write (light social action) still counts as submitted
          // for pacing but never leaves a crash latch behind.
          if(latching) {
            try { this.outcomeStore?.begin(action); }
            catch (error) {
              if (this.#freezeOnUnknown) { persistenceFailed=true; this.#uncertain=true; throw error; }
              // 放宽模式：记录写不下去不该变成「这条消息不发」，只记账继续。
              this.metrics.outcomeRecordFailed = (this.metrics.outcomeRecordFailed ?? 0) + 1;
            }
          }
          submitted = true;
          // 含媒体发送延后到 onBeforeSubmit（真正提交原生 sendMsg 前一刻）再记配额与去重，
          // 防止媒体下载/转码失败白耗配额与污染去重表；普通文本/写动作立即记账。
          if (!hasMediaSegment) commitWriteAccounting();
        }
        else reading=true;
        // ★ D290：提交前打点 OUTBOUND_ATTEMPT；「发送类」判定复用 ACCEPT_WITHOUT_RECEIPT 集合语义。
        //   只打点：不新增 await、不改超时、不改重试。
        if (sendObservation) sendObservation.bridgeCalled = true;
        if (ACCEPT_WITHOUT_RECEIPT(action)) this.#healthOutbound('OUTBOUND_ATTEMPT', { action, mutation, latching, submitted, epoch, operationId:sendObservation?.operationId });
        const data=await this.#bridge.call(action,params,{signal:controller.signal,
          ...(action.endsWith('_poke') ? { onNudgePreparing: active => { nudgePreparing = active; } } : {}),
          ...(hasMediaSegment?{onBeforeSubmit:()=>{mediaSubmittedToNative=true;commitWriteAccounting();}}:{}),
          ...(quickGuard?{shouldSubmit:()=>this.#quickValid(quickGuard)}:{})});
        if(hasMediaSegment) commitWriteAccounting();
        if(controller.signal.aborted || epoch!==this.#epoch) throw new Error('Session changed');
        return data;
      };
      const mediaReadTimeout = this.timeoutMs >= 5000
        ? (MEDIA_VIDEO_READ_ACTIONS.has(action)
          ? Math.max(this.timeoutMs, 45000)
          : (MEDIA_READ_ACTIONS.has(action) ? Math.max(this.timeoutMs, 25000) : this.timeoutMs))
        : this.timeoutMs;
      const baseTimeout = hasMediaSegment ? Math.max(this.timeoutMs, 35000) : mediaReadTimeout;
      const operationTimeout=quickGuard?Math.max(1,Math.min(baseTimeout,quickGuard.deadline-this.clock())):baseTimeout;
      operationPromise=operation();
      const data=await Promise.race([operationPromise,new Promise((_,reject)=>{timer=setTimeout(()=>{timedOut=true;controller.abort();reject(new Error('Deadline'));},operationTimeout);})]);
      if (data === capabilityWithdrawn) return unavailableAction();
      if(submitted && latching)this.outcomeStore?.confirmed();
      // ★ D290：发送成功（native 已接受）记 OUTBOUND_OK；全量 action 同步上报 ACTION_OBSERVED 供长期行为监测。
      if (ACCEPT_WITHOUT_RECEIPT(action)) this.#healthOutbound('OUTBOUND_OK', { action, mutation, latching, epoch, operationId:sendObservation?.operationId });
      this.#healthOutbound('ACTION_OBSERVED', { action, ok: true, retcode: 0, mutation, reading });
      return result(0,data??null);
    } catch (error) {
      this.metrics.failures++;
      if (mediaAction) mediaFault = timedOut ? 'TIMEOUT' : error?.code;
      if (mediaAction==='get_forward_msg' && error instanceof BridgeError && Number.isSafeInteger(error.nativeResult) &&
          Math.abs(error.nativeResult)<1e9) forwardCode=error.nativeResult;
      // ★ D290：发送类失败记 OUTBOUND_FAIL。上报的是**失败现场可得的错误码**：优先 native retcode，
      //   其次按「是否已提交」退到 1504（结果未知）/1503（未提交）。最终给运行端的 OneBot retcode
      //   仍由下面各分支决定 —— 打点不参与、不改任何返回码与控制流。
      if (ACCEPT_WITHOUT_RECEIPT(action)) this.#healthOutbound('OUTBOUND_FAIL', {
        operationId:sendObservation?.operationId, bridgeRetcode:error?.retcode ?? null,
        action, mutation, latching, submitted, reading, timedOut,
        aborted: controller.signal.aborted === true,
        epoch,
        code: String(error?.retcode ?? (submitted ? 1504 : 1503)),
        nativeCode: String(error?.code ?? error?.name ?? ''),
        nativeResult: error?.nativeResult ?? null,
        outcome: String(error?.outcome ?? '')
      });
      if (error?.nativeResult === 1006507 || error?.nativeResult === 1006501) {
        this.#healthOutbound('NATIVE_REJECTED_SIGNAL', {
          action, mutation, reading, epoch,
          nativeResult: error.nativeResult,
          code: String(error.nativeResult)
        });
      }
      this.#healthOutbound('ACTION_OBSERVED', {
        action,
        ok: false,
        operationId:sendObservation?.operationId,
        retcode: Number(error?.retcode ?? (sendObservation ? (submitted ? 1504 : 1503) : (timedOut ? 1502 : 1500))),
        nativeResult: error?.nativeResult ?? null,
        nativeCode: String(error?.code ?? error?.name ?? ''),
        mutation,
        reading
      });
      if(persistenceFailed)return result(1503,null,'Action was not submitted because its outcome record could not be saved');
      if(!submitted&&quickGuard&&!this.#quickValid(quickGuard))return result(1503,null,'Quick operation context expired');
      if(!submitted&&error instanceof BridgeError&&error.code==='STALE_QUICK_OPERATION')return result(1503,null,'Quick operation context expired');
      if(reading && timedOut && epoch===this.#epoch)
        return result(1502,null,'Native query did not complete');
      // An action-scoped read failure must not revoke the session or cancel
      // an unrelated write. Never expose native or adapter error text.
      if(reading && !timedOut && !controller.signal.aborted && epoch===this.#epoch &&
          error instanceof BridgeError && ['not_started','rejected'].includes(error.outcome)) {
        const wording=READ_FAILURES.get(error.retcode);
        if(wording)return result(error.retcode,null,wording);
      }
      // 严守 P4：含图片/表情/语音/视频的发送若在准备阶段（尚未真正调用 sendMsg）即失败或超时，
      // 绝不走 ACCEPT_WITHOUT_RECEIPT 伪造 retcode=0 假成功，必须把真实失败返回给调用方。
      if (hasMediaSegment && !mediaSubmittedToNative) {
        if (latching) { try { this.outcomeStore?.confirmed(); } catch {} }
        const code = error instanceof BridgeError && [1400, 1403, 1404, 1500, 1502, 1503].includes(error.retcode)
          ? error.retcode
          : (timedOut ? 1502 : 1400);
        return result(code, null, timedOut ? 'Media preparation timed out before submission' : 'Media preparation failed before submission');
      }
      if(submitted && !timedOut && error instanceof BridgeError && ['not_started','rejected'].includes(error.outcome)) {
        if (latching) {
          try{this.outcomeStore?.confirmed();}catch{this.metrics.outcomeRecordFailed=(this.metrics.outcomeRecordFailed??0)+1;return result(1504,null,'Outcome record could not be cleared; action outcome unknown');}
        }
        const code=[1400,1403,1404,1500,1502,1503].includes(error.retcode)?error.retcode:1500;
        return result(code,null,error.outcome==='rejected'?'Native operation rejected':'Action was not submitted');
      }
      // Unconfirmed nudge is not an accepted outgoing message. It is also non-latching:
      // an absent acknowledgment must not freeze the entire conversation or invalidate the session.
      if (nudgePreparing) return result(timedOut ? 1502 : 1503, null, 'Nudge not submitted');
      if (submitted && action.endsWith('_poke')) {
        this.metrics.unknownOutcomes++; this.metrics.lastUnknownAction=action; this.metrics.lastUnknownLatching=false;
        return result(1504,null,'Nudge outcome unknown; do not retry automatically');
      }
      if (submitted && !timedOut && !controller.signal.aborted && epoch === this.#epoch &&
          error instanceof BridgeError && error.outcome === 'unknown') {
        // 结果未知：只记账。**发送类动作永不冻结**（P4）；严格模式只对非发送类写动作关闸。
        if (this.#freezeOnUnknown && latching && !ACCEPT_WITHOUT_RECEIPT(action)) {
          this.#uncertain = true;
          this.#cancelQueued(job => ACTIONS[job.action].mutates);
        }
        this.metrics.unknownOutcomes++;this.metrics.lastUnknownAction=action;this.metrics.lastUnknownLatching=!!latching;
        // P4：发送类动作按「已接受」回给运行端（附 null id），不再回 1504。
        if (ACCEPT_WITHOUT_RECEIPT(action)) { this.metrics.acceptedWithoutReceipt=(this.metrics.acceptedWithoutReceipt??0)+1; if (latching) { try{this.outcomeStore?.confirmed();}catch{} } return result(0,{message_id:null,accepted_without_receipt:true}); }
        return result(1504, null, 'Action outcome unknown; do not retry automatically');
      }
      if (this.#authorizationPolicy === 'native-session' && !verifying && epoch === this.#epoch && (submitted || reading)) {
        // A missing action result is not evidence that the native authentication
        // binding died. Explicit bridge invalidation still revokes it immediately.
        if (submitted) {
          // 默认只记账不冻结；严格模式才关闸。
          this.metrics.unknownOutcomes++;this.metrics.lastUnknownAction=action;this.metrics.lastUnknownLatching=!!latching;
          if (ACCEPT_WITHOUT_RECEIPT(action)) { this.metrics.acceptedWithoutReceipt=(this.metrics.acceptedWithoutReceipt??0)+1; if (latching) { try{this.outcomeStore?.confirmed();}catch{} } return result(0,{message_id:null,accepted_without_receipt:true}); }
          return result(1504,null,'Action outcome unknown; do not retry automatically');
        }
        return result(timedOut?1502:1503,null,'Native query did not complete');
      }
      if (submitted && ACCEPT_WITHOUT_RECEIPT(action)) {
        this.metrics.unknownOutcomes++;this.metrics.lastUnknownAction=action;this.metrics.lastUnknownLatching=!!latching;
        this.metrics.acceptedWithoutReceipt=(this.metrics.acceptedWithoutReceipt??0)+1;
        if (latching) { try{this.outcomeStore?.confirmed();}catch{} }
        return result(0,{message_id:null,accepted_without_receipt:true});
      }
      if (this.#authorizationPolicy === 'native-session') this.metrics.lastActionFailure = action;
      else if (epoch===this.#epoch && !(verifying && probeSequence<this.#acceptedProbe)) this.invalidate();
      if(submitted) {
        // 默认只记账不冻结；严格模式只对**非发送类**写动作关闸（发送类已在上面的 ACCEPT 分支返回）。
        if (this.#freezeOnUnknown && latching && !ACCEPT_WITHOUT_RECEIPT(action)) this.#uncertain=true;
        this.metrics.unknownOutcomes++;this.metrics.lastUnknownAction=action;this.metrics.lastUnknownLatching=!!latching;
        return result(1504,null,'Action outcome unknown; do not retry automatically');
      }
      if(action==='get_status') return result(0,this.#authorizationPolicy === 'native-session' ? this.status() : {online:false,good:false});
      // P4：发送类动作**没提交出去**时，我们确知「没发」——回「未提交(1503)」，不回「未知(1504)」。
      // 未知状态会让运行端写 outbox.state='unknown' → held → 后续消息全被挡住。
      if (!submitted && ACCEPT_WITHOUT_RECEIPT(action)) return result(1503,null,'Action was not submitted');
      return result(timedOut?1504:1503,null,timedOut?'Bridge timed out':this.#authorizationPolicy === 'native-session'?'Native session authorization unavailable':'Verified account is not online');
    } finally {
      clearTimeout(timer);
      quickGuard?.signal?.removeEventListener('abort',abortQuick);
      controller.abort();
      this.#controllers.delete(controller);
      if (mutation && !isLightState) {
        if (submitted && antiRiskRecorded) this.#lastWrite = this.clock();
        this.#mutatingChats.delete(writeKey);
      }
      const release=()=>{
        this.#active--;
        if (isHeavyRead && this.#activeHeavyReads > 0) this.#activeHeavyReads--;
        this.#scheduleRate();
      };
      // A timeout ends the client request, but a probe or native operation
      // that ignores cancellation still occupies a concurrency slot.
      if(timedOut){
        void operationPromise.then(release,release);
        this.#scheduleRate();
      } else release();
    }
  };
}
