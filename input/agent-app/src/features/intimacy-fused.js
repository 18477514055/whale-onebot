// [LOCAL-ONLY] ============================================================
// ★ 这个文件是我们自己加的，**作者原仓库从来没有过**。
//   · 升级作者版本时它会被覆盖/删除，必须从备份或私有仓库重新拷贝。
//   · 完整清单见 D:\QQ-Agent\_manual\补丁与自有文件清单.md
// [LOCAL-ONLY] ============================================================
// 亲密度融合层（2026-10-29）
//
// ★ 这一层只做一件事：**把「事件分」并入原来的「统计分」**，得到最终亲密度。
//   它不改 intimacy.js 的任何逻辑（那是我们自己的文件，但已经被 5 个地方引用，
//   原地改造风险高）—— 而是在外面再包一层，原有调用点继续工作，
//   想要"事件增强版"的调用点改成调这里。
//
// ★ 融合公式（改之前先想清楚，这是整个系统的"尺子"）：
//
//     最终分 = 统计分 × (1 + EVENT_INFLUENCE × 事件分)
//
//   · 统计分：原 intimacy.js 的 0–100（发言量/活跃天数/@/会话数/回合）
//   · 事件分：intimacy-events.js 给的 -1..1（正负事件按半衰期加权，压到 ±1）
//   · EVENT_INFLUENCE = 0.35
//
//   **为什么用乘法而不是加法**：
//     加法会让"一个陌生人被夸了几句"直接跳到 40 分，这不合理 —— 亲密度首先要有
//     "一起待过多久"的底子。乘法保证"底子薄的人，事件只能微调；底子厚的人，
//     好事件/坏事件都更显著"，符合直觉。
//
//   **为什么系数是 0.35 而不是 1.0**：
//     事件分是 ±1，乘 0.35 意味着一侧最多 ±35% 的修正。
//     实测校准：一个天天吵架但发言极多的人（统计 90 分），一条 insult 事件
//     （-4 分 raw，约 -0.13 事件分）只会把 90 压到 86 —— **不会因为一次争吵就清零**。
//     而一个只在关键时刻帮过忙的人（统计 20 分），累计 help+defend 到 0.5 事件分，
//     能把 20 拉到 23.5 —— 有感但不夸张。
//     ⇒ 事件是"修正项"，不是"主项"。这和用户要的"复杂化"一致：
//        维度变多了，但不会让分数乱跳。

import {
  getPersonIntimacy, getChatRanking, computeAll
} from './intimacy.js';
import {
  eventScore, batchEventScores, listEvents, recordEvent, deleteEvent, eventStats, EVENT_KINDS,
  localDay, intimacyEventDbPath, HALF_LIFE_DAYS, TENSION_HALF_LIFE_HOURS, closeIntimacyEventDb
} from './intimacy-events.js';
import { normalizeActorId, platformOfActor, platformLabelOf } from '../core/actor-id.js';

/** 事件分对最终分的最大影响比例（见文件头注释的校准依据）。 */
export const EVENT_INFLUENCE = 0.35;

const clamp0to100 = (v) => Math.min(100, Math.max(0, Number(v) || 0));

/**
 * 把统计分与事件分合成最终分。
 * 纯函数，方便单测和"只算分不入库"的场景。
 *
 * @param {number} baseScore 原统计分 0–100
 * @param {number} evScore   事件分 -1..1
 * @returns {{score:number, base:number, event:number, delta:number}}
 */
export function fuse(baseScore, evScore) {
  const base = clamp0to100(baseScore);
  const ev = Math.max(-1, Math.min(1, Number(evScore) || 0));
  const score = clamp0to100(Math.round(base * (1 + EVENT_INFLUENCE * ev) * 10) / 10);
  return {
    score,
    base: Math.round(base * 10) / 10,
    event: Math.round(ev * 1000) / 1000,
    // 事件带来的增减（正=加分，负=扣分）
    delta: Math.round((score - base) * 10) / 10
  };
}

/** 分档（与 intimacy.js 的 TIERS 同一口径，避免两处不一致）。 */
function tierLabel(score) {
  if (score >= 70) return '很熟';
  if (score >= 45) return '熟';
  if (score >= 25) return '认识';
  if (score >= 10) return '见过';
  return '陌生';
}

