// [layer: shell-android] 静默结算状态机（D290 §4.3 / 用户 2026-11-28 定稿）
//
// 判据（四象限），结算单位 = **累计在线 60 分钟**（不是墙钟整点）：
//   ① 入站>0 且 出站成功>0            -> SILENCE_NONE
//   ② 入站>0 且 出站成功==0           -> SILENT_NO_REPLY        （入站存在但 60 分钟没说出任何一句话）
//   ③ 入站==0                          -> INBOUND_STALL_SUSPECT  （只能到「疑似」，evidence=inferred）
//   ④ 入站==0 且 出站==0              -> QUIET_IDLE             （半夜静默，仍记录）
//
// 关键约束：
//  - 只在「在线 + 登录态存在」时累计；断线期间暂停累计且不判定（那段时间归「下线」类事件）。
//  - 四个象限全部产出事件（含 ④），「记录」与「告警」是两件事（本轮不做告警）。
//  - 失败谱系必须区分：no_attempt / attempt_failed / blocked / processed_but_skipped / other|unknown。
//  - 不强行归因：异常类 ③ 永远标 inferred，并写明「对端是否真的发过消息：无法证明」。
//
// 无外部依赖，ESM。

import { CODE, EVIDENCE, KIND, REASON_CLASS, makeEvent } from './events.mjs';

export const DEFAULT_SILENCE_THRESHOLD_MS = 60 * 60 * 1000;

/**
 * @param {object} o
 * @param {number} [o.thresholdMs] 累计在线多少毫秒结算一次，默认 3600000
 * @param {string} [o.bootId]
 * @param {string} [o.src]
 * @param {() => number} [o.clock]
 * @param {(verdict:object) => void} [o.onSettlement]
 */
