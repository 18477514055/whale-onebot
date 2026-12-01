// 健康事件模型单测（契约 docs/2026-11-28-健康事件契约.md §2 / §8）
// 全部离线、无设备、无真实时间依赖（tsWall / tsMono / clock 都注入固定值）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CODE,
  EVIDENCE,
  KIND,
  REASON_CLASS,
  createEventLog,
  fingerprint,
  makeEvent,
  serializeEvent,
  validateEvidence
} from '../android/app/assets/health/events.mjs';

const VALIDATION_MARK = 'EVIDENCE_VALIDATION';

// 固定时间戳，避免依赖真实时钟。
const base = (overrides = {}) => ({
  src: 'container',
  bootId: 'b-test',
  kind: KIND.SETTLEMENT,
  code: CODE.SILENT_NO_REPLY,
  tsWall: 1_700_000_000_000,
  tsMono: 1_000,
  ...overrides
});

// ---------------------------------------------------------------------------
// 证据三档
// ---------------------------------------------------------------------------

test('证据档位 observed：原样通过，不降级、detail 不含 EVIDENCE_VALIDATION', () => {
  const ev = makeEvent(base({ evidence: EVIDENCE.OBSERVED, detail: '直接读到的计数' }));
  assert.deepEqual(validateEvidence(ev), [], `validateEvidence 实际=${JSON.stringify(validateEvidence(ev))} 期望=[]`);
  assert.equal(ev.evidence, 'observed', `evidence 实际=${ev.evidence} 期望=observed`);
  assert.equal(ev.detail, '直接读到的计数', `detail 实际=${ev.detail} 期望=直接读到的计数`);
  assert.ok(ev.detail.includes(VALIDATION_MARK) === false,
    `detail 实际=${ev.detail} 期望不含 ${VALIDATION_MARK}`);
  assert.equal(ev.unknown, '', `unknown 实际=${ev.unknown} 期望=空字符串`);
});

test('证据档位 inferred 缺 evidenceRef：降级成 unknown，detail 含 EVIDENCE_VALIDATION', () => {
  const ev = makeEvent(base({ evidence: EVIDENCE.INFERRED }));
  assert.equal(ev.evidence, 'unknown', `evidence 实际=${ev.evidence} 期望=unknown（inferred 无 evidenceRef 必须降级）`);
  assert.ok(ev.detail.includes(VALIDATION_MARK),
    `detail 实际=${ev.detail} 期望含 ${VALIDATION_MARK}`);
  assert.ok(ev.unknown.includes('evidenceRef'),
    `unknown 实际=${ev.unknown} 期望含 evidenceRef（说明不知道什么）`);
});

test('证据档位 inferred 带 evidenceRef：保持 inferred，不降级', () => {
  const ev = makeEvent(base({ evidence: EVIDENCE.INFERRED, evidenceRef: 'qq-protocol/protocol/core.mjs:431' }));
  assert.equal(ev.evidence, 'inferred', `evidence 实际=${ev.evidence} 期望=inferred`);
  assert.equal(ev.evidenceRef, 'qq-protocol/protocol/core.mjs:431',
    `evidenceRef 实际=${ev.evidenceRef} 期望=qq-protocol/protocol/core.mjs:431`);
  assert.equal(ev.detail, '', `detail 实际=${ev.detail} 期望=空字符串`);
  assert.deepEqual(validateEvidence(ev), [], `validateEvidence 实际=${JSON.stringify(validateEvidence(ev))} 期望=[]`);
});

test('证据档位 unknown 缺 unknown 字段：同样被拦（detail 含 EVIDENCE_VALIDATION）', () => {
  const ev = makeEvent(base({ evidence: EVIDENCE.UNKNOWN }));
  assert.equal(ev.evidence, 'unknown', `evidence 实际=${ev.evidence} 期望=unknown`);
  assert.ok(ev.detail.includes(VALIDATION_MARK),
    `detail 实际=${ev.detail} 期望含 ${VALIDATION_MARK}`);
  assert.ok(ev.unknown.includes('不知道'),
    `unknown 实际=${ev.unknown} 期望写明「不知道什么」`);
  assert.ok(validateEvidence(ev).length === 0,
    `降级后的 unknown 应自带 unknown 说明，validateEvidence 实际=${JSON.stringify(validateEvidence(ev))} 期望=[]`);
});

