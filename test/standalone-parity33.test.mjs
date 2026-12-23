import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { setImmediate as turn } from 'node:timers/promises';
import { bindStandaloneLogin, main } from '../src/protocol-standalone.mjs';
import { MonitorEventLog } from '../src/protocol/monitor-telemetry.mjs';

function fixture(t, opts = { qr: true }) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sea33-'));
  const f = { stateDir, qr: 0, quick: 0, list: 0, init: 0, starts: 0, attached: 0, closes: 0,
    exits: [], bridge: new EventEmitter(), time: Date.now() };
  f.login = {
    addKernelLoginListener(listener) { f.listener = listener; }, connect() {}, getMachineGuid: () => 'fixture',
    getQRCodePicture() { f.qr++; },
    getLoginList() { f.list++; return { LocalLoginInfoList: [{ uin: '123456', isQuickLogin: true }] }; },
    quickLoginWithUin() { f.quick++; return { result: 0 }; }
  };
  f.bridge.attach = () => { f.attached++; };
  f.stop = bindStandaloneLogin({ login: f.login, opts: { host: 'mock.invalid', wsPath: '/', reverseWs: [], ...opts }, stateDir,
    runtimeDir: stateDir, globalDir: stateDir, hostOsMeta: {}, machineId: 'fixture', coldStartHours: 0,
    monitorLog: new MonitorEventLog(stateDir, { botId: 'standalone', bootId: 'fixture' }),
    session: {
      init(config, depends, dispatcher, listener) { f.init++; f.dep = depends; f.ready = listener; },
      getMsgService: () => ({}), getSessionId: () => 'fake',
      getMSFService: () => ({ addKernelMSFListener(listener) { f.msf = listener; } })
    },
    startup: { start() { f.starts++; } }, riskProfileStore: { noteLogin() {}, recordKick() {} },
    egressMonitor: { start() {} }, makeBridge: () => f.bridge,
    makeService({ onHealthEvent }) {
      f.health = onHealthEvent;
      return { address: { port: 0 }, wsAddress: { port: 0 }, close() { f.closes++; } };
    },
    now: () => f.time, exit: code => f.exits.push(code),
    every(fn, ms) { if (ms === 5000) f.tick = fn; return {}; }
  });
  t.after(async () => { await f.stop(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  f.snapshot = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'forensics-latest.json'), 'utf8'));
  f.advance = ms => { f.time += ms; f.tick(); };
  return f;
}

async function online(t) {
  const f = fixture(t);
  f.listener.onLoginConnected();
  f.listener.onLoginConnected();
  f.listener.onQRCodeLoginSucceed({ uin: '123456', uid: 'mock' });
  f.listener.onUserLoggedIn('123456');
  assert.deepEqual([f.qr, f.init, f.starts], [1, 1, 1]);
  f.dep.onMSFStatusChange(2);
  await turn();
  assert.equal(f.attached, 0);
  f.ready.onSessionInitComplete(0);
  f.ready.onOpentelemetryInit({ is_init: true });
  await turn();
  assert.equal(f.attached, 1);
  return f;
}

test('no login without a click; quick is single-shot even across reconnects and mismatched callbacks', async t => {
  for (const flag of ['--qr', '--qr-once-exit']) await assert.rejects(main([flag, '--quick-login']), /--quick-login/);
  const idle = fixture(t, {});
  idle.listener.onLoginConnected(); idle.listener.onUserLoggedIn('123456');
  assert.deepEqual([idle.init, idle.qr, idle.quick], [0, 0, 0]);
  const f = fixture(t, { quickLogin: true });
  f.listener.onLoginConnected(); f.listener.onLoginConnected(); await turn();
  f.listener.onLoginConnected(); f.listener.onUserLoggedIn({ uin: '999999' });
  assert.deepEqual([f.init, f.qr, f.list, f.quick], [0, 0, 1, 1]);
  f.listener.onUserLoggedIn('123456'); f.listener.onUserLoggedIn('123456');
  assert.equal(f.init, 1);
});

test('reject failed or ambiguous lists; explicit identity also constrains the shared native success callback',async t=>{
  const list = ['123456','234567'].map(uin=>({uin,isQuickLogin:true}));
  for (const row of [{result:2,LocalLoginInfoList:list.slice(0,1)},{result:0,LocalLoginInfoList:list}]) {
    const f=fixture(t,{quickLogin:true}); f.login.getLoginList=()=>row;
    f.listener.onLoginConnected();await turn();assert.equal(f.quick,0);
  }
  const f=fixture(t,{quickLogin:true,uin:'234567'});
  f.login.getLoginList=()=>({result:0,LocalLoginInfoList:list});
  f.listener.onLoginConnected();await turn();assert.equal(f.quick,1);
  f.listener.onQRCodeLoginSucceed(list[0]);assert.equal(f.init,0);
  f.listener.onQRCodeLoginSucceed(list[1]);assert.equal(f.init,1);
});