/** 把熟络度 + 近期小波动翻译成客观中文状态短语（给界面展示与提示词参考，不强制任何角色性格）。 */
export function describeRelationshipState({ tier = '陌生', tension = 0, soothedRecently = false, eventScore: ev = 0 } = {}) {
  const t = Number(tension) || 0;
  if (t >= 0.45) return `${tier} · 近期有较明显小摩擦尚未消散`;
  if (t >= 0.18) return `${tier} · 近期有一点小别扭/在意`;
  if (soothedRecently) return `${tier} · 刚和好回暖`;
  if (Number(ev) >= 0.25) return `${tier} · 近期互动融洽`;
  return tier;
}

/** 格式化单条显著事件事由（给人物卡用，纯客观事实，不报分）。 */
function formatHighlight(h) {
  const when = h.daysAgo < 0.5 ? '今天' : h.daysAgo < 1.5 ? '昨天' : `${Math.round(h.daysAgo)}天前`;
  const detail = h.note ? `（${h.note}）` : '';
  return `${when}${h.label}${detail}`;
}

/**
 * 为某个人生成「纯客观关系背景」（供高粒度人物卡注入）。
 * 严守通用原则：只给事实与熟络度、不报具体分值、不强制傲娇或冷淡，100% 交还人设自然发挥。
 */
export function buildRelationshipContext(uin, opts = {}) {
  try {
    const info = getPersonIntimacyFused(uin, { ...opts, withEvents: false });
    if (!info) return null;
    const parts = [];
    parts.push(`熟络程度：${info.tier}`);
    if (info.tension >= 0.45) {
      parts.push('近期状态：最近有过不太愉快的小摩擦，心里还有点在意/没完全消气');
    } else if (info.tension >= 0.18) {
      parts.push('近期状态：最近有一点小别扭或略微在意');
    } else if (info.soothedRecently) {
      parts.push('近期状态：前面有点小摩擦但对方已经表达善意，正在回暖');
    } else if (info.eventScore >= 0.25) {
      parts.push('近期状态：最近相处很融洽');
    }
    const hl = Array.isArray(info.recentHighlights) ? info.recentHighlights.slice(0, 3) : [];
    if (hl.length) {
      parts.push(`近期记得的事由：${hl.map(formatHighlight).join('；')}`);
    }
    return {
      tier: info.tier,
      tension: info.tension,
      soothedRecently: info.soothedRecently,
      stateLabel: info.relationshipState,
      highlights: hl,
      summaryLine: parts.join('；')
    };
  } catch {
    return null;
  }
}

/**
 * 取一个人的**最终**亲密度（统计 + 事件）。
 *
 * @param {string} uin
 * @param {{messagesDbPath:string, relationshipDbPath?:string, chatKey?:string,
 *          dataDir:string, withEvents?:boolean}} opts
 */
export function getPersonIntimacyFused(uin, opts = {}) {
  const normId = normalizeActorId(uin) || String(uin ?? '').trim();
  const base = getPersonIntimacy(normId, opts);
  if (!base) return null;
  const ev = opts.dataDir
    ? eventScore(opts.dataDir, normId, { chatKey: '' })   // ★ 事件分用全库口径：亲密度绑人，不绑群
    : { score: 0, raw: 0, count: 0, byKind: {}, tension: 0, soothedRecently: false, recentHighlights: [] };
  const merged = fuse(base.score, ev.score);
  const tier = tierLabel(merged.score);
  const platform = platformOfActor(normId);
  const relationshipState = describeRelationshipState({
    tier,
    tension: ev.tension,
    soothedRecently: ev.soothedRecently,
    eventScore: merged.event
  });
  return {
    ...base,
    actorId: normId,
    platform,
    platformLabel: platformLabelOf(platform),
    displayName: base.displayName || base.metrics?.displayName || '',
    score: merged.score,          // ← 覆盖成最终分
    baseScore: merged.base,       // 原统计分（给界面展示"事件改了多少"）
    eventScore: merged.event,
    eventDelta: merged.delta,
    eventCount: ev.count,
    eventByKind: ev.byKind,
    tension: ev.tension || 0,
    soothedRecently: Boolean(ev.soothedRecently),
    recentHighlights: ev.recentHighlights || [],
    relationshipState,
    tier,
    ...(opts.withEvents === false ? {} : {
      events: opts.dataDir ? listEvents(opts.dataDir, uin, { limit: 8 }) : []
    })
  };
}