test('证据档位 unknown 写了 unknown 字段：原样通过', () => {
  const ev = makeEvent(base({
    evidence: EVIDENCE.UNKNOWN,
    unknown: '对端是否真的发过消息：无法证明'
  }));
  assert.equal(ev.evidence, 'unknown', `evidence 实际=${ev.evidence} 期望=unknown`);
  assert.equal(ev.unknown, '对端是否真的发过消息：无法证明',
    `unknown 实际=${ev.unknown} 期望=对端是否真的发过消息：无法证明`);
  assert.equal(ev.detail, '', `detail 实际=${ev.detail} 期望=空字符串`);
});

test('证据档位非三档取值：validateEvidence 报问题，makeEvent 拦成 unknown', () => {
  const problems = validateEvidence({ ...base(), evidence: 'guess' });
  assert.equal(problems.length, 1, `problems 实际=${JSON.stringify(problems)} 期望 1 条`);
  assert.ok(problems[0].includes('observed/inferred/unknown'),
    `problems[0] 实际=${problems[0]} 期望提到三档取值`);

  const ev = makeEvent(base({ evidence: 'guess' }));
  assert.equal(ev.evidence, 'unknown', `evidence 实际=${ev.evidence} 期望=unknown`);
  assert.ok(ev.detail.includes(VALIDATION_MARK),
    `detail 实际=${ev.detail} 期望含 ${VALIDATION_MARK}`);
});

// ---------------------------------------------------------------------------
// 指纹
// ---------------------------------------------------------------------------

test('fingerprint：同输入稳定，且是 8 位小写十六进制', () => {
  const a = fingerprint(CODE.SILENT_NO_REPLY, 'silenceSettlement', 'settlement');
  const b = fingerprint(CODE.SILENT_NO_REPLY, 'silenceSettlement', 'settlement');
  assert.equal(a, b, `同输入两次实际=${a} / ${b} 期望相等`);
  assert.match(a, /^[0-9a-f]{8}$/, `fingerprint 实际=${a} 期望 8 位小写十六进制`);
});

test('fingerprint：不同 ruleId / code / phase 得到不同值', () => {
  const sameCodeDifferentRule = [fingerprint(CODE.SILENT_NO_REPLY, 'ruleA'), fingerprint(CODE.SILENT_NO_REPLY, 'ruleB')];
  assert.notEqual(sameCodeDifferentRule[0], sameCodeDifferentRule[1],
    `不同 ruleId 实际=${sameCodeDifferentRule.join(' / ')} 期望不同值`);

  const differentCode = [fingerprint(CODE.SILENCE_NONE, 'ruleA'), fingerprint(CODE.SILENT_NO_REPLY, 'ruleA')];
  assert.notEqual(differentCode[0], differentCode[1],
    `不同 code 实际=${differentCode.join(' / ')} 期望不同值`);

  const differentPhase = [fingerprint(CODE.SILENT_NO_REPLY, 'ruleA', 'settlement'), fingerprint(CODE.SILENT_NO_REPLY, 'ruleA', 'online-start')];
  assert.notEqual(differentPhase[0], differentPhase[1],
    `不同 phase 实际=${differentPhase.join(' / ')} 期望不同值`);
});

test('makeEvent 的 fp 跟随 rule.id 与 snapshot.phase', () => {
  const ruleA = makeEvent(base({ rule: { id: 'silenceSettlement', threshold: 1000, actual: 1000 } }));
  const ruleB = makeEvent(base({ rule: { id: 'otherRule', threshold: 1000, actual: 1000 } }));
  assert.equal(ruleA.fp, fingerprint(CODE.SILENT_NO_REPLY, 'silenceSettlement', ''),
    `fp 实际=${ruleA.fp} 期望=${fingerprint(CODE.SILENT_NO_REPLY, 'silenceSettlement', '')}`);
  assert.notEqual(ruleA.fp, ruleB.fp, `不同 ruleId 的 fp 实际=${ruleA.fp} / ${ruleB.fp} 期望不同`);

  const phased = makeEvent(base({ snapshot: { phase: 'settlement', inboundMessages: 3 } }));
  assert.equal(phased.fp, fingerprint(CODE.SILENT_NO_REPLY, '', 'settlement'),
    `带 phase 的 fp 实际=${phased.fp} 期望=${fingerprint(CODE.SILENT_NO_REPLY, '', 'settlement')}`);
});

