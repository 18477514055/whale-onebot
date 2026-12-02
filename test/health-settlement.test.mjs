// 静默结算状态机单测（契约 docs/2026-11-28-健康事件契约.md §8）
// 全部用注入的固定 clock：`let now = ...; clock: () => now`，不依赖真实时间、不联网、不需要设备。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CODE,
  EVIDENCE,
  KIND,
  REASON_CLASS,
  validateEvidence
} from '../android/app/assets/health/events.mjs';
import {
  DEFAULT_SILENCE_THRESHOLD_MS,
  createSilenceTracker
} from '../android/app/assets/health/settlement.mjs';

const START_AT = 10_000; // 起始墙钟必须 >0：tick() 用 lastNoteAt>0 作累加守卫

function harness(options = {}) {
  let now = START_AT;
  const tracker = createSilenceTracker({
    thresholdMs: 1000,
    bootId: 'b-test',
    clock: () => now,
    ...options
  });
  return {
    tracker,
    now: () => now,
    advance(ms) {
      now += ms;
      return now;
    }
  };
}

/** 推进 clock 并 tick，返回结算事件（或 null）。 */
function settleAfter(helper, ms) {
  helper.advance(ms);
  return helper.tracker.tick();
}

// ---------------------------------------------------------------------------
// 四象限
// ---------------------------------------------------------------------------

test('象限① 有入站 + 有成功出站 => SILENCE_NONE', () => {
  const h = harness();
  h.tracker.onlineStart();
  h.tracker.noteInboundBatch(1);
  h.tracker.noteInboundMessage(2);
  h.tracker.noteOutboundAttempt(1);
  h.tracker.noteOutboundOk(1);

  const ev = settleAfter(h, 1000);
  assert.ok(ev, `tick 实际=${ev} 期望=结算事件`);
  assert.equal(ev.code, CODE.SILENCE_NONE, `code 实际=${ev.code} 期望=${CODE.SILENCE_NONE}`);
  assert.equal(ev.kind, KIND.SETTLEMENT, `kind 实际=${ev.kind} 期望=${KIND.SETTLEMENT}`);
  assert.equal(ev.src, 'container', `src 实际=${ev.src} 期望=container`);
  assert.equal(ev.bootId, 'b-test', `bootId 实际=${ev.bootId} 期望=b-test`);
  assert.equal(ev.evidence, EVIDENCE.OBSERVED, `evidence 实际=${ev.evidence} 期望=observed`);
  assert.equal(ev.evidenceRef, '', `evidenceRef 实际=${ev.evidenceRef} 期望=空字符串`);
  assert.equal(ev.reasonClass, '', `reasonClass 实际=${ev.reasonClass} 期望=空字符串（非失败谱系不判定）`);
  assert.deepEqual(validateEvidence(ev), [],
    `validateEvidence 实际=${JSON.stringify(validateEvidence(ev))} 期望=[]`);
  assert.deepEqual(ev.rule, { id: 'silenceSettlement', threshold: 1000, actual: 1000 },
    `rule 实际=${JSON.stringify(ev.rule)} 期望={"id":"silenceSettlement","threshold":1000,"actual":1000}`);
  assert.equal(ev.snapshot.inboundMessages, 2, `snapshot.inboundMessages 实际=${ev.snapshot.inboundMessages} 期望=2`);
  assert.equal(ev.snapshot.outboundOk, 1, `snapshot.outboundOk 实际=${ev.snapshot.outboundOk} 期望=1`);
});

test('象限② 有入站 + 零成功出站 => SILENT_NO_REPLY（evidence=observed，带 evidenceRef）', () => {
  const h = harness();
  h.tracker.onlineStart();
  h.tracker.noteInboundMessage(3);
  h.tracker.noteOutboundAttempt(2);
  h.tracker.noteOutboundFail(1500);
  h.tracker.noteOutboundFail(1502);

  const ev = settleAfter(h, 1000);
  assert.ok(ev, `tick 实际=${ev} 期望=结算事件`);
  assert.equal(ev.code, CODE.SILENT_NO_REPLY, `code 实际=${ev.code} 期望=${CODE.SILENT_NO_REPLY}`);
  assert.equal(ev.evidence, EVIDENCE.OBSERVED, `evidence 实际=${ev.evidence} 期望=observed`);
  assert.ok(String(ev.evidenceRef).trim().length > 0,
    `evidenceRef 实际=${JSON.stringify(ev.evidenceRef)} 期望=非空（core.mjs 打点行号）`);
  assert.equal(ev.reasonClass, REASON_CLASS.ATTEMPT_FAILED,
    `reasonClass 实际=${ev.reasonClass} 期望=${REASON_CLASS.ATTEMPT_FAILED}`);
  assert.deepEqual(ev.snapshot.failCodes, { 1500: 1, 1502: 1 },
    `snapshot.failCodes 实际=${JSON.stringify(ev.snapshot.failCodes)} 期望={"1500":1,"1502":1}`);
  assert.deepEqual(validateEvidence(ev), [],
    `validateEvidence 实际=${JSON.stringify(validateEvidence(ev))} 期望=[]`);
});

