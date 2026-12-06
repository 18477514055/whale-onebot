// [layer: core] 群聊被 @ 与被戳一戳的双独立冷却控制器（纯逻辑，零副作用，便于单测）。
//
// 产品口径（2026-11-26 问答报告 Q5 / Q6）：
//   1. 拆为两个独立配置项：
//      - conversation.mentionCooldownSec（群聊被 @ 最小回复间隔，默认 60 秒，0 = 不限制）
//      - conversation.pokeCooldownSec（群聊被戳一戳最小回复间隔，默认 60 秒，0 = 不限制）
//   2. 支持按群覆盖：conversation.groupMentionCooldownSec[groupId] / conversation.groupPokeCooldownSec[groupId]。
//   3. 仅对群聊（kind === 'group'）生效，私聊永远不受冷却限制。
//   4. 冷却窗口内：只有第 1 个 @（或第 1 个戳一戳）触发机器人回复；
//      后续所有 @ / 戳一戳照常完整入库（保留发件人、正文与 @ 标记），仅标记为 recordOnly 不触发额外回复，
//      也不在冷却结束后自动补回刷屏。

export const DEFAULT_COOLDOWN_SEC = 60;
export const MAX_COOLDOWN_SEC = 3600;

export function clampCooldownSec(raw, fallback = DEFAULT_COOLDOWN_SEC) {
  if (raw === '' || raw === null || raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0) return 0;
  return Math.min(MAX_COOLDOWN_SEC, Math.round(n));
}

/**
 * 解析某个群实际生效的冷却秒数（先看按群覆盖，未配置再看全局，缺省 60 秒）。
 * 私聊永远返回 0（不限制）。
 */
export function resolveGroupCooldownSec(chatKey, type, cfg = {}) {
  const [kind, groupId] = String(chatKey || '').split(':');
  if (kind === 'private') {
    const priv = cfg?.privateChat || {};
    if (priv.replyCooldownSec !== undefined && priv.replyCooldownSec !== null && String(priv.replyCooldownSec).trim() !== '') {
      return clampCooldownSec(priv.replyCooldownSec, 0);
    }
    return 0;
  }
  if (kind !== 'group' || !groupId) return 0;
  const conv = cfg?.conversation || {};
  const mapKey = type === 'poke' ? 'groupPokeCooldownSec' : 'groupMentionCooldownSec';
  const globalKey = type === 'poke' ? 'pokeCooldownSec' : 'mentionCooldownSec';
  const perGroup = conv[mapKey];
  if (perGroup && typeof perGroup === 'object' && Object.prototype.hasOwnProperty.call(perGroup, groupId)) {
    const rawOverride = perGroup[groupId];
    if (rawOverride !== null && rawOverride !== undefined && String(rawOverride).trim() !== '') {
      return clampCooldownSec(rawOverride, DEFAULT_COOLDOWN_SEC);
    }
  }
  const gd = cfg?.groupDefaults || {};
  if (gd[globalKey] !== undefined && gd[globalKey] !== null && String(gd[globalKey]).trim() !== '') {
    return clampCooldownSec(gd[globalKey], DEFAULT_COOLDOWN_SEC);
  }
  return clampCooldownSec(conv[globalKey], DEFAULT_COOLDOWN_SEC);
}

/**
 * 归一化按群冷却覆盖映射（过滤非法键或空值，仅保留 0..3600 合法整数）。
 */
export function normalizeGroupCooldownMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [gid, val] of Object.entries(raw)) {
    const key = String(gid || '').trim();
    if (!key) continue;
    if (val === null || val === undefined || String(val).trim() === '') continue;
    const n = Number(val);
    if (!Number.isFinite(n)) continue;
    out[key] = clampCooldownSec(n, DEFAULT_COOLDOWN_SEC);
  }
  return out;
}

/**
 * 创建内存级双独立群聊冷却追踪器（@ 与 戳一戳各自按 chatKey 独立计时）。
 */
export function createGroupCooldownTracker() {
  const lastMentionAt = new Map();
  const lastPokeAt = new Map();

  function evaluate(map, chatKey, type, cfg, nowMs = Date.now()) {
    const cooldownSec = resolveGroupCooldownSec(chatKey, type, cfg);
    if (cooldownSec <= 0) {
      return { throttled: false, cooldownSec: 0, remainingMs: 0 };
    }
    const cooldownMs = cooldownSec * 1000;
    const prev = map.get(chatKey);
    if (typeof prev === 'number' && nowMs - prev < cooldownMs) {
      return {
        throttled: true,
        cooldownSec,
        remainingMs: Math.max(0, cooldownMs - (nowMs - prev))
      };
    }
    map.set(chatKey, nowMs);
    return { throttled: false, cooldownSec, remainingMs: 0 };
  }

  return {
    checkMention(chatKey, cfg, nowMs = Date.now()) {
      return evaluate(lastMentionAt, chatKey, 'mention', cfg, nowMs);
    },
    checkPoke(chatKey, cfg, nowMs = Date.now()) {
      return evaluate(lastPokeAt, chatKey, 'poke', cfg, nowMs);
    },
    reset() {
      lastMentionAt.clear();
      lastPokeAt.clear();
    }
  };
}
