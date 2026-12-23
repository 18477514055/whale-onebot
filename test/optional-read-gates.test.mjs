import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createHistoryGate } from '../input/agent-app/src/core/history-gate.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-read-gates-'));
process.env.QQ_AGENT_DATA_DIR = tmp;
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const { StickerManager } = await import('../input/agent-app/src/onebot/sticker-manager.js');

function pause() {
  let finish;
  const promise = new Promise(resolve => { finish = resolve; });
  return { promise, finish };
}

function history(options = {}) {
  const state = { at: 100_000, login: 1, ready: true, stages: [], logs: [] };
  const gate = createHistoryGate({
    now: () => state.at, connectedAt: () => state.login, isReady: () => state.ready,
    flow: { mark: stage => state.stages.push(stage) }, log: line => state.logs.push(line), ...options
  });
  return Object.assign(state, gate);
}

test('连续全重复页只对持续实时入库的同群延长冷却；不滑动续期，断档、断线和有收益页放行', async () => {
  for (const condition of ['active','gap','cancel','fresh','empty','partial','private','older','generation']) {
    const g = history(), key = condition === 'private' ? 'private:1' : 'group:1';
    let reads = 0;
    const read = () => g.run(key, ({notePage}) => {
      reads++;
      if (reads===2 && condition==='empty') notePage(0,0);
      else notePage(29,reads===2 && condition==='partial' ? 28 : 29);
      return reads===2 && condition==='fresh' ? 1 : 0;
    });
    const advance = n => { for (let i=0;i<n;i++) {g.at+=60000;g.noteLive(key,g.login,g.at);} };
    await read();advance(10);await read();assert.equal(reads,2);
    if (condition==='cancel') g.cancel();
    if (condition==='generation') g.login++;
    if (condition==='gap') g.at+=91000;
    if (condition==='older') g.noteLive(key,g.login,g.at-65000);
    advance(10);await read();
    if (condition!=='active') {assert.equal(reads,3,condition);continue;}
    assert.equal(reads,2);assert.equal(g.stages.filter(x=>x==='historyLiveSkip').length,1);
    advance(19);await read();assert.equal(reads,2);advance(1);await read();assert.equal(reads,3);
  }
});

test('三群同时申请：首错仅字段 retcode=1502，已等待的两群不提交，冷却按实际失败时刻起算', async () => {
  const g = history(), p = pause(), started = [];
  const read = key => g.run(key, async () => {
    started.push(key);
    if (key === 'private-a') {
      await p.promise;
      throw Object.assign(new Error('private-msg'), { retcode: 1502 });
    }
    return 4;
  });
  const a = read('private-a'), b = read('b'), c = read('c');
  assert.deepEqual(started, ['private-a']);
  g.at += 500;
  p.finish();
  assert.deepEqual(await Promise.all([a, b, c]), [0, 0, 0]);
  assert.deepEqual(started, ['private-a']);
  assert.deepEqual(g.stages, ['historyStart', 'historyError', 'historySkip', 'historySkip']);
  assert.match(g.logs[0], /retcode:1502/);
  assert.doesNotMatch(g.logs.join(' '), /private-|拒绝/);
  g.cancel();
  g.at += 899_999;
  assert.equal(await read('d'), 0);
  g.at++;
  assert.equal(await read('b'), 4);
  assert.deepEqual(started, ['private-a', 'b']);
});

test('字段、嵌套超时与旧文本触发保护；普通异常不连坐，异常正文不入日志', async () => {
  for (const [error, category] of [
    [{ nativeResult: 1006507 }, 'nativeResult:1006507'], [{ retcode: '1500' }, 'retcode:1500'],
    [{ cause: { code: 'ETIMEDOUT' } }, 'timeout'], [{ name: 'TimeoutError' }, 'timeout'],
    [new Error('retcode=1502'), 'text:retcode:1502'], ['retcode=1500', 'text:retcode:1500'],
    ['TIMEOUT', 'text:timeout'], ['Native query failed', 'text:query'], ['1006507', 'text:1006507'],
    [{ message: 'sensitive', retcode: 1403 }, 'other'], [null, 'other']
  ]) {
    const g = history();
    assert.equal(await g.run('a', () => { throw error; }), 0);
    assert.equal(await g.run('b', () => 1), category === 'other' ? 1 : 0);
    assert.ok(g.logs[0].includes(`error=${category}`), g.logs[0]);
    assert.doesNotMatch(g.logs[0], /sensitive|拒绝/);
    await g.drain();
  }
});

