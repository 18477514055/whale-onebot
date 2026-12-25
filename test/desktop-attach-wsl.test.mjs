import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import vm from 'node:vm';

// 运行真实入口的分支和事件处理，所有 Electron、文件、网络及进程能力均由内存替身提供。
const source = readFileSync(new URL('../desktop/main.mjs', import.meta.url), 'utf8');
const script = new vm.Script(source.slice(source.indexOf('const DEFAULT_DESKTOP_SETTINGS')));
const origin = 'http://127.0.0.1:41919';
const valid = { ok: true, os: 'linux', platform: 'linux', host: '127.0.0.1', port: 41919,
  requireToken: false, version: '1.4.6', whaleHome: '/home/test/.local/share/whale-onebot',
  activeBotId: 'bot-local-1', p2pListening: true };
const flush = () => new Promise(resolve => setImmediate(resolve));

async function boot({ patch, status = 200, lock = true, offline, loadError, platform = 'win32', attach = true } = {}) {
  const trace = [], requests = [], exits = [], windows = [], errors = [];
  const app = Object.assign(new EventEmitter(), {
    getPath: key => key === 'appData' ? 'C:/profile' : 'C:/normal',
    setPath: (key, value) => trace.push([key, value]),
    requestSingleInstanceLock: () => { trace.push('lock'); return lock; },
    whenReady: async () => { trace.push('ready'); },
    getVersion: () => valid.version, setAppUserModelId() {},
    quit: () => exits.push(0), exit: code => exits.push(code)
  });
  const wc = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: fn => { wc.open = fn; },
    session: { webRequest: { onBeforeRequest: fn => { wc.filter = fn; } } }
  });
  class BrowserWindow {
    constructor(options) { windows.push(options); this.webContents = wc; }
    async loadURL(url) { trace.push(url); if (loadError) throw Error('load'); }
    show() { trace.push('show'); }
    focus() { trace.push('focus'); }
    isDestroyed() { return false; }
    isMinimized() { return false; }
  }
  const env = { app, BrowserWindow, path: path.win32, __dirname: 'C:/desktop', URL, AbortSignal,
    nativeImage: { createEmpty() {} }, Menu: { setApplicationMenu() {} },
    dialog: { showErrorBox: (...args) => errors.push(args) },
    process: Object.assign(new EventEmitter(), { platform, argv: attach ? ['app', '--attach-wsl'] : ['app'],
      env: { WHALE_PORT: '50000', WHALE_HOME: 'C:/other' } }),
    fs: { mkdirSync() {}, existsSync: () => false, appendFileSync() {} },
    fetch: async (url, opts) => {
      requests.push({ url, opts });
      if (offline) throw Error('offline');
      return { status, json: async () => ({ ...valid, ...patch }) };
    }
  };
  script.runInNewContext(env);
  await flush();
  return { trace, requests, exits, windows, errors, app, wc };
}

test('only the verified daemon is opened; second launch focuses; close never stops it', async () => {
  const { trace, requests, exits, windows, errors, app, wc } = await boot();
  assert.deepEqual(trace, [['userData', 'C:\\profile\\Whale OneBot WSL'], ['sessionData', 'C:\\profile\\Whale OneBot WSL'],
    'lock', 'ready', origin + '/', 'show']);
  assert.equal(windows.length, 1);
  const prefs = windows[0].webPreferences;
  assert.ok(!('preload' in prefs) && prefs.sandbox && prefs.contextIsolation && !prefs.nodeIntegration);
  assert.equal(wc.open({ url: 'https://example.org' }).action, 'deny');
  for (const event of ['will-navigate', 'will-redirect', 'will-attach-webview']) {
    let prevented = false;
    wc.emit(event, { preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
  }
  for (const [url, cancel] of [[origin + '/api/peers/local/rpc', false], [origin + '/api/host/shutdown', true],
    [origin + '/api/deploy/local-wsl2', true], ['http://127.0.0.1:41909/', true], ['https://example.org/', true]]) {
    let actual;
    wc.filter({ url }, x => { actual = x.cancel; });
    assert.equal(actual, cancel);
  }
  app.emit('second-instance');
  await flush();
  assert.equal(trace.at(-1), 'focus');
  assert.equal(app.listenerCount('before-quit'), 0);
  app.emit('window-all-closed');
  assert.deepEqual(exits, [0]);
  assert.deepEqual(errors, []);
  assert.equal(requests.length, 2);
  for (const { url, opts } of requests) {
    assert.equal(url, origin + '/api/host/info');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.method ?? 'GET', 'GET');
    assert.ok(opts.signal);
  }
});

test('invalid, stale, unavailable or unready endpoints fail closed before window creation', async () => {
  for (const opt of [{ offline: true }, { status: 302 }, { status: 401 }, { platform: 'linux' },
    ...Object.entries({ ok: false, os: 'windows', platform: 'win32', host: '0.0.0.0', port: 41909,
      requireToken: true, version: '1.4.5', activeBotId: 'other', p2pListening: false, whaleHome: '/tmp/other' })
      .map(([key, value]) => ({ patch: { [key]: value } })),
    { patch: { whaleHome: 'relative/.local/share/whale-onebot' } }]) {
    const r = await boot(opt);
    assert.deepEqual(r.exits, [1], JSON.stringify(opt));
    assert.equal(r.errors.length, 1);
    assert.equal(r.windows.length, 0);
    assert.ok(r.requests.length <= 1);
    assert.equal(r.app.listenerCount('before-quit'), 0);
  }
});

test('page failure cannot fall back to embedded desktop; lock loser opens nothing', async () => {
  const r = await boot({ loadError: true });
  assert.deepEqual(r.exits, [1]);
  assert.equal(r.trace.includes('show'), false);
  assert.equal(r.requests.length, 1);
  for (const attach of [true, false]) {
    const lost = await boot({ lock: false, attach });
    assert.deepEqual(lost.exits, [0]);
    assert.equal(lost.requests.length, 0);
    assert.equal(lost.windows.length, 0);
    if (!attach) assert.deepEqual(lost.trace, ['lock']);
  }
});
