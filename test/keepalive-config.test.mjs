import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULTS,
  LIMITS,
  DESCRIPTORS,
  MODES,
  FULL_MODE_LOCKED,
  normalize,
  normalizeMode,
  resolveKeepAliveMode,
  valueOf,
  isMsfOnline,
  triggeredProbePlan,
  componentRecoveryPlan,
  judgeDisconnect
} from '../android/health/keepalive-config.mjs';

test('C1 空配置 ⇒ 默认 limited 且不产生 changes', () => {
  const { config, changes } = normalize(null);
  assert.deepEqual(config, DEFAULTS);
  assert.equal(config.system.keepaliveMode, MODES.LIMITED);
  assert.equal(config.system.selfHealEnabled, true);
  assert.equal(config.judge.msfDownHoldMs, 180_000);
  assert.equal(config.halfDead.heartbeatFreezeMs, 180_000);
  assert.equal(changes.length, 0);
});

test('C2 用户覆盖单键 ⇒ 生效且 changes 记录 from/to', () => {
  const { config, changes } = normalize({ probe: { mode: 'interval', intervalMs: 120_000 } });
  assert.equal(config.probe.mode, 'interval');
  assert.equal(config.probe.intervalMs, 120_000);
  assert.equal(changes.length, 2);
});

test('C3 越界被夹到下界（探活间隔不得 < 60s，硬冻结不得 < 30s）', () => {
  const { config, changes } = normalize({ probe: { intervalMs: 5_000 }, halfDead: { heartbeatFreezeMs: 5_000 } });
  assert.equal(config.probe.intervalMs, 60_000);
  assert.equal(config.halfDead.heartbeatFreezeMs, 30_000);
  assert.ok(changes.some((c) => c.key === 'probe.intervalMs' && c.reason === 'below-min'));
  assert.ok(changes.some((c) => c.key === 'halfDead.heartbeatFreezeMs' && c.reason === 'below-min'));
});

test('C4 越界被夹到上界', () => {
  const { config, changes } = normalize({ system: { watchdogFusePerDay: 999 } });
  assert.equal(config.system.watchdogFusePerDay, 20);
  assert.ok(changes.some((c) => c.key === 'system.watchdogFusePerDay' && c.reason === 'above-max'));
});

test('C5 不可调键被强制回固定值（每日自动快登上限钉死 1 次）', () => {
  const { config, changes } = normalize({ relogin: { maxPerDay: 10 } });
  assert.equal(config.relogin.maxPerDay, 1);
  assert.equal(changes[0].reason, 'fixed');
});

test('C6 三重证据数不可调低', () => {
  const { config, changes } = normalize({ judge: { requireEvidence: 1 } });
  assert.equal(config.judge.requireEvidence, 3);
  assert.equal(changes[0].reason, 'fixed');
});

test('C7 垃圾值回落默认并留下原因', () => {
  const { config, changes } = normalize({ probe: { intervalMs: 'abc', mode: 'turbo' } });
  assert.equal(config.probe.intervalMs, DEFAULTS.probe.intervalMs);
  assert.equal(config.probe.mode, DEFAULTS.probe.mode);
  assert.ok(changes.some((c) => c.key === 'probe.intervalMs' && c.reason === 'not-a-number'));
  assert.ok(changes.some((c) => c.key === 'probe.mode' && c.reason === 'not-in-enum'));
});

test('C8 布尔键接受覆盖，非布尔回落', () => {
  const { config, changes } = normalize({ system: { networkRecoveryWake: true, notifyAroundClock: 'yes' } });
  assert.equal(config.system.networkRecoveryWake, true);
  assert.equal(config.system.notifyAroundClock, true);
  assert.ok(changes.some((c) => c.key === 'system.notifyAroundClock' && c.reason === 'not-boolean'));
});

test('C9 全面模式（full）已开放：用户主动选择即生效，任何一档都不自动登录 QQ', () => {
  assert.equal(FULL_MODE_LOCKED, false);
  const r = normalizeMode('full');
  assert.equal(r.mode, MODES.FULL);
  assert.equal(r.changed, false);
  const { config } = normalize({ keepaliveMode: 'full' });
  assert.equal(config.system.keepaliveMode, MODES.FULL);
  assert.equal(config.system.selfHealEnabled, true);
  // 未知值仍保守回落 limited，不会被当成全面
  assert.equal(normalizeMode('standard').mode, MODES.LIMITED);
});

