import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { MANUAL_QR_HANDOFF_EXIT, MANUAL_QR_WINDOW_MS, openManualQrRequests, validManualQrRequest } from '../android/health/manual-qr-request.mjs';

const root = fileURLToPath(new URL('../.tmp/', import.meta.url));
const source = fs.readFileSync(new URL('../android/container-bot.mjs', import.meta.url), 'utf8');
const a = source.indexOf('async function handleManualQrRequest(');
const b = source.indexOf('// ------------------------------------------------------------------ 受控命令消费循环', a);
assert(a >= 0 && b > a);
const clock = 1796465230000;
const id = '9ab12345-b123-4123-9123-0123456789ab';
const click = { id, at: clock, force: false };
function fixture(t, request = click) {
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'qq-manual-qr-test-'));
  t.after(() => {
    assert.equal(path.dirname(dir), path.resolve(root));
    assert.match(path.basename(dir), /^qq-manual-qr-test-[a-zA-Z0-9]+$/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'manual-qr.json'), JSON.stringify(request));
  return dir;
}
function driver(dir, trace, patch = {}) {
  const state = { phase: 'waiting-manual-login' };
  const sandbox = vm.createContext({
    state, finished: false, authenticated: false, initStarted: false, qrInFlight: false, quickLoginInFlight: false,
    originalChat: { close: () => {} }, onebot: { close: () => {} },
    MANUAL_QR_HANDOFF_EXIT, manualQrRequests: openManualQrRequests(dir, () => clock),
    clearQrArtifacts: () => {}, checkpointLoginDb: async () => {}, stopAuxiliaryWorkers: () => {},
    save: (phase) => { state.phase = phase; }, setTimeout: (callback) => callback(),
    requestQrOnce: () => { trace.push('native-request'); }, process: { exit: (code) => trace.push(code) },
    ...patch
  });
  vm.runInContext(source.slice(a, b), sandbox);
  return sandbox;
}

test('a manual click is durably consumed before any native submission and never replayed after a lost result', async (t) => {
  const dir = fixture(t);
  const trace = [];
  const first = driver(dir, trace, { requestQrOnce: () => {
    trace.push('native-request');
    assert.equal(openManualQrRequests(dir, () => clock).pending(), null);
    throw new Error('simulated uncertainty after native request');
  } });
  await assert.rejects(first.handleManualQrRequest(first.manualQrRequests.pending()), /simulated uncertainty/);
  const next = driver(dir, trace);
  assert.equal(next.manualQrRequests.pending(), null);
  assert.equal(await next.handleManualQrRequest(click), false, 'replayed object also cannot resubmit');
  assert.deepEqual(trace, ['native-request']);
});

test('initialized generation hands off the same click once, only the clean generation submits', async (t) => {
  const dir = fixture(t);
  const trace = [];
  const old = driver(dir, trace, { initStarted: true });
  assert.equal(await old.handleManualQrRequest(old.manualQrRequests.pending()), true);
  assert.deepEqual(trace, [MANUAL_QR_HANDOFF_EXIT]);
  assert.equal(old.finished, true);
  assert.equal(driver(dir, trace, { initStarted: true }).manualQrRequests.claim(click, 'handoff'), false);
  const next = driver(dir, trace);
  assert.equal(next.manualQrRequests.pending().id, id);
  assert.equal(await next.handleManualQrRequest(next.manualQrRequests.pending()), true);
  assert.equal(next.manualQrRequests.pending(), null);
  assert.deepEqual(trace, [MANUAL_QR_HANDOFF_EXIT, 'native-request']);
});

test('stale or malformed manual intents do not reach the login API', (t) => {
  const dir = fixture(t);
  assert.equal(openManualQrRequests(dir, () => clock + MANUAL_QR_WINDOW_MS + 1).pending(), null);
  assert.equal(validManualQrRequest({ ...click, id: '../bad' }, clock), false);
  assert.equal(validManualQrRequest({ ...click, at: clock + 1 }, clock), false);
  assert.equal(validManualQrRequest({ ...click, force: 'true' }, clock), false);
});

test('normal online click makes no native request; force click can only hand off', async (t) => {
  const dir = fixture(t);
  const trace = [];
  const active = driver(dir, trace, { authenticated: true });
  assert.equal(await active.handleManualQrRequest(active.manualQrRequests.pending()), false);
  assert.equal(active.manualQrRequests.pending(), null);
  const forced = { ...click, id: '9ab12345-b123-4123-9123-0123456789ac', force: true };
  fs.writeFileSync(path.join(dir, 'manual-qr.json'), JSON.stringify(forced));
  assert.equal(await active.handleManualQrRequest(active.manualQrRequests.pending()), true);
  assert.deepEqual(trace, [MANUAL_QR_HANDOFF_EXIT]);
});

test('Android sends UUID intents, ships the helper, and never retries a QR or a login on its own', () => {
  const svc = fs.readFileSync(new URL('../android/app/src/com/whaleonebot/ContainerService.java', import.meta.url), 'utf8');
  assert.match(svc, /UUID\.randomUUID\(\)/);
  assert.match(svc, /StandardCopyOption\.ATOMIC_MOVE/);
  assert.match(svc, /publishManualLogin\(qq, force, "qr"\)/);
  assert.match(svc, /publishManualLogin\(qq, false, "quick"\)/);
  assert.match(svc, /extractAssetAlways\("health\/manual-qr-request\.mjs"/);
  assert.match(svc, /manualQrStart \? " --manual-qr"/);
  assert.doesNotMatch(svc, /startQrRetryDaemon|QR_RETRY/);
  // No automatic login path survives in the entry: only an explicit intent can reach the native login API.
  assert.doesNotMatch(source, /void tryQuickLogin\(/);
  assert.match(source, /reportLoginReady\(\);/);
  assert.match(source, /if \(manualQrBoot \|\| manualQrRequests\?\.pending\(\) \|\| manualQuickRequests\.pending\(\) \|\| qrInFlight \|\| quickLoginInFlight\) return;/);
  assert.match(source, /quickLoginInFlight = true;\n  try \{ return await callQuickLoginForManualIntent\(\); \}/);
  assert.match(source, /MANUAL_QUICK_IGNORED/);
});
