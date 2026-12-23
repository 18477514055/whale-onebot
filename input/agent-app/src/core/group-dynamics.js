// [layer: core-bot] 群聊社会动力学、三段式对数正态时间学与关闭思考主模型 Lite-ToM 社会意图路由器（P0 核心模块）。
//
// 职责划分（严守低延迟、纯本地数学优先 + 窗口合并防风暴 + 严肃场景自动熔断）：
//   1. GroupDynamicsTracker：维护对话粘性槽（120s 指数衰减）、自适应连发防抖（3~6s，上限 12s）、水群节流；
//   2. detectSeriousContext：代码/排错/求助/配置/紧急场景熔断检测，防止拟人敷衍或刷梗反噬工具可靠性；
//   3. computeChronemicsDelay：三段式对数正态延迟（注意力发现 + 文本/图/语音阅读 + 逐气泡打字节奏），
//      拆分 preTypingMs（阅读期不亮正在输入）与 typingMs（打字期才亮正在输入）；
//   4. shouldAbortStaleSend：发前 100ms 过时检查（仅群聊非直接被 @ 场景，防发出过时插嘴）；
//   5. evaluateLiteToM：私聊与被 @ 零开销短路直通 FULL_TURN；群聊未 @ 窗口合并后由关闭思考的主模型输出五档社会意图。

import { createLogger } from './logger.js';

const log = createLogger('group-dynamics');

export const RESPONSE_ACTIONS = Object.freeze([
  'SILENT_ABSORB',
  'REACTION_ONLY',
  'BACKCHANNEL',
  'DEFERRED_JOIN',
  'FULL_TURN'
]);

const DEFAULT_STICKY_WINDOW_MS = 120_000;
const MAX_TRACKED_CHATS = 300;

/** 常见 QQ 系统表情中文/语义名到默认 faceId 的轻量映射（供 REACTION_ONLY 兜底）。 */
const REACTION_EMOJI_MAP = Object.freeze({
  '赞': '76',
  '👍': '76',
  '强': '76',
  '笑': '182',
  '笑哭': '182',
  '😂': '182',
  '草': '182',
  '哈哈': '182',
  '惊': '14',
  '😮': '14',
  '问号': '32',
  '❓': '32',
  '心': '66',
  '❤️': '66',
  '抱抱': '49',
  '泪': '5',
  '😢': '5',
  '汗': '97',
  '😅': '97',
  '酷': '16',
  '😎': '16',
  '加油': '30',
  '摸头': '319'
});