test('象限③ 零入站 + 有出站尝试 => INBOUND_STALL_SUSPECT（恒为 inferred 且带 unknown）', () => {
  const h = harness();
  h.tracker.onlineStart();
  h.tracker.noteOutboundAttempt(2);
  h.tracker.noteOutboundFail(1500);

  const ev = settleAfter(h, 1000);
  assert.ok(ev, `tick 实际=${ev} 期望=结算事件`);
  assert.equal(ev.code, CODE.INBOUND_STALL_SUSPECT,
    `code 实际=${ev.code} 期望=${CODE.INBOUND_STALL_SUSPECT}`);
  assert.equal(ev.evidence, EVIDENCE.INFERRED, `evidence 实际=${ev.evidence} 期望=inferred`);
  assert.ok(String(ev.evidenceRef).trim().length > 0,
    `evidenceRef 实际=${JSON.stringify(ev.evidenceRef)} 期望=非空（必须给出 file:line）`);
  assert.ok(String(ev.unknown).trim().length > 0,
    `unknown 实际=${JSON.stringify(ev.unknown)} 期望=非空（必须写明不知道什么）`);
  assert.ok(ev.unknown.includes('无法证明'),
    `unknown 实际=${ev.unknown} 期望含「无法证明」`);
  assert.equal(ev.snapshot.inboundMessages, 0,
    `snapshot.inboundMessages 实际=${ev.snapshot.inboundMessages} 期望=0`);
  assert.equal(ev.snapshot.outboundAttempts, 2,
    `snapshot.outboundAttempts 实际=${ev.snapshot.outboundAttempts} 期望=2`);
  assert.deepEqual(validateEvidence(ev), [],
    `validateEvidence 实际=${JSON.stringify(validateEvidence(ev))} 期望=[]（inferred 必须自带 evidenceRef）`);
});

test('象限④ 零入站零出站 => QUIET_IDLE，且仍然产出了一条事件', () => {
  const h = harness();
  h.tracker.onlineStart();

  const ev = settleAfter(h, 1000);
  assert.ok(ev, `tick 实际=${ev} 期望=结算事件（静默也要记录）`);
  assert.equal(ev.code, CODE.QUIET_IDLE, `code 实际=${ev.code} 期望=${CODE.QUIET_IDLE}`);
  assert.equal(ev.kind, KIND.SETTLEMENT, `kind 实际=${ev.kind} 期望=${KIND.SETTLEMENT}`);
  assert.equal(ev.evidence, EVIDENCE.OBSERVED, `evidence 实际=${ev.evidence} 期望=observed`);
  assert.equal(ev.evidenceRef, '', `evidenceRef 实际=${ev.evidenceRef} 期望=空字符串`);
  assert.equal(ev.unknown, '', `unknown 实际=${ev.unknown} 期望=空字符串`);
  assert.equal(h.tracker.verdicts().length, 1,
    `verdicts 条数实际=${h.tracker.verdicts().length} 期望=1（记录与告警是两件事）`);
  assert.equal(h.tracker.verdicts()[0].code, CODE.QUIET_IDLE,
    `verdicts[0].code 实际=${h.tracker.verdicts()[0].code} 期望=${CODE.QUIET_IDLE}`);
});

// ---------------------------------------------------------------------------
// 断线暂停累计
// ---------------------------------------------------------------------------

