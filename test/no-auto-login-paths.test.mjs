import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Proves the native login APIs are reachable ONLY through an explicit user intent.
// A grep for one call site is not evidence; this enumerates every call site and checks its enclosing function.
const source = fs.readFileSync(new URL('../android/container-bot.mjs', import.meta.url), 'utf8');
const lines = source.split('\n');

function enclosingFunctions(lineNo) {
  const owners = [];
  for (let i = lineNo - 1; i >= 0; i--) {
    const m = /^(?:async\s+)?function\s+([A-Za-z0-9_]+)\s*\(/.exec(lines[i]);
    if (m) owners.push(m[1]);
    // A top-level statement (column 0, not a continuation) ends the search.
    if (i < lineNo - 1 && /^[^\s}]/.test(lines[i]) && !/^(?:async\s+)?function\s/.test(lines[i])) break;
  }
  return owners;
}

function callSites(pattern) {
  const out = [];
  lines.forEach((line, i) => {
    if (pattern.test(line)) out.push({ line: i + 1, text: line.trim(), owners: enclosingFunctions(i + 1) });
  });
  return out;
}

const MANUAL_ONLY = new Set(['callQuickLoginForManualIntent', 'requestQrOnce', 'handleManualQrRequest', 'submitManualQuickLogin']);

test('quickLoginWithUin 只能经用户意图函数调用', () => {
  const sites = callSites(/login\.quickLoginWithUin\s*\(/);
  assert.ok(sites.length > 0, '应当至少存在一处调用，否则本测试是空的');
  for (const s of sites) {
    assert.ok(s.owners.length > 0, `第 ${s.line} 行不在任何具名函数内：${s.text}`);
    assert.ok(s.owners.some((o) => MANUAL_ONLY.has(o)),
      `第 ${s.line} 行 quickLoginWithUin 的外层函数是 ${JSON.stringify(s.owners)}，不在手动白名单内：${s.text}`);
  }
});

test('getQRCodePicture 只能经用户意图函数调用', () => {
  const sites = callSites(/login\.getQRCodePicture\s*\(/);
  assert.ok(sites.length > 0, '应当至少存在一处调用');
  for (const s of sites) {
    assert.ok(s.owners.some((o) => MANUAL_ONLY.has(o)),
      `第 ${s.line} 行 getQRCodePicture 的外层函数是 ${JSON.stringify(s.owners)}，不在手动白名单内：${s.text}`);
  }
});

test('手动免扫码登录必须先独占提交收据', () => {
  const fn = source.slice(source.indexOf('async function submitManualQuickLogin('));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 2);
  const claimAt = body.indexOf("manualQuickRequests.claim(intent, 'submitted')");
  const callAt = body.indexOf('callQuickLoginForManualIntent()');
  assert.ok(claimAt > 0, '必须先 claim 收据');
  assert.ok(callAt > claimAt, '必须在 claim 之后才调用原生快登');
  assert.match(body, /if \(!manualQuickRequests\.claim\(intent, 'submitted'\)\) return false;/);
});

test('二维码请求必须先独占提交收据，且不自动重试', () => {
  const fn = source.slice(source.indexOf('async function handleManualQrRequest('));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 2);
  const claimAt = body.indexOf("manualQrRequests.claim(request, 'submitted')");
  const requestAt = body.indexOf("requestQrOnce('android-click')");
  assert.ok(claimAt > 0 && requestAt > claimAt, '必须先 claim 再出码');
  assert.doesNotMatch(body, /setInterval|retry|重试|补发/);
});

test('启动与登录通道就绪都不会发起登录', () => {
  assert.doesNotMatch(source, /void\s+tryQuickLogin\(/);
  assert.doesNotMatch(source, /quickTriedOnBoot/);
  // 登录通道就绪回调只允许恢复上次离线原因
  const ready = source.slice(source.indexOf('function reportLoginReady('));
  const body = ready.slice(0, ready.indexOf('\n}\n') + 2);
  assert.doesNotMatch(body, /quickLoginWithUin|getQRCodePicture/);
  assert.match(body, /enterManualOffline/);
});

test('宿主侧：无人工意图时不得自动拉起 QQ（异常退出只通知）', () => {
  const svc = fs.readFileSync(new URL('../android/app/src/com/whaleonebot/ContainerService.java', import.meta.url), 'utf8');
  // 容器就绪只执行用户显式请求
  assert.match(svc, /boolean userRequestedQq = pendingUserStartQq && !botStopRequested;/);
  const ready = svc.slice(svc.indexOf('final boolean userRequestedQq ='), svc.indexOf('int rc = bootProcess.waitFor()'));
  assert.match(ready, /if \(!autoBotStarted && line\.contains\("--- container ready ---"\) && userRequestedQq\) \{[^}]*pendingUserStartQq = false;[^}]*startBot\(this, false\);/);
  assert.equal((ready.match(/startBot\(/g)||[]).length,1);
  assert.doesNotMatch(ready.slice(ready.indexOf('else if')), /startBot\(/);
  assert.match(svc, /容器就绪 → 不自动拉起 QQ（登录仅由用户显式触发）/);
  // 异常退出不得重拉
  assert.match(svc, /BOT: 异常退出后不自动重拉/);
  assert.doesNotMatch(svc, /recordDailyAutoRestart\(files\)|canConsumeDailyAutoRestart/);
  // 已删除的定时补发不得复活
  assert.doesNotMatch(svc, /startQrRetryDaemon|QR_RETRY/);
});

test('宿主侧：受控退出码 42/43 优先于崩溃重启分支', () => {
  const svc = fs.readFileSync(new URL('../android/app/src/com/whaleonebot/ContainerService.java', import.meta.url), 'utf8');
  const i42 = svc.indexOf('if (rc == 42)');
  const i43 = svc.indexOf('if (rc == MANUAL_QR_HANDOFF_EXIT)');
  const iCrash = svc.indexOf('if (rc != 0 && !botStopRequested)');
  assert.ok(i42 > 0 && i43 > 0 && iCrash > 0, '三处分支都应存在');
  assert.ok(i43 < iCrash, 'rc=43 必须先于崩溃分支判定');
  assert.ok(i42 < iCrash, 'rc=42 必须先于崩溃分支判定');
});