test('native rejection, QR exception and cancellation consume the request without retries', async t => {
  const f = fixture(t, { quickLogin: true });
  f.login.quickLoginWithUin = () => { f.quick++; return { result: 140022015 }; };
  f.listener.onLoginConnected(); await turn(); f.listener.onLoginConnected(); f.listener.onUserLoggedIn('123456');
  assert.deepEqual([f.quick, f.qr, f.init], [1, 0, 0]);
  const q = fixture(t);
  q.login.getQRCodePicture = () => { q.qr++; throw Error(); };
  q.listener.onLoginConnected(); q.listener.onLoginConnected(); q.listener.onQRCodeLoginSucceed({ uin: '123456' });
  assert.deepEqual([q.qr, q.init], [1, 0]);
  const pending = fixture(t, { quickLogin: true });
  let release;
  pending.login.getLoginList = () => new Promise(resolve => { release = resolve; });
  pending.listener.onLoginConnected(); await turn(); await pending.stop();
  release({ LocalLoginInfoList: [{ uin: '123456', isQuickLogin: true }] }); await turn();
  assert.equal(pending.quick, 0);
});

test('failed initialization cannot be resurrected by queued readiness', async t => {
  const f = fixture(t);
  f.listener.onLoginConnected(); f.listener.onQRCodeLoginSucceed({ uin: '123456' });
  f.ready.onOpentelemetryInit({ is_init: true }); f.ready.onSessionInitComplete(5); await turn();
  assert.deepEqual(f.exits, [1]); assert.equal(f.attached, 0);
  assert.equal(f.snapshot().reason, 'session_init_failed');
});

test('native callback, timer-only stop and real snapshot + daily archive; teardown cannot overwrite', async t => {
  const f = await online(t);
  f.health('ACTION_OBSERVED', { action: 'send_group_msg', ok: false, retcode: 123 });
  f.dep.onMSFSsoError({ errCode: -10003 });
  f.advance(90000); f.dep.onMSFSsoError('-10004');
  f.advance(1000); f.dep.onMSFSsoError(-10003);
  f.msf.onMSFStatusChange(1);
  f.advance(88999); assert.deepEqual(f.exits, []);
  f.advance(1); f.dep.onMSFSsoError(1006501); await turn();
  assert.deepEqual(f.exits, [42]); assert.equal(f.closes, 1);
  const snap = f.snapshot();
  assert.match(snap.reason, /sso_ticket_rule/);
  assert.equal(snap.msfFlaps5m, 1);
  assert.equal(snap.last5mTimeline[0].action, 'msf_status_2');
  assert.equal(snap.topRejects60m[0].key, 'send_group_msg:rc123');
  const dir = path.join(f.stateDir, 'health');
  const daily = fs.readdirSync(dir).find(name => name.includes('forensics'));
  const row = JSON.parse(fs.readFileSync(path.join(dir, daily), 'utf8'));
  assert.ok(row.loginSegmentId); assert.equal(row.loginSegmentId, snap.loginSegmentId);
});

for (const reset of ['message', 'OUTBOUND_OK']) test(`both error sources reset on ${reset}`, async t => {
  const f = await online(t);
  for (let i = 0; i < 3; i++) {
    f.dep.onMSFSsoError(-10003); f.msf.onMSFRecvSsoResp(1, 'mock', -10004); f.advance(50000);
  }
  if (reset === 'message') f.bridge.emit('event', { post_type: 'message' }); else f.health(reset);
  f.advance(30000); await turn(); assert.deepEqual(f.exits, []);
});

test('no cross-source inflation, getter/description, stale burst, long gap or backward clock stop', async t => {
  const f = await online(t);
  let reads = 0;
  f.dep.onMSFSsoError({ get code() { reads++; return -10003; } }, '-10004');
  assert.equal(reads, 0);
  for (let i = 0; i < 2; i++) {
    f.dep.onMSFSsoError(-10003); f.msf.onMSFRecvSsoResp(1, '', -10003); f.advance(90000);
  }
  f.time -= 100000; f.dep.onMSFSsoError(-10003);
  f.time += 121000; f.dep.onMSFSsoError(-10004);
  f.dep.onMSFSsoError(-10004); f.dep.onMSFSsoError(-10004);
  f.advance(180000); await turn(); assert.deepEqual(f.exits, []);
});

test('legacy response alone remains usable; failed sends are not recovery', async t => {
  const f = await online(t);
  for (let i = 0; i < 3; i++) {
    f.msf.onMSFRecvSsoResp(i, '', -10004); f.health('OUTBOUND_FAIL'); f.advance(60000);
  }
  await turn(); assert.deepEqual(f.exits, [42]);
});

test('periodic snapshot and explicit native stop preserve separate reasons', async t => {
  const f = await online(t);
  f.advance(300000); assert.equal(f.snapshot().reason, 'periodic_5m');
  f.bridge.emit('event', { post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'disable', reason: 'kicked_offline' });
  f.advance(300000); await turn(); assert.deepEqual(f.exits, [42]); assert.equal(f.snapshot().reason, 'kicked_offline');
});