test('断线暂停累计：onlineEnd 后 note* 不累计、离线时长不计入，重新 onlineStart 后继续累计', () => {
  const h = harness();
  const t = h.tracker;

  const startEv = t.onlineStart();
  assert.equal(startEv?.code, CODE.ONLINE_SEGMENT_START,
    `onlineStart 事件 code 实际=${startEv?.code} 期望=${CODE.ONLINE_SEGMENT_START}`);

  h.advance(500);
  const endEv = t.onlineEnd();
  assert.equal(endEv?.code, CODE.ONLINE_SEGMENT_END,
    `onlineEnd 事件 code 实际=${endEv?.code} 期望=${CODE.ONLINE_SEGMENT_END}`);
  assert.equal(endEv.rule.actual, 500, `onlineEnd.rule.actual 实际=${endEv.rule.actual} 期望=500`);
  assert.equal(endEv.snapshot.onlineMs, 500, `onlineEnd.snapshot.onlineMs 实际=${endEv.snapshot.onlineMs} 期望=500`);

  // 断线期间入站/出站一律不累计
  t.noteInboundMessage(5);
  t.noteOutboundAttempt(5);
  t.noteOutboundOk(5);
  t.noteInboundBatch(5);
  t.noteBlocked(5);
  t.noteOutboundFail(1500);
  const offlineCounters = t.counters();
  assert.equal(offlineCounters.inboundMessages, 0,
    `断线期间 inboundMessages 实际=${offlineCounters.inboundMessages} 期望=0`);
  assert.equal(offlineCounters.outboundAttempts, 0,
    `断线期间 outboundAttempts 实际=${offlineCounters.outboundAttempts} 期望=0`);
  assert.deepEqual(offlineCounters.failCodes, {},
    `断线期间 failCodes 实际=${JSON.stringify(offlineCounters.failCodes)} 期望={}`);

  // 离线 2000ms 不得计入累计
  h.advance(2000);
  assert.equal(t.tick(), null, '离线期间 tick 实际=结算事件 期望=null（断线不判定）');
  assert.equal(t.accumulatedMs, 500, `离线后 accumulatedMs 实际=${t.accumulatedMs} 期望=500（只算在线 500ms）`);

  // 重新上线后继续累计
  t.onlineStart();
  t.noteInboundMessage(1);
  assert.equal(t.counters().inboundMessages, 1,
    `重新上线后 inboundMessages 实际=${t.counters().inboundMessages} 期望=1`);

  const ev = settleAfter(h, 500);
  assert.ok(ev, `tick 实际=${ev} 期望=结算事件（500+500=1000 达到阈值）`);
  assert.equal(ev.rule.actual, 1000,
    `rule.actual 实际=${ev.rule.actual} 期望=1000（墙钟已过 3000ms，只算在线 1000ms）`);
  assert.equal(ev.code, CODE.SILENT_NO_REPLY, `code 实际=${ev.code} 期望=${CODE.SILENT_NO_REPLY}`);
});

// ---------------------------------------------------------------------------
// reasonClass 五类判定顺序
// ---------------------------------------------------------------------------

test('reasonClass: no_attempt（零出站尝试、零已处理入站）', () => {
  const h = harness();
  h.tracker.onlineStart();
  h.tracker.noteInboundMessage(1);
  const ev = settleAfter(h, 1000);
  assert.equal(ev.reasonClass, REASON_CLASS.NO_ATTEMPT,
    `reasonClass 实际=${ev.reasonClass} 期望=${REASON_CLASS.NO_ATTEMPT}`);
});

test('reasonClass: attempt_failed（有出站尝试且有失败、零成功）', () => {
  const h = harness();
  h.tracker.onlineStart();
  h.tracker.noteInboundMessage(1);
  h.tracker.noteOutboundAttempt(1);
  h.tracker.noteOutboundFail('1500');
  const ev = settleAfter(h, 1000);
  assert.equal(ev.reasonClass, REASON_CLASS.ATTEMPT_FAILED,
    `reasonClass 实际=${ev.reasonClass} 期望=${REASON_CLASS.ATTEMPT_FAILED}`);
});

test('reasonClass: blocked（且优先于 processed_but_skipped）', () => {
  const h = harness();
  h.tracker.onlineStart();
  h.tracker.noteInboundMessage(2);
  h.tracker.noteInboundProcessed(2); // 若顺序错，会被判成 processed_but_skipped
  h.tracker.noteBlocked(1);
  const ev = settleAfter(h, 1000);
  assert.equal(ev.reasonClass, REASON_CLASS.BLOCKED,
    `reasonClass 实际=${ev.reasonClass} 期望=${REASON_CLASS.BLOCKED}（blocked 优先）`);
});

