import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHealthAnomalyTracker } from '../android/container-watchdog.mjs';

function flap(tracker, at, elapsed = 55) {
  tracker.noteMsfStatus(0, at);
  tracker.noteMsfStatus(1, at + elapsed);
}

function incident(tracker) {
  tracker.noteOutboundFail('1504', 20_000);
  for (const at of [22_000, 40_000, 58_000]) flap(tracker, at);
  return 59_000;
}

test('one unknown send plus repeated short flips gives a reply warning without blocking the bridge', () => {
  const tracker = createHealthAnomalyTracker();
  const now = incident(tracker);
  const state = tracker.evaluate(now);
  assert.equal(state.replyPathSuspected, true);
  assert.equal(state.recentMsfFlaps, 3);
  assert.equal(state.outboundFailActive, false);
  assert.equal(state.anyDegraded, false);
  assert.equal(tracker.snapshot(now).replyPathSuspected, true);
});

test('quiet chats, one unconfirmed send and flap-only periods do not alone raise a reply warning', () => {
  const tracker = createHealthAnomalyTracker();
  assert.equal(tracker.evaluate(600_000).replyPathSuspected, false);
  for (const at of [22_000, 40_000, 58_000]) flap(tracker, at);
  assert.equal(tracker.evaluate(59_000).replyPathSuspected, false);
  const attemptOnly = createHealthAnomalyTracker();
  attemptOnly.noteOutboundFail('1504', 20_000);
  flap(attemptOnly, 22_000);
  assert.equal(attemptOnly.evaluate(59_000).replyPathSuspected, false);
  tracker.noteOutboundFail('1503', 59_000);
  assert.equal(tracker.evaluate(59_001).replyPathSuspected, false);
});

test('only genuine traffic clears the signal immediately; an online callback is not traffic', () => {
  for (const method of ['noteInbound', 'noteOutboundOk']) {
    const tracker = createHealthAnomalyTracker();
    const now = incident(tracker);
    tracker.noteMsfStatus('online', now + 1);
    assert.equal(tracker.evaluate(now + 2).replyPathSuspected, true);
    tracker[method](now + 3);
    assert.equal(tracker.evaluate(now + 4).replyPathSuspected, false);
    assert.equal(tracker.snapshot(now + 4).lastTrueHealthyAt, now + 3);
  }
});

test('long and expired transitions are not counted as current short flips', () => {
  const tracker = createHealthAnomalyTracker();
  tracker.noteOutboundFail('1504', 20_000);
  for (const at of [22_000, 40_000, 58_000]) flap(tracker, at, 9_000);
  assert.equal(tracker.evaluate(70_000).recentMsfFlaps, 0);
  const now = incident(tracker);
  assert.equal(tracker.evaluate(now + 120_001).replyPathSuspected, false);
  assert.equal(tracker.snapshot(now + 120_001).lastTrueHealthyAt, 0);
  tracker.noteForceRelogin();
  assert.equal(tracker.snapshot(now).recentMsfFlaps, 0);
});

test('the Android warning branch only records evidence, with no reconnect, relogin or phase mutation', () => {
  const source = fs.readFileSync(new URL('../android/container-bot.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('if (replyPathSuspected !== replyPathWasSuspected)');
  const end = source.indexOf('if (authenticated && anomalyNow?.anyDegraded)', start);
  assert.ok(start >= 0 && end > start);
  const body = source.slice(start, end);
  assert.match(body, /QQ_REPLY_PATH_SUSPECTED/);
  assert.match(body, /decision: 'observe_only'/);
  assert.doesNotMatch(body, /\b(?:save|startBot|wakeSession|setProbeDegraded|hotReconnectInProcess|submitManualQuickLogin|cleanExitToManualLogin)\s*\(/);
});

test('high-frequency 18s MSF flap storm stays visible even when sporadic inbound arrives, then ages out cleanly', () => {
  const tracker = createHealthAnomalyTracker();
  for (const at of [10_000, 28_000, 46_000, 64_000, 82_000]) flap(tracker, at, 45);
  assert.equal(tracker.evaluate(83_000).msfFlaps2m, 5);
  assert.equal(tracker.evaluate(83_000).msfFlapStorm, true);
  assert.equal(tracker.evaluate(83_000).anyDegraded, false);
  // Sporadic inbound clears replyPathSuspected but must NOT hide ongoing 18s MSF flapping storm
  tracker.noteInbound(84_000);
  const afterInbound = tracker.evaluate(85_000);
  assert.equal(afterInbound.replyPathSuspected, false);
  assert.equal(afterInbound.msfFlapStorm, true);
  assert.equal(afterInbound.msfFlaps2m, 5);
  // Ages out cleanly after 2 minutes without flaps
  assert.equal(tracker.evaluate(210_000).msfFlapStorm, false);
  assert.equal(tracker.evaluate(210_000).msfFlaps2m, 0);
});

test('container-bot and agent server enforce ipv4first + 500ms family autoselect timeout to avoid IPv6 blackholes', () => {
  const botSrc = fs.readFileSync(new URL('../android/container-bot.mjs', import.meta.url), 'utf8');
  const srvSrc = fs.readFileSync(new URL('../input/agent-app/src/server.js', import.meta.url), 'utf8');
  assert.match(botSrc, /setDefaultResultOrder\('ipv4first'\)/);
  assert.match(botSrc, /--dns-result-order=ipv4first/);
  assert.match(botSrc, /--network-family-autoselection-attempt-timeout=500/);
  assert.match(srvSrc, /setDefaultResultOrder\('ipv4first'\)/);
  assert.match(srvSrc, /setDefaultAutoSelectFamilyAttemptTimeout\?\.\(500\)/);
});