export function createSilenceTracker({
  thresholdMs = DEFAULT_SILENCE_THRESHOLD_MS,
  bootId = 'boot',
  src = 'container',
  clock = () => Date.now(),
  onSettlement = null
} = {}) {
  let online = false;
  let onlineSince = 0;
  let accumulatedMs = 0;      // 本结算段内已累计的在线毫秒
  let lastNoteAt = 0;
  let hasBase = false;        // ★ 用显式标志而不是 lastNoteAt > 0：注入 clock 从 0 起算时旧写法永不累计
  const counters = freshCounters();
  const verdicts = [];

  function freshCounters() {
    return {
      inboundBatches: 0,
      inboundMessages: 0,
      inboundProcessed: 0,
      outboundAttempts: 0,
      outboundOk: 0,
      outboundFail: 0,
      blocked: 0,
      failCodes: {}
    };
  }

  function bumpCode(code) {
    const key = String(code || 'unknown');
    counters.failCodes[key] = (counters.failCodes[key] || 0) + 1;
  }

  function reasonClass() {
    const { outboundAttempts, outboundOk, outboundFail, blocked, inboundProcessed } = counters;
    // ★ 计数不完整：有尝试却既无成功也无失败记录（进程在调用途中死掉/计数未落）。
    //   这种情况归不出原因，必须承认 unknown，而不是硬塞一个近似的类目。
    if (outboundAttempts > 0 && outboundOk === 0 && outboundFail === 0) return REASON_CLASS.UNKNOWN;
    if (blocked > 0 && outboundAttempts === 0) return REASON_CLASS.BLOCKED;
    if (outboundAttempts > 0 && outboundOk === 0) return REASON_CLASS.ATTEMPT_FAILED;
    if (outboundAttempts === 0 && inboundProcessed > 0) return REASON_CLASS.PROCESSED_BUT_SKIPPED;
    if (outboundAttempts === 0 && inboundProcessed === 0) return REASON_CLASS.NO_ATTEMPT;
    if (outboundFail > 0 && outboundOk === 0) return REASON_CLASS.ATTEMPT_FAILED;
    return REASON_CLASS.UNKNOWN;
  }

  function settled() {
    const now = clock();
    const at = accumulatedMs;
    const snapshot = {
      phase: 'settlement',
      onlineMs: at,
      inboundBatches: counters.inboundBatches,
      inboundMessages: counters.inboundMessages,
      inboundProcessed: counters.inboundProcessed,
      outboundAttempts: counters.outboundAttempts,
      outboundOk: counters.outboundOk,
      outboundFail: counters.outboundFail,
      blocked: counters.blocked,
      failCodes: { ...counters.failCodes },
      at
    };

    let code;
    let evidence = EVIDENCE.OBSERVED;
    let evidenceRef = '';
    let unknown = '';
    let reason = '';

    const hasInbound = counters.inboundMessages > 0 || counters.inboundBatches > 0;
    const hasOutboundActivity = counters.outboundAttempts > 0 || counters.outboundOk > 0;

    if (hasInbound) {
      if (counters.outboundOk > 0) {
        code = CODE.SILENCE_NONE;
      } else {
        code = CODE.SILENT_NO_REPLY;
        reason = reasonClass();
        // 若归因落进 unknown，就必须承认归不出来，而不是硬塞一个原因。
        if (reason === REASON_CLASS.UNKNOWN) {
          evidence = EVIDENCE.UNKNOWN;
          unknown = '入站存在但出站为零，且现有计数无法区分原因（未尝试/尝试失败/被限流/处理但不回之外的情形）';
        }
        evidenceRef = evidenceRef || 'qq-protocol/protocol/core.mjs:431,441,442-451';
      }
    } else if (hasOutboundActivity) {
      // 无入站但有出站活动：链路显然活着（消息发得出去），而入站为零 ⇒ 异常类 1。
      // ★ 不许因为「机器人在说话」就判正常：用户口径里这正说明消息没进来。
      code = CODE.INBOUND_STALL_SUSPECT;
      evidence = EVIDENCE.INFERRED;
      evidenceRef = 'qq-protocol/host/original-chat-bridge.mjs:192,196（入站计数为零）；web-cgi.mjs:291,333,357,380（无群历史消息接口）';
      unknown = '对端是否真的发过消息：无法证明';
    } else {
      // 无入站也无出站：半夜静默，不算异常，但必须记录。
      code = CODE.QUIET_IDLE;
    }

    const verdict = {
      code,
      reasonClass: reason,
      snapshot,
      evidence,
      evidenceRef,
      unknown
    };
    verdicts.push({ at: now, ...verdict });
    if (verdicts.length > 240) verdicts.splice(0, verdicts.length - 240);

    // 结算后重置本段计数（在线段继续累计）
    accumulatedMs = 0;
    Object.assign(counters, freshCounters());

    const ev = makeEvent({
      src, bootId, kind: KIND.SETTLEMENT, code,
      rule: { id: 'silenceSettlement', threshold: thresholdMs, actual: at },
      snapshot, decision: code, evidence, evidenceRef, reasonClass: reason, unknown
    });
    try { onSettlement?.(ev); } catch { /* 结算回调不得影响主循环 */ }
    return ev;
  }

  function tick() {
    if (online && hasBase) {
      const delta = clock() - lastNoteAt;
      if (delta > 0) accumulatedMs += delta;
      lastNoteAt = clock();
    }
    if (accumulatedMs >= thresholdMs) return settled();
    return null;
  }

  return {
    get online() { return online; },
    get accumulatedMs() { return accumulatedMs; },
    /** 阈值热更新（P4 可调）：只影响下一次结算，已累计时长不清零。 */
    setThreshold(ms) {
      const v = Number(ms);
      if (Number.isFinite(v) && v >= 60_000) thresholdMs = v;
      return thresholdMs;
    },
    get thresholdMs() { return thresholdMs; },
    counters() { return { ...counters, failCodes: { ...counters.failCodes } }; },
    verdicts() { return verdicts.slice(); },

    /** 在线 + 登录态建立（两者同时满足才计时）。 */
    onlineStart() {
      if (online) return null;
      online = true;
      onlineSince = clock();
      lastNoteAt = onlineSince;
      hasBase = true;
      return makeEvent({
        src, bootId, kind: KIND.JUDGE, code: CODE.ONLINE_SEGMENT_START,
        evidence: EVIDENCE.OBSERVED, rule: { id: 'onlineSegment', threshold: thresholdMs, actual: 0 },
        snapshot: { phase: 'online-start' }
      });
    },

    /** 掉线 / 登录态消失：暂停累计，不判定。 */
    onlineEnd() {
      if (!online) return null;
      tick();
      online = false;
      lastNoteAt = 0;
      hasBase = false;
      return makeEvent({
        src, bootId, kind: KIND.JUDGE, code: CODE.ONLINE_SEGMENT_END,
        evidence: EVIDENCE.OBSERVED,
        rule: { id: 'onlineSegment', threshold: thresholdMs, actual: accumulatedMs },
        snapshot: { phase: 'online-end', onlineMs: accumulatedMs }
      });
    },

    noteInboundBatch(n = 1) { if (online) counters.inboundBatches += n; },
    noteInboundMessage(n = 1) { if (online) counters.inboundMessages += n; },
    noteInboundProcessed(n = 1) { if (online) counters.inboundProcessed += n; },
    noteOutboundAttempt(n = 1) { if (online) counters.outboundAttempts += n; },
    noteOutboundOk(n = 1) { if (online) counters.outboundOk += n; },
    noteOutboundFail(code) { if (online) { counters.outboundFail += 1; bumpCode(code); } },
    noteBlocked(n = 1) { if (online) counters.blocked += n; },

    tick,
    settled,

    /** 断链唤醒后截断/重置静默统计窗口，禁止将断链前旧计数与唤醒后零流量拼出假 SILENCE_NONE。 */
    resetForReconnect(reason = 'gentle_wake') {
      const prevOnlineMs = accumulatedMs;
      const hadCounts = counters.inboundMessages > 0 || counters.outboundOk > 0 || counters.outboundFail > 0;
      accumulatedMs = 0;
      Object.assign(counters, freshCounters());
      if (online) {
        const now = clock();
        onlineSince = now;
        lastNoteAt = now;
        hasBase = true;
      } else {
        lastNoteAt = 0;
        hasBase = false;
      }
      return makeEvent({
        src, bootId, kind: KIND.JUDGE, code: 'WAKE_WINDOW_RESET',
        evidence: EVIDENCE.OBSERVED,
        rule: { id: 'wakeWindowReset', threshold: thresholdMs, actual: prevOnlineMs },
        snapshot: { phase: 'wake-reset', reason: String(reason || 'gentle_wake'), prevOnlineMs, hadCounts },
        detail: `唤醒后重置静默统计窗口（截断此前累计 ${Math.round(prevOnlineMs / 1000)}s 旧计数）`
      });
    },

    /** 即时摘要（不影响累计）。 */
    peek() {
      return {
        online,
        onlineMs: accumulatedMs,
        ...counters,
        failCodes: { ...counters.failCodes }
      };
    }
  };
}