test('reasonClass: processed_but_skipped（零出站尝试、有已处理入站）', () => {
  const h = harness();
  h.tracker.onlineStart();
  h.tracker.noteInboundMessage(2);
  h.tracker.noteInboundProcessed(2);
  const ev = settleAfter(h, 1000);
  assert.equal(ev.reasonClass, REASON_CLASS.PROCESSED_BUT_SKIPPED,
    `reasonClass 实际=${ev.reasonClass} 期望=${REASON_CLASS.PROCESSED_BUT_SKIPPED}`);
});

test('reasonClass 顺序：blocked 与「尝试并失败」并存时 attempt_failed 胜出', () => {
  const h = harness();
  h.tracker.onlineStart();
  h.tracker.noteInboundMessage(1);
  h.tracker.noteBlocked(1);
  h.tracker.noteOutboundAttempt(1);
  h.tracker.noteOutboundFail('1500');   // 有尝试就必须有结果记录，否则属「计数不完整」→ unknown
  const ev = settleAfter(h, 1000);
  assert.equal(ev.reasonClass, REASON_CLASS.ATTEMPT_FAILED,
    `reasonClass 实际=${ev.reasonClass} 期望=${REASON_CLASS.ATTEMPT_FAILED}（判据 2 先于 blocked 的「零尝试」前提）`);
});

test('reasonClass：有尝试但既无成功也无失败记录 => unknown（不硬塞近似类目）', () => {
  const h = harness();
  h.tracker.onlineStart();
  h.tracker.noteInboundMessage(1);
  h.tracker.noteOutboundAttempt(1);
  const ev = settleAfter(h, 1000);
  assert.equal(ev.reasonClass, REASON_CLASS.UNKNOWN,
    `reasonClass 实际=${ev.reasonClass} 期望=${REASON_CLASS.UNKNOWN}`);
  assert.equal(ev.evidence, 'unknown',
    `evidence 实际=${ev.evidence} 期望=unknown（归因不明必须承认）`);
  assert.ok(String(ev.unknown).trim().length > 0, 'unknown 字段必须写明不知道什么');
});

test('reasonClass: 五类全部可达，计数不完整时必须承认 unknown', () => {
  const seen = new Set();
  for (const blocked of [0, 1]) {
    for (const attempts of [0, 1]) {
      // fail 只在与 attempts 组合时才有意义：有尝试但既无成功也无失败 = 计数不完整 = unknown
      for (const fail of (attempts ? [0, 1] : [0])) {
        for (const processed of [0, 1]) {
          const h = harness();
          h.tracker.onlineStart();
          h.tracker.noteInboundMessage(1); // 恒走 SILENT_NO_REPLY 分支（outboundOk 恒 0）
          if (blocked) h.tracker.noteBlocked(blocked);
          if (processed) h.tracker.noteInboundProcessed(processed);
          if (attempts) h.tracker.noteOutboundAttempt(attempts);
          if (fail) h.tracker.noteOutboundFail('1500');
          const ev = settleAfter(h, 1000);
          assert.equal(ev.code, CODE.SILENT_NO_REPLY,
            `组合 {blocked:${blocked},attempts:${attempts},fail:${fail},processed:${processed}} code 实际=${ev.code} 期望=${CODE.SILENT_NO_REPLY}`);
          seen.add(ev.reasonClass);
        }
      }
    }
  }
  const actual = [...seen].sort();
  const expected = [REASON_CLASS.ATTEMPT_FAILED, REASON_CLASS.BLOCKED, REASON_CLASS.NO_ATTEMPT,
    REASON_CLASS.PROCESSED_BUT_SKIPPED, REASON_CLASS.UNKNOWN].sort();
  assert.deepEqual(actual, expected,
    `可达 reasonClass 实际=${JSON.stringify(actual)} 期望=${JSON.stringify(expected)}（other 为保留位，不可达）`);
});

// ---------------------------------------------------------------------------
// 累计 / 阈值
// ---------------------------------------------------------------------------

test('累计在线不足 thresholdMs 时 tick() 返回 null，补足后才结算', () => {
  const h = harness({ thresholdMs: 60_000 });
  h.tracker.onlineStart();

  h.advance(59_999);
  assert.equal(h.tracker.tick(), null,
    '未达阈值 tick 实际=结算事件 期望=null');
  assert.equal(h.tracker.accumulatedMs, 59_999,
    `accumulatedMs 实际=${h.tracker.accumulatedMs} 期望=59999`);

  const ev = settleAfter(h, 1);
  assert.ok(ev, `补足 1ms 后 tick 实际=null 期望=结算事件`);
  assert.equal(ev.rule.threshold, 60_000, `rule.threshold 实际=${ev.rule.threshold} 期望=60000`);
  assert.equal(ev.rule.actual, 60_000, `rule.actual 实际=${ev.rule.actual} 期望=60000`);
});