// ---------------------------------------------------------------------------
// 序列化
// ---------------------------------------------------------------------------

test('serializeEvent：单行输出，不含 \\n 与 \\r', () => {
  const ev = makeEvent(base({
    evidenceRef: 'core.mjs:431\ncore.mjs:441',
    detail: '第一行\n第二行\r\n第三行'
  }));
  const line = serializeEvent(ev);
  assert.equal(line.includes('\n'), false, `行内含 \\n：实际=${JSON.stringify(line.slice(0, 80))}… 期望=单行`);
  assert.equal(line.includes('\r'), false, `行内含 \\r：实际=${JSON.stringify(line.slice(0, 80))}… 期望=单行`);
  const parsed = JSON.parse(line);
  assert.equal(parsed.detail, '第一行\n第二行\r\n第三行',
    `解析回来的 detail 实际=${JSON.stringify(parsed.detail)} 期望=原文（转义往返不丢）`);
});

test('serializeEvent：超长时被裁剪，但 code / rule / evidence 不丢', () => {
  const rule = { id: 'silenceSettlement', threshold: 3_600_000, actual: 3_600_120 };
  const ev = makeEvent(base({
    rule,
    snapshot: { phase: 'settlement', big: 'x'.repeat(6000), nested: { note: 'y'.repeat(2000) } },
    evidence: EVIDENCE.INFERRED,
    evidenceRef: 'qq-protocol/protocol/core.mjs:431,441',
    reasonClass: REASON_CLASS.ATTEMPT_FAILED,
    detail: 'd'.repeat(4000)
  }));
  const raw = JSON.stringify(ev);
  const line = serializeEvent(ev);
  assert.ok(raw.length > 2048, `原始长度实际=${raw.length} 期望 >2048（否则本条测不到裁剪）`);
  assert.ok(line.length < raw.length, `裁剪后长度实际=${line.length} 期望 < 原始 ${raw.length}`);
  assert.ok(line.length <= 2048, `裁剪后长度实际=${line.length} 期望 <=2048`);

  const parsed = JSON.parse(line);
  assert.equal(parsed.code, CODE.SILENT_NO_REPLY, `code 实际=${parsed.code} 期望=${CODE.SILENT_NO_REPLY}（裁剪不得动判定字段）`);
  assert.deepEqual(parsed.rule, rule, `rule 实际=${JSON.stringify(parsed.rule)} 期望=${JSON.stringify(rule)}`);
  assert.equal(parsed.evidence, 'inferred', `evidence 实际=${parsed.evidence} 期望=inferred`);
  assert.equal(parsed.evidenceRef, 'qq-protocol/protocol/core.mjs:431,441',
    `evidenceRef 实际=${parsed.evidenceRef} 期望=qq-protocol/protocol/core.mjs:431,441`);
  assert.equal(parsed.reasonClass, 'attempt_failed', `reasonClass 实际=${parsed.reasonClass} 期望=attempt_failed`);
  assert.equal(parsed.fp, ev.fp, `fp 实际=${parsed.fp} 期望=${ev.fp}`);
  assert.equal(parsed.detail.length, 200, `detail 长度实际=${parsed.detail.length} 期望=200（裁剪到 200 字符）`);
  assert.ok(parsed.snapshot.big.length <= 1200,
    `snapshot.big 长度实际=${parsed.snapshot.big.length} 期望 <=1200`);
});

test('serializeEvent：短事件不裁剪，round-trip 与原事件等价', () => {
  const ev = makeEvent(base({
    rule: { id: 'silenceSettlement', threshold: 1000, actual: 1000 },
    snapshot: { phase: 'settlement', inboundMessages: 3 },
    evidence: EVIDENCE.OBSERVED,
    reasonClass: REASON_CLASS.NO_ATTEMPT,
    detail: '短'
  }));
  const parsed = JSON.parse(serializeEvent(ev));
  assert.deepEqual(parsed, JSON.parse(JSON.stringify(ev)),
    `round-trip 实际=${JSON.stringify(parsed)} 期望=${JSON.stringify(ev)}`);
});

