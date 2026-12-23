// 发送队列：所有对 QQ 的出站消息都经过这里。
// - 每会话串行（sendChain），真人化间隔（随机区间 + 按字数附加）
// - 分钟/小时限频（超限直接拒绝，工具会把错误告诉模型）
// - Markdown → 纯文本、QQ 硬长度切分、CQ 转义
// - 发出的每一条记进 ChatStore（self=true，供下一次运行当"自己的发言"）
import { createHash } from 'node:crypto';
import { getConfig, DEFAULT_CONFIG } from '../core/config.js';
import { isAppChatKey, defaultChannelTransport } from '../core/channel-transport.js';
import { sleep, sleepAbortable, randInt, createSendChain, formatClockTime, todayKey, evaluateNightMode } from '../core/util.js';
import { mdToPlain, splitForQQ } from '../llm/md-to-plain.js';
import { shapeBubbles, splitTwoStageReply } from '../llm/bubble-shape.js';
import { isBotSleepingNow } from '../features/mood-engine.js';
import { DATA_DIR } from '../core/config.js';
import { assertCanSend, chatAllowed } from '../core/access.js';
import { isTimeActive } from '../core/time-gate.js';
import { platformToolAllowed, privateFileMaxKiB } from '../core/platform-gates.js';
import { preparePrivateTextFile, privateTextFileError } from './private-text-file.js';
import { displayNameOf } from '../core/display-name.js';
import { createLogger } from '../core/logger.js';
import { reportAgentHealthError } from '../core/health-reporter.js';
import { computeChronemicsDelay, shouldAbortStaleSend } from '../core/group-dynamics.js';

const log = createLogger('sender');
// 连续多少次发送失败才喊人：1 次可能是偶发，3 次基本就是通道坏了。
const SEND_STREAK_ALERT = 3;

/**
 * 把正文里的 @昵称 展开成 text / at 段。只接受唯一命名的成员；重名、找不到、
 * 像邮箱/URL 里的 @ 一律保持原文。返回 null 表示没有任何可替换的 mention。
 * members: [{ userId, name }]，调用方负责把群名片与备注显示名都放进来。
 */
export function buildMentionParts(text, members = []) {
  const source = String(text ?? '');
  const owners = new Map();
  for (const member of Array.isArray(members) ? members : []) {
    const name = String(member?.name ?? '').trim();
    const userId = String(member?.userId ?? '').trim();
    if (!name || !/^\d+$/.test(userId)) continue;
    const key = name.toLowerCase();
    const ids = owners.get(key) || new Set();
    ids.add(userId);
    owners.set(key, ids);
  }
  const candidates = [...owners.entries()]
    .filter(([, ids]) => ids.size === 1)
    .map(([key, ids]) => ({ key, name: key, userId: [...ids][0] }))
    .sort((a, b) => b.name.length - a.name.length);
  if (!candidates.length) return null;

  const parts = [];
  let cursor = 0;
  let changed = false;
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] !== '@') continue;
    const prev = source[i - 1] || '';
    // 邮箱/URL 里的 @ 不转（a@b.com、https://x/@user）；中文正文里的“你好@张三”照转。
    if (prev && /[A-Za-z0-9._%+/-]/.test(prev)) continue;
    let matched = null;
    for (const candidate of candidates) {
      const end = i + 1 + candidate.name.length;
      if (end > source.length) continue;
      if (source.slice(i + 1, end).toLowerCase() !== candidate.key) continue;
      const after = source[end] || '';
      // 不能把“@张三丰”里的“张三”当成 mention（项目 isAtMe 同款边界）；邮箱的
      // “张三@qq.com”也不能把 qq 拆成 at。宁可少一个提醒，也不 @ 错人。
      if (after && /[A-Za-z0-9_.\u3400-\u9fff]/u.test(after)) continue;
      matched = { ...candidate, end };
      break;
    }
    if (!matched) continue;
    if (i > cursor) parts.push({ type: 'text', text: source.slice(cursor, i) });
    parts.push({ type: 'at', qq: matched.userId });
    cursor = matched.end;
    i = matched.end - 1;
    changed = true;
  }
  if (!changed) return null;
  if (cursor < source.length) parts.push({ type: 'text', text: source.slice(cursor) });
  return parts;
}

function expandMemberNames(members = []) {
  const out = [];
  for (const member of Array.isArray(members) ? members : []) {
    const userId = String(member?.userId || '');
    const raw = String(member?.name || '').trim();
    if (!userId || !raw) continue;
    out.push({ userId, name: raw });
    const display = displayNameOf(userId, raw);
    if (display && display !== raw) out.push({ userId, name: display });
  }
  return out;
}

function mentionMembersFor(store, chatKey) {
  if (typeof store?.memberNames !== 'function') return [];
  return expandMemberNames(store.memberNames(chatKey, { limit: 10000 }) || []);
}

function directoryMembersFrom(list) {
  return expandMemberNames((Array.isArray(list) ? list : []).map((member) => ({
    userId: member?.user_id ?? member?.userId ?? '',
    name: member?.card || member?.nickname || member?.name || ''
  })));
}

// 限频回退值统一取自 DEFAULT_CONFIG，杜绝"代码默认 80 / 回退值 8 / UI 回退 8"三处打架。
const DEFAULT_MAX_PER_MINUTE = DEFAULT_CONFIG.send.maxPerMinute;
const DEFAULT_MAX_PER_HOUR = DEFAULT_CONFIG.send.maxPerHour;

function connectionSnapshot(client) {
  return { socket: client?.socket, account: client?.selfId, epoch: client?.connectionEpoch };
}

function sameConnection(client, snapshot) {
  return client?.socket === snapshot.socket && client?.selfId === snapshot.account
    && client?.connectionEpoch === snapshot.epoch;
}

function readyForDelayedAction(client, snapshot) {
  return client?.connected !== false && client?.dualVerified !== false && sameConnection(client, snapshot);
}

function readReceiptsEnabled(ar) {
  return ar?.enabled !== false && ar?.autoReadReceipt?.enabled !== false;
}

/**
 * 按证据给一次发送失败定性（重试判定与 outbox 记账必须同一口径）。
 *   definite  —— 能证明请求没被对方收到（连不上/解析不了/网络不可达），可以安全重试、按 failed 记账；
 *   uncertain —— 可能已经投递（超时、连接被重置、socket hang up、协议端 5xx），绝不自动重试，按 unknown 记账。
 * undici 的外层 message 恒为 "fetch failed"，真因在 cause 上，所以以 cause 为准 ——
 * 拿外层 message 当依据会把"连接被拒"误判成"结果未知"，于是该重试的永远不重试、
 * 还会被记成 critical 未知写入挂在"待处理"里（人工只能 resolveHeld 丢掉它）。
 */
const PRE_CONNECT = new Set(['ECONNREFUSED','ENOTFOUND','EAI_AGAIN','EHOSTUNREACH','ENETUNREACH']);
export function classifyTransportFailure(error) {
  // 远端 wording、嵌套异常和聚合消息都可能提及连接错误，不能按字符串授权重复写入。
  const code = error?.cause?.code ?? error?.code;
  const status = Number(error?.httpStatus ?? error?.status);
  const uncertain = error?.outcome === 'unknown' || Number(error?.retcode) === 1504
    || (status >= 500 && status < 600) || error?.name === 'TimeoutError'
    || [error?.code,code].some(v => ['EPIPE','ECONNRESET','ETIMEDOUT','UND_ERR_SOCKET'].includes(v));
  const definite = !uncertain && error?.retcode == null && error?.httpStatus == null && error?.status == null
    && error?.name !== 'AbortError' && error?.code !== 'LOCAL_ACCOUNT_GUARD' && !error?.authFailure
    && PRE_CONNECT.has(code) && (error?.code == null || error.code === code);
  const outcome = uncertain ? 'unknown' : definite || error?.outcome === 'failed' || error?.beforeWrite === true ? 'failed' : 'unknown';
  return { evidence: String(code ?? ''), definite, uncertain, outcome };
}

/** 被禁言时报给模型的错误文案（模型当轮可见，可直接决定"先不发言"）。 */
function muteError(untilTs) {
  if (!untilTs) return '本群全员禁言中，本轮先不发言';
  // 只写 HH:MM:SS 会让模型以为"今天就能发"：QQ 禁言最长 30 天，跨天时必须带上日期
  // （2026-09-26 审查：25 小时后的解禁时间被写成"预计 09:12:33 解除"）
  // ⚠️ 日期与时刻必须同一口径（都是上海时区，2026-10-09 审查）：原来用 getMonth()/getDate()
  // 取的是**宿主机本地时区**的日期，而 formatClockTime 固定按 Asia/Shanghai 格式化 ——
  // 部署在 TZ=UTC 的机器上，北京 0-8 点之间两者差一天，解禁日期会报错一天。
  const dayKey = todayKey(untilTs);
  const sameDay = dayKey === todayKey();
  const [, mm, dd] = dayKey.split('-');
  const when = sameDay
    ? formatClockTime(untilTs)
    : `${Number(mm)}月${Number(dd)}日 ${formatClockTime(untilTs)}`;
  return `本群禁言中（预计 ${when} 解除），本轮先不发言`;
}