/**
 * 本群榜单（统计分 + 事件分融合后重新排序）。
 * ★ 改为批量查事件，消灭 N+1 开关库。
 */
export function getChatRankingFused(chatKey, opts = {}) {
  const board = getChatRanking(chatKey, opts);
  if (!board?.ok) return board;

  const uins = (board.rows || []).map((r) => String(r.uin));
  const evMap = opts.dataDir ? batchEventScores(opts.dataDir, uins, { chatKey: '' }) : new Map();

  const rows = (board.rows || []).map((r) => {
    const ev = evMap.get(String(r.uin)) || { score: 0, count: 0, raw: 0, byKind: {}, tension: 0, soothedRecently: false, recentHighlights: [] };
    const merged = fuse(r.score, ev.score);
    const tier = tierLabel(merged.score);
    return {
      ...r,
      displayName: r.displayName || '',
      score: merged.score,
      baseScore: merged.base,
      eventScore: merged.event,
      eventDelta: merged.delta,
      eventCount: ev.count,
      tension: ev.tension || 0,
      relationshipState: describeRelationshipState({ tier, tension: ev.tension, soothedRecently: ev.soothedRecently, eventScore: merged.event }),
      tier,
      rank: 0
    };
  });

  rows.sort((a, b) => b.score - a.score || b.chatMessageCount - a.chatMessageCount);
  rows.forEach((r, i) => { r.rank = i + 1; });

  return { ...board, rows };
}

/**
 * 全站榜单（管理界面用）：所有人，按最终分降序。
 * ★ 增量统计 + 一次性批量事件融合，从 56 秒降至毫秒级。
 */
export function listAllFused(opts = {}) {
  const all = computeAll({ messagesDbPath: opts.messagesDbPath, relationshipDbPath: opts.relationshipDbPath });
  const evMap = opts.dataDir ? batchEventScores(opts.dataDir, null, { chatKey: '' }) : new Map();
  const rows = all.map((p) => {
    const ev = evMap.get(String(p.uin)) || { score: 0, count: 0, raw: 0, byKind: {}, tension: 0, soothedRecently: false, recentHighlights: [] };
    const merged = fuse(p.score, ev.score);
    const tier = tierLabel(merged.score);
    const normUin = normalizeActorId(p.uin) || String(p.uin);
    const plat = platformOfActor(normUin);
    return {
      uin: normUin,
      platform: plat,
      platformLabel: platformLabelOf(plat),
      displayName: String(p.displayName || p.metrics?.displayName || ''),
      score: merged.score,
      baseScore: merged.base,
      eventScore: merged.event,
      eventDelta: merged.delta,
      eventCount: ev.count,
      eventByKind: ev.byKind,
      tension: ev.tension || 0,
      relationshipState: describeRelationshipState({ tier, tension: ev.tension, soothedRecently: ev.soothedRecently, eventScore: merged.event }),
      tier,
      messageCount: Number(p.metrics?.messageCount) || 0,
      activeDays: Number(p.metrics?.activeDays) || 0,
      mentions: Number(p.metrics?.mentions) || 0,
      chatCount: Number(p.metrics?.chatCount) || 0,
      rounds: Number(p.metrics?.rounds) || 0,
      lastTs: Number(p.metrics?.lastInteractionAt) || 0
    };
  });
  rows.sort((a, b) => b.score - a.score || b.messageCount - a.messageCount);
  rows.forEach((r, i) => { r.rank = i + 1; });
  const limit = Math.max(1, Math.min(2000, Number(opts.limit) || 500));
  return { total: rows.length, rows: rows.slice(0, limit) };
}

export {
  recordEvent, deleteEvent, listEvents, eventScore, batchEventScores, eventStats, EVENT_KINDS,
  localDay, intimacyEventDbPath, HALF_LIFE_DAYS, TENSION_HALF_LIFE_HOURS, closeIntimacyEventDb
};
