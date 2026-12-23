// node --expose-gc scripts/bench-ingress.mjs [每条同步工作毫秒数，默认 2]
// 仅比较调度：全部同轮提交，不分批等待，不限在途数。无应用、网络、账号、持久化或真实消息。
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { createIngressScheduler } from '../input/agent-app/src/core/ingress-scheduler.js';

const workMs = Number(process.argv[2] ?? 2);
assert.ok(Number.isFinite(workMs) && workMs >= 0 && workMs <= 20, 'workMs must be 0..20');
const count = 251, intervalMs = 10;
const order = [0, 8, 8, 0, 0, 8];
const round = n => Math.round(n * 100) / 100;
const percentile = (list, p) => round([...list].sort((a, b) => a - b)[Math.ceil(list.length * p) - 1]);
// 对照首波 11+1 群的合成路由，所有群均执行相同工作，不模拟白名单或业务资格。
const single = Array(count).fill(0);
const multi = Array.from({ length: count }, (_, i) => (i < 3 || (i >= 118 && i < 145) || i === 250) ? 11 : i % 11);

async function burst(keys, yieldEvery) {
  const queue = createIngressScheduler({ yieldEvery });
  const groups = new Set(keys).size;
  const expected = Array.from({ length: groups }, () => []);
  const actual = Array.from({ length: groups }, () => []);
  const ids = keys.map((key, i) => { expected[key].push(i); return i; });
  const lag = [], waits = [], first = new Set();
  let allGroupsAtMs, allGroupsAtStart, ended = false;
  const lastBeat = Promise.withResolvers();
  await turn();
  let prev = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    lag.push(Math.max(0, now - prev - intervalMs));
    prev = now;
    if (ended) lastBeat.resolve();
  }, intervalMs);
  try {
    const start = performance.now();
    const tasks = keys.map((key, id) => {
      const arrival = performance.now();
      return queue.enqueue(key, () => {
        const at = performance.now();
        waits.push(at - arrival);
        first.add(key);
        if (first.size === groups && allGroupsAtStart === undefined) {
          allGroupsAtStart = waits.length;
          allGroupsAtMs = round(at - start);
        }
        // 固定同步占用时长用于放大微任务饥饿；不是 SQLite、插件或手机耗时。
        while (performance.now() - at < workMs) { /* busy */ }
        actual[key].push(id);
        return id;
      });
    });
    const queued = queue.stats();
    const results = await Promise.all(tasks);
    await queue.drain();
    const totalMs = round(performance.now() - start);
    ended = true;
    await lastBeat.promise; // 无让出时，第一次定时器回调可能在全部任务完成之后。
    const stats = queue.stats();
    assert.equal(queued.ingressWaiting, count);
    assert.equal(queued.ingressChats, groups);
    assert.equal(stats.ingressPeakWaiting, count);
    assert.equal(stats.ingressRunning + stats.ingressWaiting + stats.ingressChats, 0);
    assert.deepEqual(actual, expected, 'per-key completion order and exact multiplicities');
    assert.deepEqual(results, ids, 'each promise returns its own message id');
    assert.equal(waits.length, count);
    assert.equal(allGroupsAtStart, groups, 'each ready group starts before any group repeats');
    const completed = actual.flat();
    const unique = new Set(completed).size;
    return {
      groups, yieldEvery, totalMs, timerSamples: lag.length,
      maxLagMs: round(Math.max(...lag)), p95LagMs: percentile(lag, 0.95),
      p95WaitMs: percentile(waits, 0.95), peakWaitMs: stats.ingressPeakWaitMs,
      peakWaiting: stats.ingressPeakWaiting, allGroupsAtStart, allGroupsAtMs,
      completed: completed.length, missing: count - unique, duplicates: completed.length - unique, fifo: true,
    };
  } finally {
    clearInterval(timer);
  }
}

function gcHeap() {
  if (!global.gc) return null;
  global.gc();
  return process.memoryUsage().heapUsed;
}

console.log(JSON.stringify({ node: process.version, os: process.platform, count, intervalMs, workMs, order }));
for (const keys of [single, multi]) {
  const rows = [];
  for (const yieldEvery of order) {
    const before = gcHeap();
    const row = await burst(keys, yieldEvery);
    await turn();
    if (before !== null) row.heapDeltaAfterGcKiB = round((gcHeap() - before) / 1024);
    rows.push(row);
    console.log(JSON.stringify(row));
  }
  for (const yieldEvery of new Set(order)) {
    const sample = rows.filter(row => row.yieldEvery === yieldEvery);
    const metrics = ['totalMs', 'maxLagMs', 'p95WaitMs', 'allGroupsAtMs'];
    const median = Object.fromEntries(metrics.map(k => [k, percentile(sample.map(row => row[k]), 0.5)]));
    console.log(JSON.stringify({ groups: sample[0].groups, yieldEvery, runs: sample.length, median }));
  }
}