/**
 * 禁言错误统一带 code：上层（工具收口）据此把它当"预期内失败"，不记进异常面板。
 * 被禁言期间每轮都会撞上，记成异常只会把控制台刷满。
 */
function mutedError(untilTs) {
  const error = new Error(muteError(untilTs));
  error.code = 'GROUP_MUTED';
  return error;
}

// QQ 的群禁言最长 30 天；这里放宽到 365 天，只拦"明显不是秒级时间戳"的值。
// 单位一旦被误读（有的实现给毫秒），拿原值比较就等于从此不再发言 —— 宁可漏拦
// （回到交给 QQ 服务端兜底的老行为），不可误封。超限值按未禁言处理，并留一行日志。
const MUTE_MAX_AHEAD_SEC = 365 * 24 * 3600;
/**
 * 1 / true 这种"标志位"形态：OneBot v11 没规定 group_all_shut 的单位，
 * NapCat 等实现回的是"是否全员禁言"的布尔/标志位。它是"禁言中、解除时间未知"，
 * 必须与"秒级时间戳"区别对待 —— 直接当秒级时间戳比大小的话 1 <= now → 永远拦不住，
 * 就退化成原来"发出后吃 result=120"的老行为（2026-09-26 审查）。
 * 返回 'flag' 表示标志位，0 表示没禁言，正数表示解禁秒级时间戳。
 */
export function muteMark(raw, nowSec) {
  if (raw === true || raw === 1 || raw === '1' || raw === 'true') return 'flag';
  const shut = Number(raw || 0);
  if (!Number.isFinite(shut) || shut <= nowSec) return 0;
  if (shut > nowSec + MUTE_MAX_AHEAD_SEC) {
    log.warn('[send] 禁言时间戳超出常识范围（>365 天），按未禁言处理:', raw);
    return 0;
  }
  return shut;
}

function muteUntilMs(raw, nowSec) {
  const shut = muteMark(raw, nowSec);
  if (shut === 'flag') return 0;              // 标志位没有解禁时间，交给下面单独判定
  if (!shut) return 0;
  return shut * 1000;                         // 超限值由 muteMark 一处兜住（超限即返回 0）
}

/**
 * 人类化首条延迟（纯函数，便于单测，不依赖墙钟）。
 * 未开启或 replyDelay 关闭时返回 null（调用方回退到普通 #gap）。
 */
export function leadDelayFor(humanize, parts) {
  const h = humanize;
  if (h?.enabled !== true || h?.replyDelay?.enabled === false) return null;
  const n = (Array.isArray(parts) ? parts : []).reduce((sum, part) => sum + String(part || '').length, 0);
  const min = Math.max(0, Math.min(30000, Number(h?.replyDelay?.minMs) || 0));
  const max = Math.max(min, Math.min(30000, Number(h?.replyDelay?.maxMs) || min));
  const perChar = Math.max(0, Math.min(200, Number(h?.replyDelay?.perCharMs) || 0));
  const cap = Math.max(max, Math.min(60000, Number(h?.replyDelay?.capMs) || 8000));
  const base = min + Math.random() * (max - min) + n * perChar;
  return Math.min(cap, Math.max(0, Math.round(base)));
}

