// 「全面」档的挂起恢复：真机造不出挂起（proot 下 kill -STOP 无效，已用 dummy 进程证明），
// 所以这里用**真实模块**跑完整判定链，把「什么情况下允许动手」钉死。
//
// 执行链（android/container-bot.mjs:3043-3082）：
//   每 60s probeHttpGet('127.0.0.1', agentConsolePort(), '/api/chats', 5000)
//     → 200            : consoleWatchdog.recordHealthy()，计数归零
//     → 非 200 / 超时   : consoleWatchdog.recordFailure()
//         · 启动 2 分钟内且从未健康过 → ignoredInGrace，不计数（避免把慢启动当成挂起）
//         · 连续 3 次失败 → restartAgentOnly = true
//             · recoverHung=false（关闭/有限）→ 只发 COMPONENT_HANG_SKIPPED，**不杀**
//             · recoverHung=true （全面）     → SIGKILL 掉 Agent 进程，**QQ 原生会话不动**
//
// ★ 为什么这条必须钉死：过去 51 次掉线里，有 12 次是「温和唤醒」在会话已不可用时仍在尝试，
//   12-04 的三连踢就发生在连续尝试期间。全面档是唯一允许动手的档位，
//   它的边界必须比其它两档更严，绝不能退化成「探测失败就重启」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  MODES, FULL_MODE_LOCKED, normalize, componentRecoveryPlan
} from '../android/health/keepalive-config.mjs';
import { createAgentConsoleWatchdogState } from '../android/container-watchdog.mjs';

const planOf = (mode) => componentRecoveryPlan(normalize({ keepaliveMode: mode }).config);

test('full 档必须已开放，且必须由用户主动选择', () => {
  assert.equal(FULL_MODE_LOCKED, false, '全面档应当已经开放');
  assert.equal(planOf(MODES.FULL).mode, 'full');
  // 旧配置/未知值/空值一律落在 limited，绝不自动升级到 full
  for (const raw of [undefined, '', 'standard', 'enhanced', 'extreme', 'FULL_', 'on', 1]) {
    const mode = normalize({ keepaliveMode: raw }).config.system.keepaliveMode;
    assert.notEqual(mode, MODES.FULL, `「${raw}」不该自动落到 full`);
  }
});

test('三档的动作边界：只有 full 允许处理挂起', () => {
  assert.deepEqual(planOf(MODES.OFF), { mode: 'off', restartExited: false, recoverHung: false, observe: true, autoLogin: false });
  assert.deepEqual(planOf(MODES.LIMITED), { mode: 'limited', restartExited: true, recoverHung: false, observe: true, autoLogin: false });
  assert.deepEqual(planOf(MODES.FULL), { mode: 'full', restartExited: true, recoverHung: true, observe: true, autoLogin: false });
});

test('任何一档都不含自动登录', () => {
  for (const mode of [MODES.OFF, MODES.LIMITED, MODES.FULL]) {
    assert.equal(planOf(mode).autoLogin, false, `${mode} 档不许自动登录`);
  }
});

test('挂起判定：启动 2 分钟宽限内从未健康过 ⇒ 不计数（慢启动不算挂起）', () => {
  const wd = createAgentConsoleWatchdogState();
  const t0 = 1_000_000;
  // 宽限按 elapsed < 120_000 判定（container-watchdog.mjs:698），探测间隔 60s
  // ⇒ 第 1 次(0s)、第 2 次(60s) 在宽限内，第 3 次(120s) 起开始计数
  const r1 = wd.recordFailure({ now: t0, startedAt: t0 });
  assert.equal(r1.ignoredInGrace, true, '启动瞬间的失败不算挂起');
  assert.equal(r1.restartAgentOnly, false);

  const r2 = wd.recordFailure({ now: t0 + 60_000, startedAt: t0 });
  assert.equal(r2.ignoredInGrace, true, '60 秒时仍在宽限内');
  assert.equal(r2.restartAgentOnly, false);
  assert.equal(wd.snapshot().consecutiveFails, 0, '宽限内的失败一律不计数');

  // 120 秒整：已出宽限，开始计数 —— 但只是计数，不动手
  const r3 = wd.recordFailure({ now: t0 + 120_000, startedAt: t0 });
  assert.equal(r3.ignoredInGrace, false, '120 秒已出宽限');
  assert.equal(r3.restartAgentOnly, false, '第 1 次计数不动手');
  assert.equal(wd.snapshot().consecutiveFails, 1);

  // 从未健康过的进程，出了宽限后同样要数满 3 次才动手
  assert.equal(wd.recordFailure({ now: t0 + 180_000, startedAt: t0 }).restartAgentOnly, false);
  assert.equal(wd.recordFailure({ now: t0 + 240_000, startedAt: t0 }).restartAgentOnly, true);
});