// ---------------------------------------------------------------------------
// 事件通道 / 采样通道
// ---------------------------------------------------------------------------

test('createEventLog 溢出：先丢采样，事件仍在', () => {
  let now = 0;
  const log = createEventLog({
    src: 'container',
    bootId: 'b-overflow',
    eventCap: 2,
    sampleEveryMs: 1,
    clock: () => now
  });

  for (let i = 0; i < 3; i += 1) {
    now += 10;
    const s = log.sample({ kind: KIND.JUDGE, code: CODE.SELFCHECK_SAMPLE });
    assert.ok(s, `第 ${i + 1} 条采样实际=null 期望=入队（clock 已推进 10ms > sampleEveryMs=1）`);
  }

  const codes = [CODE.QUIET_IDLE, CODE.QUIET_IDLE, CODE.SILENT_NO_REPLY];
  for (const code of codes) log.emit({ kind: KIND.SETTLEMENT, code });

  const stats = log.stats();
  assert.equal(stats.samples, 0, `溢出后样本数实际=${stats.samples} 期望=0（先丢采样）`);
  assert.equal(stats.droppedSamples, 3, `被丢弃样本数实际=${stats.droppedSamples} 期望=3`);
  assert.equal(stats.events, 3, `事件数实际=${stats.events} 期望=3（事件一条都不许丢）`);

  const lines = log.drain().map((line) => JSON.parse(line));
  const kept = lines.filter((ev) => ev.code !== CODE.EVENT_DROPPED_SAMPLE).map((ev) => ev.code);
  assert.deepEqual(kept, codes, `保留的事件 code 实际=${JSON.stringify(kept)} 期望=${JSON.stringify(codes)}`);
  assert.equal(lines.some((ev) => ev.code === CODE.SELFCHECK_SAMPLE), false,
    `drain 结果实际含采样 期望=采样已在溢出时丢弃`);
});

test('createEventLog 溢出且无采样可丢：降级本身留痕 WRITER_DEGRADED', () => {
  let now = 0;
  const log = createEventLog({ src: 'container', bootId: 'b-degrade', eventCap: 1, clock: () => now });
  log.emit({ kind: KIND.SETTLEMENT, code: CODE.QUIET_IDLE });
  log.emit({ kind: KIND.SETTLEMENT, code: CODE.SILENCE_NONE });

  const stats = log.stats();
  assert.equal(stats.degraded, true, `degraded 实际=${stats.degraded} 期望=true`);
  assert.ok(stats.events >= 2, `事件数实际=${stats.events} 期望 >=2（含 WRITER_DEGRADED 留痕 + 新事件）`);

  const codes = log.drain().map((line) => JSON.parse(line).code);
  assert.equal(codes.includes(CODE.WRITER_DEGRADED), true,
    `drain 里的 code 实际=${JSON.stringify(codes)} 期望含 ${CODE.WRITER_DEGRADED}`);
  assert.equal(codes.includes(CODE.SILENCE_NONE), true,
    `drain 里的 code 实际=${JSON.stringify(codes)} 期望含后到的事件 ${CODE.SILENCE_NONE}`);
});

test('createEventLog drain()：事件排在采样之前', () => {
  let now = 0;
  const log = createEventLog({ src: 'container', bootId: 'b-order', clock: () => now });

  // 故意先入采样、后入事件：drain 顺序必须按通道分，而不是按插入顺序。
  const sample = log.sample({ kind: KIND.JUDGE, code: CODE.SELFCHECK_SAMPLE });
  assert.ok(sample, '采样入队失败（期望入队）');
  now += 10;
  const ev = log.emit({ kind: KIND.SETTLEMENT, code: CODE.QUIET_IDLE });
  assert.ok(ev, '事件入队失败（期望入队）');

  const drained = log.drain().map((line) => JSON.parse(line));
  assert.equal(drained.length, 2, `drain 行数实际=${drained.length} 期望=2`);
  assert.equal(drained[0].code, CODE.QUIET_IDLE,
    `第 1 行 code 实际=${drained[0].code} 期望=${CODE.QUIET_IDLE}（事件在前）`);
  assert.equal(drained[1].code, CODE.SELFCHECK_SAMPLE,
    `第 2 行 code 实际=${drained[1].code} 期望=${CODE.SELFCHECK_SAMPLE}（采样在后）`);
});

