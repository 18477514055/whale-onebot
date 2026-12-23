import * as nodeFs from 'node:fs/promises';
import { atomicWriteText, localDateKey } from './library.mjs';

const HOUR_MS = 60 * 60 * 1000;
const DAILY_KINDS = new Set(['comment', 'like', 'coin', 'follow', 'dm', 'browse']);

/**
 * 创建配额与风控频次记账器。
 * - 按「账号 + 本地日期」记 comment / like / coin / follow / dm / browse 次数；
 * - 按滑动 1 小时窗口统计全部动作次数以执行 risk.maxPerHour；
 * - 任一上限触发时记录一条 blocked 流水。
 *
 * @param {object} options
 * @param {string} [options.accountId='default']
 * @param {{ now: () => number }} [options.clock]
 * @param {string} [options.filePath] 可选持久化路径（JSON 原子写盘）
 * @param {object} [options.fsOps]
 */
export function createQuota({
  accountId = 'default',
  clock = { now: () => Date.now() },
  filePath = null,
  fsOps = nodeFs,
} = {}) {
  const acct = String(accountId || 'default');
  /** @type {Record<string, Record<string, number>>} */
  let daily = {};
  /** @type {Array<{ ts: number, kind: string, action: string }>} */
  let hourlyActions = [];
  /** @type {Array<{ ts: number, accountId: string, kind: string, action: string, reason: string, detail?: object }>} */
  let blockedLog = [];
  let loaded = false;

  function dailyBucketKey(nowMs) {
    return `${acct}::${localDateKey(nowMs)}`;
  }

  function pruneHourly(nowMs) {
    const cutoff = nowMs - HOUR_MS;
    if (hourlyActions.length > 0) {
      hourlyActions = hourlyActions.filter((entry) => entry.ts > cutoff);
    }
  }

  async function loadIfNeeded() {
    if (loaded || !filePath) {
      loaded = true;
      return;
    }
    try {
      const raw = await fsOps.readFile(filePath, 'utf8');
      const data = JSON.parse(raw);
      if (data && typeof data === 'object') {
        daily = data.daily && typeof data.daily === 'object' ? data.daily : {};
        hourlyActions = Array.isArray(data.hourlyActions) ? data.hourlyActions : [];
        blockedLog = Array.isArray(data.blockedLog) ? data.blockedLog : [];
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    loaded = true;
  }

  async function persist() {
    if (!filePath) return;
    const payload = JSON.stringify({ accountId: acct, daily, hourlyActions, blockedLog }, null, 2);
    await atomicWriteText(filePath, payload, fsOps);
  }

  async function getDailyUsage(nowMs = clock.now()) {
    await loadIfNeeded();
    const key = dailyBucketKey(nowMs);
    const bucket = daily[key] || {};
    return {
      accountId: acct,
      date: localDateKey(nowMs),
      comment: bucket.comment || 0,
      like: bucket.like || 0,
      coin: bucket.coin || 0,
      follow: bucket.follow || 0,
      dm: bucket.dm || 0,
      browse: bucket.browse || 0,
    };
  }

  async function getHourlyCount(nowMs = clock.now()) {
    await loadIfNeeded();
    pruneHourly(nowMs);
    return hourlyActions.length;
  }

  // 降低限额后可能需等多条旧记录释放。零限额等待热更新，不做空轮询。
  async function resumeAt(hourlyLimit, now = clock.now()) {
    const limit = Math.floor(Number(hourlyLimit));
    if (limit <= 0) return Infinity;
    const used = await getHourlyCount(now);
    if (!Number.isFinite(limit) || used < limit) return 0;
    return hourlyActions.map(row => row.ts).sort((a, b) => a - b)[used - limit] + HOUR_MS;
  }

  // 轮询间隔是下限，不是必须耗尽配额的频率。将空闲轮询平摊至最早的一笔释放，
  // 给读正文、文字回执、巡看预留至多 3 次。额度很小时不能预留到自己永远无法启动。
  async function nextInboxAt(hourlyLimit, now = clock.now()) {
    const limit = Math.floor(Number(hourlyLimit));
    if (!Number.isFinite(limit)) return now;
    const used = await getHourlyCount(now);
    if (used >= limit) return resumeAt(limit, now);
    if (!used) return now;
    const release = hourlyActions.reduce((at, row) => Math.min(at, row.ts + HOUR_MS), Infinity);
    const reserve = Math.min(3, Math.floor(limit / 4));
    return now + Math.ceil((release - now) / Math.max(1, limit - used - reserve + 1));
  }

  async function recordBlocked({ kind = 'action', action = '', reason = 'quota_exceeded', detail = null, now = clock.now() }) {
    await loadIfNeeded();
    const entry = {
      ts: now,
      accountId: acct,
      kind,
      action,
      reason,
      ...(detail ? { detail } : {}),
    };
    blockedLog.push(entry);
    await persist();
    return entry;
  }

  /**
   * 校验每小时全局上限与对应动作每日上限；若超限自动记一条 blocked 流水。
   * @param {object} params
   * @param {string} [params.kind='action'] 类别：comment/like/coin/follow/dm/browse/read/other
   * @param {string} [params.action=''] 协议端动作名
   * @param {number} [params.dailyLimit] 对应每日上限（不传或 null 则不查日限）
   * @param {number} [params.hourlyLimit] 每小时总动作上限（不传或 null 则不查时限）
   * @param {number} [params.now]
   */
  async function checkAction({ kind = 'action', action = '', dailyLimit = null, hourlyLimit = null, now = clock.now() } = {}) {
    await loadIfNeeded();
    pruneHourly(now);

    if (hourlyLimit != null && Number.isFinite(Number(hourlyLimit))) {
      const limit = Number(hourlyLimit);
      if (hourlyActions.length >= limit) {
        const blockedEntry = await recordBlocked({
          kind,
          action,
          reason: 'risk_max_per_hour',
          detail: { used: hourlyActions.length, limit },
          now,
        });
        return { ok: false, reason: 'risk_max_per_hour', used: hourlyActions.length, limit, blockedEntry };
      }
    }

    if (dailyLimit != null && Number.isFinite(Number(dailyLimit)) && DAILY_KINDS.has(kind)) {
      const limit = Number(dailyLimit);
      const key = dailyBucketKey(now);
      const used = (daily[key] && daily[key][kind]) || 0;
      if (used >= limit) {
        const blockedEntry = await recordBlocked({
          kind,
          action,
          reason: `daily_${kind}_limit`,
          detail: { used, limit },
          now,
        });
        return { ok: false, reason: `daily_${kind}_limit`, used, limit, blockedEntry };
      }
    }

    return { ok: true };
  }

  /**
   * 记账一次实际动作。
   * @param {object} params
   * @param {string} [params.kind='action']
   * @param {string} [params.action='']
   * @param {boolean} [params.countHourly=true] 是否计入每小时动作总数
   * @param {number} [params.now]
   */
  async function recordAction({ kind = 'action', action = '', countHourly = true, now = clock.now() } = {}) {
    await loadIfNeeded();
    pruneHourly(now);

    if (DAILY_KINDS.has(kind)) {
      const key = dailyBucketKey(now);
      if (!daily[key]) daily[key] = {};
      daily[key][kind] = (daily[key][kind] || 0) + 1;
    }

    if (countHourly) {
      hourlyActions.push({ ts: now, kind, action });
    }

    await persist();
  }

  async function getBlockedLog() {
    await loadIfNeeded();
    return [...blockedLog];
  }

  return {
    accountId: acct,
    getDailyUsage,
    getHourlyCount,
    resumeAt,
    nextInboxAt,
    checkAction,
    recordAction,
    recordBlocked,
    getBlockedLog,
  };
}