const SERIOUS_PATTERNS = [
  /```|stack\s*trace|exception|error:|traceback|segmentation fault|syntaxerror|typeerror|nullpointer/i,
  /(?:报错|崩溃|异常|闪退|卡死|排错|调试|源码|接口|sql|http\s*[45]\d\d|port\s*\d+|docker|nginx|git\s+|npm\s+|pip\s+|adb\s+)/i,
  /(?:怎么修|怎么解决|帮忙看下|帮我查一下|急求|紧急|救命.*(?:报错|坏了|删了|丢了)|论文|公式|证明|推导|作业|面试题)/i,
  /(?:配置.*(?:失败|不行|无效)|连不上|超时|掉线|封号|风控|被踢|密码|密钥|api\s*key)/i
];

// 群友纠正/反驳/指出错误/更新数据库/解释梗黑话或追问设定的线索：
// 命中后应豁免"社交电量低、省电别多步"限制，优先联网/查资料库核对并记录教训或梗。
const CORRECTION_OR_LOOKUP_PATTERNS = [
  /(?:并非|不是这样|你说错|你记错|你搞错|记混了|说反了|答错了|别瞎说|你在胡说|查清楚再|先去查|更新一下?数据库|更新数据库)/,
  /(?:其实(?:是|不是)|明明(?:是|就是|不是)|不对[，,。\s!！]|错啦|搞错了|记错了|误会了)/,
  /(?:是什么意思|什么梗|啥梗|指的?是|就是指|外号叫|黑话)/
];

const INCOMPLETE_LEAD_PATTERNS = [
  /^(?:我跟你说|跟你说个事|对了|诶|哎|那个|等一下|等下|我说|刚才那个|顺便|还有|卧槽|离谱|笑死|好家伙)[，,、\s]*$/i,
  /(?:然后|但是|不过|结果|而且|因为|所以|比如|就是说|意思是)[，,、\s]*$/
];

const SPAM_NOISE_RE = /^(?:[+＋]1|草+|哈哈+|hhh+|6+|233+|确实|牛逼|nb|？+|\?+|！+|!+|。+|\.{2,}|\[(?:图片|表情|动画表情)[^\]]*\]|\s)+$/i;

/** 敷衍型单字/无意义微附和黑名单（彻底根治水群一直刷“嗯”“哦”“行”“好”）。 */
const PERFUNCTORY_BACKCHANNEL_RE = /^(?:嗯+|哦+|噢+|啊+|行吧?|好吧?|好的|好呀|好哦|收到|明白|知道了|了解了|可以|没问题|是的|对|对的|哦哦|嗯嗯|噢噢|喔+)[。.~～!！?？\s]*$/i;

export function isPerfunctoryBackchannel(text) {
  const s = String(text || '').replace(/\s+/g, '').trim();
  if (!s) return true;
  if (s.length <= 1 && !/[草乐赢危顶赞]/.test(s)) return true;
  return PERFUNCTORY_BACKCHANNEL_RE.test(s);
}

/**
 * 严肃/技术/排错/求助场景检测（自动熔断拟人戏精，确保工具与回答可靠性）。
 */
export function detectSeriousContext(entries = []) {
  const list = Array.isArray(entries) ? entries : [entries];
  for (const item of list) {
    if (!item || item.self) continue;
    const text = String(item.text ?? item.content ?? '').trim();
    if (!text) continue;
    if (text.length >= 220 && /[{}()[\];=<>]/.test(text)) {
      return { serious: true, reason: 'long_code_or_structured_text' };
    }
    for (const re of SERIOUS_PATTERNS) {
      if (re.test(text)) return { serious: true, reason: 'technical_or_urgent_cue' };
    }
  }
  return { serious: false, reason: '' };
}

/**
 * 检测群友是否在纠正机器人、指出事实错误或解释梗/黑话（用于学习/核查优先，不被低电量压死）。
 */
export function detectCorrectionOrLookupCue(entries = []) {
  const list = Array.isArray(entries) ? entries : [entries];
  for (const item of list) {
    if (!item || item.self) continue;
    const text = String(item.text ?? item.content ?? '').trim();
    if (!text) continue;
    for (const re of CORRECTION_OR_LOOKUP_PATTERNS) {
      if (re.test(text)) {
        return { detected: true, reason: 'correction_or_meaning_cue', snippet: text.slice(0, 80) };
      }
    }
  }
  return { detected: false, reason: '', snippet: '' };
}

/**
 * 判断一批入站消息是否全为无信息复读/水群噪声（用于 Lite-ToM 窗口节流防风暴）。
 */
export function isBurstSpam(entries = []) {
  const human = (Array.isArray(entries) ? entries : []).filter((m) => m && !m.self);
  if (!human.length) return true;
  let totalUsefulChars = 0;
  for (const m of human) {
    const t = String(m.text ?? '').trim();
    if (!t) continue;
    if (!SPAM_NOISE_RE.test(t)) return false;
    totalUsefulChars += t.length;
  }
  return totalUsefulChars <= 40;
}

/**
 * 检测发言中是否明确 @ 了除机器人外的其他群友。
 */
export function mentionsOtherMember(entry, selfId = '') {
  if (!entry) return false;
  const selfStr = String(selfId || '').trim();
  // [layer: core] SQLite 存档实际用 mentionsOther、reply.senderId；此前只读旧格式 atOther，刚聊过的人转身问别人仍触发续聊。
  if (entry.mentionsSelf === true) return false;
  if (entry.mentionsOther === true) return true;
  if (entry.reply?.senderId && selfStr) return String(entry.reply.senderId) !== selfStr;
  if (entry.reply?.self === false) return true;
  if (Array.isArray(entry.atUsers) && entry.atUsers.length) {
    const others = entry.atUsers
      .map((x) => String(x || '').trim())
      .filter((x) => x && x !== 'all' && (!selfStr || x !== selfStr));
    if (others.length > 0 && !(selfStr && entry.atUsers.map(String).includes(selfStr))) {
      return true;
    }
  }
  const text = String(entry.text || '');
  if (entry.atOther === true && !entry.atMe) return true;
  if (/\[CQ:at,qq=(\d+)/.test(text)) {
    const ids = [...text.matchAll(/\[CQ:at,qq=(\d+)/g)].map((m) => m[1]);
    if (ids.length && (!selfStr || !ids.includes(selfStr))) return true;
  }
  return false;
}

/**
 * 标准正态分布近似采样（Box-Muller），支持注入确定性 random 以便单测。
 */
function sampleStandardNormal(random = Math.random) {
  const u1 = Math.max(1e-7, Math.min(1 - 1e-7, Number(random()) || 0.5));
  const u2 = Math.max(1e-7, Math.min(1 - 1e-7, Number(random()) || 0.5));
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * 对数正态延迟采样（右偏重尾，贴合人类真实响应时间分布）。
 */
export function sampleLogNormalMs({ medianMs = 1200, sigma = 0.45, minMs = 200, maxMs = 15000, random = Math.random } = {}) {
  const safeMedian = Math.max(50, Number(medianMs) || 1200);
  const safeSigma = Math.max(0.05, Math.min(1.2, Number(sigma) || 0.45));
  const mu = Math.log(safeMedian);
  const val = Math.exp(mu + safeSigma * sampleStandardNormal(random));
  return Math.round(Math.max(minMs, Math.min(maxMs, val)));
}

/**
 * 三段式对数正态延迟计算（纯函数）：
 *   T_total = T_notice(LogNormal) + T_read(文本/图片/语音) + T_type(当前气泡字数 + 停顿抖动)
 *
 * 关键拆分：
 *   - preTypingMs = T_notice + T_read（此时对方尚未看到「正在输入…」，模拟人类先看到再读完）
 *   - typingMs    = T_type（进入打字阶段，私聊此时才触发 set_input_status 亮「正在输入…」）
 */
export function computeChronemicsDelay({
  bubbleText = '',
  bubbleIndex = 0,
  inboundEntries = [],
  isPrivate = false,
  isDirect = false,
  sticky = false,
  serious = false,
  arousal = 0,
  humanizeCfg = null,
  random = Math.random
} = {}) {
  const enabled = humanizeCfg?.enabled === true && humanizeCfg?.replyDelay?.enabled !== false;
  if (!enabled) {
    return { preTypingMs: 0, typingMs: 0, totalMs: 0 };
  }
  const textLen = String(bubbleText || '').length;
  // 唤醒度轻微调制速度（高唤醒略快、低唤醒略慢；严肃场景固定偏敏捷）
  const speedScale = serious
    ? 0.65
    : Math.max(0.65, Math.min(1.6, 1 - (Number(arousal) || 0) * 0.25));

  // 第 1 条气泡才计算 T_notice + T_read；第 2..N 条气泡只算逐气泡打字 + 思考停顿
  let preTypingMs = 0;
  if (bubbleIndex === 0) {
    const noticeMedian = isPrivate
      ? (serious ? 350 : 650)
      : (isDirect
        ? (serious ? 450 : 900)
        : (sticky ? 950 : 2200));
    const noticeMax = isPrivate ? 2800 : (isDirect ? 3800 : 8500);
    const tNotice = sampleLogNormalMs({
      medianMs: noticeMedian * speedScale,
      sigma: serious ? 0.25 : 0.42,
      minMs: isPrivate ? 180 : 300,
      maxMs: noticeMax,
      random
    });

    // 阅读与多模态消化耗时：文本约 15 字/秒（封顶 4.5s）+ 每图 1.4s（封顶 4.2s）+ 语音估算
    const list = Array.isArray(inboundEntries) ? inboundEntries.filter((m) => m && !m.self) : [];
    let inChars = 0;
    let imgCount = 0;
    let audioSec = 0;
    for (const m of list) {
      const t = String(m.text || '');
      inChars += t.length;
      imgCount += (t.match(/\[(?:图片|CQ:image)/gi) || []).length + (Number(m.imageCount) || 0);
      if (/\[(?:语音|CQ:record)/i.test(t) || Number(m.audioDurationSec) > 0) {
        audioSec += Number(m.audioDurationSec) > 0 ? Number(m.audioDurationSec) : Math.max(2, Math.min(8, t.length / 5));
      }
    }
    const textReadMs = Math.min(4500, Math.round((inChars / 15) * 1000));
    const mediaReadMs = Math.min(4200, imgCount * 1400) + Math.min(4500, Math.round(audioSec * 550));
    const tRead = Math.round((textReadMs + mediaReadMs) * (serious ? 0.45 : 0.85));
    preTypingMs = Math.min(isPrivate ? 5500 : 9500, tNotice + tRead);
  }

  // 逐气泡打字耗时（中文输入法 ~4.5 字/秒 + 随机停顿抖动）
  const perCharBase = Number.isFinite(Number(humanizeCfg?.replyDelay?.perCharMs))
    ? Math.max(20, Math.min(220, Number(humanizeCfg.replyDelay.perCharMs)))
    : 135;
  const rawTyping = Math.max(350, textLen * perCharBase * 0.75 * speedScale);
  const thinkJitter = bubbleIndex > 0
    ? sampleLogNormalMs({ medianMs: 750 * speedScale, sigma: 0.4, minMs: 250, maxMs: 3200, random })
    : sampleLogNormalMs({ medianMs: 350, sigma: 0.35, minMs: 120, maxMs: 1500, random });
  const capMs = Math.max(2500, Math.min(18000, Number(humanizeCfg?.replyDelay?.capMs) || 8500));
  const typingMs = Math.min(capMs, Math.round(rawTyping + thinkJitter));

  return {
    preTypingMs,
    typingMs,
    totalMs: preTypingMs + typingMs
  };
}

/**
 * 发前 100ms 过时检查（仅限群聊非直接被 @ 场景）：
 * 若打字期间群里突然涌入大量新无关消息，避免发出已经过时或被抢答的旧草稿。
 */
export function shouldAbortStaleSend(store, chatKey, {
  sinceTs = 0,
  isPrivate = false,
  isDirect = false,
  maxNewOthers = 4,
  maxAgeMs = 14_000,
  now = Date.now()
} = {}) {
  if (isPrivate || isDirect || !sinceTs || !store || typeof store.recent !== 'function') {
    return { abort: false, reason: '' };
  }
  try {
    const recent = store.recent(chatKey, { limit: 10, readOnly: true }) || [];
    const newerOthers = recent.filter((m) => m && !m.self && Number(m.ts) > sinceTs);
    if (newerOthers.length >= maxNewOthers) {
      return { abort: true, reason: `打字期间群里新增 ${newerOthers.length} 条消息，草稿已过时` };
    }
    if (newerOthers.length >= 2 && (now - sinceTs) >= maxAgeMs) {
      return { abort: true, reason: `等待超 ${Math.round((now - sinceTs) / 1000)}s 且已有新发言，避免过时插嘴` };
    }
  } catch { /* 读取失败不拦截正常发送 */ }
  return { abort: false, reason: '' };
}

/**
 * 群聊社会动力学状态追踪器（纯内存，低开销，按 chatKey 有界维护）。
 */
export class GroupDynamicsTracker {
  constructor({ stickyWindowMs = DEFAULT_STICKY_WINDOW_MS } = {}) {
    this.stickyWindowMs = Math.max(15_000, Math.min(600_000, Number(stickyWindowMs) || DEFAULT_STICKY_WINDOW_MS));
    /** @type {Map<string, { lastBotReplyAt: number, stickyUsers: Map<string, number>, lastLiteTomAt: number, lastSpamReactAt: number }>} */
    this.chats = new Map();
  }

  #ensure(chatKey) {
    let slot = this.chats.get(chatKey);
    if (!slot) {
      slot = {
        lastBotReplyAt: 0,
        stickyUsers: new Map(),
        lastLiteTomAt: 0,
        lastSpamReactAt: 0,
        lastBackchannelAt: 0,
        lastReactionAt: 0
      };
      this.chats.set(chatKey, slot);
      while (this.chats.size > MAX_TRACKED_CHATS) {
        this.chats.delete(this.chats.keys().next().value);
      }
    }
    return slot;
  }

  /** 记录机器人刚刚对某群/某用户发出的回复，激活 120s 指数衰减对话粘性槽。 */
  recordBotReply(chatKey, targetUserIds = [], now = Date.now()) {
    if (!chatKey || String(chatKey).startsWith('private:')) return;
    const slot = this.#ensure(chatKey);
    slot.lastBotReplyAt = now;
    const list = Array.isArray(targetUserIds) ? targetUserIds : [targetUserIds];
    for (const uid of list) {
      const id = String(uid || '').trim();
      if (id) slot.stickyUsers.set(id, now);
    }
    // 顺手清理过期的粘性记录
    for (const [uid, ts] of slot.stickyUsers.entries()) {
      if (now - ts > this.stickyWindowMs * 1.5) slot.stickyUsers.delete(uid);
    }
  }

  /**
   * 计算本批触发消息的对话粘性得分（0 ~ 0.95）：
   * - 同一用户 U 在 120s 内继续发言且未 @ 其他人 → 粘性从 0.95 按半衰期 55s 指数衰减；
   * - 若 U 明显 @ 了其他群友 → 立刻清零粘性，不硬抢别人的话头。
   */
  evaluateStickiness(chatKey, triggerEntries = [], { selfId = '', now = Date.now() } = {}) {
    if (!chatKey || String(chatKey).startsWith('private:')) {
      return { sticky: false, score: 0, userId: '' };
    }
    const slot = this.chats.get(chatKey);
    if (!slot) return { sticky: false, score: 0, userId: '' };
    const human = (Array.isArray(triggerEntries) ? triggerEntries : []).filter((m) => m && !m.self);
    if (!human.length) return { sticky: false, score: 0, userId: '' };

    const last = human[human.length - 1];
    const uid = String(last.senderId || '').trim();
    if (!uid) return { sticky: false, score: 0, userId: '' };

    if (mentionsOtherMember(last, selfId)) {
      slot.stickyUsers.delete(uid);
      return { sticky: false, score: 0, userId: uid, clearedByOtherMention: true };
    }

    const lastAt = slot.stickyUsers.get(uid) || 0;
    if (!lastAt) return { sticky: false, score: 0, userId: uid };
    const elapsed = Math.max(0, now - lastAt);
    if (elapsed > this.stickyWindowMs) {
      slot.stickyUsers.delete(uid);
      return { sticky: false, score: 0, userId: uid };
    }
    // 指数衰减：0s → 0.95，55s → ~0.48，120s → ~0.21
    const score = Number((0.95 * Math.exp(-elapsed / 55_000)).toFixed(3));
    return { sticky: score >= 0.25, score, userId: uid, elapsedMs: elapsed };
  }

  /**
   * 自适应连发防抖（Anti-Interruption / Burst Coalescing）：
   * - 同一发言人 5s 内连发 ≥2 条、或末条字数极短/不带句末标点/明显起手词 → 动态延长 3~6s（总上限 maxWaitMs）。
   */
  adaptiveDebounceMs(unreadEntries = [], { baseDelayMs = 2500, maxWaitMs = 12000, elapsedMs = 0, direct = false, isPrivate = false } = {}) {
    const human = (Array.isArray(unreadEntries) ? unreadEntries : []).filter((m) => m && !m.self);
    if (!human.length) return baseDelayMs;
    const last = human[human.length - 1];
    const lastText = String(last.text || '').trim();
    const sameSenderCount = human.filter((m) => String(m.senderId || '') === String(last.senderId || '')).length;
    const recentBurst = human.length >= 2
      && (Number(last.ts) || 0) - (Number(human[human.length - 2]?.ts) || 0) <= 5000
      && String(last.senderId || '') === String(human[human.length - 2]?.senderId || '');

    const looksIncomplete = lastText.length > 0 && lastText.length <= 14 && (
      INCOMPLETE_LEAD_PATTERNS.some((re) => re.test(lastText))
      || (!/[。！？!?.…~～]$/.test(lastText) && sameSenderCount >= 2)
    );

    if (!recentBurst && !looksIncomplete) {
      return baseDelayMs;
    }
    const extra = isPrivate
      ? (looksIncomplete ? 2400 : 1600)
      : (direct ? (looksIncomplete ? 2200 : 1400) : (looksIncomplete ? 4500 : 3200));
    const budgetLeft = Math.max(0, maxWaitMs - Math.max(0, elapsedMs));
    return Math.min(Math.max(baseDelayMs, extra), budgetLeft || baseDelayMs);
  }

  canThrottleSpam(chatKey, now = Date.now(), cooldownMs = 30_000) {
    const slot = this.#ensure(chatKey);
    if (now - slot.lastSpamReactAt < cooldownMs) return true;
    slot.lastSpamReactAt = now;
    return false;
  }

  canBackchannel(chatKey, cooldownMs = 180_000, now = Date.now()) {
    const slot = this.#ensure(chatKey);
    if (cooldownMs <= 0) return true;
    return (now - slot.lastBackchannelAt) >= cooldownMs;
  }

  recordBackchannel(chatKey, now = Date.now()) {
    const slot = this.#ensure(chatKey);
    slot.lastBackchannelAt = now;
  }

  canReaction(chatKey, cooldownMs = 90_000, now = Date.now()) {
    const slot = this.#ensure(chatKey);
    if (cooldownMs <= 0) return true;
    return (now - slot.lastReactionAt) >= cooldownMs;
  }

  recordReaction(chatKey, now = Date.now()) {
    const slot = this.#ensure(chatKey);
    slot.lastReactionAt = now;
  }
}

/** 将 Lite-ToM 返回的表情名/emoji 映射为 QQ 系统 faceId。 */
export function resolveReactionFaceId(rawEmoji) {
  const s = String(rawEmoji || '').trim();
  if (!s) return '76';
  if (/^\d{1,4}$/.test(s)) return s;
  for (const [k, v] of Object.entries(REACTION_EMOJI_MAP)) {
    if (s.includes(k)) return v;
  }
  return '76';
}

/** 从模型输出中安全提取 JSON 对象（容忍代码块围栏与前后杂字）。 */
function parseLooseJson(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1].trim() : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * 关闭思考主模型 Lite-ToM 社会意图路由器（Q5 + Q11 + Q16 拍板落地）：
 * - 私聊 & 被 @ 零开销短路直通 FULL_TURN（保持敏捷、绝不以贴表情敷衍正事）；
 * - 群聊未 @ 的连发窗口合并后，纯刷屏水群低频节流，其余走关闭思考的主模型输出五档意图决策。
 */
export async function evaluateLiteToM({
  chatFn,
  chatKey = '',
  triggerEntries = [],
  recentEntries = [],
  dialogue = null,
  botName = '',
  selfId = '',
  asideOnly = false,
  sticky = false,
  isDirect = false,
  isPrivate = false,
  serious = false,
  tracker = null,
  reactionAllowed = true,
  reactionOnlyChance = 35,
  reactionCooldownSec = 90,
  backchannelAllowed = true,
  backchannelChance = 25,
  backchannelCooldownSec = 180,
  random = Math.random
} = {}) {
  // Q5 铁律：私聊与直接被 @ 保持敏捷，绝不因贴表情或微附和敷衍掉正事
  if (isPrivate || isDirect) {
    return {
      action: 'FULL_TURN',
      addressedTo: 'self',
      speakerIntent: serious ? 'seeking_help' : 'direct_address',
      socialSafety: 'safe',
      inferredNeed: serious ? '用户正在询问正事或技术问题，请直接、准确、清晰作答' : '',
      source: 'direct_shortcut'
    };
  }

  const reactChance = Math.max(0, Math.min(100, Number.isFinite(Number(reactionOnlyChance)) ? Number(reactionOnlyChance) : 35)) / 100;
  const bcChance = Math.max(0, Math.min(100, Number.isFinite(Number(backchannelChance)) ? Number(backchannelChance) : 25)) / 100;
  const reactCooldownMs = Math.max(0, Number(reactionCooldownSec) || 0) * 1000;
  const bcCooldownMs = Math.max(0, Number(backchannelCooldownSec) || 0) * 1000;

  // [layer: core] 参与机会不等于被点名。分开判断“问谁”和“是否有合适的参与角度”。
  const listen = {action:'SILENT_ABSORB', addressedTo:'specific_other', source:'other_conversation'};
  if (asideOnly && (typeof chatFn !== 'function' || isBurstSpam(triggerEntries))) return listen;
  // Q16 防风暴：纯水群复读在窗口内低频节流，不白烧主模型 RPM
  if (isBurstSpam(triggerEntries)) {
    const throttled = tracker ? tracker.canThrottleSpam(chatKey, Date.now(), 60_000) : false;
    const canReactNow = !tracker || tracker.canReaction(chatKey, reactCooldownMs);
    if (!throttled && reactionAllowed && canReactNow && reactChance > 0 && random() < reactChance * 0.4) {
      tracker?.recordReaction?.(chatKey);
      return {
        action: 'REACTION_ONLY',
        addressedTo: 'group_open',
        speakerIntent: 'joking',
        socialSafety: 'safe',
        inferredNeed: '',
        reactionEmoji: '😂',
        source: 'spam_local_reaction'
      };
    }
    return {
      action: 'SILENT_ABSORB',
      addressedTo: 'group_open',
      speakerIntent: 'joking',
      socialSafety: 'safe',
      inferredNeed: '',
      source: 'spam_local_throttle'
    };
  }

  if (typeof chatFn !== 'function') {
    return {
      action: sticky ? 'FULL_TURN' : 'FULL_TURN',
      addressedTo: sticky ? 'self' : 'group_open',
      speakerIntent: serious ? 'seeking_help' : 'sharing_info',
      socialSafety: 'safe',
      inferredNeed: '',
      source: 'no_chat_fn_fallback'
    };
  }

  const render = (m, current) => {
    const mid = /^-?[1-9]\d*$/.test(String(m.mid ?? '')) ? `#${m.mid} ` : '';
    const who = m.self ? '我' : String(m.senderName || '群友').replace(/\s+/g,' ').slice(0,32);
    const link = dialogue?.relation(m) || (mentionsOtherMember(m,selfId) ? '对别人说' : '');
    const hint = current && dialogue?.hint(m);
    return `${mid}${link ? `〔${link}〕` : ''}${who}: ${String(m.text || '').replace(/\s+/g,' ').slice(0,current ? 160 : 120)}${hint ? `（${hint}）` : ''}`;
  };
  const recentLines = (Array.isArray(recentEntries) ? recentEntries : []).slice(-8).map(m => render(m,false));
  const currentRows = (Array.isArray(triggerEntries) ? triggerEntries : []).filter(m => m && !m.self).slice(-6);
  const triggerLines = currentRows.map(m => render(m,true));

  const effectiveReactAllowed = reactionAllowed && reactChance > 0 && (!tracker || tracker.canReaction(chatKey, reactCooldownMs));
  const effectiveBcAllowed = backchannelAllowed && bcChance > 0 && (!tracker || tracker.canBackchannel(chatKey, bcCooldownMs));
  const allowedActions = [
    'SILENT_ABSORB',
    ...(effectiveReactAllowed ? ['REACTION_ONLY'] : []),
    ...(effectiveBcAllowed ? ['BACKCHANNEL'] : []),
    'DEFERRED_JOIN',
    'FULL_TURN'
  ];

  const sysPrompt = [
    '你是群聊社会意图调度器（Lite-ToM）。只输出一个严格 JSON 对象，不要任何解释。',
    `你的名字是「${botName || '机器人'}」。本条消息已经通过了群聊回复概率抽样，属于你本来就有机会自然搭话的时刻；当前未直接 @ 你，对话粘性=${sticky ? '高(刚在和对方聊)' : '普通'}。`,
    '先选本批要接的那一行，再分清发言人、话里的对象、被谈论的人和引用原作者。箭头表示定向关系。只用历史还原对话，不要把历史 @、转述、旧问题或第三人称提及认成本轮叫你。',
    '同一人接着你给他的答案问“那第二个呢”可以是 self；同一句接着别人给他的答案就不是。中间有插话时按话题和回复关系判断。不要只凭“你”、问号、粘性或距离最近就认领。',
    asideOnly ? '本批涉及他人或引用对象不明。别人对另一位的要求不能代答；若另有涉及自己的部分，也可以从本人角度补充、澄清或接梗。'
      : '公共话题可自然加入；专门问别人或其他机器人的问题不替对方回答。',
    '判断字段：',
    '- addressed_to: "self" | "specific_other" | "group_open" | "self_monologue"',
    '- focus_mid: 只填所选本批行首的消息号字符串，不填历史或引用中的编号；不确定填空串。',
    '- participation: "answer"（答自己收到的提问）| "comment"（旁观补充或说自己的部分）| "listen"（旁听）',
    '- speaker_intent: "venting" | "seeking_help" | "joking" | "sharing_info" | "provoking"',
    '- social_safety: "safe" | "sensitive_conflict" | "private_context"',
    `- recommended_action: 必须是 ${allowedActions.join(' | ')} 之一`,
    '  · FULL_TURN: 群聊开放闲聊、延续话题、大家提问/吐槽/玩梗、且你能自然接一句时优先选这个',
    '  · SILENT_ABSORB: 仅在明确两人私下对接、敏感冲突、或实在完全插不上话时选择，不要滥用静默',
    '  · REACTION_ONLY: 确实很好笑/很赞同且不用打字时偶尔贴个表情',
    '  · BACKCHANNEL: 极克制使用！仅在特别有梗/情绪共鸣时发 2~5 字生动口语附和（如“太离谱了”“草笑死”）；**严禁发“嗯”“哦”“噢”“行”“好”等敷衍单字**，想敷衍请直接选 SILENT_ABSORB',
    '  · DEFERRED_JOIN: 对方几人正在连发还没说完，先等几秒再切入',
    '- inferred_need: 15 字以内说明对方真实心理诉求（如“只想吐槽求共情，别给清单建议”）',
    '- reaction_emoji: 当选 REACTION_ONLY 时填单个 emoji 或中文（如 👍/😂/😮/😅）',
    '- backchannel_text: 当选 BACKCHANNEL 时填 2~5 字生动短语（严禁“嗯/哦/行/好”）'
  ].join('\n');

  const userMsg = [
    recentLines.length ? `【近期上下文】\n${recentLines.join('\n')}` : '',
    `【本批新消息】\n${triggerLines.join('\n')}`
  ].filter(Boolean).join('\n\n');

  try {
    const resp = await chatFn([
      { role: 'system', content: sysPrompt },
      { role: 'user', content: userMsg }
    ]);
    const raw = resp?.message?.content ?? resp?.content ?? (typeof resp === 'string' ? resp : '');
    const parsed = parseLooseJson(raw);
    if (!parsed || typeof parsed !== 'object') {
      if (asideOnly) return listen;
      return { action: 'FULL_TURN', addressedTo: 'group_open', speakerIntent: 'sharing_info', socialSafety: 'safe', inferredNeed: '', source: 'parse_fallback' };
    }
    const requested = String(parsed.focus_mid ?? '').trim().replace(/^#/, '');
    const focusMid = /^-?[1-9]\d*$/.test(requested) && currentRows.some(m => String(m.mid) === requested) ? requested : '';
    const observing = asideOnly || parsed.addressed_to === 'specific_other';
    const comment = parsed.participation === 'comment' || (!parsed.participation && parsed.speaker_intent === 'joking');
    if (parsed.participation === 'listen' || (observing && (parsed.social_safety !== 'safe' || !comment))) return listen;
    let action = String(parsed.recommended_action || 'SILENT_ABSORB').trim().toUpperCase();
    if (!allowedActions.includes(action)) action = 'SILENT_ABSORB';
    if (currentRows.length > 1 && (action === 'BACKCHANNEL' || (action === 'REACTION_ONLY' && !focusMid))) action = 'FULL_TURN';
    // 严肃求助问题降级保护：不随便用短句附和糊弄
    if (serious && action === 'BACKCHANNEL') action = 'FULL_TURN';

    const backchannelText = String(parsed.backchannel_text || '').replace(/\s+/g, ' ').trim().slice(0, 12);
    // ★ 硬闸门 1：拦截“嗯/哦/噢/行/好”等敷衍单字微附和 + 概率与冷却收敛
    if (action === 'BACKCHANNEL') {
      if (isPerfunctoryBackchannel(backchannelText) || random() > bcChance) {
        action = 'SILENT_ABSORB';
      } else {
        tracker?.recordBackchannel?.(chatKey);
      }
    } else if (action === 'REACTION_ONLY') {
      if (random() > reactChance) {
        action = 'SILENT_ABSORB';
      } else {
        tracker?.recordReaction?.(chatKey);
      }
    }

    return {
      action,
      focusMid,
      addressedTo: asideOnly ? 'specific_other' : String(parsed.addressed_to || 'group_open'),
      speakerIntent: String(parsed.speaker_intent || 'sharing_info'),
      socialSafety: String(parsed.social_safety || 'safe'),
      inferredNeed: String(parsed.inferred_need || '').slice(0, 60),
      reactionEmoji: String(parsed.reaction_emoji || '👍').slice(0, 8),
      backchannelText: action === 'BACKCHANNEL' ? backchannelText : '',
      source: 'lite_tom_main_no_think'
    };
  } catch (err) {
    if (asideOnly) return listen;
    log.warn('[lite-tom] 调用失败，平滑回退 FULL_TURN:', err?.message ?? err);
    return {
      action: 'FULL_TURN',
      addressedTo: sticky ? 'self' : 'group_open',
      speakerIntent: 'sharing_info',
      socialSafety: 'safe',
      inferredNeed: '',
      source: 'error_fallback'
    };
  }
}

/** 长工具链（> ~3.5s）自动占楼过渡句候选（贴合口语，无客服腔）。 */
const PLACEHOLDER_LINES = [
  '等下我翻一眼',
  '稍等我查一下哈',
  '等我翻翻看',
  '我查一眼稍等'
];

export function pickLongToolPlaceholder(random = Math.random) {
  const idx = Math.floor(Math.max(0, Math.min(0.9999, Number(random()) || 0)) * PLACEHOLDER_LINES.length);
  return PLACEHOLDER_LINES[idx] || PLACEHOLDER_LINES[0];
}