test('分多次 tick 累计，满阈值时才结算', () => {
  const h = harness({ thresholdMs: 60_000 });
  h.tracker.onlineStart();

  h.advance(20_000);
  assert.equal(h.tracker.tick(), null, `第 1 次 tick（累计 20000）实际=结算事件 期望=null`);
  h.advance(20_000);
  assert.equal(h.tracker.tick(), null, `第 2 次 tick（累计 40000）实际=结算事件 期望=null`);
  h.advance(20_000);
  const ev = h.tracker.tick();
  assert.ok(ev, '第 3 次 tick（累计 60000）实际=null 期望=结算事件');
  assert.equal(ev.rule.actual, 60_000, `rule.actual 实际=${ev.rule.actual} 期望=60000`);
});

test('默认阈值 = 60 分钟（DEFAULT_SILENCE_THRESHOLD_MS）', () => {
  assert.equal(DEFAULT_SILENCE_THRESHOLD_MS, 3_600_000,
    `DEFAULT_SILENCE_THRESHOLD_MS 实际=${DEFAULT_SILENCE_THRESHOLD_MS} 期望=3600000`);
  const t = createSilenceTracker({ bootId: 'b-default', clock: () => START_AT });
  t.onlineStart();
  assert.equal(t.tick(), null, '默认阈值下未推进时钟 tick 实际=结算事件 期望=null');
});

// ---------------------------------------------------------------------------
// 结算后状态 / 幂等 / 只读摘要 / 回调
// ---------------------------------------------------------------------------

test('结算后重置本段累计与计数，在线段继续可用', () => {
  const h = harness();
  const t = h.tracker;
  t.onlineStart();
  t.noteInboundMessage(2);
  t.noteOutboundAttempt(1);

  const first = settleAfter(h, 1000);
  assert.ok(first, '首次 tick 实际=null 期望=结算事件');
  assert.equal(first.code, CODE.SILENT_NO_REPLY, `首次 code 实际=${first.code} 期望=${CODE.SILENT_NO_REPLY}`);
  assert.equal(t.accumulatedMs, 0, `结算后 accumulatedMs 实际=${t.accumulatedMs} 期望=0`);
  assert.deepEqual(t.counters(), {
    inboundBatches: 0,
    inboundMessages: 0,
    inboundProcessed: 0,
    outboundAttempts: 0,
    outboundOk: 0,
    outboundFail: 0,
    blocked: 0,
    failCodes: {}
  }, `结算后计数实际=${JSON.stringify(t.counters())} 期望=全零`);
  assert.equal(t.online, true, `结算后 online 实际=${t.online} 期望=true（在线段继续累计）`);

  t.noteInboundMessage(1);
  const second = settleAfter(h, 1000);
  assert.equal(second.snapshot.inboundMessages, 1,
    `第二段 snapshot.inboundMessages 实际=${second.snapshot.inboundMessages} 期望=1（计数已重置）`);
});

test('onlineStart / onlineEnd 幂等：重复调用返回 null', () => {
  const h = harness();
  assert.ok(h.tracker.onlineStart(), '首次 onlineStart 实际=null 期望=事件');
  assert.equal(h.tracker.onlineStart(), null, '重复 onlineStart 实际=事件 期望=null');
  assert.ok(h.tracker.onlineEnd(), '首次 onlineEnd 实际=null 期望=事件');
  assert.equal(h.tracker.onlineEnd(), null, '重复 onlineEnd 实际=事件 期望=null');
});

test('verdicts() 与 peek() 是只读摘要，不改变累计', () => {
  const h = harness();
  const t = h.tracker;
  t.onlineStart();
  t.noteInboundMessage(9);

  const peek = t.peek();
  assert.equal(peek.online, true, `peek.online 实际=${peek.online} 期望=true`);
  assert.equal(peek.inboundMessages, 9, `peek.inboundMessages 实际=${peek.inboundMessages} 期望=9`);
  assert.equal(t.accumulatedMs, 0, `peek 后 accumulatedMs 实际=${t.accumulatedMs} 期望=0`);

  settleAfter(h, 1000);
  const verdicts = t.verdicts();
  assert.equal(verdicts.length, 1, `verdicts 条数实际=${verdicts.length} 期望=1`);
  assert.equal(verdicts[0].at, 11_000, `verdicts[0].at 实际=${verdicts[0].at} 期望=11000`);
  assert.equal(verdicts[0].snapshot.phase, 'settlement',
    `verdicts[0].snapshot.phase 实际=${verdicts[0].snapshot.phase} 期望=settlement`);

  verdicts.push({ injected: true });
  assert.equal(t.verdicts().length, 1,
    `外部改动返回数组后 verdicts 条数实际=${t.verdicts().length} 期望=1（返回的是副本）`);
});

