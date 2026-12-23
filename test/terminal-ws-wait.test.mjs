import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { EventEmitter, once } from 'node:events';
import { createOneBotService } from '../src/service.mjs';
import { BOT_UIN } from '../src/config/account.mjs';
import { OneBotClient } from '../input/agent-app/src/onebot/onebot.js';

const container = fs.readFileSync(new URL('../android/container-bot.mjs', import.meta.url), 'utf8');
const cleanExit = container.slice(container.indexOf('async function cleanExitToManualLogin('), container.indexOf('function reportLoginReady('));
function verified(client) {
  return new Promise(resolve => {
    const off = client.onStatus(() => { if (client.dualVerified) { off(); resolve(); } });
  });
}

// Real loopback HTTP + WS with the same listener order as Android: container first,
// OneBotCore second. No native session, device, login, or external network.
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-ws-'));
  const env = process.env;
  const argv = process.argv;
  const services = [];
  const events = [];
  let client;
  t.after(async () => {
    client?.close();
    for (const service of services) await service.close();
    fs.rmSync(dir, { force: true, recursive: true });
    process.argv = argv;
    process.env = env;
  });
  process.env = { ...env, WHALE_STATE_DIR: dir };
  process.argv = [...argv, '--whale-standalone-agent'];
  for (const name of ['WHALE_ONEBOT_WS_URL', 'WHALE_ONEBOT_HTTP_URL', 'WHALE_ONEBOT_TOKEN', 'QQ_AGENT_BINDING_ID', 'WHALE_CORE_ID']) delete process.env[name];
  const save = record => fs.writeFileSync(path.join(dir, 'bot.json'), JSON.stringify(record));
  async function ready() {
    const bridge = new EventEmitter();
    bridge.capabilities = () => ['get_login_info'];
    bridge.probe = async () => ({ user_id: Number(BOT_UIN), nickname: 'fixture', online: true, online_known: true,
      sessionId: 'fixture', uid: 'u_fixture', authenticated: true, sessionAuthorized: true });
    let shutdown;
    const checkpoint = Promise.withResolvers();
    bridge.on('event', frame => {
      if (frame.reason === 'kicked_offline') {
        const state = { onebot: { port, wsPort, token } };
        const exit = vm.runInNewContext(`(${cleanExit})`, {
          finished: false, authenticated: true, state, BOOT_ID: 'fixture-1', onebot: service,
          save(phase, patch) { Object.assign(state, patch, {phase}); save(state); },
          originalChat: { close: () => bridge.emit('offline') }, // raw.detach -> offline
          checkpointLoginDb: () => checkpoint.promise, clearQrArtifacts() {}, stopAuxiliaryWorkers() {},
          log() {}, setTimeout() {}, fs: { writeFileSync() {} }, SKIP_AUTO_QUICK_FLAG: 'unused',
          enterManualOffline() {
            assert.deepEqual(JSON.parse(JSON.stringify(state.onebotTerminal)), terminal().onebotTerminal);
            save({ onebotTerminal: state.onebotTerminal });
          }
        });
        shutdown = exit({ action: frame.reason, phase: 'kicked-offline' });
      }
    });
    const token = 'terminal-fixture-only';
    const service = await createOneBotService({ bridge, projectRoot: dir, token, port: 0, wsPort: 0,
      agentPlusCompatibility: true, authorizationPolicy: 'native-session', conversationPolicy: 'original' });
    services.push(service);
    const port = service.address.port, wsPort = service.wsAddress.port;
    const endpoint = { wsUrl: `ws://127.0.0.1:${wsPort}`, httpUrl: `http://127.0.0.1:${port}`, accessToken: token };
    save({ phase: 'onebot-ready' });
    if (!client) {
      client = new OneBotClient({ ...endpoint, heartbeat: 'off', onEvent: frame => events.push(frame) });
      client.skipQqCatalog = true;
    } else Object.assign(client, endpoint);
    const proof = verified(client);
    if (services.length === 1) await client.connect(); else await client.reconnect();
    await proof;
    const terminal = (action = 'kicked_offline') => ({
      phase: action === 'kicked_offline' ? 'kicked-offline' : 'token-expired',
      onebot: null, sessionId: null, needsManualLogin: true,
      onebotTerminal: { action, port, wsPort, bootId: `fixture-${services.length}` }
    });
    const kick = async () => {
      const closed = once(client.socket, 'close');
      bridge.emit('event', { self_id: Number(BOT_UIN), post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'disable', reason: 'kicked_offline' });
      await closed;
      checkpoint.resolve();
      await shutdown;
    };
    return { client, events, terminal, kick, save, ready };
  }
  return ready();
}

test('Android: synchronous detach loses lifecycle disable; terminal written after close must cancel the scheduled retry', {timeout: 8000}, async t => {
  const { client, events, kick, ready } = await fixture(t);
  assert.ok(events.some(e => e.sub_type === 'connect'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await kick();
  assert.equal(events.filter(e => e.sub_type === 'disable').length, 0);
  assert.equal(client.dualVerified, false);
  assert.equal(client.selfId, '');
  assert.equal(client.reconnectAttempt, 1);
  t.mock.timers.tick(3000);
  assert.equal(client.socket, null);
  assert.equal(client.reconnectTimer, null);
  assert.equal(client.reconnectAttempt, 1, 'terminal must not dial the stopped service again');
  t.mock.timers.reset();
  await ready();
  assert.equal(client.dualVerified, true);
  assert.equal(client.reconnectAttempt, 0);
});

test('ticket revocation stops retries and cold start; manual reconnect verifies again and survives a short drop', {timeout: 8000}, async t => {
  const { client, save, terminal } = await fixture(t);
  const end = terminal('sso_ticket_revoked');
  save(end);
  const drop = async () => {
    const closed = once(client.socket, 'close');
    client.socket.terminate();
    await closed;
  };
  await drop();
  assert.equal(client.reconnectTimer, null);
  await client.connect();
  assert.equal(client.socket, null);
  await assert.rejects(client.call('get_login_info'), { code: 'LOCAL_ACCOUNT_GUARD' });
  const manual = verified(client);
  await client.reconnect();
  assert.equal(client.dualVerified, false);
  await manual;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await drop();
  assert.ok(client.reconnectTimer);
  t.mock.timers.tick(2999);
  assert.equal(client.socket, null);
  const automatic = verified(client);
  t.mock.timers.tick(1);
  assert.ok(client.socket);
  t.mock.timers.reset();
  await automatic;
  end.onebotTerminal.bootId = 'fixture-2';
  save(end);
  await drop();
  assert.equal(client.reconnectTimer, null, 'a new generation can independently end on the same ports');
});

test('no pause on phase text, unknown actions, mismatched ports, missing generation or a non-integrated client', {timeout: 8000}, async t => {
  const { client, save, terminal } = await fixture(t);
  for (const patch of [null, { action: 'force_relogin' }, { port: 1 }, { wsPort: 1 }, { bootId: '' }, {}]) {
    const end = terminal();
    if (!patch) delete end.onebotTerminal;
    else Object.assign(end.onebotTerminal, patch);
    if (patch && !Object.keys(patch).length) process.argv = process.argv.filter(arg => arg !== '--whale-standalone-agent');
    save(end);
    const closed = once(client.socket, 'close');
    client.socket.terminate();
    await closed;
    assert.ok(client.reconnectTimer);
    const proof = verified(client);
    await client.connect();
    await proof;
  }
});