test('挂起判定：必须连续 3 次失败才动手，中途一次健康就清零', () => {
  const wd = createAgentConsoleWatchdogState();
  const t0 = 1_000_000;
  // 先让它「健康过」，否则永远在宽限里
  wd.recordHealthy({ now: t0, startedAt: t0 });

  // 第 1、2 次：只计数，不动手
  assert.equal(wd.recordFailure({ now: t0 + 200_000, startedAt: t0 }).restartAgentOnly, false);
  assert.equal(wd.recordFailure({ now: t0 + 260_000, startedAt: t0 }).restartAgentOnly, false);
  assert.equal(wd.snapshot().consecutiveFails, 2);

  // 中途恢复一次 → 计数清零，之前的失败不算数
  wd.recordHealthy({ now: t0 + 300_000, startedAt: t0 });
  assert.equal(wd.snapshot().consecutiveFails, 0);

  // 重新连续 3 次才动手
  assert.equal(wd.recordFailure({ now: t0 + 360_000, startedAt: t0 }).restartAgentOnly, false);
  assert.equal(wd.recordFailure({ now: t0 + 420_000, startedAt: t0 }).restartAgentOnly, false);
  assert.equal(wd.recordFailure({ now: t0 + 480_000, startedAt: t0 }).restartAgentOnly, true);
});

test('挂起判定：动手一次后计数归零，不会连杀', () => {
  const wd = createAgentConsoleWatchdogState();
  const t0 = 1_000_000;
  wd.recordHealthy({ now: t0, startedAt: t0 });
  for (let i = 1; i <= 3; i++) wd.recordFailure({ now: t0 + 200_000 + i * 60_000, startedAt: t0 });
  // 刚动手过，下一次失败又要重新数 3 次
  const after = wd.recordFailure({ now: t0 + 600_000, startedAt: t0 });
  assert.equal(after.restartAgentOnly, false, '刚杀过一次，下一次失败不能立刻再杀');
  assert.equal(wd.snapshot().consecutiveFails, 1);
});

test('挂起判定：换了新进程后重新进入宽限（避免把重启后的慢启动当成挂起）', () => {
  const wd = createAgentConsoleWatchdogState();
  const t0 = 1_000_000;
  wd.recordHealthy({ now: t0, startedAt: t0 });
  for (let i = 1; i <= 3; i++) wd.recordFailure({ now: t0 + 200_000 + i * 60_000, startedAt: t0 });
  // 宿主在起新 Agent 时会调 resetForNewProcess()
  wd.resetForNewProcess();
  const r = wd.recordFailure({ now: t0 + 700_000, startedAt: t0 + 690_000 });
  assert.equal(r.ignoredInGrace, true, '新进程刚起，应当重新享受宽限');
  assert.equal(r.restartAgentOnly, false);
});

test('full 档的挂起恢复只杀 Agent，绝不动 QQ 原生会话', () => {
  const src = fs.readFileSync(new URL('../android/container-bot.mjs', import.meta.url), 'utf8');
  const start = src.indexOf('if (res.restartAgentOnly && agentProc && agentProc.exitCode === null)');
  assert.ok(start > 0, '找不到挂起恢复分支');
  const body = src.slice(start, src.indexOf('consoleWatchdogTimer.unref', start));

  assert.match(body, /if \(!componentPlan\(\)\.recoverHung\)/, '必须先按档位裁决');
  assert.match(body, /COMPONENT_HANG_SKIPPED/, '不处理时必须留痕');
  assert.match(body, /保留 QQ 原生会话不掉线/, '必须明确只动 Agent');
  assert.match(body, /process\.kill\(deadPid, 'SIGKILL'\)/, '动手时只杀 Agent 进程');
  // 绝不能出现任何登录动作或重启整个容器
  assert.ok(!/quickLoginWithUin|getQRCodePicture|startBot\(/.test(body),
    '挂起恢复分支里不许出现登录动作或重启整个容器');
});