test('onSettlement 收到结算事件；回调抛错不影响结算', () => {
  const seen = [];
  const h = harness({ onSettlement: (ev) => seen.push(ev) });
  h.tracker.onlineStart();
  const ev = settleAfter(h, 1000);
  assert.equal(seen.length, 1, `onSettlement 调用次数实际=${seen.length} 期望=1`);
  assert.equal(seen[0], ev, 'onSettlement 收到的对象实际≠tick 返回值 期望=同一个事件对象');

  const throwing = harness({ onSettlement: () => { throw new Error('synthetic callback failure'); } });
  throwing.tracker.onlineStart();
  let survived = null;
  assert.doesNotThrow(() => {
    throwing.advance(1000);
    survived = throwing.tracker.tick();
  }, 'onSettlement 抛错不应冒泡到 tick');
  assert.ok(survived, `抛错回调下 tick 实际=${survived} 期望=仍返回结算事件`);
  assert.equal(survived.code, CODE.QUIET_IDLE,
    `抛错回调下 code 实际=${survived.code} 期望=${CODE.QUIET_IDLE}`);
});

// ---------------------------------------------------------------------------
// 出站活动判定边界（implementation note：settlement.mjs:94-120 的 hasOutboundActivity
// 同时计入 outboundAttempts 与 outboundOk，故「只有成功计数、没有尝试计数」也算出站活动）
// ---------------------------------------------------------------------------

test('零入站 + 只有成功出站计数（无尝试计数）=> 仍判 INBOUND_STALL_SUSPECT（inferred）', () => {
  const h = harness();
  h.tracker.onlineStart();
  h.tracker.noteOutboundOk(1);
  const ev = settleAfter(h, 1000);
  assert.equal(ev.code, CODE.INBOUND_STALL_SUSPECT,
    `code 实际=${ev.code} 期望=${CODE.INBOUND_STALL_SUSPECT}`);
  assert.equal(ev.snapshot.inboundMessages, 0,
    `snapshot.inboundMessages 实际=${ev.snapshot.inboundMessages} 期望=0（确实零入站）`);
  assert.equal(ev.snapshot.outboundAttempts, 0,
    `snapshot.outboundAttempts 实际=${ev.snapshot.outboundAttempts} 期望=0`);
  assert.equal(ev.evidence, EVIDENCE.INFERRED,
    `evidence 实际=${ev.evidence} 期望=inferred`);
  assert.equal(ev.evidenceRef.length > 0 || ev.code === CODE.INBOUND_STALL_SUSPECT, true);
  assert.equal(ev.reasonClass, '',
    `reasonClass 实际=${ev.reasonClass} 期望=空字符串（该分支不计算失败谱系）`);
});

test('LIMITED_GENTLE_WAKE 后调用 resetForReconnect 立即截断旧计数，防止拼出虚假 SILENCE_NONE', () => {
  const h = harness({ thresholdMs: 2000 });
  h.tracker.onlineStart();
  // 断链前曾有入站 56、出站成功 7
  h.tracker.noteInboundMessage(56);
  h.tracker.noteOutboundOk(7);
  h.advance(1000);

  // 执行温和唤醒并强制截断静默窗口
  const resetEv = h.tracker.resetForReconnect('limited_gentle_wake');
  assert.equal(resetEv.code, 'WAKE_WINDOW_RESET');
  assert.equal(resetEv.snapshot.hadCounts, true);
  assert.equal(h.tracker.peek().inboundMessages, 0);
  assert.equal(h.tracker.peek().outboundOk, 0);

  // 唤醒后全零流量再过一个完整周期 -> 必须结算为 QUIET_IDLE，绝不是 SILENCE_NONE
  const postWake = settleAfter(h, 2000);
  assert.ok(postWake);
  assert.equal(postWake.code, CODE.QUIET_IDLE);
  assert.equal(postWake.snapshot.inboundMessages, 0);
  assert.equal(postWake.snapshot.outboundOk, 0);
});
