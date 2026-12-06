import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Execute the real container handler without starting the QQ native runtime.
const source = fs.readFileSync(new URL('../android/container-bot.mjs', import.meta.url), 'utf8');
const start = source.indexOf('async function hotReconnectInProcess(');
const end = source.indexOf('function startLocalControlServer(', start);
assert.ok(start >= 0 && end > start);
const handler = source.slice(start, end);

function fixture(wakeInfo, { attached = true, authenticated = true, ticketInvalid = false } = {}) {
  const events = [];
  const requests = [];
  const state = { phase: 'agent-running', msfStatus: '1', lastWakeAt: 0 };
  const context = vm.createContext({
    finished: false, authenticated, state, onebot: {}, log() {},
    originalChat: attached ? { wakeSession: async options => { requests.push(options); return wakeInfo; } } : null,
    isMsfTicketInvalidError: () => ticketInvalid,
    healthEmit: event => events.push(event)
  });
  vm.runInContext(handler, context);
  return { run: () => context.hotReconnectInProcess('fixture'), state, events, requests };
}

test('a completed native sync means wait for traffic, not successful receipt', async () => {
  const f = fixture({ awake: true, invoked: ['msg.startMsgSync'], timedOut: [], failed: [] });
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(result.awaitingTraffic, true);
  assert.equal(f.events[0].code, 'QQ_MANUAL_GENTLE_WAKE');
  assert.equal(f.events[0].snapshot.syncCompleted, true);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].toggleNetwork, false);
  assert.equal(f.requests[0].force, false);
  assert.equal(f.requests[0].syncOnly, true);
});

test('foregrounding without completed message sync is not a successful wake', async () => {
  const f = fixture({ awake: true, invoked: ['session.switchToFront'], failed: ['msg.startMsgSync:rejected'] });
  assert.equal((await f.run()).ok, false);
  assert.equal(f.events[0].code, 'QQ_MANUAL_GENTLE_WAKE_UNCONFIRMED');
  assert.equal(f.events[0].snapshot.failed, 1);
  assert.equal(f.requests.length, 1);
});

test('a timed-out sync stays unconfirmed and is not retried', async () => {
  const f = fixture({ awake: false, invoked: [], timedOut: ['msg.startMsgSync'], failed: [] });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(result.awaitingTraffic, true);
  assert.equal(f.events[0].snapshot.timedOut, 1);
  assert.equal(f.requests.length, 1);
  assert.equal(f.state.phase, 'agent-running');
});

test('missing method or invalid ticket does not create a false positive or login', async () => {
  const missing = fixture(undefined);
  assert.equal((await missing.run()).ok, false);
  assert.equal(missing.state.lastWakeAt, 0);
  assert.equal(missing.events[0].snapshot.syncCompleted, false);
  const invalid = fixture({}, { ticketInvalid: true });
  assert.equal((await invalid.run()).reason, 'manual_login_required');
  assert.equal(invalid.requests.length, 0);
  assert.equal(invalid.events.length, 0);
});
