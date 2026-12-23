// 扫码失败分类（onQRCodeSessionFailed）的行为门禁。
//
// 真机上一直没能验到这一项 —— 因为每次扫码都一次成功，失败回调从未被触发。
// 而它恰恰是用户报过的真实故障：「有用户依旧无法扫码登录」，截图上的原文是
// 「登录失败 · 扫码授权失败，请前往QQ官网 im.qq.com 下载最新版QQ后重试」。
//
// ★ 旧代码把**所有**失败一律记成 qr_expired，等于把「客户端版本太旧」伪装成「二维码过期」，
//   管理员照着去换二维码、反复重试，永远不会想到要升级 QQ 客户端。
//   现在只有 (type=1, code=3) 记过期，其余按腾讯原文落 QR_SESSION_FAILED，
//   并把 type / code / clientVer / 原文全部留证。
//
// 这组测试用真实回调 + 真实 healthEmit/save 桩，把分类矩阵钉死。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

const source = fs.readFileSync(new URL('../android/container-bot.mjs', import.meta.url), 'utf8');

function slice(start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a + 1);
  assert.ok(a >= 0 && b >= 0, `找不到片段：${start}`);
  return source.slice(a, b);
}

// 只取这一个回调方法本身（clearQrArtifacts / healthEmit / save / log 都由桩提供），不加载原生桥。
const start = source.indexOf('  onQRCodeSessionFailed(t, c, msg) {');
assert.ok(start > 0, '找不到 onQRCodeSessionFailed');
const end = source.indexOf('  onQRCodeLoginSucceed(', start);
assert.ok(end > start, '找不到回调结束位置');
const methodBody = source.slice(start, end).replace(/^ {2}/, '').replace(/,\s*$/, '');
const code = `const listener = { ${methodBody} }; globalThis.__listener = listener;`;

function harness({ authenticated = false, finished = false, qrInFlight = true } = {}) {
  const events = [];
  const saves = [];
  const state = { phase: 'waiting-manual-login' };
  const sandbox = {
    state, path, STATE: '/fixture', CLIENT_VER: '3.2.35',
    authenticated, finished, qrInFlight,
    log: () => {},
    clearQrArtifacts: () => events.push(['clear-qr']),
    healthEmit: (e) => events.push(['emit', e]),
    save: (phase, patch) => { saves.push([phase, patch]); Object.assign(state, patch, { phase }); },
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  // const 声明不会挂到 sandbox 对象上，从 globalThis 取回
  const listener = sandbox.__listener;
  assert.ok(listener?.onQRCodeSessionFailed, '应当拿到 onQRCodeSessionFailed 回调');
  return { sandbox, listener, state, events, saves };
}

function fail(h, t, c, msg) {
  h.listener.onQRCodeSessionFailed(t, c, msg);
  const emit = h.events.find(([tag]) => tag === 'emit');
  const save = h.saves.at(-1);
  assert.equal(emit?.[1]?.source, 'native.qr');
  assert.equal(emit?.[1]?.sourceCode, c);
  assert.equal(emit?.[1]?.rule?.actual, c, '观测证据须为原始码，不是本地分类');
  return {
    reason: save?.[1]?.offlineReason,
    snapshot: emit?.[1]?.snapshot,
    detail: emit?.[1]?.detail,
    code: emit?.[1]?.code,
    phase: save?.[0],
    patch: save?.[1],
  };
}

test('只有 type=1/code=3 才是过期', () => {
  const r = fail(harness(), 1, 3, '');
  assert.equal(r.reason, 'qr_expired');
  assert.equal(r.code, 'QR_SESSION_FAILED');
  assert.equal(r.phase, 'waiting-manual-login');
  assert.equal(r.patch.needsManualLogin, true);
  assert.match(r.patch.offlineMessage, /二维码已过期/);
});

test('腾讯要求升级客户端的原文必须分类为 client_update_required，不能记成过期', () => {
  // 用户截图上的原文
  const msg = '扫码授权失败，请前往QQ官网 im.qq.com 下载最新版QQ后重试';
  const r = fail(harness(), 2, 1, msg);
  assert.equal(r.reason, 'qr_client_update_required',
    '客户端版本太旧绝不能记成二维码过期 —— 否则管理员只会反复换码，永远想不到升级客户端');
  assert.equal(r.patch.offlineReason, 'qr_client_update_required');
  assert.match(r.patch.offlineMessage, /最新版/, '必须把腾讯原文留给用户');
});

test('其它 type/code 组合一律是 qr_session_failed，不得冒充过期', () => {
  for (const [t, c] of [[1, 1], [1, 2], [2, 3], [0, 0], [3, 9], [1, 0], [2, 2]]) {
    const r = fail(harness(), t, c, 'some failure');
    assert.equal(r.reason, 'qr_session_failed',
      `type=${t} code=${c} 不该被分类成 ${r.reason}`);
  }
});

test('扫码未完成的原始回调不推断具体原因', () => {
  const r = fail(harness(), 1, 5, '');
  assert.equal(r.snapshot.errCode, 5);
  assert.match(r.patch.offlineMessage, /具体原因未知/);
});

test('「最新版」不能覆盖过期本身', () => {
  // 过期就是过期：即使原文里恰好带「最新版」字样，type=1/code=3 仍按过期处理
  const r = fail(harness(), 1, 3, '请下载最新版QQ');
  assert.equal(r.reason, 'qr_expired', '实测过的过期组合优先于文案猜测');
});

test('必须把 type / code / clientVer / 原文全部留证', () => {
  const msg = 'x'.repeat(500);
  const r = fail(harness(), 2, 1, msg);
  assert.equal(r.snapshot.errType, 2);
  assert.equal(r.snapshot.errCode, 1);
  assert.equal(r.snapshot.clientVer, '3.2.35', '必须带上本机客户端版本，升级前后才可比对');
  assert.equal(r.snapshot.errMsg.length, 200, '原文截断到 200 字，既留证又不撑爆事件流');
  assert.match(r.detail, /type=2 code=1/);
});

test('没有原文时也要给出可操作提示，不能是空串', () => {
  for (const msg of [undefined, null, '', '   ']) {
    const r = fail(harness(), 2, 1, msg);
    assert.equal(r.reason, 'qr_session_failed');
    assert.ok(String(r.patch.offlineMessage).length > 0, `原文为空时提示不能是空串（msg=${JSON.stringify(msg)}）`);
  }
});

test('已登录 / 已结束 / 没有在出码时，失败回调不得改状态', () => {
  for (const opts of [{ authenticated: true }, { finished: true }, { qrInFlight: false }]) {
    const h = harness(opts);
    h.listener.onQRCodeSessionFailed(2, 1, 'whatever');
    assert.equal(h.events.length, 0, `${JSON.stringify(opts)} 时不该发事件`);
    assert.equal(h.saves.length, 0, `${JSON.stringify(opts)} 时不该改状态`);
  }
});

test('失败后必须清掉二维码残留，且只清一次', () => {
  const h = harness();
  h.listener.onQRCodeSessionFailed(1, 3, '');
  assert.equal(h.events.filter(([tag]) => tag === 'clear-qr').length, 1);
  assert.equal(h.sandbox.qrInFlight, false, '出码标志必须复位，否则下次点「获取二维码」会被当成还在出码');
});
