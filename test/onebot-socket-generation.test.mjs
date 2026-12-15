import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { setImmediate as flush } from 'node:timers/promises';

// Only replace the wire; keep the real client, account guard and RPC queue.
const transport = `import { EventEmitter } from 'node:events';
export default class Socket extends EventEmitter {
  static OPEN = 1;
  readyState = 0;
  sent = [];
  open() { this.readyState = 1; this.emit('open'); }
  send(data, cb) { this.sent.push(JSON.parse(data)); cb?.(); }
  terminate() { this.readyState = 3; this.emit('close', 1006); }
  receive(frame) { this.emit('message', JSON.stringify(frame)); }
}`;
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'ws' && context.parentURL?.endsWith('/onebot/onebot.js')) {
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(transport) };
  }
  return next(specifier, context);
} });
const { OneBotClient } = await import('../input/agent-app/src/onebot/onebot.js');
hooks.deregister();
const { EXPECTED_ACCOUNT_ID: id } = await import('../input/agent-app/src/onebot/local-account-guard.js');
const ok = { status: 'ok', retcode: 0, data: { user_id: id } };
async function setup(t) {
  t.mock.method(globalThis, 'fetch', async () => Response.json(ok));
  const events = [];
  const client = new OneBotClient({ onEvent: e => events.push(e.message_id) });
  client.skipQqCatalog = true;
  t.after(() => client.close());
  await client.connect();
  const old = client.socket;
  old.open();
  await flush();
  assert.equal(old.sent[0].action, 'get_login_info');
  return { client, old, events };
}

test('connect twice settles old RPC immediately; only verified new socket delivers messages', async t => {
  const { client, old, events } = await setup(t);
  assert.equal(client.wsPending.size, 1);
  await client.connect();
  assert.equal(client.connected, false);
  assert.equal(client.wsPending.size, 0);
  const next = client.socket;
  next.open();
  await flush();
  assert.equal(client.lastConnectError, '');
  assert.equal(next.sent[0].action, 'get_login_info');
  old.receive({ ...ok, echo: next.sent[0].echo });
  assert.equal(client.selfId, '');
  next.receive({ ...ok, echo: next.sent[0].echo });
  await flush();
  assert.equal(client.dualVerified, true);
  old.emit('pong');
  assert.equal(client.pongsSeen, 0);
  old.receive({ self_id: id, message_id: 1 });
  next.receive({ self_id: id, message_id: 2 });
  next.receive({ self_id: id === '99999999' ? '88888888' : '99999999', message_id: 3 });
  assert.deepEqual(events, [2]);
  assert.equal(client.dualVerified, false);
});

test('remote close invalidates socket during backoff and fences late errors and login failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, old } = await setup(t);
  old.terminate();
  old.emit('error', Error('stale'));
  old.emit('pong');
  await flush();
  assert.equal(client.lastConnectError, '');
  assert.equal(client.socket, null);
  assert.equal(client.pongsSeen, 0);
  assert.equal(client.connected, false);
  assert.ok(client.reconnectTimer);
  t.mock.timers.tick(3000);
  const next = client.socket;
  assert.ok(next && next !== old);
  next.open();
  await flush();
  next.receive({ ...ok, echo: next.sent[0].echo });
  await flush();
  assert.equal(client.dualVerified, true);
});

test('late login success cannot mark replacement handshake connected', async t => {
  const { client, old } = await setup(t);
  const login = Promise.withResolvers();
  t.mock.method(client, 'call', () => login.promise);
  await client.reconnect();
  const second = client.socket;
  second.open();
  await client.reconnect();
  login.resolve(ok.data);
  await flush();
  assert.notEqual(old, second);
  assert.equal(client.connected, false);
  assert.equal(client.selfId, '');
  assert.equal(client.lastConnectError, '');
});