test('createEventLog 采样节流：被节流的采样产出 EVENT_DROPPED_SAMPLE 留痕（排在采样之前）', () => {
  let now = 0;
  const log = createEventLog({
    src: 'container',
    bootId: 'b-throttle',
    sampleEveryMs: 1000,
    clock: () => now
  });

  const first = log.sample({ kind: KIND.JUDGE, code: CODE.SELFCHECK_SAMPLE });
  assert.ok(first, '首条采样实际=null 期望=入队');

  now = 100;
  const throttled = log.sample({ kind: KIND.JUDGE, code: CODE.SELFCHECK_SAMPLE });
  assert.equal(throttled, null, `窗口内第 2 条采样实际=${throttled} 期望=null（被节流）`);

  now = 200;
  const throttledAgain = log.sample({ kind: KIND.JUDGE, code: CODE.SELFCHECK_SAMPLE });
  assert.equal(throttledAgain, null, `窗口内第 3 条采样实际=${throttledAgain} 期望=null（被节流）`);
  assert.equal(log.stats().droppedSamples, 2,
    `droppedSamples 实际=${log.stats().droppedSamples} 期望=2`);

  // 再插一条真事件，用来验证完整顺序：事件 → 留痕 → 采样
  log.emit({ kind: KIND.SETTLEMENT, code: CODE.QUIET_IDLE });

  const drained = log.drain().map((line) => JSON.parse(line));
  const codes = drained.map((ev) => ev.code);
  assert.deepEqual(codes, [CODE.QUIET_IDLE, CODE.EVENT_DROPPED_SAMPLE, CODE.SELFCHECK_SAMPLE],
    `drain 顺序实际=${JSON.stringify(codes)} 期望=${JSON.stringify([CODE.QUIET_IDLE, CODE.EVENT_DROPPED_SAMPLE, CODE.SELFCHECK_SAMPLE])}（事件在前、采样在后，留痕夹在中间）`);
  assert.deepEqual(drained[1].rule, { id: 'sampleThrottle', threshold: 1000, actual: 2 },
    `留痕 rule 实际=${JSON.stringify(drained[1].rule)} 期望={"id":"sampleThrottle","threshold":1000,"actual":2}`);
  assert.equal(drained[1].evidence, 'observed',
    `留痕 evidence 实际=${drained[1].evidence} 期望=observed（节流次数是直接读到的事实）`);
  assert.equal(log.stats().droppedSamples, 0,
    `drain 后 droppedSamples 实际=${log.stats().droppedSamples} 期望=0（已结清）`);
});

test('createEventLog drain() 后队列清空，二次 drain 为空', () => {
  const log = createEventLog({ src: 'container', bootId: 'b-drain', clock: () => 0 });
  log.emit({ kind: KIND.SETTLEMENT, code: CODE.QUIET_IDLE });
  log.sample({ kind: KIND.JUDGE, code: CODE.SELFCHECK_SAMPLE });

  const first = log.drain();
  assert.equal(first.length, 2, `首次 drain 行数实际=${first.length} 期望=2`);
  const second = log.drain();
  assert.deepEqual(second, [], `二次 drain 实际=${JSON.stringify(second)} 期望=[]`);
  assert.equal(log.stats().events, 0, `二次 drain 后事件数实际=${log.stats().events} 期望=0`);
  assert.equal(log.stats().samples, 0, `二次 drain 后采样数实际=${log.stats().samples} 期望=0`);
});

test('createEventLog 极端溢出（>= eventCap+64）：才丢最旧事件，并通过 onOverflow 留痕', () => {
  const calls = [];
  const log = createEventLog({
    src: 'container',
    bootId: 'b-extreme',
    eventCap: 1,
    clock: () => 0,
    onOverflow: (n) => calls.push(n)
  });

  for (let i = 0; i < 65; i += 1) log.emit({ kind: KIND.SETTLEMENT, code: CODE.QUIET_IDLE });

  assert.deepEqual(calls, [64], `onOverflow 收到 实际=${JSON.stringify(calls)} 期望=[64]`);
  assert.equal(log.stats().events, 2,
    `极端溢出后事件数实际=${log.stats().events} 期望=2（splice 64 后 + 本次 push）`);
});