test('15s 登录宽限、10min 尝试冷却；在途及等待同群复用，私聊与群聊共享串行槽位', async () => {
  const g = history(), p = pause(), starts = [];
  g.at = g.login + 14_999;
  const a = () => g.run('group:1', async () => { starts.push('A'); await p.promise; return 1; });
  const b = () => g.run('private:1', () => { starts.push('B'); return 2; });
  assert.equal(await a(), 0);
  g.at++;
  const first = a(), second = b();
  assert.equal(first, a());
  assert.equal(second, b());
  assert.deepEqual(starts, ['A']);
  p.finish();
  await g.drain();
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  assert.deepEqual(starts, ['A', 'B']);
  g.at += 599_999;
  assert.equal(await a(), 0);
  g.at++;
  assert.equal(await a(), 1);
});

test('取消后立即清等待者、等在途真实结束；旧代 A 不得覆写新代 A，旧失败不跨代熔断', async () => {
  const g = history(), p = pause(), starts = [];
  let active, drained = false;
  const old = g.run('a', async ctx => {
    active = ctx;
    await p.promise;
    throw Object.assign(new Error(), { retcode: 1502 });
  });
  const pending = g.run('b', () => starts.push('old-b'));
  g.cancel();
  const idle = g.drain().then(() => { drained = true; });
  assert.ok(active.signal.aborted);
  assert.equal(active.isCurrent(), false);
  assert.equal(await pending, 0);
  assert.equal(drained, false);
  g.at += 600_000;
  const next = g.run('a', () => starts.push('new-a'));
  assert.equal(next, g.run('a', () => starts.push('duplicate')));
  assert.deepEqual(starts, []);
  p.finish();
  await idle;
  assert.deepEqual(await Promise.all([old, next]), [0, 1]);
  assert.deepEqual(starts, ['new-a']);
  assert.equal(g.stages.includes('historyError'), false);
});

test('等待中即使没有显式 cancel，换代、停服或禁用仍阻止下一次提交', async () => {
  for (const condition of ['changed', 'offline']) {
    const g = history(), p = pause(), writes = [];
    const first = g.run('a', async ({ isCurrent }) => {
      await p.promise;
      if (isCurrent()) writes.push('stale');
      return 1;
    });
    const second = g.run('b', () => writes.push('queued'));
    if (condition === 'changed') g.login++;
    else g.ready = false;
    p.finish();
    assert.deepEqual(await Promise.all([first, second]), [0, 0]);
    assert.deepEqual(writes, []);
    g.ready = true;
    assert.equal(await g.run('b', () => 3), 3);
  }
});

test('有界等待：满队、独立计时、事件循环迟到都能跳过，未执行者不受同群冷却', async () => {
  const g = history({ maxPending: 1, maxWaitMs: 20 }), p = pause();
  const first = g.run('a', () => p.promise);
  const wait = g.run('b', () => 2);
  assert.equal(await g.run('c', () => 3), 0);
  assert.equal(await wait, 0);
  const delayed = g.run('c', () => 3);
  g.at += 21;
  p.finish(1);
  assert.deepEqual(await Promise.all([first, delayed]), [1, 0]);
  assert.deepEqual(g.logs.map(s => s.split('=')[1]), ['queue-full', 'wait-timeout', 'wait-timeout']);
  assert.equal(await g.run('b', () => 2), 2);
  assert.equal(await g.run('c', () => 3), 3);
});

function faces(request) {
  const calls = [], stages = [];
  const mgr = new StickerManager({
    call(action, params, timeout) {
      calls.push([action, params.count, timeout]);
      return request(timeout, calls.length);
    }
  }, { flow: { mark: stage => stages.push(stage) } });
  Object.defineProperty(mgr, 'enabled', { value: true });
  return { mgr, calls, stages };
}

const unknown = { count: null, limit: 500, full: null, checkedAt: 0 };
const sixHours = 6 * 3600_000;

test('表情两入口任一先失败（含并发和坏响应）仅发一次，六小时后才可重试，容量未知不冒充已满', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const capacityFirst of [false, true]) {
    const p = pause();
    const { mgr, calls, stages } = faces(async (_, n) => {
      if (n > 1) return [];
      await p.promise;
      if (capacityFirst) return { data: null };
      throw new Error('query failed');
    });
    const capacity = capacityFirst ? mgr.qqFavoritesState() : null;
    const sync = mgr.sync();
    const joined = mgr.qqFavoritesState();
    p.finish();
    if (capacity) assert.deepEqual(await capacity, unknown);
    assert.equal((await sync).fromCache, true);
    assert.deepEqual(await joined, unknown);
    now += sixHours - 1;
    assert.equal((await mgr.sync()).backoff, true);
    assert.deepEqual(await mgr.qqFavoritesState(), unknown);
    assert.deepEqual(calls, [['fetch_custom_face_detail', 500, capacityFirst ? 15000 : 12000]]);
    assert.deepEqual(stages, [capacityFirst ? 'faceCapacityRead' : 'faceSyncRead', 'faceReadError',
      'faceReadSkip', 'faceReadSkip', 'faceReadSkip']);
    now++;
    if (capacityFirst) assert.equal((await mgr.sync()).fromCache, false);
    else assert.deepEqual(await mgr.qqFavoritesState(), { count: 0, full: false, limit: 500, checkedAt: now });
    assert.equal(calls.length, 2);
  }
});

