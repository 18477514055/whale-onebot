/**
 * 保活参数契约单测：默认值 / 用户覆盖 / 上下限夹取 / 不可调键 / A1 探活计划 / A2 三重证据。
 * 全部离线，无设备、无时间依赖。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULTS,
  LIMITS,
  DESCRIPTORS,
  normalize,
  valueOf,
  triggeredProbePlan,
  judgeDisconnect,
} from '../android/health/keepalive-config.mjs';

test('C1 空配置 ⇒ 全默认值，且不产生 changes', () => {
  const { config, changes } = normalize(null);
  assert.deepEqual(config, DEFAULTS);
  assert.equal(changes.length, 0);
});

test('C2 用户覆盖单键 ⇒ 生效且 changes 记录 from/to', () => {
  const { config, changes } = normalize({ halfDead: { outboundSilenceMs: 7_200_000 } });
  assert.equal(valueOf(config, 'halfDead.outboundSilenceMs'), 7_200_000);
  const c = changes.find((x) => x.key === 'halfDead.outboundSilenceMs');
  assert.ok(c, 'changes 必须包含被改的键');
  assert.equal(c.from, DEFAULTS.halfDead.outboundSilenceMs);
  assert.equal(c.to, 7_200_000);
  assert.equal(c.reason, 'user');
});

test('C3 越界被夹到下界（探活间隔不得 < 60s）', () => {
  const { config, changes } = normalize({ probe: { intervalMs: 5_000 } });
  assert.equal(valueOf(config, 'probe.intervalMs'), 60_000);
  assert.equal(changes.find((x) => x.key === 'probe.intervalMs').reason, 'below-min');
});

test('C4 越界被夹到上界', () => {
  const { config } = normalize({ halfDead: { outboundSilenceMs: 999_999_999 } });
  assert.equal(valueOf(config, 'halfDead.outboundSilenceMs'), LIMITS['halfDead.outboundSilenceMs'].max);
});

test('C5 不可调键被强制回固定值（每日自动快登上限钉死 1 次）', () => {
  const { config, changes } = normalize({ relogin: { maxPerDay: 50 } });
  assert.equal(valueOf(config, 'relogin.maxPerDay'), 1);
  assert.equal(changes.find((x) => x.key === 'relogin.maxPerDay').reason, 'fixed');
});

test('C6 三重证据数不可调低', () => {
  const { config } = normalize({ judge: { requireEvidence: 1 } });
  assert.equal(valueOf(config, 'judge.requireEvidence'), 3);
});

test('C7 垃圾值回落默认并留下原因', () => {
  const { config, changes } = normalize({ probe: { mode: 'always', intervalMs: 'abc' } });
  assert.equal(valueOf(config, 'probe.mode'), 'passive');
  assert.equal(valueOf(config, 'probe.intervalMs'), DEFAULTS.probe.intervalMs);
  assert.equal(changes.find((x) => x.key === 'probe.mode').reason, 'not-in-enum');
  assert.equal(changes.find((x) => x.key === 'probe.intervalMs').reason, 'not-a-number');
});

test('C8 布尔键接受覆盖，非布尔回落', () => {
  const a = normalize({ system: { notifyAroundClock: false } });
  assert.equal(valueOf(a.config, 'system.notifyAroundClock'), false);
  const b = normalize({ system: { notifyAroundClock: 'no' } });
  assert.equal(valueOf(b.config, 'system.notifyAroundClock'), DEFAULTS.system.notifyAroundClock);
});

test('C9 A1：MSF 正常 + 出站未超阈 + passive ⇒ 不探', () => {
  const { config } = normalize(null);
  const plan = triggeredProbePlan(config, { msfStatus: '1', outboundSilenceMs: 60_000 });
  assert.equal(plan.shouldProbe, false);
  assert.equal(plan.reason, 'passive-idle');
});

test('C10 A1：MSF≠1 ⇒ 立刻探，用断链间隔', () => {
  const { config } = normalize(null);
  const plan = triggeredProbePlan(config, { msfStatus: '2', outboundSilenceMs: 0 });
  assert.equal(plan.shouldProbe, true);
  assert.equal(plan.intervalMs, DEFAULTS.probe.msfDownIntervalMs);
  assert.equal(plan.reason, 'msf-down');
});

test('C11 A1：出站静默到 60 分钟 ⇒ 触发一次探，原因是 outbound-silent', () => {
  const { config } = normalize(null);
  const plan = triggeredProbePlan(config, { msfStatus: '1', outboundSilenceMs: 3_600_000 });
  assert.equal(plan.shouldProbe, true);
  assert.equal(plan.reason, 'outbound-silent');
});

test('C12 A1：用户显式选 interval 模式 ⇒ 按间隔探（默认 5 分钟）', () => {
  const { config } = normalize({ probe: { mode: 'interval' } });
  const plan = triggeredProbePlan(config, { msfStatus: '1', outboundSilenceMs: 0 });
  assert.equal(plan.shouldProbe, true);
  assert.equal(plan.intervalMs, DEFAULTS.probe.intervalMs);
});

test('C13 A2：只有两重证据 ⇒ 不判死', () => {
  const { config } = normalize(null);
  const r = judgeDisconnect(config, { msfDownHoldMs: 120_000, inboundSilenceMs: 0, canQuickLogin: true });
  assert.equal(r.got, 2);
  assert.equal(r.dead, false);
});

test('C14 A2：三重同时成立 ⇒ 判死', () => {
  const { config } = normalize(null);
  const r = judgeDisconnect(config, { msfDownHoldMs: 120_000, inboundSilenceMs: 300_000, canQuickLogin: true });
  assert.equal(r.dead, true);
  assert.deepEqual(r.evidence, { msfDownHeld: true, inboundSilent: true, quickLoginUsable: true });
});

test('C15 A2：快登不可用 ⇒ 永不判死（没有可执行的恢复手段）', () => {
  const { config } = normalize(null);
  const r = judgeDisconnect(config, { msfDownHoldMs: 999_999, inboundSilenceMs: 999_999, canQuickLogin: false });
  assert.equal(r.dead, false);
  assert.equal(r.evidence.quickLoginUsable, false);
});

test('C16 DESCRIPTORS 覆盖全部可调键，且每个都有 label 与默认值', () => {
  const adjustable = Object.keys(LIMITS).filter((k) => !LIMITS[k].fixed);
  for (const key of adjustable) {
    const d = DESCRIPTORS.find((x) => x.key === key);
    assert.ok(d, `缺少描述符: ${key}`);
    assert.ok(d.label && d.label.length > 0, `缺少 label: ${key}`);
    assert.notEqual(d.def, undefined, `缺少默认值: ${key}`);
  }
  // 反向：描述符不许指向不存在的键
  for (const d of DESCRIPTORS) assert.ok(LIMITS[d.key], `描述符指向未知键: ${d.key}`);
});

test('C17 normalize 不改动传入对象（纯函数）', () => {
  const raw = { halfDead: { outboundSilenceMs: 1 } };
  const snapshot = JSON.stringify(raw);
  normalize(raw);
  assert.equal(JSON.stringify(raw), snapshot);
});

test('C18 A1：msfStatus 为 online/connected/proxy-online/1/true 均视为在线，不误触发 msf-down', () => {
  const { config } = normalize(null);
  for (const st of ['1', 1, true, 'online', 'ONLINE', 'connected', 'proxy-online']) {
    const plan = triggeredProbePlan(config, { msfStatus: st, outboundSilenceMs: 0 });
    assert.equal(plan.shouldProbe, false, `状态 ${String(st)} 不应触发 msf-down`);
    assert.equal(plan.reason, 'passive-idle');
  }
  for (const down of ['2', 2, 'disconnected', 'login-disconnected']) {
    const plan = triggeredProbePlan(config, { msfStatus: down, outboundSilenceMs: 0 });
    assert.equal(plan.shouldProbe, true, `状态 ${String(down)} 应触发 msf-down`);
    assert.equal(plan.reason, 'msf-down');
  }
});
