import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

// Run the actual entry's shutdown and health-flush functions without loading the native QQ addon.
const source = fs.readFileSync(new URL('../android/container-bot.mjs', import.meta.url), 'utf8');
function from(start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a + 1);
  assert(a >= 0 && b >= 0, `Missing container function: ${start}`);
  return source.slice(a, b);
}
const functions = [
  from('function flushHealth(', 'function healthSnapshot('),
  from('function enterManualOffline(', 'const SKIP_AUTO_QUICK_FLAG'),
  from('async function cleanExitToManualLogin(', 'function reportLoginReady('),
].join('\n');

function harness() {
  const trace = [];
  const pending = [];
  const state = { phase: 'agent-running', msfStatus: 'online', canQuickLogin: true, sessionId: 'fixture' };
  const sandbox = {
    state, path, STATE: '/fixture', HEALTH_DIR: '/fixture/health', SKIP_AUTO_QUICK_FLAG: '/fixture/skip',
    finished: false, authenticated: true, qrInFlight: true, healthWrittenLines: 0,
    originalChat: { close: () => trace.push(['close-chat']) },
    onebot: { close: async () => trace.push(['close-onebot']) },
    checkpointLoginDb: async (reason) => trace.push(['checkpoint', reason]),
    observeQuickPoint: point => { trace.push(['observation',point]); },
    clearQrArtifacts: () => trace.push(['clear-qr']),
    silence: { online: true, peek: () => ({ onlineMs: 123 }), onlineEnd: () => ({ code: 'ONLINE_SEGMENT_END' }) },
    healthEmit: (event) => pending.push(event.code),
    healthLog: { drain: () => pending.splice(0) },
    healthWriter: { connected: true, send: () => trace.push(['async-health-send']) },
    fs: {
      mkdirSync: () => {},
      writeFileSync: (file, text) => trace.push(['marker', file, JSON.parse(text)]),
      appendFileSync: (_file, content) => trace.push(['health-on-disk', content]),
    },
    localDayKey: () => '20261205',
    save: (phase, patch) => { Object.assign(state, patch, { phase }); trace.push(['save', phase]); },
    writeQuotaCountedFlag: () => trace.push(['quota-marker']),
    stopAuxiliaryWorkers: () => trace.push(['stop-workers']),
    log: () => {}, setTimeout: (f) => f(),
    process: { exit: (code) => trace.push(['exit', code]) },
  };
  vm.createContext(sandbox);
  vm.runInContext(functions, sandbox);
  return { sandbox, state, trace };
}

test('ticket loss writes the terminal result before stopping the writer and never requests restart', async () => {
  const { sandbox, state, trace } = harness();
  await sandbox.cleanExitToManualLogin({ action: 'sso_ticket_revoked', phase: 'token-expired', code: 'sso_ticket_revoked_-10003' });
  assert.deepEqual(trace.filter(([op])=>op==='observation'||op==='close-chat'),[['observation','T2'],['close-chat']]);
  assert.equal(state.phase, 'token-expired');
  assert.equal(state.needsManualLogin, true);
  assert.equal(state.canQuickLogin, false);
  assert.equal(state.sessionId, null);
  assert.equal(state.msfStatus, '');
  assert.equal(sandbox.authenticated, false);
  assert.equal(sandbox.finished, true);
  const terminal = trace.findIndex(([tag]) => tag === 'health-on-disk');
  assert(terminal >= 0 && terminal < trace.findIndex(([tag]) => tag === 'stop-workers'));
  assert.match(trace[terminal][1], /ONLINE_SEGMENT_END\nTOKEN_EXPIRED\n/);
  assert.deepEqual(trace.at(-1), ['exit', 42]);
  assert.ok(!trace.some(([tag]) => tag === 'quota-marker' || tag === 'async-health-send'));
  const once = trace.length;
  await sandbox.cleanExitToManualLogin({ action: 'sso_ticket_revoked' });
  assert.equal(trace.length, once);
});

test('快登原生返回独立记码，不把快登失败或恢复旧提示记成新下线',()=>{
  const {sandbox,state}=harness();const events=[];
  sandbox.healthEmit=e=>events.push(e);
  sandbox.enterManualOffline({phase:'token-expired',code:'token_expired_140022015'},{quickResult:'140022015'});
  assert.equal(events.at(-1).code,'QUICK_LOGIN_FAILED');assert.equal(events.at(-1).source,'native.quick_login');
  assert.equal(events.at(-1).sourceCode,'140022015');assert.equal(state.quickLoginResultCode,'140022015');
  sandbox.enterManualOffline({phase:'token-expired',code:'sso_ticket_revoked_-10003'},{restored:true});
  assert.equal(events.at(-1).code,'MANUAL_LOGIN_REQUIRED');assert.equal(state.quickLoginResultCode,null);
});

test('an explicit kick remains distinguishable from ticket failure', async () => {
  const { sandbox, state, trace } = harness();
  await sandbox.cleanExitToManualLogin({ action: 'kicked_offline', phase: 'kicked-offline', code: 'kicked_1006501' });
  assert.equal(state.phase, 'kicked-offline');
  assert.match(trace.find(([tag]) => tag === 'health-on-disk')[1], /KICKED_OFFLINE/);
  assert.deepEqual(trace.at(-1), ['exit', 42]);
});

test('user-originated QR path is not classified as a passive terminal stop', async () => {
  const { sandbox, state, trace } = harness();
  await sandbox.cleanExitToManualLogin({ action: 'force_relogin', mode: 'qr' });
  assert.equal(state.phase, 'recovering');
  assert.equal(trace.find(([tag]) => tag === 'marker')[2].mode, 'qr');
  assert.deepEqual(trace.at(-1), ['exit', 1]);
});
