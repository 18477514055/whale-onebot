import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { createIngressScheduler } from '../input/agent-app/src/core/ingress-scheduler.js';

for (const yieldEvery of [0, 1, 8]) {
  test(`异步慢群不挡快群，同群等前一条完成，计数包含等待许可的任务（${yieldEvery}）`, async () => {
    let clock = 0;
    const queue = createIngressScheduler({ yieldEvery, now: () => clock });
    const gate = Promise.withResolvers();
    const log = [];
    const slow = queue.enqueue('a', async () => {
      log.push('a1');
      await gate.promise;
      log.push('done');
      return 42;
    });
    clock = 3;
    const next = queue.enqueue('a', () => log.push('a2'));
    clock = 5;
    const fast = queue.enqueue('b', () => log.push('b1'));
    assert.deepEqual(queue.stats(), {
      ingressChats: 2, ingressWaiting: 3, ingressRunning: 0,
      ingressOldestWaitMs: 5, ingressPeakWaiting: 3, ingressPeakWaitMs: 5,
    });
    await fast;
    assert.deepEqual(log, ['a1', 'b1']);
    clock = 17;
    assert.deepEqual(queue.stats(), {
      ingressChats: 1, ingressWaiting: 1, ingressRunning: 1,
      ingressOldestWaitMs: 14, ingressPeakWaiting: 3, ingressPeakWaitMs: 14,
    });
    assert.equal(queue.size, 1);
    assert.equal([...queue.values()].length, 1);
    clock = 21;
    gate.resolve();
    await queue.drain();
    assert.deepEqual(await Promise.all([slow, next, fast]), [42, 4, 2]);
    assert.deepEqual(log, ['a1', 'b1', 'done', 'a2']);
    assert.deepEqual(queue.stats(), {
      ingressChats: 0, ingressWaiting: 0, ingressRunning: 0,
      ingressOldestWaitMs: 0, ingressPeakWaiting: 3, ingressPeakWaitMs: 18,
    });
  });

  test(`同步抛错、异步拒绝、错误回调自身失败均不污染下一条（${yieldEvery}）`, async () => {
    const seen = [];
    const queue = createIngressScheduler({ yieldEvery, onError(error) {
      seen.push(error);
      if (seen.length === 1) throw Error('logger');
      return Promise.reject(Error('async logger'));
    } });
    const a = Error('sync'), b = Error('async');
    const results = await Promise.allSettled([
      queue.enqueue('a', () => { throw a; }),
      queue.enqueue('a', async () => { await turn(); throw b; }),
      queue.enqueue('a', () => 'ok'),
    ]);
    assert.deepEqual(results, [
      { status: 'rejected', reason: a }, { status: 'rejected', reason: b },
      { status: 'fulfilled', value: 'ok' },
    ]);
    assert.deepEqual(seen, [a, b]);
    assert.equal(queue.size, 0);
    assert.equal(queue.stats().ingressRunning, 0);
  });
}

test('停机 drain 不只等一张快照：收尾新入队的同群、异群任务都必须完成', async () => {
  const queue = createIngressScheduler({ yieldEvery: 1 });
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const log = [];
  queue.enqueue('a', async () => {
    await turn();
    queue.enqueue('a', () => log.push('a2'));
    queue.enqueue('b', async () => { entered.resolve(); await gate.promise; log.push('b'); });
    log.push('a1');
  });
  const drained = queue.drain().then(() => log.push('idle'));
  await entered.promise;
  await turn();
  assert.deepEqual(log, ['a1', 'a2']);
  assert.equal(queue.stats().ingressRunning, 1);
  gate.resolve();
  await drained;
  assert.deepEqual(log, ['a1', 'a2', 'b', 'idle']);
  assert.equal(queue.size, 0);
});

test('原停机循环只等各会话链尾，调用者忽略的失败不会泄漏未处理拒绝', async () => {
  const errors = [];
  const queue = createIngressScheduler({ yieldEvery: 1, onError: e => errors.push(e.message) });
  queue.enqueue('a', () => { throw Error('first'); });
  queue.enqueue('a', async () => { await turn(); throw Error('last'); });
  queue.enqueue('b', () => 'ok');
  const tails = [...queue.values()];
  assert.equal(tails.length, 2);
  assert.deepEqual(await Promise.all(tails), [undefined, undefined]);
  assert.deepEqual(errors, ['first', 'last']);
  assert.equal(queue.size, 0);
  assert.deepEqual([...queue.values()], []);
});

for (const keys of [1, 25]) {
  test(`每轮最多全局启动 8 条，不允许后到者绕过（${keys} 个会话）`, async () => {
    const queue = createIngressScheduler({ yieldEvery: 8 });
    const starts = [];
    for (let i = 0; i < 25; i++) queue.enqueue(i % keys, () => starts.push(i));
    // 本轮的观察回调先挂上，随后微任务才会注册调度器的 setImmediate。
    for (const count of [8, 16, 24, 25]) {
      await turn();
      assert.equal(starts.length, count);
      assert.equal(queue.stats().ingressWaiting, 25 - count);
    }
    await queue.drain();
    assert.deepEqual(starts, Array.from({ length: 25 }, (_, i) => i));
  });
}

test('默认与显式 0 均不主动让出；非整数和负值不静默降级', async () => {
  for (const options of [{}, { yieldEvery: 0 }]) {
    const queue = createIngressScheduler(options);
    let count = 0;
    for (let i = 0; i < 251; i++) queue.enqueue(i % 11, () => count++);
    await turn();
    assert.equal(count, 251);
    assert.equal(queue.size, 0);
  }
  for (const yieldEvery of [-1, 1.5, NaN, Infinity, '8']) {
    assert.throws(() => createIngressScheduler({ yieldEvery }), RangeError);
  }
});
