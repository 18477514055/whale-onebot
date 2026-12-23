// 只调度已接收的任务。接收方负责停机时先关闭入口；这里不丢弃、超时或取消在途工作。
// 0 保留原 Promise 链；正整数限制相邻两次让出之间的全局启动量，不限制异步在途量。
function createStartGate(yieldEvery) {
  if (!Number.isSafeInteger(yieldEvery) || yieldEvery < 0) {
    throw new RangeError('yieldEvery must be a non-negative safe integer');
  }
  if (!yieldEvery) return start => start();

  let remaining = yieldEvery;
  const ready = new Set(); // 按就绪顺序，每条会话链最多一个等待许可的链首。
  function refill() {
    remaining = yieldEvery;
    if (!ready.size) return;
    setImmediate(refill);
    for (const resume of ready) {
      ready.delete(resume);
      remaining--; // 唤醒前预留，其他群不能绕过已排好的任务。
      resume();
      if (!remaining) break;
    }
  }
  return start => {
    if (!remaining) return new Promise(resolve => ready.add(resolve)).then(start);
    if (remaining === yieldEvery) setImmediate(refill);
    remaining--;
    return start();
  };
}

export function createIngressScheduler({ yieldEvery = 0, onError, now = () => performance.now() } = {}) {
  const admit = createStartGate(yieldEvery);
  const tails = new Map();
  const waiting = new Set(); // 入队顺序，不保留业务载荷；跨群开始时可从中间移除。
  const idle = Promise.resolve();
  let running = 0, peakWaiting = 0, peakWaitMs = 0;
  const age = item => Math.max(0, Math.floor(now() - item.since));

  function enqueue(key, work) {
    const item = { since: now() };
    waiting.add(item);
    peakWaiting = Math.max(peakWaiting, waiting.size);
    const task = (tails.get(key) ?? idle).then(() => admit(() => {
      waiting.delete(item);
      peakWaitMs = Math.max(peakWaitMs, age(item));
      running++;
      return work();
    }));
    function finish() {
      running--;
      if (tails.get(key) === tail) tails.delete(key);
    }
    // 调用者收到原任务的结果/异常。链尾始终成功，日志回调自身的失败也不能阻塞下一条。
    const tail = task.then(finish, error => {
      finish();
      try { Promise.resolve(onError?.(error)).catch(() => {}); } catch { /* 观察失败不传播 */ }
    });
    tails.set(key, tail);
    return task;
  }

  function stats() {
    const oldest = waiting.values().next().value;
    const ingressOldestWaitMs = oldest ? age(oldest) : 0;
    return {
      ingressChats: tails.size, ingressWaiting: waiting.size, ingressRunning: running,
      ingressOldestWaitMs, ingressPeakWaiting: peakWaiting,
      // 实例累计峰值，包含仍未启动的任务；不是某一分钟的窗口峰值。
      ingressPeakWaitMs: Math.max(peakWaitMs, ingressOldestWaitMs),
    };
  }

  async function drain() {
    while (tails.size) await Promise.all(tails.values()); // 任务收尾时可能继续入队。
  }
  return { enqueue, stats, drain, get size() { return tails.size; }, values: () => tails.values() };
}
