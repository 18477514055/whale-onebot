// 主动补历史和连接推送分开。生命周期主动补拉在窗口内只补记录，超窗不入库。
//
// 为什么单独成模块（Issue #22）：报告人指出"超窗消息被静默吞掉"——bot 在历史里看得到、
// 群里却像没收到。窗口现在是配置项，日志也要把"其中 N 条只补记录"写出来，
// 让这条设计从"看不见"变成"看得见"。这两个判断都不依赖任何运行时状态，所以直接单元测试。
export const DEFAULT_CATCHUP_REPLY_WINDOW_MS = 30 * 60 * 1000;
// 上限一天：再长就等于"什么都回"，那种需求应该显式关掉补课，而不是把窗口开到无限。
export const MAX_CATCHUP_REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

// 仅用于 QQ 实时入口。以到达这一帧时的连接为准，不使用随排队增长的 age、
// 监测的 60 秒刻度或第二次“已验身”通知。未知时间/身份、未解析的引用维持旧策略。
export function earlierDelivery(event, openedAt, selfId, findReply) {
  if (event?.post_type !== 'message' || !Number.isSafeInteger(openedAt) || openedAt <= 0) return '';
  const secs = typeof event.time === 'string' && /^\d+$/.test(event.time) ? Number(event.time) : event.time;
  if (!Number.isSafeInteger(secs) || secs <= 0 || secs >= Math.floor(openedAt / 1000)) return '';
  const self = String(selfId ?? '');
  const sender = String(event.sender?.user_id ?? event.user_id ?? '');
  if (!/^[1-9]\d*$/.test(self) || !/^[1-9]\d*$/.test(sender) || sender === self) return '';
  if (event.message_type === 'private') return 'earlierDirect';
  if (event.message_type !== 'group') return '';
  const segments = Array.isArray(event.message) ? event.message : [];
  if (segments.some(s => s?.type === 'at' && String(s.data?.qq) === self)) return 'earlierDirect';
  const replies = segments.filter(s => s?.type === 'reply');
  if (!Array.isArray(event.message)) {
    const text = String(event.raw_message ?? event.message ?? '');
    for (const m of text.matchAll(/\[CQ:(at|reply),([^\]]*)\]/g)) {
      const kv = new URLSearchParams(m[2].replaceAll(',', '&'));
      if (m[1] === 'at' && kv.get('qq') === self) return 'earlierDirect';
      if (m[1] === 'reply') replies.push({ data: { id: kv.get('id') } });
    }
  }
  let unknown = false;
  for (const { data } of replies) {
    const local = data?.id != null ? findReply?.(data.id) : null;
    const author = String(local?.senderId || data?.user_id || data?.qq || '');
    if (local?.self || author === self) return 'earlierDirect';
    if (!/^[1-9]\d*$/.test(author)) unknown = true;
  }
  return unknown ? '' : 'earlierGroupRecordOnly';
}

/** 读配置里的补课窗口（毫秒）。非法值一律回落默认值（与配置里别的数值字段同一口径）。 */
export function catchupReplyWindowMs(cfg) {
  const raw = cfg?.onebot?.catchupReplyWindowMs;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_CATCHUP_REPLY_WINDOW_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_CATCHUP_REPLY_WINDOW_MS;
  return Math.min(value, MAX_CATCHUP_REPLY_WINDOW_MS);
}

/** 这条补回来的消息还算不算"新消息"（要回复）。窗口为 0 时一律不算。 */
export function isFreshForReply(messageTsMs, nowMs, windowMs) {
  return nowMs - messageTsMs <= windowMs;
}

/**
 * 补课日志行。added=0 返回空串（调用方据此决定不打日志）。
 * 有"只补记录"的条数时把两个数都写出来 —— 否则用户看到"补进 N 条"却等不到回复，
 * 只会以为 bot 坏了（Issue #22 的影响 2）。
 */
export function catchupLogLine(chatKey, added, skippedOld) {
  if (!added) return '';
  const base = `[catchup] ${chatKey} 补进 ${added} 条（重启/断线期间漏掉的）`;
  if (!skippedOld) return base + `（另有 ${skippedOld} 条更早，没有补进）`;
  return skippedOld >= added
    ? `${base} —— 只补了 ${added} 条，另有 ${skippedOld} 条超过回复窗口，未补进库`
    : `${base} —— 其中 ${skippedOld} 条超过回复窗口，未补进库`;
}
