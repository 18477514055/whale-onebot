import { randomUUID } from 'node:crypto';

/**
 * 与 App 侧 BiliSettings.java 完全一致的扁平默认配置。
 */
export const DEFAULT_CONFIG = Object.freeze({
  'browse.enabled': true,
  'browse.sources': ['recommend', 'follow'],
  'browse.freeBrowse': true,
  'browse.partitions': [],
  'browse.keywords': [],
  'browse.maxPerRun': 3,
  'browse.maxPerDay': 20,
  'browse.maxMinutesPerVideo': 3,
  'browse.gapMinutes': 45,
  'browse.jitterPercent': 40,
  'browse.windows': ['09:00-12:00', '14:00-23:00'],
  'browse.skipPercent': 70,

  'read.enabled': true,
  'read.maxPerVideo': 20,
  'read.order': 'hot',
  'read.storeToLibrary': true,

  'write.enabled': false,
  'write.commentPerDay': 10,
  'write.commentPerVideo': 1,
  'write.likePerDay': 50,
  'write.coinPerDay': 10,
  'write.followPerDay': 5,
  'write.replyOnly': true,
  'write.minChars': 15,
  'write.maxChars': 80,
  'write.reviewBeforeSend': true,

  'dm.enabled': false,
  'dm.maxPerDay': 20,
  'dm.pollSeconds': 15,
  'dm.allowUids': [],
  'dm.denyUids': [],

  'live.enabled': false,
  'live.rooms': [],
  'live.danmakuPerHour': 20,

  'lib.retentionDays': 30,
  'lib.condenseEnabled': true,
  'lib.condenseAfterDays': 7,

  'risk.maxPerHour': 30,
  'risk.backoffMinutes': 15,
  'risk.stopOnVerify': true,
});

function parseHmToMinutes(hm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

/**
 * 判断时间戳 nowMs 是否落在任一作息窗内。
 * 支持常规窗（如 "09:00-12:00"）及跨午夜窗（如 "22:00-02:00"）。
 * windows 为空时默认允许。
 *
 * ★ tzOffsetMinutes（2026-11-22 真机实测的必要参数）：容器跑的是 **UTC**，
 *   而作息窗是用户在自己手机上填的钟点。不换算的话，北京用户填 09:00-12:00
 *   实际生效是北京时间 17:00-20:00 —— 看起来「作息设置没用」，其实是差 8 小时。
 *   给了偏移就按 `UTC + 偏移` 算出用户当地的钟点；不给则沿用本机本地时间（老行为）。
 * @param {number} nowMs
 * @param {string[]} windows
 * @param {number|null} [tzOffsetMinutes] 相对 UTC 的分钟数，东八区 = 480
 * @returns {boolean}
 */
export function isInWindows(nowMs, windows, tzOffsetMinutes = null) {
  if (!Array.isArray(windows) || windows.length === 0) return true;
  const d = new Date(nowMs);
  // ★ 只认「显式给了一个数字」：`Number(null)` 是 0，若按有限数判断，
  //   没传偏移的调用会被当成 UTC+0（本机在 UTC 以外时区就直接算错，test 1 当场抓到过）。
  const hasOffset = typeof tzOffsetMinutes === 'number' && Number.isFinite(tzOffsetMinutes);
  let nowMin;
  if (hasOffset) {
    const utcMin = d.getUTCHours() * 60 + d.getUTCMinutes();
    nowMin = (((utcMin + Math.trunc(tzOffsetMinutes)) % 1440) + 1440) % 1440;
  } else {
    nowMin = d.getHours() * 60 + d.getMinutes();
  }

  for (const raw of windows) {
    const parts = String(raw || '').split('-');
    if (parts.length !== 2) continue;
    const start = parseHmToMinutes(parts[0]);
    const end = parseHmToMinutes(parts[1]);
    if (start === null || end === null) continue;

    if (start === end) {
      // 起止相同视为全天有效
      return true;
    }
    if (start < end) {
      if (nowMin >= start && nowMin < end) return true;
    } else {
      // 跨午夜：例如 22:00-02:00 -> [22:00, 24:00) U [00:00, 02:00)
      if (nowMin >= start || nowMin < end) return true;
    }
  }
  return false;
}

/**
 * 根据基础间隔（分钟）与抖动百分比计算下一次间隔毫秒数。
 * random() 返回 [0, 1)，0 对应 -jitter%，1 对应 +jitter%。
 * @param {number} gapMinutes
 * @param {number} jitterPercent
 * @param {() => number} [random]
 * @returns {number}
 */
export function computeNextGapMs(gapMinutes, jitterPercent = 0, random = Math.random) {
  const baseMs = Math.max(0, Number(gapMinutes) || 0) * 60_000;
  const jitter = Math.max(0, Number(jitterPercent) || 0) / 100;
  const r = Number(random());
  const clampedR = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  const factor = 1 + jitter * (clampedR * 2 - 1);
  return Math.max(0, Math.round(baseMs * factor));
}

/**
 * 判断错误是否命中人机验证 / 风控拦截。
 * @param {unknown} err
 * @returns {boolean}
 */
export function isVerifyError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.isVerify === true || err.verify === true) return true;
  const code = String(err.code ?? '');
  if (/CHALLENGE|VERIFY|CAPTCHA|-352|RISK_VERIFY/i.test(code)) return true;
  const msg = String(err.message ?? '');
  return /验证码|安全验证|人机验证|完成验证|captcha|verify you are human|-352/i.test(msg);
}

/**
 * 合并用户配置与默认配置。
 * @param {Record<string, unknown>} [userConfig]
 */
export function mergeConfig(userConfig = {}) {
  const user = (userConfig && typeof userConfig === 'object') ? userConfig : {};
  const merged = {
    ...DEFAULT_CONFIG,
    ...user,
  };
  // 若用户显式指定了分区但未显式设置 browse.freeBrowse，自动切为分区巡看，避免默认值悄悄忽略分区
  if (!Object.hasOwn(user, 'browse.freeBrowse')
      && Array.isArray(user['browse.partitions'])
      && user['browse.partitions'].length > 0) {
    merged['browse.freeBrowse'] = false;
  }
  return merged;
}