export class SendQueue {
/**
   * 送达之后的记账：把自己发出去的话写进库 + 通知 onSent。
   * 这些都是**发送成功之后**的副作用，失败绝不能把一次已经送达的发送改判成失败：
   * 文本/贴纸/语音/拍一拍/表情五条路径的 appendSelf + onSent 都在 Promise.allSettled
   * 的链里，任一处抛错都会被汇总成 failed → 告诉模型「发送失败」→ 模型重发 →
   * 群里出现两条一样的消息（2026-10-04 全面复审 P3 实测：stub appendSelf 抛 disk full，
   * sendCalls=1、outbox=sent，却上报 toolOutcome=发送失败）。
   * 写不进去的账留给人工核对，这里只记日志。
   */
  #afterSent(run) {
    try {
      // 刻意写成 run.call(null)：ops scan 按「标识符(」收集调用点，直接写 run( 会把参数名
      // 当成一个未定义的全局函数报出来（2026-10-04 全面复审）。
      return run.call(null);
    } catch (error) {
      log.warn('[sender] 消息已送达但记账失败（该条仍算已发出，不会上报失败）:', error?.message ?? error);
      return null;
    }
  }

  /**
   * 送达后记账要用的「被引用消息的作者」。**这一步已经在 send() 成功之后**，所以库读也必须
   * 自己兜住：findByMid 抛错（磁盘/库损坏这类不受 busy_timeout 管的错）会让整条 promise
   * reject → sendTextBatch 把这条记成 failed → 模型以为没发出去、重发 → 群里两条一样的消息。
   * 与 #afterSent 同源的漏兜（2026-10-05 全审：三处 findByMid 都在兜底之外）。
   */
  #replyTarget(chatKey, options) {
    const at = String(options.atUserId || '');
    if (at || options.replyToMessageId == null) return at;
    try {
      const replied = this.store.findByMid(chatKey, options.replyToMessageId);
      if (replied && !replied.self) return String(replied.senderId || '');
    } catch (error) {
      log.warn('[sender] 消息已送达，但查被引用消息失败（这条按无引用记账）:', error?.message ?? error);
    }
    return at;
  }

  constructor({ onebot, store, onSent = null, onIncident = null, flow = null, platform = 'qq' }) {
    this.flow = flow;
    this.platform = platform;
    this.onebot = onebot;
    this.store = store;
    this.onSent = onSent;
    this.onIncident = typeof onIncident === 'function' ? onIncident : () => {};
    this.chains = new Map();      // chatKey -> enqueue fn
    // 外发健康：连续失败达到阈值就喊一声（2026-11-24，12:17 那次"能收不能发"六小时没人知道）。
    // 面板的「运行日志」区读的就是 agent 的 stdout/stderr，所以这里打一行就等于让用户在启动页看见。
    this.sendHealth = { streak: 0, lastError: '', lastOkAt: 0, lastFailAt: 0, alerted: false };
    this.minuteTimes = new Map(); // chatKey -> [ts]
    this.hourTimes = new Map();   // chatKey -> [ts]
    // P1 防风控：全账号跨会话速率桶 + 10 分钟相似文案去重记录 + 夜间作息前后台同步态
    this.globalMinuteTimes = [];
    this.globalHourTimes = [];
    this.crossChatDedup = new Map(); // normalizedText -> Map<chatKey, ts>
    this.cooldown1504Until = new Map(); // chatKey -> ts（1504 回执超时后单会话冷静退避 60s）
    this._readQueue = new Map(); // chatKey -> { messageId, connection }（全局串行逐群已读 FIFO）
    this._readQueueRunning = false;
    this.rejectedGroupTexts = new Map(); // 仅存同轮同目标被明确拒绝的文本摘要，不存正文
    this._lastSleepPresence = null;
    this.mentionCache = new Map(); // chatKey -> { at, members }（协议端成员名单，10 分钟缓存）
    this.mentionDirectoryPending = new Map(); // chatKey -> Promise
  }

  async #refreshMentionDirectory(chatKey) {
    if (this.mentionDirectoryPending.has(chatKey)) return this.mentionDirectoryPending.get(chatKey);
    const [kind, id] = String(chatKey).split(':');
    if (kind !== 'group' || typeof this.onebot?.getGroupMemberList !== 'function') {
      this.mentionCache.set(chatKey, { at: Date.now(), members: [] });
      return;
    }
    const task = (async () => {
      let timer = null;
      try {
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('成员名单获取超时')), 4000);
        });
        const list = await Promise.race([this.onebot.getGroupMemberList(id), timeout]);
        this.mentionCache.set(chatKey, { at: Date.now(), members: directoryMembersFrom(list) });
      } catch (error) {
        // 不是所有协议端都支持/允许拉完整群成员；失败就只退回消息表里的发言人，
        // 不能因为成员名单接口不可用而让回复发不出去。
        log.warn(`[sender] ${chatKey} 拉取群成员名单失败，@昵称 仅使用最近发言人:`, error?.message ?? error);
        this.mentionCache.set(chatKey, { at: Date.now(), members: [] });
      } finally {
        if (timer) clearTimeout(timer);
        this.mentionDirectoryPending.delete(chatKey);
      }
    })();
    this.mentionDirectoryPending.set(chatKey, task);
    return task;
  }

  async #mentionMembersFor(chatKey) {
    let recent = [];
    try {
      recent = mentionMembersFor(this.store, chatKey);
    } catch (error) {
      // 成员表读失败只放弃这次 @ 展开，纯文本仍要照常发出去。
      log.warn('[sender] 读取成员表失败，本次不展开 @昵称:', error?.message ?? error);
    }
    const cached = this.mentionCache.get(chatKey);
    if (!cached || Date.now() - cached.at > 10 * 60 * 1000) {
      await this.#refreshMentionDirectory(chatKey);
    }
    const directory = this.mentionCache.get(chatKey)?.members || [];
    // buildMentionParts 会按名字去重；这里保留两份，让“最近发言人”和完整名单互相兜底。
    return [...recent, ...directory];
  }

  #chain(chatKey) {
    if (!this.chains.has(chatKey)) this.chains.set(chatKey, createSendChain());
    return this.chains.get(chatKey);
  }

  // 群禁言纯懒检测（2026-12-13 Q4 拍板）：
  // 不再每 60 秒在发消息前主动连调 get_group_member_info + get_group_info（协议端查单人会全群扫描造成常态读风暴）；
  // 改为由两路被动信号维护缓存：① 收到 group_ban 通知实时写入/解除；② 真正发送撞上 result=120 / retcode 120 时自动写入 5 分钟冷却缓存。
  #muteCache = new Map(); // chatKey -> { muted: boolean, untilTs: number, checkedAt: number }

  /** 被动写入或解除某群的禁言状态（由 group_ban notice 或撞 120 拒发触发）。 */
  noteGroupBan(groupId, durationSec = 0, { lift = false } = {}) {
    const gid = String(groupId || '').trim();
    if (!gid) return;
    const chatKey = `group:${gid}`;
    const now = Date.now();
    if (lift) {
      this.#muteCache.delete(chatKey);
      return;
    }
    const sec = Number(durationSec) || 0;
    const untilTs = sec > 0 ? now + sec * 1000 : now + 5 * 60_000;
    this.#muteCache.set(chatKey, { muted: true, untilTs, checkedAt: now });
  }

  async #assertNotMuted(chatKey) {
    if (!chatKey.startsWith('group:')) return;
    const cached = this.#muteCache.get(chatKey);
    if (!cached || !cached.muted) return;
    const now = Date.now();
    if (cached.untilTs === 0 || cached.untilTs > now) {
      this.flow?.mark('sendBlocked');
      throw mutedError(cached.untilTs);
    }
    // 已到解禁时间：自动清除旧缓存，放行下一次正常发言
    this.#muteCache.delete(chatKey);
  }

  #checkRate(chatKey, textForDedup = '') {
    try { return this.#reserveRate(chatKey, textForDedup); }
    catch (error) {
      this.flow?.mark('sendBlocked');
      throw error;
    }
  }

  #reserveRate(chatKey, textForDedup) {
    const now = Date.now();
    const fullCfg = getConfig();
    const cfg = fullCfg.send || {};
    const night = evaluateNightMode(fullCfg, now);
    // 2026-12-18：单会话 1504 回执超时后冷静退避 60 秒，避免 13 秒内连续撞发双 1504
    const cd1504 = this.cooldown1504Until.get(chatKey) || 0;
    if (cd1504 > now) {
      const waitSec = Math.max(1, Math.ceil((cd1504 - now) / 1000));
      const msg = `该会话刚出现发送回执超时（1504），冷静保护中（还剩 ${waitSec}s），暂不连发`;
      reportAgentHealthError({ code: 'AGENT_SEND_BLOCKED', platform: this.platform, ruleId: 'cooldown1504', snapshot: { chatKey }, detail: msg });
      throw new Error(msg);
    }
    const minute = (this.minuteTimes.get(chatKey) || []).filter((t) => now - t < 60000);
    const hour = (this.hourTimes.get(chatKey) || []).filter((t) => now - t < 3600000);
    const baseMaxPerMin = Math.max(1, Number(cfg.maxPerMinute) || DEFAULT_MAX_PER_MINUTE);
    const maxPerMinute = night.active ? Math.min(baseMaxPerMin, night.maxPerMinute) : baseMaxPerMin;
    const maxPerHour = Math.max(1, Number(cfg.maxPerHour) || DEFAULT_MAX_PER_HOUR);
    if (minute.length >= maxPerMinute) {
      const msg = night.active
        ? `夜间模式安全线保护（每分钟最多 ${maxPerMinute} 条），请稍后再发`
        : `发送频率超限（单会话每分钟最多 ${maxPerMinute} 条），请等一会再发`;
      reportAgentHealthError({ code: 'AGENT_SEND_BLOCKED', platform: this.platform, ruleId: night.active ? 'nightSendRateMinute' : 'sendRateMinute', snapshot: { chatKey }, detail: msg });
      throw new Error(msg);
    }
    if (hour.length >= maxPerHour) {
      const msg = `发送频率超限（单会话每小时最多 ${maxPerHour} 条）`;
      reportAgentHealthError({ code: 'AGENT_SEND_BLOCKED', platform: this.platform, ruleId: 'sendRateHour', snapshot: { chatKey }, detail: msg });
      throw new Error(msg);
    }
    // P1 全局跨会话安全速率桶 + 夜间模式隐藏安全线（每分钟 <=3 条，全局 <=10 条）
    const rawGMin = Number(cfg.globalMaxPerMinute);
    const rawGHr = Number(cfg.globalMaxPerHour);
    const gMinCap = night.active
      ? (Number.isFinite(rawGMin) && rawGMin > 0 ? Math.min(rawGMin, night.globalMaxPerMinute) : night.globalMaxPerMinute)
      : rawGMin;
    const gHrCap = night.active
      ? (Number.isFinite(rawGHr) && rawGHr > 0 ? Math.min(rawGHr, night.globalMaxPerHour) : night.globalMaxPerHour)
      : rawGHr;
    this.globalMinuteTimes = this.globalMinuteTimes.filter((t) => now - t < 60000);
    this.globalHourTimes = this.globalHourTimes.filter((t) => now - t < 3600000);
    if (Number.isFinite(gMinCap) && gMinCap > 0 && this.globalMinuteTimes.length >= gMinCap) {
      const msg = night.active
        ? `夜间模式安全线保护（全局每分钟最多 ${gMinCap} 条），请稍后再发`
        : `全账号发信频次触顶（跨群每分钟最多 ${gMinCap} 条，防风控保护），请稍后再发`;
      reportAgentHealthError({ code: 'AGENT_SEND_BLOCKED', platform: this.platform, ruleId: night.active ? 'nightGlobalRateMinute' : 'globalSendRateMinute', snapshot: { chatKey }, detail: msg });
      throw new Error(msg);
    }
    if (Number.isFinite(gHrCap) && gHrCap > 0 && this.globalHourTimes.length >= gHrCap) {
      const msg = night.active
        ? `夜间模式安全线保护（夜间全局最多 ${gHrCap} 条），已压低频次`
        : `全账号发信频次触顶（跨群每小时最多 ${gHrCap} 条，防风控保护）`;
      reportAgentHealthError({ code: 'AGENT_SEND_BLOCKED', platform: this.platform, ruleId: night.active ? 'nightGlobalRateHour' : 'globalSendRateHour', snapshot: { chatKey }, detail: msg });
      throw new Error(msg);
    }
    // P1 跨群 10 分钟相似文案去重闸门（防止群发营销特征触发风控）
    const dedupTargets = Number(cfg.dedupMaxTargets);
    const dedupWindowMs = Math.max(60_000, Number(cfg.dedupWindowMs) || 600_000);
    const normText = String(textForDedup || '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 240);
    if (Number.isFinite(dedupTargets) && dedupTargets >= 2 && normText.length >= 6) {
      let seenChats = this.crossChatDedup.get(normText);
      if (seenChats) {
        for (const [k, ts] of seenChats) {
          if (now - ts >= dedupWindowMs) seenChats.delete(k);
        }
        if (!seenChats.size) this.crossChatDedup.delete(normText);
      }
      if (seenChats && !seenChats.has(chatKey) && seenChats.size >= dedupTargets - 1) {
        const msg = `触发跨群防群发去重保护（10 分钟内相同内容已发送至 ${seenChats.size} 个不同会话），本次自动跳过`;
        reportAgentHealthError({ code: 'AGENT_SEND_BLOCKED', platform: this.platform, ruleId: 'crossChatDedup', snapshot: { chatKey }, detail: msg });
        throw new Error(msg);
      }
      if (!seenChats) {
        seenChats = new Map();
        this.crossChatDedup.set(normText, seenChats);
        if (this.crossChatDedup.size > 512) {
          this.crossChatDedup.delete(this.crossChatDedup.keys().next().value);
        }
      }
      seenChats.set(chatKey, now);
    }
    minute.push(now);
    hour.push(now);
    this.minuteTimes.set(chatKey, minute);
    this.hourTimes.set(chatKey, hour);
    this.globalMinuteTimes.push(now);
    this.globalHourTimes.push(now);
  }

  /**
   * P1 防风控行为闭环（2026-12-18 升级为全局串行 FIFO 逐群点读队列）：
   * - 活跃周期内不放弃任何群的监听与已读；
   * - 同一个群排队期间多次来消息只保留最新 messageId（合并去重）；
   * - 全局严格按先后顺序一个群一个群依次标已读，切群之间插入拟人查看间隔（2.2~5.5s，夜间 4.5~9.0s），
   *   消除多群同时并发发 mark_msg_as_read 导致的非人类特征与 CANCELLED 报错。
   */
  scheduleAutoReadReceipt(chatKey, messageId, { silentAbsorb = false } = {}) {
    if (!messageId || typeof this.onebot?.markMessageRead !== 'function') return false;
    const fullCfg = getConfig();
    const ar = fullCfg.antiRisk || {};
    if (!readReceiptsEnabled(ar)) {
      this._readQueue.clear();
      return false;
    }
    if (this.onebot.connected === false || this.onebot.dualVerified === false) return false;
    const isPrivate = String(chatKey || '').startsWith('private:');
    const night = evaluateNightMode(fullCfg);
    const baseProb = silentAbsorb
      ? Number(ar.autoReadReceipt?.silentAbsorbProb ?? 0.4)
      : Number(isPrivate ? (ar.autoReadReceipt?.privateProb ?? 1.0) : (ar.autoReadReceipt?.groupProb ?? 0.85));
    const prob = night.active ? baseProb * night.probScale : baseProb;
    if (Math.random() > Math.max(0, Math.min(1, prob))) return false;
    const key = String(chatKey || messageId);
    this._readQueue.set(key, { messageId, connection: connectionSnapshot(this.onebot) });
    if (this._readQueue.size > 128) {
      this._readQueue.delete(this._readQueue.keys().next().value);
    }
    if (!this._readQueueRunning) {
      void this.#drainReadQueue();
    }
    return true;
  }

  async #drainReadQueue() {
    if (this._readQueueRunning) return;
    this._readQueueRunning = true;
    let processedCount = 0;
    try {
      while (this._readQueue.size > 0) {
        const firstEntry = this._readQueue.entries().next().value;
        if (!firstEntry) break;
        const [chatKey, item] = firstEntry;
        this._readQueue.delete(chatKey);
        const fullCfg = getConfig();
        const ar = fullCfg.antiRisk || {};
        if (!readReceiptsEnabled(ar)) { this._readQueue.clear(); break; }
        if (!readyForDelayedAction(this.onebot, item.connection)) continue;
        const night = evaluateNightMode(fullCfg);
        const minMs = Math.max(300, Number(ar.autoReadReceipt?.minDelayMs) || 1200);
        const maxMs = Math.max(minMs, Number(ar.autoReadReceipt?.maxDelayMs) || 3800);
        // 第一个群等待拟人阅读延迟；切换到下一个群时插入「切群间隔」（像真人依次点进不同群）
        const waitMs = processedCount === 0
          ? randInt(minMs, maxMs)
          : (night.active ? randInt(4500, 9000) : randInt(2200, 5500));
        await new Promise((resolve) => {
          const t = setTimeout(resolve, waitMs);
          t.unref?.();
        });
        // 旧计时器不能取走新连接的同群项。新项留在队里，按自己的延迟出队。
        if (!readReceiptsEnabled(getConfig().antiRisk)) { this._readQueue.clear(); break; }
        if (!readyForDelayedAction(this.onebot, item.connection)) continue;
        const newer = this._readQueue.get(chatKey);
        let midToRead = item.messageId;
        if (newer && sameConnection(this.onebot, newer.connection)) {
          midToRead = newer.messageId;
          this._readQueue.delete(chatKey);
        }
        try {
          await this.onebot.markMessageRead(midToRead);
        } catch { /* 已读失败不影响主流程 */ }
        processedCount += 1;
      }
    } finally {
      this._readQueueRunning = false;
    }
  }

  /**
   * P1 防风控行为闭环：联动 mood-engine 唯一睡眠真源（默认累计在线 16h 清醒 / 7h 休眠，也支持 clock 钟点模式），
   * 低频切换在线/离开状态，打破 24×7 机械在线曲线。
   */
  async syncSleepPresence(nowDate = new Date()) {
    const cfg = getConfig() || {};
    const ar = cfg.antiRisk || {};
    if (ar.enabled === false || ar.sleepPresence?.enabled === false) return { changed: false, sleeping: false };
    const sleepState = isBotSleepingNow(DATA_DIR, nowDate.getTime(), cfg);
    const sleeping = sleepState.sleeping === true;
    if (this._lastSleepPresence === sleeping) return { changed: false, sleeping, mode: sleepState.mode };
    this._lastSleepPresence = sleeping;
    if (typeof this.onebot?.call === 'function') {
      // OneBot set_online_status: status=10(在线)/30(离开)
      await this.onebot.call('set_online_status', { status: sleeping ? 30 : 10, ext_status: 0, battery_status: 0 }, 8000).catch(() => {});
    }
    return { changed: true, sleeping, mode: sleepState.mode };
  }

  #gap(text, isLast, voice) {
    const cfg = getConfig().send;
    const min = Math.max(200, Number(cfg.minGapMs) || 1000);
    const max = Math.max(min, Number(cfg.maxGapMs) || 3000);
    if (isLast) return 0;
    // 角色卡自己的节奏优先：猫娘/损友不该等跟技术宅一样久。只在开了人类化时生效。
    const pause = voice?.pauseMs;
    if (getConfig().humanize?.enabled === true && Array.isArray(pause) && pause.length === 2) {
      const vmin = Math.max(0, Math.min(30000, Number(pause[0]) || 0));
      const vmax = Math.max(vmin, Math.min(30000, Number(pause[1]) || vmin));
      // 200ms 是绝对下限（与下面普通路径同款）：voice-profiles 写 [0,0] 不能造成零间隔连发刷屏
      return Math.max(200, randInt(vmin, vmax));
    }
    // byLengthMs 的 0 是合法值（"不按字数附加延迟"，控制台那个框 min="0"）——
    // 用 `|| 20` 会把它吞掉，界面上填了 0、实际每条仍按 20ms/字延迟（2026-10-08 审查）。
    const perChar = Number(cfg.byLengthMs);
    const byLength = Math.min(8000, String(text || '').length * (Number.isFinite(perChar) ? Math.max(0, perChar) : 20));
    return Math.min(15000, Math.max(min, randInt(min, max) * 0.5 + byLength * 0.5));
  }

  /**
   * 人类化首条延迟：按本批总字数模拟"看完再打字"，不改变后续气泡的间隔。
   * 未开启时返回 null（调用方回退到原来的 #gap），保证升级前后发送节奏逐字一致。
   */
  #leadDelay(parts) {
    return leadDelayFor(getConfig().humanize, parts);
  }

  /**
   * 私聊「正在输入…」（群聊没有这个能力，协议端侧会 no-op）。开关 send.typingIndicator
   * 默认开；纯装饰，任何失败（协议端不支持、超时）都吞掉，绝不影响本次发送。
   */
  async #signalTyping(kind, id, options) {
    if (kind !== 'private') return;
    if (getConfig().send?.typingIndicator === false) return;
    if (typeof this.onebot?.setInputStatus !== 'function') return;
    try {
      await this.onebot.setInputStatus('private', id, true, options?.signal);
    } catch { /* 输入状态只是装饰 */ }
  }

  /**
   * 记录外发健康。连续 SEND_STREAK_ALERT 次失败只喊一次（恢复时再喊一次），
   * 免得刷屏；但绝不静默 —— 静默正是"进程活着、面板写着已登录、消息全发不出去"的成因。
   */
  #noteSendResult(ok, error) {
    const health = this.sendHealth;
    if (ok) {
      health.streak = 0;
      health.lastError = '';
      health.lastOkAt = Date.now();
      if (health.alerted) {
        health.alerted = false;
        log.warn('[sender] ✓ 外发已恢复（连续失败链中断，消息重新发得出去）');
      }
      return;
    }
    health.streak += 1;
    health.lastFailAt = Date.now();
    health.lastError = String(error?.message ?? error ?? '').slice(0, 160);
    if (health.streak >= SEND_STREAK_ALERT && !health.alerted) {
      health.alerted = true;
      log.warn(`[sender] ⚠ 连续 ${health.streak} 次发送失败，机器人现在发不出任何消息。`
        + `最近原因：${health.lastError || '未知'}。`
        + '（看这条就去查协议端身份/通道，别以为它还在正常工作）');
    }
  }

  async #deliver(chatKey, options, payload, send, onUnknown, queuedConnection) {
    // 路线 A 虚拟本地渠道（app:* / local:*）：直接投递至 ChannelTransportRegistry，不依赖 OneBot
    if (isAppChatKey(chatKey)) {
      const id = this.store.beginSend(chatKey, options.runId, payload);
      try {
        const data = await defaultChannelTransport.deliver(chatKey, payload);
        try { this.store.finishSend(id, { messageId: data?.message_id }); } catch {}
        this.#noteSendResult(true);
        return data;
      } catch (err) {
        try { this.store.finishSend(id, { error: err?.message ?? err, outcome: 'failed' }); } catch {}
        throw err;
      }
    }
    await this.#assertNotMuted(chatKey);
    if (queuedConnection && !sameConnection(this.onebot, queuedConnection)) {
      this.flow?.mark('sendBlocked', { runId: options.runId });
      throw Object.assign(new Error('排队期间连接或身份已变化，未提交'), { beforeWrite: true });
    }
    // gameScoped：只由群游戏管理器对"本局在册玩家"设置（access.assertCanSend 里放宽 allow.private）
    assertCanSend(chatKey, options.signal, { gameScoped: options.gameScoped === true });
    const id = this.store.beginSend(chatKey, options.runId, payload);
    const trace = { chat: chatKey, opId: id, runId: options.runId };
    const connection = connectionSnapshot(this.onebot);
    try {
      let data = null;
      for (let attempt = 1; ; attempt += 1) {
        const started = Date.now();
        try {
          // submit 仅表明调用适配器，并非对端已接收。重试沿用同一匿名操作序号。
          this.flow?.mark('submit', { ...trace, attempt });
          data = await send();
          this.flow?.mark('protocolReturn', { ...trace, attempt, durationMs: Date.now() - started });
          this.flow?.receipt(trace, data);
          break;
        } catch (error) {
          if (error?.retcode != null) this.flow?.mark('protocolReject', { ...trace, attempt, durationMs: Date.now() - started });
          // 只有"能证明请求没被对方收到"的错误才自动重试（definite）；
          // 超时、连接被重置、socket hang up、协议端 5xx 都可能发生在"对方已经收下并发出去了"之后——
          // 重发会让群里出现两条一样的消息，而 outbox 只记一条，人工核对也看不到重复。
          const { definite, uncertain } = classifyTransportFailure(error);
          if (attempt >= 2 || !definite || uncertain || options.signal?.aborted) throw error;
          log.info('[sender] 请求未建连，1.5 秒后复核发送条件，最多重试一次');
          // 等待要可中止；中止后必须抛**第一次的 definite 错误**，不能抛 AbortError ——
          // 后者会被归类为 unknown，把一个可安全重试的"确定未送达"变成人工核对阻塞。
          try {
            await sleepAbortable(1500, options.signal);
            await this.#assertNotMuted(chatKey);
            assertCanSend(chatKey, options.signal, { gameScoped: options.gameScoped === true });
            if (!readyForDelayedAction(this.onebot, connection)) throw error;
          } catch {
            throw error;
          }
          if (options.signal?.aborted) throw error;
        }
      }
      try {
        this.store.finishSend(id, { messageId: data?.message_id });
      } catch (accountingError) {
        this.flow?.mark('accountingError', trace);
        // 消息**已经送达**（上面拿到 data 就是证据）。记账失败绝不能改判成"发送失败"再抛出去 ——
        // 那会让模型以为没发出去而重发，群里就多一条一模一样的内容（2026-10-04 全面复审 P3）。
        // 该行留在 sending，控制台"未知写入"里能人工核对 —— 这本来就是 sending 状态的用途。
        log.warn('[sender] 消息已送达但 outbox 记账失败（该行留在 sending，待人工核对）:',
          accountingError?.message ?? accountingError);
      }
      this.#noteSendResult(true);
      return data;
    } catch (error) {
      // 命中腾讯群禁言拒发（result=120 / retcode 120）时自动写入懒禁言缓存，避免连续重撞
      const emsg = String(error?.message ?? error);
      if (Number(error?.retcode) === 1504 || /\bretcode\s*[=:]\s*1504\b|MEDIA_SEND_UNCONFIRMED|Action outcome unknown/i.test(emsg)) {
        this.cooldown1504Until.set(chatKey, Date.now() + 60_000);
      }
      if (chatKey.startsWith('group:')) {
        if (Number(error?.retcode) === 120 || /\bresult\s*=\s*120\b|\bretcode\s*[=:]\s*120\b|禁言|shut\s*up/i.test(emsg)) {
          this.noteGroupBan(chatKey.slice('group:'.length), 300);
        }
      }
      // 记账口径与重试判定一致：能证明没送达的算 failed（可被"重试失败批次"捞回来），
      // 其余算 unknown（持有待人工核对）。以前只看 error.outcome —— 那只在 OneBotActionError 上有，
      // 裸 fetch 失败永远落进 unknown：一次"连接被拒"会被记成 critical 未知写入、回复静默丢失。
      const { outcome } = classifyTransportFailure(error);
      if (outcome === 'unknown') onUnknown?.();
      this.flow?.mark('sendError', trace);
      if (outcome === 'unknown') this.flow?.mark('sendUnknown', trace);
      try {
        this.store.finishSend(id, {
          error: String(error?.message ?? error ?? '') || 'Send failed without detail',
          outcome
        });
      } catch (accountingError) {
        this.flow?.mark('accountingError', trace);
        // 与成功路径同口径（2026-10-04 复审修的是成功路径，失败路径是漏网之鱼，2026-10-06 复审 P3）：
        // 记账失败只记日志、原错误照抛 —— 否则真实错误被 sqlite 错误顶掉、incident 整段跳过、
        // 本该记 failed 自动重试的 definite 失败被升级成"未知写入"人工核对。
        log.warn('[sender] 发送失败后 outbox 记账也失败（该行留在 sending，待人工核对）:',
          accountingError?.message ?? accountingError);
      }
      try {
        const incident = this.onIncident(error, {
          source: 'sender',
          platform: this.platform,
          category: 'external_write',
          severity: outcome === 'unknown' ? 'critical' : 'error',
          outcome,
          chatKey,
          operationId: id,
          details: { type: payload?.type || 'unknown', runId: options.runId || '' }
        });
        if (incident && error && typeof error === 'object') error.incidentCaptured = true;
      } catch { /* 异常记录失败不能改变原发送结果 */ }
      this.#noteSendResult(false, error);
      // 仅当未配置 onIncident 或未能成功捕获时才走独立兜底，消除与 incident-pilot.sqlite 双写重复
      if (!error?.incidentCaptured) {
        reportAgentHealthError({
          code: 'AGENT_SEND_FAIL',
          platform: this.platform,
          ruleId: 'senderFinalFail',
          snapshot: { chatKey, outcome, type: String(payload?.type || 'unknown') },
          detail: `发送失败(${outcome})：${String(error?.message ?? error).slice(0, 180)}`
        });
      }
      throw error;
    }
  }

  /**
   * 发送一批文本消息（一条或多条）。
   * options: { replyToMessageId, atUserId, preserveCode }
   * 返回 { sent: [{text, messageId}], failed: [{text, error}] }；全部失败时抛错。
   */
  async sendTextBatch(chatKey, messages, options = {}) {
    const connection = connectionSnapshot(this.onebot);
    const [kind, id] = String(chatKey).split(':');
    if (kind !== 'group' && kind !== 'private') throw new Error(`非法会话 key：${chatKey}`);
    const list = Array.isArray(messages) ? messages : [messages];
    if (!list.length) throw new Error('消息列表为空');
    const humanizeCfg = getConfig().humanize;
    // 气泡整形只作用于"人格回复"（send_message 路径传 persona:true）。
    // 日报/群游戏结算/管理员简报/插件代发这类系统文本有自己的格式，按卡的每条字数硬拆只会拆坏。
    // 整形在 Markdown 转换之前做：代码围栏、URL、行内代码还在原文里，拆分器能整段保护它们。
    const casualPunc = humanizeCfg?.casualPunctuation !== false && options.persona === true;
    const perChatPersona = getConfig()?.personaPerChat?.[chatKey] || {};
    const maxBubblesOverride = Number(perChatPersona.maxBubbles) > 0
      ? Number(perChatPersona.maxBubbles)
      : (options.voice?.maxBubbles ?? humanizeCfg?.shape?.maxBubbles);
    let shaped = humanizeCfg?.enabled === true && humanizeCfg?.shape?.enabled !== false
      && options.persona === true
      ? shapeBubbles(list, {
        maxBubbles: maxBubblesOverride,
        maxChars: options.voice?.maxChars ?? humanizeCfg?.shape?.maxChars,
        casualPunctuation: casualPunc,
        serious: options.serious === true
      })
      : list;
    let twoStagePauseMs = 0;
    if (humanizeCfg?.enabled === true && humanizeCfg?.twoStageReply !== false && options.persona === true) {
      const two = splitTwoStageReply(shaped, { enabled: true, serious: options.serious === true });
      shaped = two.bubbles;
      twoStagePauseMs = two.twoStagePauseMs || 0;
    }
    const hardSplitAt = Number(getConfig().send?.hardSplitAt) || 0;
    const parts = [];
    for (const m of shaped) {
      const plain = mdToPlain(String(m ?? ''), { preserveCode: options.preserveCode === true });
      if (!plain) continue;
      // 最后防线：任何上游畸形路径漏下来的 "[object Object]" 到这儿直接拦掉，
      // 用户永远不该在 QQ 里看到这串字符。全被拦 → 下方抛"消息内容为空"回给模型。
      if (/^\[object Object\]$/.test(plain)) continue;
      if (hardSplitAt > 0 && plain.length > hardSplitAt) parts.push(...splitForQQ(plain, hardSplitAt));
      else parts.push(plain);
    }
    if (!parts.length) throw new Error('消息内容为空');
    // 显式 atUserId 优先；只有正文里真的出现 @ 才查成员表并展开成 at 段。
    // [layer: core] 已绑定回复对象后，不再把正文里提到的其他机器人转成第二个真实 @。
    const mentionMembers = kind === 'group' && !options.atUserId && !options.replyToMessageId && !options.literalMentions && parts.some((text) => text.includes('@'))
      ? await this.#mentionMembersFor(chatKey) : [];

    const chain = this.#chain(chatKey);
    const promises = [];
    let batchUncertain = false;
    const gdCfg = getConfig().groupDynamics || {};
    const useChronemics = humanizeCfg?.enabled === true
      && humanizeCfg?.replyDelay?.enabled !== false
      && gdCfg.enabled !== false
      && gdCfg.chronemicsEnabled !== false
      && options.persona === true;
    const isPrivate = kind === 'private';

    for (let i = 0; i < parts.length; i++) {
      const text = parts[i];
      const rejectKey = this.platform === 'qq' && kind === 'group' && options.runId
        ? createHash('sha256').update(JSON.stringify([String(options.runId), chatKey, text,
          i === 0 ? String(options.replyToMessageId ?? '') : '', i === 0 ? String(options.atUserId ?? '') : ''])).digest('hex') : '';
      let preTypingMs = 0;
      let typingMs = 0;
      if (useChronemics) {
        const timing = computeChronemicsDelay({
          bubbleText: text,
          bubbleIndex: i,
          inboundEntries: options.inboundEntries || [],
          isPrivate,
          isDirect: options.isDirect === true,
          sticky: options.sticky === true,
          serious: options.serious === true,
          arousal: Number(options.arousal) || 0,
          humanizeCfg
        });
        const padDelayScale = Number.isFinite(Number(options.padDelayScale)) && Number(options.padDelayScale) > 0
          ? Math.max(0.5, Math.min(2.0, Number(options.padDelayScale)))
          : 1.0;
        preTypingMs = Math.round(timing.preTypingMs * padDelayScale);
        typingMs = Math.round(timing.typingMs * padDelayScale);
      } else {
        // 兼容未开三段式延迟的旧路径
        const lead = i === 0 ? this.#leadDelay(parts) : null;
        typingMs = i === 0 ? (lead ?? 0) : this.#gap(text, false, options.voice);
      }
      if (i === 1 && twoStagePauseMs > 0) {
        preTypingMs = Math.max(preTypingMs, twoStagePauseMs);
      }
      const mentionParts = mentionMembers.length && text.includes('@')
        ? buildMentionParts(text, mentionMembers) : null;
      promises.push(chain(async () => {
        if (batchUncertain) throw Object.assign(new Error('上一段投递结果未知，本批剩余内容未提交'), {outcome:'unknown'});
        assertCanSend(chatKey, options.signal, { gameScoped: options.gameScoped === true });
        if (options.runId && this.store.hasUncertainEffects(options.runId)) throw new Error('Previous send delivery is uncertain');
        if (rejectKey && this.rejectedGroupTexts.get(rejectKey) > Date.now()) {
          this.flow?.mark('sendBlocked', { runId: options.runId });
          throw Object.assign(new Error('本轮相同群消息已被拒绝，本次未重复提交'), {code:'REPEAT_REJECTED_TEXT', beforeWrite:true});
        }
        this.#checkRate(chatKey, text);
        // ★ 三段式拟人时序：先走完阅读/发现延迟（此时不亮「正在输入…」），进入打字阶段才亮「正在输入…」
        if (preTypingMs > 0) await sleepAbortable(preTypingMs, options.signal);
        if (i === 0 && gdCfg.enabled !== false && gdCfg.preSendAbortEnabled !== false && options.persona === true && options.sinceTs) {
          const check1 = shouldAbortStaleSend(this.store, chatKey, {
            sinceTs: options.sinceTs, isPrivate, isDirect: options.isDirect === true
          });
          if (check1.abort) {
            this.flow?.mark('sendBlocked', { runId: options.runId });
            log.info(`[sender] ${chatKey} 发前中止（阅读期过时）：${check1.reason}`);
            return { text, messageId: null, abortedStale: true, at: formatClockTime(Date.now()) };
          }
        }
        if (sameConnection(this.onebot, connection)) await this.#signalTyping(kind, id, options);
        if (typingMs > 0) await sleepAbortable(typingMs, options.signal);
        // 发前最后 100ms 二次过时检查（仅群聊未直呼场景）
        if (i === 0 && gdCfg.enabled !== false && gdCfg.preSendAbortEnabled !== false && options.persona === true && options.sinceTs) {
          const check2 = shouldAbortStaleSend(this.store, chatKey, {
            sinceTs: options.sinceTs, isPrivate, isDirect: options.isDirect === true
          });
          if (check2.abort) {
            this.flow?.mark('sendBlocked', { runId: options.runId });
            log.info(`[sender] ${chatKey} 发前 100ms 中止（打字期过时）：${check2.reason}`);
            return { text, messageId: null, abortedStale: true, at: formatClockTime(Date.now()) };
          }
        }
        const data = await this.#deliver(chatKey, options, { type: 'text', text }, () => (
          mentionParts
            ? this.onebot.sendRichText(kind, id, mentionParts, {
              replyToMessageId: i === 0 ? options.replyToMessageId : null,
              signal: options.signal
            })
            : this.onebot.sendText(kind, id, text, {
              replyToMessageId: i === 0 ? options.replyToMessageId : null, // 引用挂在第一条上：回的就是那条
              atUserId: i === 0 ? options.atUserId : null,
              signal: options.signal
            })
        ), () => { batchUncertain = true; }, connection).catch(error => {
          if (rejectKey && Number(error?.retcode) === 1500 && classifyTransportFailure(error).outcome === 'failed') {
            this.rejectedGroupTexts.delete(rejectKey);
            this.rejectedGroupTexts.set(rejectKey, Date.now() + 5 * 60_000);
            if (this.rejectedGroupTexts.size > 256) this.rejectedGroupTexts.delete(this.rejectedGroupTexts.keys().next().value);
          }
          throw error;
        });
        const ts = Date.now();
        let targetUserId = this.#replyTarget(chatKey, options);
        if (!targetUserId && kind === 'private') targetUserId = String(id);
        this.#afterSent(() => {
          const storedText = (typeof options.archiveText === 'string' && options.archiveText.trim())
            ? options.archiveText
            : text;
          this.store.appendSelf(chatKey, {
          text: storedText,
          ts,
          mid: data?.message_id ?? null,
          targetUserId,
          // 引擎私聊（群游戏的 game-secret）由调用方指定 eventKind：发送端是首次写库者，
          // 落库时就得是正确的类型，不能等 ingest 回显（按 mid 幂等、不会回填；2026-09-29 审查 P0）
          eventKind: options.eventKind || 'message'
          });
        this.onSent?.({ chatKey, text, messageId: data?.message_id ?? null });
        });        return { text, messageId: data?.message_id ?? null, at: formatClockTime(ts) };
      }));
    }

    const settled = await Promise.allSettled(promises);
    const sent = [];
    const failed = [];
    for (let i = 0; i < settled.length; i++) {
      const r = settled[i];
      if (r.status === 'fulfilled') sent.push(r.value);
      // 带上 index 和原文：调用方需要知道"哪一条"失败了（才能重发或告知模型）。
      // 原先 failed 里只有 error，没有任何定位信息。
      else failed.push({ index: i, text: parts[i], error: String(r.reason?.message ?? r.reason) });
    }
    // ★ 同轮零额外调用延迟追补（Afterthought）：闲聊非严肃场景、主回复成功发出后 6~15s 补发一条短句
    const afterthought = String(options.afterthought || '').trim();
    if (!failed.length && afterthought && sent.length > 0 && !sent.every((s) => s.abortedStale)
      && options.persona === true && options.serious !== true && !options.isAfterthought
      && gdCfg.enabled !== false && gdCfg.afterthoughtEnabled !== false) {
      const delayMs = randInt(6000, 15000);
      const timer = setTimeout(() => {
        if (options.signal?.aborted || !readyForDelayedAction(this.onebot, connection)) return;
        const current = getConfig().groupDynamics;
        if (current?.enabled === false || current?.afterthoughtEnabled === false) return;
        this.sendTextBatch(chatKey, [afterthought], {
          signal: options.signal,
          persona: true,
          isAfterthought: true,
          isDirect: options.isDirect === true,
          sticky: true,
          serious: false,
          sinceTs: Date.now()
        }).catch((err) => {
          log.warn(`[sender] ${chatKey} 延迟追补发送跳过:`, err?.message ?? err);
        });
      }, delayMs);
      timer.unref?.();
    }
    // 部分成功也要让调用方知道：原先只在"全败"时抛错，部分成功会静默丢消息
    if (failed.length > 0) {
      const detail = failed.map((f) => `第${f.index + 1}条「${String(f.text).slice(0, 20)}」：${f.error}`).join('；');
      if (sent.length === 0) {
        // 组合出来的新错误必须继承原始错误码：上层（工具收口）靠 code 区分"预期内失败"
        // （如 GROUP_MUTED 本群禁言）与真事故。失败原因一致时才继承，混着不同原因就不猜。
        const codes = new Set(settled
          .filter((r) => r.status === 'rejected' && r.reason?.code)
          .map((r) => r.reason.code));
        const error = new Error(detail);
        if (batchUncertain) error.outcome = 'unknown';
        if (codes.size === 1) error.code = [...codes][0];
        throw error;
      }
      log.warn(`[sender] 部分发送失败（${failed.length}/${parts.length}）：${detail}`);
    }
    return { sent, failed };
  }

  /** 发一张「聊天记录」卡片（合并转发）。nodes 格式见 onebot.sendForwardMsg。 */
  sendForwardCard(chatKey, nodes, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      if (options.runId && this.store.hasUncertainEffects(options.runId)) throw new Error('Previous send delivery is uncertain');
      this.#checkRate(chatKey);
      const data = await this.#deliver(chatKey, options, { type: 'forward', nodes: nodes.length }, () => this.onebot.sendForwardMsg(kind, id, nodes, {
        signal: options.signal
      }));
      const ts = Date.now();
      let targetUserId = this.#replyTarget(chatKey, options);
      if (!targetUserId && kind === 'private') targetUserId = String(id);
      this.#afterSent(() => {
        this.store.appendSelf(chatKey, {
          text: `[聊天记录卡片]${nodes.length}条`,
          ts,
          mid: data?.message_id ?? null,
          targetUserId,
          eventKind: 'message'
        });
        this.onSent?.({ chatKey, text: '[聊天记录卡片]', messageId: data?.message_id ?? null });
      });
      return { message_id: data?.message_id ?? null };
    });
  }

  /** 发送一个收藏表情（独立气泡）。 */
  sendSticker(chatKey, sticker, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      // 与 sendTextBatch 同一道防线：上一次发送结果 unknown（超时/5xx）时停止后续发送，
      // 避免"不知道发没发出去"的消息与表情/拍一拍叠加出多笔 unknown 记账。
      if (options.runId && this.store.hasUncertainEffects(options.runId)) throw new Error('Previous send delivery is uncertain');
      this.#checkRate(chatKey);
      await this.#signalTyping(kind, id, options); // 私聊发表情前同样先亮输入状态
      await sleep(randInt(600, 1500)); // 发表情前真人式的短暂停顿
      const data = await this.#deliver(chatKey, options, { type: 'sticker', id: sticker.id }, () => this.onebot.sendSticker(kind, id, sticker.url, {
        replyToMessageId: options.replyToMessageId ?? null,
        atUserId: options.atUserId ?? null,
        signal: options.signal
      }));
      const ts = Date.now();
      let targetUserId = this.#replyTarget(chatKey, options);
      if (!targetUserId && kind === 'private') targetUserId = String(id);
      this.#afterSent(() => {
        this.store.appendSelf(chatKey, {
        text: `[表情包:${sticker.desc || sticker.localNote || sticker.id}]`,
        ts,
        mid: data?.message_id ?? null,
        targetUserId,
        eventKind: 'message'
        });
      this.onSent?.({ chatKey, text: `[表情包]`, messageId: data?.message_id ?? null, sticker: sticker.id });
      });      return { message_id: data?.message_id ?? null };
    });
  }

  /**
   * 发送一张普通图片（不带表情标记，群友可直接保存）。生成图按 imageGen.sendAs='image'
   * 走这条；与 sendSticker 共用限频、禁言预检、outbox 记账与不确定结果防线（issue #67）。
   */
  sendImage(chatKey, image, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      if (options.runId && this.store.hasUncertainEffects(options.runId)) throw new Error('Previous send delivery is uncertain');
      this.#checkRate(chatKey);
      await this.#signalTyping(kind, id, options);
      await sleep(randInt(600, 1500));
      const data = await this.#deliver(chatKey, options, { type: 'image', id: image.id }, () => this.onebot.sendImage(kind, id, image.url, {
        replyToMessageId: options.replyToMessageId ?? null,
        atUserId: options.atUserId ?? null,
        signal: options.signal
      }));
      const ts = Date.now();
      let targetUserId = this.#replyTarget(chatKey, options);
      if (!targetUserId && kind === 'private') targetUserId = String(id);
      this.#afterSent(() => {
        this.store.appendSelf(chatKey, {
          text: `[图片:${image.desc || image.localNote || image.id}]`,
          ts,
          mid: data?.message_id ?? null,
          targetUserId,
          eventKind: 'message'
        });
        this.onSent?.({ chatKey, text: '[图片]', messageId: data?.message_id ?? null });
      });
      return { message_id: data?.message_id ?? null };
    });
  }

  /**
   * QQ 原生 AI 语音（send_qq_voice 工具）：群聊限定，协议端 SnowLuma ≥1.14.20。
   * 走 #deliver —— 与文本/语音/贴纸同款：限频、禁言预检、outbox 记账。
   * （2026-10-07 复审 P2：原先工具直接 onebot.call，模型抽风时没有任何限频。）
   */
  aiVoice(chatKey, { character, text, label = '' } = {}, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    if (kind !== 'group') throw new Error('QQ 原生语音只能发在群聊里');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      if (options.runId && this.store.hasUncertainEffects(options.runId)) throw new Error('Previous send delivery is uncertain');
      this.#checkRate(chatKey);
      await sleep(randInt(600, 1500));
      const data = await this.#deliver(chatKey, options, { type: 'ai-voice', character },
        () => this.onebot.call('send_group_ai_record', {
          group_id: Number(id), character, text
        }, 60000, options.signal));
      const ts = Date.now();
      this.#afterSent(() => {
        this.store.appendSelf(chatKey, {
          text: `[QQ语音]${String(label || text).slice(0, 60)}`,
          ts,
          mid: data?.message_id ?? null,
          targetUserId: '',
          eventKind: 'message'
        });
        this.onSent?.({ chatKey, text: '[QQ语音]', messageId: data?.message_id ?? null });
      });
      return { message_id: data?.message_id ?? null };
    });
  }

  /**
   * 当前私聊的纯文本资料：不接受路径/URL/接收人，权限与未知投递沿用发送队列。
   */
  privateTextFile(chatKey, args, options = {}) {
    if (!/^private:[1-9]\d*$/.test(String(chatKey))) throw new Error('文本文件只能发给当前私聊');
    const id = Number(String(chatKey).slice('private:'.length));
    if (!Number.isSafeInteger(id)) throw new Error('私聊标识无效');
    const { file, name, bytes } = preparePrivateTextFile(args, getConfig().platform);
    const check = () => {
      if (!platformToolAllowed('send_private_file', getConfig().platform, chatKey)) {
        throw privateTextFileError('PRIVATE_FILE_DISABLED');
      }
      if (bytes > privateFileMaxKiB(getConfig().platform) * 1024) throw privateTextFileError('PRIVATE_FILE_SIZE_LIMIT');
      // 不接受群游戏的私聊豁免，排队后与真正上传前都重新检查。
      try {
        assertCanSend(chatKey, options.signal);
      } catch {
        // 只解释原访问检查的拒绝原因，不代替或放宽它。
        const cfg = getConfig();
        const code = options.signal?.aborted ? 'PRIVATE_FILE_CANCELLED'
          : !isTimeActive(chatKey) ? 'PRIVATE_FILE_INACTIVE'
          : cfg.runtime?.paused ? 'PRIVATE_FILE_PAUSED'
          : cfg.runtime?.mode !== 'active' ? 'PRIVATE_FILE_MODE_BLOCKED'
          : !chatAllowed(chatKey, cfg) ? 'PRIVATE_FILE_ACCESS_DENIED' : 'PRIVATE_FILE_BLOCKED';
        throw privateTextFileError(code);
      }
    };
    check();
    return this.#chain(chatKey)(async () => {
      check();
      if (this.store.getChatMeta(chatKey).held || (options.runId && this.store.hasUncertainEffects(options.runId))) {
        throw privateTextFileError('PRIVATE_FILE_HELD');
      }
      try { this.#checkRate(chatKey); } catch (error) {
        if (String(error?.message || '').startsWith('发送频率超限')) throw privateTextFileError('PRIVATE_FILE_RATE_LIMITED');
        throw error;
      }
      const data = await this.#deliver(chatKey, { ...options, gameScoped: false }, { type: 'file', name }, async () => {
        check();
        try {
          return await this.onebot.call('upload_private_file', { user_id: id, file, name }, 120000, options.signal);
        } catch (error) {
          // 协议端可能回显 file/正文，不能把原错误存进台账或 incident。
          // 私聊文件保守地不自动重试；仅保留原有 failed/unknown 定性供人工核对。
          const { outcome } = classifyTransportFailure(error);
          throw privateTextFileError(outcome === 'failed' ? 'PRIVATE_FILE_REJECTED' : 'PRIVATE_FILE_UNCONFIRMED');
        }
      });
      this.#afterSent(() => {
        this.store.appendSelf(chatKey, { text: `[私聊文件]${name}`, ts: Date.now(),
          mid: data?.message_id ?? null, targetUserId: String(id), eventKind: 'message' });
        this.onSent?.({ chatKey, text: '[私聊文件]', messageId: data?.message_id ?? null });
      });
      return { file_id: data?.file_id ?? null, message_id: data?.message_id ?? null };
    });
  }

  /**
   * 往群里发一个文件（send_group_file 工具）：群聊限定。文件在群里可见，与发消息同类，
   * 同样走 #deliver（限频/禁言预检/outbox；上传 5xx 后的"结果未知"也能在控制台核对）。
   */
  groupFile(chatKey, { file, name }, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    if (kind !== 'group') throw new Error('群文件只能发在群聊里');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      if (options.runId && this.store.hasUncertainEffects(options.runId)) throw new Error('Previous send delivery is uncertain');
      this.#checkRate(chatKey);
      const data = await this.#deliver(chatKey, options, { type: 'file', name },
        () => this.onebot.call('upload_group_file', {
          group_id: Number(id), file, name
        }, 120000, options.signal));
      const ts = Date.now();
      this.#afterSent(() => {
        this.store.appendSelf(chatKey, {
          text: `[群文件]${String(name || '').slice(0, 60)}`,
          ts,
          mid: data?.message_id ?? null,
          targetUserId: '',
          eventKind: 'message'
        });
        this.onSent?.({ chatKey, text: '[群文件]', messageId: data?.message_id ?? null });
      });
      return { file_id: data?.file_id ?? null, message_id: data?.message_id ?? null };
    });
  }

  /**
   * 把一张图传进群相册（upload_to_group_album 工具）：群聊限定、开关默认关。
   * 同样是"所有人都看得到"的写操作，走 #deliver —— 限频 / 禁言预检 / outbox
   * （上传 120 秒超时后的"结果未知"能在控制台核对，而不是只留在调用栈里）。
   */
  albumPhoto(chatKey, { file, albumId, albumName }, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    if (kind !== 'group') throw new Error('群相册只能在群聊里操作');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      if (options.runId && this.store.hasUncertainEffects(options.runId)) throw new Error('Previous send delivery is uncertain');
      this.#checkRate(chatKey);
      const data = await this.#deliver(chatKey, options, { type: 'album-photo', albumId },
        () => this.onebot.call('upload_image_to_qun_album', {
          group_id: Number(id), album_id: albumId, album_name: albumName || albumId, file
        }, 120000, options.signal));
      const ts = Date.now();
      this.#afterSent(() => {
        this.store.appendSelf(chatKey, {
          text: `[群相册]上传了一张照片（${String(albumName || albumId).slice(0, 40)}）`,
          ts,
          mid: data?.message_id ?? null,
          targetUserId: '',
          eventKind: 'message'
        });
        this.onSent?.({ chatKey, text: '[群相册]', messageId: data?.message_id ?? null });
      });
      return { message_id: data?.message_id ?? null };
    });
  }

  /** 发送语音（本地合成的音频 → base64 record 段）。发送成功后留档，否则下次运行不知道自己发过语音。 */
  voice(chatKey, { file, seconds = 0, label = '' } = {}, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      if (options.runId && this.store.hasUncertainEffects(options.runId)) throw new Error('Previous send delivery is uncertain');
      this.#checkRate(chatKey);
      await sleep(randInt(600, 1500));
      const data = await this.#deliver(chatKey, options, { type: 'voice', seconds }, () => this.onebot.sendRecord(kind, id, file, {
        replyToMessageId: options.replyToMessageId ?? null,
        atUserId: options.atUserId ?? null,
        signal: options.signal
      }));
      const ts = Date.now();
      let targetUserId = this.#replyTarget(chatKey, options);
      if (!targetUserId && kind === 'private') targetUserId = String(id);
      this.#afterSent(() => {
        this.store.appendSelf(chatKey, {
        text: `[语音${seconds ? `${seconds}秒` : ''}:${String(label || '').slice(0, 40)}]`,
        ts,
        mid: data?.message_id ?? null,
        targetUserId,
        eventKind: 'message'
        });
      this.onSent?.({ chatKey, text: '[语音]', messageId: data?.message_id ?? null, voice: seconds });
      });      return { message_id: data?.message_id ?? null };
    });
  }

  /** 兼容旧客户端。协议请求返回不构成可见消息，不能伪造 self 记录或触发 onSent。 */
  poke(chatKey, targetUserId, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    const queuedConnection = connectionSnapshot(this.onebot);
    const chain = this.#chain(chatKey);
    return chain(async () => {
      // 与 sendTextBatch 同一道防线：上次发送结果 unknown 时停止后续发送。
      if (options.runId && this.store.hasUncertainEffects(options.runId)) throw new Error('Previous send delivery is uncertain');
      this.#checkRate(chatKey);
      await sleep(randInt(300, 900));
      return this.#deliver(chatKey, options, { type: 'poke', targetUserId },
        () => this.onebot.sendPoke(kind, id, targetUserId, options.signal), undefined, queuedConnection);
    });
  }

  /** 发送一个 QQ 系统表情（小黄脸/汪汪这类）。face = { id, name }。 */
  sendFace(chatKey, face, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      // 与 sendTextBatch 同一道防线：上次发送结果 unknown 时停止后续发送。
      if (options.runId && this.store.hasUncertainEffects(options.runId)) throw new Error('Previous send delivery is uncertain');
      this.#checkRate(chatKey);
      await sleep(randInt(300, 900));
      const data = await this.#deliver(chatKey, options,
        { type: 'face', faceId: String(face?.id ?? ''), faceName: face?.name ?? '' },
        () => this.onebot.sendFace(kind, id, face?.id, {
          replyToMessageId: options.replyToMessageId ?? null,
          atUserId: options.atUserId ?? null,
          text: options.text ?? null,
          signal: options.signal
        }));
      const ts = Date.now();
      const label = (options.text ? String(options.text) : '') + (face?.name ? `[表情：${face.name}]` : `[表情：${face?.id ?? ''}]`);
      this.#afterSent(() => {
        this.store.appendSelf(chatKey, { text: label, ts, mid: data?.message_id ?? null, eventKind: 'face' });
      this.onSent?.({ chatKey, text: label, messageId: data?.message_id ?? null });
      });      return data;
    });
  }

  /** 改自己在群里的群名片。改完留档，下次运行模型才知道当前名片是什么。 */
  setCard(chatKey, card, { signal } = {}) {
    const [kind, id] = String(chatKey).split(':');
    const text = String(card ?? '').trim();
    const chain = this.#chain(chatKey);
    return chain(async () => {
      if (kind !== 'group') throw new Error('群名片只能在群聊里改');
      await this.#assertNotMuted(chatKey);
      this.#checkRate(chatKey);
      await sleep(randInt(300, 900));
      // 等待期间运行被中止：别再发出写入（工具侧传了 signal 就必须真的用上）
      signal?.throwIfAborted();
      const data = await this.onebot.setGroupCard(id, this.onebot.selfId, text, signal);
      // ⚠️ 与五条发送路径同口径：**改名片已经成功**，之后的记账失败不能把结果改判成失败
      //（2026-10-05 复审 P3：这条写路径漏了 #afterSent —— appendSelf 抛 disk full 时，
      //  工具会回"改群名片失败"，可名片其实已经改了，模型会以为没改成）。
      this.#afterSent(() => {
        const label = `[改群名片] 现在叫「${text}」`;
        this.store.appendSelf(chatKey, { text: label, ts: Date.now(), mid: null, eventKind: 'card' });
        this.onSent?.({ chatKey, text: label, messageId: null });
      });
      return data;
    });
  }
}