test('容量短列表不合库；正式同步独立拉取，备注与手工收藏保留，容量和普通同步 TTL 各自生效', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { mgr, calls } = faces(timeout => timeout === 15000
    ? [{ emoji_id: 'short' }] : { data: [{ emoji_id: 'real' }] });
  mgr.saveEntries([{ id: 'real', source: 'qq', localNote: 'note', missCount: 2 }, { id: 'manual', source: 'manual' }]);
  const cap = mgr.qqFavoritesState();
  const synced = mgr.sync();
  assert.equal((await cap).count, 1);
  assert.equal((await synced).fromCache, false);
  assert.equal(mgr.peek('short'), null);
  assert.equal(mgr.peek('real').localNote, 'note');
  assert.ok(mgr.peek('manual'));
  assert.equal((await mgr.sync()).fromCache, true);
  now += 60_000;
  assert.equal((await mgr.sync()).fromCache, false);
  assert.equal((await mgr.qqFavoritesState()).full, false);
  assert.deepEqual(calls.map(c => c[2]), [15000, 12000, 12000]);
});

test('强刷不与在途普通读取合并，失败冷却不阻止强刷，成功也不能解除写保护', async () => {
  const p = pause();
  const { mgr, calls, stages } = faces(async (_, n) => {
    if (n === 1) { await p.promise; throw new Error('failed'); }
    return [{ emoji_id: 'new' }];
  });
  const blocked = mgr.qqWriteBlockedUntil = Date.now() + sixHours;
  const normal = mgr.sync(), force = mgr.sync(true);
  assert.equal(calls.length, 1);
  p.finish();
  assert.equal((await normal).fromCache, true);
  assert.equal((await force).fromCache, false);
  assert.ok(mgr.peek('new'));
  assert.deepEqual(await mgr.qqFavoritesState(), unknown);
  assert.equal(mgr.qqWriteBlockedUntil, blocked);
  assert.deepEqual(stages, ['faceSyncRead', 'faceReadError', 'faceSyncRead', 'faceReadSkip']);
  assert.equal(calls.length, 2);
});

test('过期的满库观测在刷新失败后不再冒充当前值；无适配器也应未知', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { mgr, calls } = faces((_, n) => n === 1 ? Array(500).fill({}) : null);
  assert.deepEqual(await mgr.qqFavoritesState(), { count: 500, full: true, limit: 500, checkedAt: now });
  now += 600_000;
  assert.deepEqual(await mgr.qqFavoritesState(), unknown);
  assert.deepEqual(await mgr.qqFavoritesState(), unknown);
  assert.equal(calls.length, 2);
  assert.deepEqual(await new StickerManager(null).qqFavoritesState(), unknown);
});

test('强刷不等容量短列表；迟到的容量成功不能清掉更晚的同步错误', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const p = pause();
  const { mgr, calls } = faces(timeout => timeout === 15000 ? p.promise : null);
  const cap = mgr.qqFavoritesState(), force = mgr.sync(true);
  assert.deepEqual(calls.map(c => c[2]), [15000, 12000]);
  assert.equal((await force).fromCache, true);
  p.finish([]);
  assert.equal((await cap).count, 0);
  now += 600_000;
  assert.deepEqual(await mgr.qqFavoritesState(), unknown);
  assert.equal(calls.length, 2);
});

test('本地落库失败仍保留普通同步退避，不计入远程失败、不影响独立容量读取', async () => {
  const { mgr, stages } = faces(() => []);
  mgr.saveEntries = () => { throw new Error('disk'); };
  assert.equal((await mgr.sync()).error, 'disk');
  assert.equal((await mgr.sync()).backoff, true);
  assert.equal((await mgr.qqFavoritesState()).full, false);
  assert.deepEqual(stages, ['faceSyncRead', 'faceReadSkip', 'faceCapacityRead']);
});