/**
 * 创建 B 站行为主引擎。
 * @param {object} options
 * @param {Record<string, unknown>} options.config 扁平配置对象
 * @param {(action: string, params: object) => Promise<any>} options.call 协议端动作调用器
 * @param {{ now: () => number, advance?: (ms: number) => void }} options.clock 时钟注入
 * @param {ReturnType<import('./library.mjs').createLibrary>} options.library 资料库实例
 * @param {ReturnType<import('./quota.mjs').createQuota>} options.quota 配额记账实例
 * @param {(video: object, comments: Array<object>, context?: object) => (string|object|null|Promise<string|object|null>)} [options.generateComment]
 * @param {() => number} [options.random] 随机源注入（默认 Math.random）
 * @param {{ setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout }} [options.timer] 定时器注入
 */
export function createEngine({
  config: userConfig,
  call,
  clock = { now: () => Date.now(), advance: () => {} },
  library,
  quota,
  generateComment = null,
  generateDmReply = null,
  random = Math.random,
  timer = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
}) {
  if (typeof call !== 'function') {
    throw new TypeError('createEngine requires a call(action, params) function');
  }
  if (!library || !quota) {
    throw new TypeError('createEngine requires library and quota instances');
  }

  const config = mergeConfig(userConfig);
  const events = [];

  let nextRunAt = null;
  let backoffUntil = 0;
  let consecutiveFailures = 0;
  let haltedByVerify = false;
  let running = false;
  let stopped = false;
  let timerHandle = null;
  let hourlyUntil = 0;
  let queued = Promise.resolve();
  // 定时器、手动巡看、审核命令共用一份配额与文件，不允许并发读改写。
  function serial(fn) {
    const task = queued.then(fn);
    queued = task.catch(() => {});
    return task;
  }

  function logEvent(event) {
    const entry = { ts: clock.now(), ...event };
    events.push(entry);
    if(events.length>1024)events.shift();
    return entry;
  }

  function advanceClock(ms) {
    if (ms > 0 && typeof clock.advance === 'function') {
      clock.advance(ms);
    }
  }

  function scheduleNextFromNow() {
    const gapMs = computeNextGapMs(config['browse.gapMinutes'], config['browse.jitterPercent'], random);
    nextRunAt = clock.now() + gapMs;
    return nextRunAt;
  }

  function handleCallFailure(err, action, bvid, result, kind = 'action') {
    const verifyHit = isVerifyError(err);
    const errInfo = {
      ts: clock.now(),
      action,
      bvid: bvid || null,
      code: err?.retcode ?? err?.code ?? null,
      message: err?.message ?? String(err),
      verify: verifyHit,
    };
    result.errors.push(errInfo);
    logEvent({ type: 'call_error', ...errInfo });

    if (verifyHit && config['risk.stopOnVerify']) {
      haltedByVerify = true;
      result.stoppedByVerify = true;
      result.status = 'stopped_verify';
      result.reason = 'stop_on_verify';
      logEvent({ type: 'stopped_verify', action, bvid: bvid || null });
      return { stopRun: true };
    }

    consecutiveFailures += 1;

    // ★ 2026-11-23 真机实测：一次**读**失败（`bili_dm_inbox failed (1500)`，服务端抖动）会把
    //   整个行为层冻结 15 分钟（backoffUntil 是全局限流），于是私信整整一晚上一次都没轮询到 ——
    //   用户发「现在能回我吗？」也收不到回应。读失败不该按写失败处理。
    //   策略：读**永远不设全局退避**（读是幂等且便宜的），只把这个动作的冷却按连续失败次数拉长
    //   （60 秒 → 120 → … 上限 5 分钟）。真要是协议端挂了，写动作会失败并自己触发全局退避。
    if (kind === 'read') {
      const cool = Math.min(60_000 * Math.max(1, consecutiveFailures), 5 * 60_000);
      readCooldownUntil.set(action, clock.now() + cool);
      logEvent({ type: 'read_cooldown', action, cooldownMs: cool, consecutiveFailures });
      return { stopRun: false };
    }

    const backoffMs = Math.max(0, Number(config['risk.backoffMinutes']) || 0) * 60_000;
    backoffUntil = clock.now() + backoffMs;
    logEvent({ type: 'backoff_set', backoffUntil, consecutiveFailures, action });
    return { stopRun: false };
  }

  function unknownWrite(error) {
    const code = String(error?.retcode ?? error?.code ?? '');
    if (error?.outcome === 'unknown' || code === '1504' || /\b1504\b/.test(error?.message ?? '')) return true;
    return !['failed','not_sent'].includes(error?.outcome) && !/^(14\d\d|1500|1503)$/.test(code);
  }

  async function blocked(check, result) {
    if (check.reason === 'risk_max_per_hour') {
      hourlyUntil = await quota.resumeAt?.(config['risk.maxPerHour'], clock.now()) || clock.now() + 60_000;
    }
    result.blocked.push(check.blockedEntry);
    logEvent({ type: 'blocked', ...check.blockedEntry });
    return { ok: false, blocked: true, reason: check.reason, stopRun: check.reason === 'risk_max_per_hour' };
  }

  async function safeCall(action, params, { kind = 'action', dailyLimit = null, bvid = null, result, beforeSend }) {
    if (stopped || haltedByVerify || result.disconnected) return { ok:false, stopRun:true, reason:'inactive' };
    if (clock.now() < hourlyUntil) return { ok:false, blocked:true, stopRun:true, reason:'risk_max_per_hour' };
    // 读动作刚失败过 ⇒ 本轮先别撞它（避免 15 秒一轮的私信轮询把一次抖动放大成连续失败）。
    const cool = readCooldownUntil.get(action) || 0;
    if (kind === 'read' && clock.now() < cool) return { ok: false, reason: 'read_cooldown' };
    const hourlyLimit = config['risk.maxPerHour'];
    const check = await quota.checkAction({
      kind,
      action,
      dailyLimit,
      hourlyLimit,
      now: clock.now(),
    });
    if (!check.ok) return blocked(check, result);
    if (beforeSend) await beforeSend();
    if (stopped) return { ok:false, stopRun:true, reason:'inactive' };
    let data;
    try {
      data = await call(action, params);
      if (data?.ok === false || data?.status === 'failed' || Number(data?.retcode) ||
          (kind === 'comment' && !String(data?.rpid || '').trim()) || (kind === 'dm' && !String(data?.msg_key || '').trim())) {
        throw Object.assign(new Error('Unconfirmed action receipt'), { retcode:data?.retcode, outcome:data?.outcome });
      }
    } catch (err) {
      if (err?.blockedEntry) return blocked({reason:err.blockedEntry.reason, blockedEntry:err.blockedEntry}, result);
      const unknown = kind !== 'read' && unknownWrite(err);
      if (!call.metered || unknown) await quota.recordAction({ kind: unknown ? kind : 'action', action, countHourly: !call.metered, now: clock.now() });
      if (err?.outcome === 'unknown' || ['1503','ECONNREFUSED','ECONNRESET','ETIMEDOUT','ONEBOT_AUTH_FAILED'].includes(String(err?.retcode ?? err?.code)) || err?.name === 'TimeoutError') result.disconnected = true;
      const { stopRun } = handleCallFailure(err, action, bvid, result, kind);
      return { ok: false, error: err, stopRun:stopRun || result.disconnected, unknown };
    }
    // 适配器可能翻页或额外查 aid；宿主按真实协议请求计时限，不重复计抽象动作。
    if (!call.metered || kind !== 'read') await quota.recordAction({ kind, action, countHourly: !call.metered, now: clock.now() });
    consecutiveFailures = 0;
    return { ok: true, data };
  }

  async function fetchCandidates(limit, result) {
    const sources = Array.isArray(config['browse.sources']) ? config['browse.sources'] : [];
    const partitions = Array.isArray(config['browse.partitions']) ? config['browse.partitions'] : [];
    // 自由巡看：默认开（App 会显式写这个键）。旧配置没有这个键时按老语义走 ——
    // 那时 partitions 里写了什么就按什么取流，不能悄悄把人家选的分区丢掉。
    const freeBrowse = config['browse.freeBrowse'] === undefined
      ? partitions.length === 0
      : config['browse.freeBrowse'] !== false;
    const keywords = Array.isArray(config['browse.keywords']) ? config['browse.keywords'] : [];
    const perBatch = Math.max(1, Number(limit) || 1);

    const candidates = [];
    const seenInRun = new Set();

    async function collect(videos, source, partition = '') {
      if (!Array.isArray(videos)) return;
      for (const v of videos) {
        if (candidates.length >= limit) break;
        if (!v || !v.bvid) continue;
        const bvid = String(v.bvid);
        if (seenInRun.has(bvid)) continue;
        if (await library.hasSeenVideo(bvid)) continue;
        seenInRun.add(bvid);
        candidates.push({ ...v, bvid, source, partition: v.partition ?? partition });
      }
    }

    for (const src of sources) {
      if (candidates.length >= limit || result.stoppedByVerify) break;
      if (src === 'recommend') {
        // 自由巡看（默认）= 不给分区，走综合推荐流；否则按选定分区逐个取流。
        const list = freeBrowse || !partitions.length ? [''] : partitions;
        for (const partition of list) {
          if (candidates.length >= limit || result.stoppedByVerify) break;
          const zone = String(partition ?? '').trim();
          const rid = /^\d+$/.test(zone) ? zone : '';
          const res = await safeCall('bili_recommend', {
            partition: zone || 'all',
            ...(rid ? { rid } : {}),
            count: perBatch,
          }, { kind: 'read', result });
          if (res.stopRun || res.blocked) {
            if (res.blocked && res.reason === 'risk_max_per_hour') return candidates;
            if (res.stopRun) return candidates;
            continue;
          }
          if (res.ok) {
            if (res.data?.fallback) {
              // 分区流取不到 ⇒ 协议端回退综合流。留一条流水，别让用户以为「按分区」真生效了。
              logEvent({ type: 'recommend_fallback', partition: partition || 'all', detail: res.data.fallback });
            }
            await collect(res.data?.videos, 'recommend', partition);
          }
        }
      } else if (src === 'search') {
        for (const keyword of keywords) {
          if (candidates.length >= limit || result.stoppedByVerify) break;
          const res = await safeCall('bili_search', { keyword, count: perBatch }, { kind: 'read', result });
          if (res.stopRun || res.blocked) {
            if (res.blocked && res.reason === 'risk_max_per_hour') return candidates;
            if (res.stopRun) return candidates;
            continue;
          }
          if (res.ok) await collect(res.data?.videos, 'search', '');
        }
      } else if (src === 'follow') {
        const res = await safeCall('bili_follow_feed', { count: perBatch }, { kind: 'read', result });
        if (res.stopRun) return candidates;
        if (res.blocked && res.reason === 'risk_max_per_hour') return candidates;
        if (res.ok) await collect(res.data?.videos, 'follow', '');
      } else if (src === 'favorites') {
        const res = await safeCall('bili_favorites', { count: perBatch }, { kind: 'read', result });
        if (res.stopRun) return candidates;
        if (res.blocked && res.reason === 'risk_max_per_hour') return candidates;
        if (res.ok) await collect(res.data?.videos, 'favorites', '');
      }
    }

    return candidates;
  }

  function validateCommentLength(text) {
    const trimmed = String(text ?? '').trim();
    const minChars = Number(config['write.minChars'] ?? 0);
    const maxChars = Number(config['write.maxChars'] ?? Infinity);
    if (trimmed.length < minChars || trimmed.length > maxChars) {
      return { ok: false, trimmed, minChars, maxChars };
    }
    return { ok: true, trimmed };
  }

  let nextDmAt = 0;
  const dmGapMs = Math.max(5, Number(config['dm.pollSeconds']) || 15) * 1000;
  const allow = new Set(Array.isArray(config['dm.allowUids']) ? config['dm.allowUids'].map(String) : []);
  const deny = new Set(Array.isArray(config['dm.denyUids']) ? config['dm.denyUids'].map(String) : []);
  const dmDone = new Set();
  const dmToken = (talker, key) => JSON.stringify([talker, key]);
  // 读动作的短冷却（见 handleCallFailure）：只压住这一个动作，不冻结整个行为层。
  const readCooldownUntil = new Map();
  // 私信发送被限频后的冷却截止时间（见 maybeReplyDm 里的 1429）。
  let dmCooldownUntil = 0;
  // 私信水位（每会话一条）：`seenKey` 已经落过盘的那条消息、`repliedKey` 已经回过的那条、
  // `sessionTs` 上次看到的会话时间。**首次用到时从 dm.jsonl 重建** —— 否则 worker 每重启一次
  // 都会把同一句当新消息再回一遍（App 重启、配置变更、协议端换端口都会重启 worker）。
  const dmState = new Map(); // talker -> { seenKey, repliedKey, sessionTs }
  let dmStateLoaded = false;
  let dmStateLoading = null;
  function dmKeyOf(msgKey, ts) {
    const k = String(msgKey || '').trim();
    if (k) return k;
    const n = Number(ts);
    return Number.isFinite(n) && n > 0 ? String(n) : '';
  }
  /**
   * 只把**文本消息**当聊天内容。
   * B 站的 `msg[content]` 对文本是 `{"content":"…"}`，对卡片/通知是别的 JSON
   * （例：`{"title":"登录操作通知","text":…,"jump_text":"查看详情"}`）。
   * ★ 真机实测（2026-11-22 17:1x）：不去掉这类，它会去回「登录操作通知」这种系统会话 ——
   *   既没意义，还把自己撞上 1429 限频。
   * @returns {string|null} 文本正文；不是文本消息则 null
   */
  function dmTextOf(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return null;
    if (s.startsWith('{') || s.startsWith('[')) {
      try {
        const obj = JSON.parse(s);
        if (obj && typeof obj.content === 'string') return obj.content.trim() || null;
        return null; // 卡片 / 通知 / 图片：不算聊天内容
      } catch { return null; }
    }
    return s;
  }
  async function ensureDmState() {
    if (dmStateLoaded) return;
    if (dmStateLoading) return dmStateLoading;
    dmStateLoading = (async () => {
      try {
        const rows = await library.readDm(Infinity);
        for (const r of rows) {
          if (r.accountId && r.accountId !== quota.accountId) continue;
          const talker = String(r?.talker || '');
          if (!talker) continue;
          const cur = dmState.get(talker) || { seenKey: '', repliedKey: '', sessionTs: 0 };
          const key = dmKeyOf(r?.msgKey, r?.ts);
          if (Number(r?.sessionTs) > cur.sessionTs) cur.sessionTs = Number(r.sessionTs);
          if (['reply','unknown'].includes(r?.kind)) {
            if (key) { cur.repliedKey = key; dmDone.add(dmToken(talker, key)); }
          }
          else if (key) { cur.seenKey = key; }
          dmState.set(talker, cur);
        }
      } catch (error) { logEvent({type:'dm_state_error', reason:'unreadable'}); throw error; }
      dmStateLoaded = true;
    })();
    try { await dmStateLoading; } finally { dmStateLoading = null; }
  }

  /**
   * 私信轮询：读收件箱 → 只对「会话有变化」的会话读正文 → 落库/回一句。
   *
   * ★ 两处字段坑（2026-11-22 真机实测，别再踩）：
   *   ① `bili_dm_inbox` 只给 `talker_id / session_ts / unread_count / ack_seqno`，
   *      **没有 `timestamp`，也没有 `last_msg`**（原代码读 `s.timestamp` ⇒ 恒 0，配上 unread=0 就整段跳过，
   *      表现是「收到了但一条都不回」）。
   *   ② `session_ts` 是**毫秒**，而消息与流水用的是**秒**，混用会把去重键写花。
   * ★ 去重按「消息身份」（msg_key / 消息时间戳），不按会话时间：我们一回话会话时间就变，
   *   按它去重会变成「每回一次就又回一次」。
   */
  async function pollDm(result) {
    if (config['dm.enabled'] !== true || clock.now() < nextDmAt) return;
    nextDmAt = clock.now() + dmGapMs;
    if (!Array.isArray(config['dm.allowUids']) || !Array.isArray(config['dm.denyUids'])) return;
    await ensureDmState();
    const selfId = String(quota.accountId || '');
    // 先用「收件箱」（不过滤对端）：对端没配置时也能知道谁发了消息。
    let res = await safeCall('bili_dm_inbox', { size: 50 }, { kind: 'read', result });
    // 仅兼容明确的旧接口失败，失联、冷却、额度、验证、未知结果不再探测备用接口。
    if (!res.ok && !res.stopRun && !res.error?.fatal && !isVerifyError(res.error) && ['1404','1500'].includes(String(res.error?.retcode ?? res.error?.code))) {
      res = await safeCall('bili_dm_sessions', { size: 50 }, { kind: 'read', result });
    }
    if (!res.ok) return;
    const sessions = res.data?.session_list || res.data?.data?.session_list
      || res.data?.sessions || res.data?.data?.sessions || res.data?.list || [];
    const admin = String(config['admin.uid'] || '').trim();
    const dmStarted = Number(res.data?.dm_started_at) || 0;
    const fixedPeer = dmStarted ? '' : String(res.data?.onebot_peer_id ?? config['dm.onebotPeerId'] ?? '');
    for (const s of sessions.slice(0, 50)) {
      // 真实协议会把五秒内的第二次写入判为 1429；下轮从未读继续，别把预算耗在必失败的发送上。
      if (stopped || result.stoppedByVerify || result.disconnected || clock.now() < hourlyUntil || (call.metered && result.dmReplies)) break;
      const talker = String(s?.talker_id ?? s?.talkerId ?? s?.peer ?? '');
      if (!/^[1-9]\d*$/.test(talker) || talker === selfId || talker === fixedPeer || deny.has(talker) || (allow.size && !allow.has(talker))) continue;
      const unread = Number(s?.unread_count ?? s?.unread ?? 0) || 0;
      // 兼容秒、毫秒和微秒；原始精度另保留用于判定同一秒内的不同来信。
      const rawSessionTs = Number(s?.session_ts ?? s?.sessionTs ?? s?.timestamp ?? 0) || 0;
      const sessionTs = Math.floor(rawSessionTs / (rawSessionTs >= 1e15 ? 1e6 : rawSessionTs >= 1e12 ? 1000 : 1));
      const state = dmState.get(talker) || { seenKey: '', repliedKey: '', sessionTs: 0 };
      // 没未读、会话时间也没动过 ⇒ 这轮不用管它（也就不会每个 tick 把每条会话都读一遍）。
      if (!(unread > 0) || (dmStarted && sessionTs && sessionTs <= dmStarted)) {
        state.sessionTs = Math.max(state.sessionTs, sessionTs);
        dmState.set(talker, state);
        continue;
      }
      if (rawSessionTs && rawSessionTs === state.rawSessionTs && state.unread === unread && state.repliedKey && state.repliedKey === state.seenKey) continue;
      // 读这段会话最近的正文，取「别人发的、最新的那条文本消息」当这次要处理的消息。
      let newest = null;
      const hist = await safeCall('bili_dm_peer_history', { talker_id: talker, size: 10 }, { kind:'read', result });
      if (!hist.ok) break;
      // 最新条目若是自己的回答或通知，不能翻到更早的来信补回。
      for (const m of hist.data?.messages || []) {
        const mts = Number(m?.timestamp ?? 0) || 0;
        if (!newest || mts > newest.ts) newest = { ts:mts, msgKey:String(m?.msg_key ?? ''), message:m };
      }
      const m = newest?.message;
      const body = dmTextOf(m?.content);
      if (!body || (dmStarted && newest.ts <= dmStarted) || String(m.sender_uid) !== talker || (m.receiver_id != null && selfId && selfId !== 'default' && String(m.receiver_id) !== selfId)
        || Number(m.msg_type ?? 1) !== 1 || Number(m.msg_status ?? 0) !== 0 || Number(m.msg_source) === 8) {
        state.sessionTs = Math.max(state.sessionTs, sessionTs);
        dmState.set(talker, state);
        continue;
      }
      const text = body.slice(0, 200);
      const ts = newest.ts || sessionTs;
      const key = dmKeyOf(newest.msgKey, ts);
      if (!key) continue;
      state.sessionTs = Math.max(state.sessionTs, sessionTs);
      state.unread = unread;
      state.rawSessionTs = rawSessionTs;
      if (dmDone.has(dmToken(talker, key))) {
        state.seenKey = state.repliedKey = key;
        dmState.set(talker, state);
        continue;
      }
      if (state.seenKey === key) {
        dmState.set(talker, state);
        // ★ 「已经记过」≠「已经回过」（2026-11-23 真机踩到）：第一次回的时候如果模型/发送失败，
        //   这条消息就永远停在 seen 而不 replied，之后再也不会重试 —— 用户看到的就是"发什么都不回"。
        //   所以这里对「记过但没回过」的消息放行到 maybeReplyDm（不重复落库、不重复计数）。
        if (state.repliedKey !== key) await maybeReplyDm(talker, text, key, state, isAdminOf(admin, talker), result);
        continue;
      }
      const row = await library.appendDm({ accountId:quota.accountId, talker, ts, sessionTs, msgKey: key, preview: text, unread, isAdmin: Boolean(admin) && talker === admin });
      state.seenKey = key;
      dmState.set(talker, state);
      result.dmCount = (result.dmCount || 0) + 1;
      logEvent({ type: 'dm_received', talker, unread, isAdmin: row.isAdmin, preview: row.preview.slice(0, 60) });
      await maybeReplyDm(talker, text, key, state, isAdminOf(admin, talker), result);
    }
  }

  function isAdminOf(admin, talker) {
    return Boolean(admin) && String(talker) === String(admin);
  }

  /** 按会话回私信：只回「别人发来的、还没回过的」那一条，受 dm.maxPerDay 与开关约束。 */
  async function maybeReplyDm(talker, text, key, state, isAdmin, result) {
    // ★ 每个「不回」的分支都要留一条流水（2026-11-23）：之前有一批分支是静默 return，
    //   结果真机上只看到 dm_received、后面什么都没有，根本查不出为什么没回。
    if (config['dm.enabled'] === false) { logEvent({ type: 'dm_reply_skipped', talker, reason: 'dm-disabled' }); return; }
    if (typeof generateDmReply !== 'function') { logEvent({ type: 'dm_reply_skipped', talker, reason: 'no-generator' }); return; }
    const body = String(text ?? '').trim();
    if (!body) { logEvent({ type: 'dm_reply_skipped', talker, reason: 'empty-text' }); return; }
    if (state && state.repliedKey === key) { logEvent({ type: 'dm_reply_skipped', talker, reason: 'already-replied' }); return; } // 同一条回过就不再回（重启也不会重放）
    // 私信读取不受作息窗/退避限制，但**发送**要守退避：写失败触发的 backoff 期间别再往外发。
    if (clock.now() < backoffUntil) {
      logEvent({ type: 'dm_reply_skipped', talker, reason: 'backoff' });
      return;
    }
    // 私信发送被限频（B 站回 1429）时先冷一会儿。不这么做会每 20 秒撞一次，
    // 越撞越久解不开，而且看起来像"机器人坏了"。
    if (clock.now() < dmCooldownUntil) {
      logEvent({ type: 'dm_reply_skipped', talker, reason: 'cooldown' });
      return;
    }
    const dailyLimit = Math.max(0, Math.floor(Number(config['dm.maxPerDay']) || 0));
    if (!dailyLimit || clock.now() < hourlyUntil || stopped) {
      logEvent({type:'dm_reply_skipped', talker, reason: !dailyLimit ? 'daily_dm_limit' : 'inactive'});
      return;
    }
    const check = await quota.checkAction({kind:'dm', action:'bili_dm_send_text', dailyLimit, hourlyLimit:config['risk.maxPerHour'], now:clock.now()});
    if (!check.ok) return blocked(check, result);
    const reply = await Promise.resolve().then(()=>generateDmReply({ talker, text: body, isAdmin })).catch(() => null);
    const out = String(reply?.text ?? reply ?? '').trim();
    if (!out) {
      logEvent({ type: 'dm_reply_skipped', talker, reason: 'empty-draft' });
      return;
    }
    if (stopped) return;
    const release = library.claimDmReply ? await library.claimDmReply(quota.accountId, talker, key) : () => {};
    if (!release) {
      dmDone.add(dmToken(talker, key));
      logEvent({type:'dm_reply_unknown', talker, reason:'held'});
      return;
    }
    const res = await safeCall('bili_dm_send_text', { talker_id: talker, content: out }, {kind:'dm', dailyLimit, result});
    if (res.ok || res.unknown) {
      dmDone.add(dmToken(talker, key));
      state.repliedKey = key;
      await library.appendDm({ accountId:quota.accountId, talker, kind:res.ok ? 'reply' : 'unknown', sessionTs:state.sessionTs, msgKey:key, preview:out, isAdmin });
    }
    if (!res.unknown) await release();
    if (res.ok) {
      // ★ 把「已经回过这一条」也落盘：worker 会随 App 重启/换端口反复重建，
      //   只记在内存里的话，每次重启都会把同一句再回一遍。
      logEvent({ type: 'dm_replied', talker, isAdmin: Boolean(isAdmin), text: out.slice(0, 60), msgKey: String(res.data?.msg_key ?? '') });
      result.dmReplies = (result.dmReplies || 0) + 1;
    } else if (res.unknown) {
      logEvent({ type:'dm_reply_unknown', talker, reason:'待核对，不自动重发' });
    } else {
      const code = String(res.error?.retcode ?? res.error?.code ?? res.code ?? '');
      const rate = code === '1429' || /1429|too frequent|频繁/i.test(String(res.reason ?? res.error?.message ?? ''));
      if (rate) {
        const mins = Math.max(1, Number(config['risk.backoffMinutes']) || 15);
        dmCooldownUntil = clock.now() + mins * 60_000;
        logEvent({ type: 'dm_reply_failed', talker, reason: 'rate_limited', cooldownMinutes: mins });
      } else {
        logEvent({ type: 'dm_reply_failed', talker, reason: String(res.reason ?? res.error?.message ?? 'unknown') });
      }
    }
  }

  async function tick() {
    const startedAt = clock.now();
    let browseOff = false;
    // 用户时区偏移（App 随配置下发）。容器是 UTC ⇒ 没有它，作息窗会整体偏几个小时。
    const rawTz = config['browse.tzOffsetMinutes'];
    const tzOff = (rawTz === null || rawTz === undefined || rawTz === '') ? null : Number(rawTz);
    const result = {
      status: 'ok',
      reason: null,
      startedAt,
      finishedAt: startedAt,
      watchedCount: 0,
      watchedVideos: [],
      readCommentsCount: 0,
      sentComments: [],
      queuedComments: [],
      skippedComments: [],
      blocked: [],
      errors: [],
      stoppedByVerify: false,
      nextRunAt,
    };

    if (!config['browse.enabled']) {
      // 巡看关掉不等于整个行为层关掉：私信照样要收（下面 pollDm 之后再返回）。
      browseOff = true;
    }

    if (stopped || startedAt < hourlyUntil) {
      result.status = 'skipped';
      result.reason = stopped ? 'stopped' : 'risk_max_per_hour';
      return result;
    }
    if (haltedByVerify) {
      result.status = 'stopped_verify';
      result.reason = 'halted_by_verify';
      result.stoppedByVerify = true;
      result.finishedAt = clock.now();
      return result;
    }

    // ★ 私信不受作息窗限制（2026-11-23 定）：作息窗管的是「主动巡看/评论」这种像人在浏览的行为；
    //   别人**私聊你**是有人主动找你，半夜收到消息装睡不理，用户感受就是"机器人坏了"。
    //   这里只受 dm.enabled / dm.maxPerDay / 读冷却 约束；真要退避时由 maybeReplyDm 单独挡。
    await pollDm(result);
    if (stopped || result.stoppedByVerify || result.disconnected || startedAt < hourlyUntil) {
      result.finishedAt = clock.now();
      return result;
    }

    if (!isInWindows(startedAt, config['browse.windows'], tzOff)) {
      result.status = result.dmCount ? 'ok' : 'skipped';
      result.reason = result.dmCount ? null : 'outside-window';
      result.finishedAt = clock.now();
      return result;
    }

    if (browseOff || (nextRunAt !== null && startedAt < nextRunAt)) {
      result.status = result.dmCount || result.dmReplies ? 'ok' : 'skipped';
      result.reason = result.status === 'ok' ? null : browseOff ? 'browse-disabled' : 'not-due';
      result.finishedAt = clock.now();
      return result;
    }
    if (startedAt < backoffUntil) {
      const blockedEntry = await quota.recordBlocked({
        kind: 'browse',
        action: 'tick',
        reason: 'backoff',
        detail: { backoffUntil },
        now: startedAt,
      });
      result.blocked.push(blockedEntry);
      result.status = 'backoff';
      result.reason = 'backoff';
      result.finishedAt = clock.now();
      return result;
    }

    // 检查今日浏览上限
    const usage = await quota.getDailyUsage(startedAt);
    const maxPerDay = Math.max(0, Number(config['browse.maxPerDay']) || 0);
    const remainingToday = Math.max(0, maxPerDay - usage.browse);
    if (remainingToday <= 0) {
      const blockedEntry = await quota.recordBlocked({
        kind: 'browse',
        action: 'browse',
        reason: 'daily_browse_limit',
        detail: { used: usage.browse, limit: maxPerDay },
        now: startedAt,
      });
      result.blocked.push(blockedEntry);
      result.status = 'skipped';
      result.reason = 'daily_browse_limit';
      result.nextRunAt = scheduleNextFromNow();
      result.finishedAt = clock.now();
      return result;
    }

    const maxPerRun = Math.max(0, Number(config['browse.maxPerRun']) || 0);
    const targetCount = Math.min(maxPerRun, remainingToday);
    if (targetCount <= 0) {
      result.status = 'skipped';
      result.reason = 'max_per_run_zero';
      result.nextRunAt = scheduleNextFromNow();
      result.finishedAt = clock.now();
      return result;
    }

    const candidates = await fetchCandidates(targetCount, result);
    if (result.stoppedByVerify) {
      result.finishedAt = clock.now();
      return result;
    }

    const maxWatchSec = Math.max(0, Number(config['browse.maxMinutesPerVideo']) || 0) * 60;

    for (const video of candidates) {
      if (stopped || result.stoppedByVerify || result.disconnected || clock.now() < hourlyUntil) break;

      const watchStart = clock.now();
      const durationSec = Number(video.durationSec ?? 0);
      const watchedSec = durationSec > 0 ? Math.min(durationSec, maxWatchSec) : maxWatchSec;

      // 通过假时钟推进模拟观看时长，严禁真实 sleep
      advanceClock(watchedSec * 1000);
      await quota.recordAction({ kind: 'browse', action: 'watch', countHourly: false, now: clock.now() });
      logEvent({type:'browse_recorded',bvid:video.bvid});

      const skipComment = Number(random()) * 100 < Number(config['browse.skipPercent'] ?? 0);
      let comments = [];
      let replies = [];
      let myCommentRpid = null;

      // 读评论
      if (config['read.enabled']) {
        const maxComments = Math.max(0, Number(config['read.maxPerVideo']) || 0);
        if (maxComments > 0) {
          const cRes = await safeCall(
            'bili_comments',
            { bvid: video.bvid, count: maxComments, order: config['read.order'] || 'hot' },
            { kind: 'read', bvid: video.bvid, result }
          );
          if (cRes.stopRun) {
            await library.appendVideo({
              ...video,
              watchedSec,
              firstSeenAt: watchStart,
              lastSeenAt: clock.now(),
              commentCount: 0,
            });
            result.watchedCount += 1;
            result.watchedVideos.push(video.bvid);
            break;
          }
          if (cRes.ok && Array.isArray(cRes.data?.comments)) {
            comments = cRes.data.comments.slice(0, maxComments);
            result.readCommentsCount += comments.length;
            if (config['read.storeToLibrary']) {
              for (const c of comments) {
                await library.appendComment({
                  bvid: video.bvid,
                  rpid: c.rpid,
                  rootRpid: c.rootRpid ?? c.parentRpid ?? '',
                  parentRpid: c.parentRpid ?? '',
                  text: c.text,
                  authorId: c.authorId,
                  author: c.author,
                  likes: c.likes,
                  isHot: c.isHot,
                  ctime: c.ctime,
                  storedAt: clock.now(),
                  isMine: false,
                  repliedByMe: false,
                });
              }
            }
          }
        }
      }

      // 写评论
      if (config['write.enabled'] === true && !skipComment && Number(config['write.commentPerVideo'] ?? 1) > 0) {
        if (clock.now() < backoffUntil) {
          const blockedEntry = await quota.recordBlocked({
            kind: 'comment',
            action: 'bili_comment_send',
            reason: 'backoff',
            detail: { backoffUntil, bvid: video.bvid },
            now: clock.now(),
          });
          result.blocked.push(blockedEntry);
        } else if (typeof generateComment !== 'function') {
          const skipEntry = { bvid: video.bvid, reason: 'no-generator' };
          result.skippedComments.push(skipEntry);
          logEvent({ type: 'comment_skipped', ...skipEntry });
        } else {
          // 若开启 replyOnly 且有评论，先按需拉取首条评论的子回复列表
          if (config['write.replyOnly'] && comments.length > 0 && !result.stoppedByVerify) {
            const topComment = comments[0];
            if (topComment?.rpid) {
              const rRes = await safeCall(
                'bili_reply_list',
                { bvid: video.bvid, rootRpid: topComment.rpid, count: Math.min(10, Number(config['read.maxPerVideo']) || 10) },
                { kind: 'read', bvid: video.bvid, result }
              );
              if (rRes.ok && Array.isArray(rRes.data?.replies)) {
                replies = rRes.data.replies.map(r => ({ ...r, rootRpid: String(topComment.rpid) }));
                if (config['read.storeToLibrary']) {
                  for (const r of replies) {
                    await library.appendReply({
                      bvid: video.bvid,
                      rpid: r.rpid,
                      rootRpid: r.rootRpid ?? topComment.rpid,
                      parentRpid: r.parentRpid ?? topComment.rpid,
                      text: r.text,
                      authorId: r.authorId,
                      author: r.author,
                      likes: r.likes,
                      isHot: r.isHot,
                      ctime: r.ctime,
                      storedAt: clock.now(),
                      isMine: false,
                      repliedByMe: false,
                    });
                  }
                }
              }
            }
          }

          if (!stopped && !result.stoppedByVerify && !result.disconnected && clock.now() >= hourlyUntil) {
            // 预先检查配额（若超限不发送且记 blocked）
            const quotaCheck = await quota.checkAction({
              kind: 'comment',
              action: 'bili_comment_send',
              dailyLimit: config['write.commentPerDay'],
              hourlyLimit: config['risk.maxPerHour'],
              now: clock.now(),
            });

            if (!quotaCheck.ok) {
              await blocked(quotaCheck, result);
            } else {
              const draftRaw = await generateComment(video, comments, {
                replies,
                replyOnly: Boolean(config['write.replyOnly']),
              });

              const draft =
                typeof draftRaw === 'string'
                  ? { text: draftRaw }
                  : draftRaw && typeof draftRaw === 'object'
                    ? draftRaw
                    : null;

              if (!draft || !draft.text) {
                const skipEntry = { bvid: video.bvid, reason: 'empty-draft' };
                result.skippedComments.push(skipEntry);
                logEvent({ type: 'comment_skipped', ...skipEntry });
              } else {
                let rootRpid = draft.rootRpid ?? undefined;
                let parentRpid = draft.parentRpid ?? undefined;

                if (config['write.replyOnly'] && !parentRpid && !rootRpid) {
                  const target = replies[0] || comments[0];
                  if (!target || !target.rpid) {
                    const skipEntry = { bvid: video.bvid, reason: 'no-reply-target' };
                    result.skippedComments.push(skipEntry);
                    logEvent({ type: 'comment_skipped', ...skipEntry });
                    rootRpid = null;
                  } else {
                    rootRpid = String(target.rootRpid || target.rpid);
                    parentRpid = String(target.rpid);
                  }
                }

                if (rootRpid !== null) {
                  const lenCheck = validateCommentLength(draft.text);
                  if (!lenCheck.ok) {
                    const skipEntry = {
                      bvid: video.bvid,
                      reason: 'length-out-of-range',
                      length: lenCheck.trimmed.length,
                      minChars: lenCheck.minChars,
                      maxChars: lenCheck.maxChars,
                    };
                    result.skippedComments.push(skipEntry);
                    logEvent({ type: 'comment_skipped', ...skipEntry });
                  } else if (config['write.reviewBeforeSend'] !== false) {
                    const pendingItem = {
                      id: `pend_${randomUUID()}`,
                      accountId: quota.accountId,
                      bvid: video.bvid,
                      title: video.title ?? '',
                      text: lenCheck.trimmed,
                      ...(rootRpid ? { rootRpid } : {}),
                      ...(parentRpid ? { parentRpid } : {}),
                      status: 'pending',
                      createdAt: clock.now(),
                    };
                    await library.appendPending(pendingItem);
                    result.queuedComments.push(pendingItem);
                    logEvent({ type: 'comment_queued', id: pendingItem.id, bvid: video.bvid });
                  } else {
                    const sendParams = {
                      bvid: video.bvid,
                      text: lenCheck.trimmed,
                      ...(rootRpid ? { rootRpid } : {}),
                      ...(parentRpid ? { parentRpid } : {}),
                    };
                    const sRes = await safeCall('bili_comment_send', sendParams, {
                      kind: 'comment',
                      dailyLimit: config['write.commentPerDay'],
                      bvid: video.bvid,
                      result,
                    });
                    if (sRes.ok) {
                      logEvent({type:'comment_sent', bvid:video.bvid});
                      myCommentRpid = sRes.data?.rpid != null ? String(sRes.data.rpid) : '';
                      result.sentComments.push({
                        bvid: video.bvid,
                        text: lenCheck.trimmed,
                        rpid: myCommentRpid,
                        ...(rootRpid ? { rootRpid } : {}),
                        ...(parentRpid ? { parentRpid } : {}),
                      });
                      await library.appendComment({
                        bvid: video.bvid,
                        rpid: myCommentRpid,
                        rootRpid: rootRpid ?? '',
                        parentRpid: parentRpid ?? '',
                        text: lenCheck.trimmed,
                        authorId: quota.accountId,
                        author: 'me',
                        likes: 0,
                        isHot: false,
                        ctime: Math.floor(clock.now() / 1000),
                        storedAt: clock.now(),
                        isMine: true,
                        repliedByMe: Boolean(parentRpid),
                      });
                    } else if (sRes.unknown) {
                      logEvent({type:'comment_unknown',bvid:video.bvid,reason:'待核对，不自动重发'});
                    }
                  }
                }
              }
            }
          }
        }
      } else if (config['write.enabled'] && skipComment) {
        const skipEntry = { bvid: video.bvid, reason: 'skip-percent' };
        result.skippedComments.push(skipEntry);
        logEvent({ type: 'comment_skipped', ...skipEntry });
      }

      await library.appendVideo({
        ...video,
        watchedSec,
        firstSeenAt: watchStart,
        lastSeenAt: clock.now(),
        commentCount: comments.length,
        ...(myCommentRpid ? { myCommentRpid } : {}),
      });

      result.watchedCount += 1;
      result.watchedVideos.push(video.bvid);
    }

    if (!result.stoppedByVerify) {
      result.nextRunAt = scheduleNextFromNow();
    }
    result.finishedAt = clock.now();
    return result;
  }

  async function listPending() {
    const rows = await library.readPending();
    return rows.filter((r) => r.status === 'pending');
  }

  async function approve(id) {
    if (stopped || config['write.enabled'] !== true || haltedByVerify || clock.now() < backoffUntil || !(Number(config['write.commentPerVideo']) > 0)) {
      return {ok:false, blocked:true, reason:'write_disabled_or_paused', id};
    }
    const rows = await library.readPending();
    const idx = rows.findIndex((r) => r.id === id && r.status === 'pending');
    if (idx === -1) {
      throw new Error(`Pending comment not found: ${id}`);
    }
    const item = rows[idx];
    if ((item.accountId && item.accountId !== quota.accountId) || (config['write.replyOnly'] && !(item.rootRpid && item.parentRpid))) {
      return {ok:false, blocked:true, reason:'target_not_allowed', id};
    }

    const lenCheck = validateCommentLength(item.text);
    if (!lenCheck.ok) {
      throw new Error(`Comment length out of range (${lenCheck.minChars}..${lenCheck.maxChars})`);
    }

    const sendParams = {
      bvid: item.bvid,
      text: lenCheck.trimmed,
      ...(item.rootRpid ? { rootRpid: item.rootRpid } : {}),
      ...(item.parentRpid ? { parentRpid: item.parentRpid } : {}),
    };

    const res = await safeCall('bili_comment_send', sendParams, {
      kind:'comment', dailyLimit:config['write.commentPerDay'], bvid:item.bvid,
      result:{errors:[],blocked:[]},
      beforeSend:async()=>{
        rows[idx] = {...item, status:'unknown', attemptedAt:clock.now()};
        await library.writePending(rows);
      },
    });
    if (!res.ok) {
      if (!res.unknown && rows[idx] !== item) { rows[idx] = item; await library.writePending(rows); }
      return {ok:false, id, blocked:!!res.blocked, unknown:!!res.unknown, reason:res.reason ?? res.error?.retcode ?? 'not_confirmed'};
    }
    const rpid = String(res.data.rpid);
    rows[idx] = {
      ...item,
      status: 'approved',
      rpid,
      approvedAt: clock.now(),
    };
    await library.writePending(rows);

    await library.appendComment({
      bvid: item.bvid,
      rpid,
      rootRpid: item.rootRpid ?? '',
      parentRpid: item.parentRpid ?? '',
      text: lenCheck.trimmed,
      authorId: quota.accountId,
      author: 'me',
      likes: 0,
      isHot: false,
      ctime: Math.floor(clock.now() / 1000),
      storedAt: clock.now(),
      isMine: true,
      repliedByMe: Boolean(item.parentRpid),
    });

    logEvent({ type: 'pending_approved', id, bvid: item.bvid, rpid });
    return { ok: true, id, rpid, bvid: item.bvid };
  }

  async function reject(id, reason = '') {
    const rows = await library.readPending();
    const idx = rows.findIndex((r) => r.id === id && r.status === 'pending');
    if (idx === -1) {
      throw new Error(`Pending comment not found: ${id}`);
    }
    rows[idx] = {
      ...rows[idx],
      status: 'rejected',
      rejectedAt: clock.now(),
      ...(reason ? { reason } : {}),
    };
    await library.writePending(rows);
    logEvent({ type: 'pending_rejected', id, reason });
    return { ok: true, id };
  }

  function scheduleLoop(delayMs) {
    if (!running) return;
    timerHandle = timer.setTimeout(async () => {
      timerHandle = null;
      if (!running) return;
      try {
        await serial(tick);
        if (quota.resumeAt) hourlyUntil = await quota.resumeAt(config['risk.maxPerHour'], clock.now());
        if (config['dm.enabled'] === true && call.metered && quota.nextInboxAt) {
          nextDmAt = Math.max(nextDmAt, await quota.nextInboxAt(config['risk.maxPerHour'], clock.now()));
        }
      } catch (err) {
        logEvent({ type: 'loop_error', message: err?.message ?? String(err) });
      }
      if (!running || haltedByVerify) return;
      const now = clock.now();
      const dmTarget = config['dm.enabled'] === true ? Math.max(nextDmAt, readCooldownUntil.get('bili_dm_inbox') || 0) : Infinity;
      const browseTarget = !config['browse.enabled'] ? Infinity : Math.max(backoffUntil,
        nextRunAt > now ? nextRunAt : now + Math.max(1000, Number(config['browse.gapMinutes'] || 1) * 60_000));
      const target = Math.max(hourlyUntil, Math.min(dmTarget, browseTarget));
      if (Number.isFinite(target)) scheduleLoop(Math.max(1000, target - now));
    }, Math.max(0, delayMs));
  }

  function start(initialDelayMs = 0) {
    if (running) return;
    stopped = false;
    running = true;
    scheduleLoop(initialDelayMs);
  }

  function stop() {
    stopped = true;
    running = false;
    if (timerHandle !== null) {
      timer.clearTimeout(timerHandle);
      timerHandle = null;
    }
  }

  function resetVerifyStop() {
    haltedByVerify = false;
  }

  function getState() {
    return {
      running,
      nextRunAt,
      nextDmAt,
      hourlyUntil,
      backoffUntil,
      consecutiveFailures,
      haltedByVerify,
    };
  }

  function getEvents() {
    return [...events];
  }

  return {
    config,
    tick: () => serial(tick),
    runOnce: () => serial(tick),
    start,
    stop,
    listPending,
    approve: id => serial(() => approve(id)),
    reject: (id, reason) => serial(() => reject(id, reason)),
    resetVerifyStop,
    getState,
    getEvents,
    drainEvents:()=>events.splice(0),
  };
}