test('C9b 三档动作边界：关闭只观测；有限恢复已退出组件；全面再处理确证挂起', () => {
  const off = componentRecoveryPlan(normalize({ keepaliveMode: 'off' }).config);
  assert.deepEqual(off, { mode: 'off', restartExited: false, recoverHung: false, observe: true, autoLogin: false });
  const limited = componentRecoveryPlan(normalize({ keepaliveMode: 'limited' }).config);
  assert.deepEqual(limited, { mode: 'limited', restartExited: true, recoverHung: false, observe: true, autoLogin: false });
  const full = componentRecoveryPlan(normalize({ keepaliveMode: 'full' }).config);
  assert.deepEqual(full, { mode: 'full', restartExited: true, recoverHung: true, observe: true, autoLogin: false });
});

test('C10 旧版 v1 配置（无 keepaliveMode）自动迁入 limited；off 模式同步派生 selfHealEnabled=false', () => {
  const v1 = resolveKeepAliveMode({ v: 1, silenceThresholdMs: 7200_000, selfHealEnabled: false });
  assert.equal(v1.mode, MODES.LIMITED);
  assert.equal(v1.migratedFromV1, true);
  const { config: offCfg } = normalize({ keepaliveMode: 'off' });
  assert.equal(offCfg.system.keepaliveMode, MODES.OFF);
  assert.equal(offCfg.system.selfHealEnabled, false);
});

test('C11 零发包原则：有限默认(passive)下无论在线还是 MSF 断链都不主动发 SSO 探活包', () => {
  const { config } = normalize(null);
  assert.equal(triggeredProbePlan(config, { msfStatus: 'online', outboundSilenceMs: 0 }).shouldProbe, false);
  assert.equal(triggeredProbePlan(config, { msfStatus: '2', outboundSilenceMs: 9_999_999 }).shouldProbe, false);
  const { config: offCfg } = normalize({ keepaliveMode: 'off', probe: { mode: 'interval' } });
  assert.equal(triggeredProbePlan(offCfg, { msfStatus: '2', outboundSilenceMs: 0 }).shouldProbe, false);
});

test('C12 仅显式选择 interval 模式且非 off 时才按间隔主动探活', () => {
  const { config } = normalize({ keepaliveMode: 'limited', probe: { mode: 'interval' } });
  const plan = triggeredProbePlan(config, { msfStatus: 'online', outboundSilenceMs: 0 });
  assert.equal(plan.shouldProbe, true);
  assert.equal(plan.intervalMs, DEFAULTS.probe.intervalMs);
});

test('C13 严格硬假死判据：2 分钟未达默认 3 分钟门槛 ⇒ 不判死', () => {
  const { config } = normalize(null);
  const r = judgeDisconnect(config, { msfDownHoldMs: 120_000, inboundSilenceMs: 120_000, canQuickLogin: true });
  assert.equal(r.dead, false);
  assert.equal(r.got, 1);
});

test('C14 严格硬假死判据：三重硬证据同时达 3 分钟 ⇒ 判死', () => {
  const { config } = normalize(null);
  const r = judgeDisconnect(config, { msfDownHoldMs: 180_000, inboundSilenceMs: 180_000, canQuickLogin: true });
  assert.equal(r.dead, true);
  assert.deepEqual(r.evidence, { msfDownHeld: true, inboundSilent: true, quickLoginUsable: true });
});

test('C15 快登不可用 ⇒ 永不判死', () => {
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
  for (const d of DESCRIPTORS) assert.ok(LIMITS[d.key], `描述符指向未知键: ${d.key}`);
});

test('C17 normalize 不改动传入对象（纯函数）且 isMsfOnline 兼容语义字符串', () => {
  const raw = { halfDead: { outboundSilenceMs: 1 } };
  const snapshot = JSON.stringify(raw);
  normalize(raw);
  assert.equal(JSON.stringify(raw), snapshot);
  for (const st of ['1', 1, true, 'online', 'ONLINE', 'connected', 'proxy-online']) {
    assert.equal(isMsfOnline(st), true);
  }
  for (const down of ['2', 2, 'disconnected', 'login-disconnected']) {
    assert.equal(isMsfOnline(down), false);
  }
});
