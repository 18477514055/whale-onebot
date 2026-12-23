// 只串行生命周期补拉；绝不占用实时消息或其它 OneBot 动作的调度队列。
const LOGIN_GRACE_MS = 15_000;
const CHAT_COOLDOWN_MS = 10 * 60_000;
const REJECT_COOLDOWN_MS = 15 * 60_000;
const REPEATED_PAGE_MS = 30 * 60_000;
const LIVE_GAP_MS = 90_000;

function protectionReason(error) {
  // OneBotActionError 的 retcode 可能是字符串；fetch 的 TimeoutError 可能在 cause 里。
  let legacy = '';
  for (let e = error, i = 0; e != null && i < 4; e = e.cause, i++) {
    for (const field of ['nativeResult', 'result', 'retcode', 'code']) {
      const code = e[field];
      if (['1500', '1502', '1006507'].includes(String(code))) return `${field}:${code}`;
    }
    if (e.timedOut === true || e.name === 'TimeoutError' || /^(ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_\w+_TIMEOUT)$/.test(e.code)) return 'timeout';
    const msg = typeof e === 'string' ? e : e.message;
    if (!legacy && typeof msg === 'string') {
      const code = /retcode\s*=\s*(150[02])\b/i.exec(msg)?.[1];
      if (code) legacy = `text:retcode:${code}`;
      else if (/1006507/.test(msg)) legacy = 'text:1006507';
      else if (/timeout|timed out/i.test(msg)) legacy = 'text:timeout';
      else if (/Native query/i.test(msg)) legacy = 'text:query';
    }
  }
  return legacy;
}

/**
 * 每个客户端共用一个 gate。断连、换代、停服时 cancel()；不重置防护窗口。
 * work({ signal, isCurrent }) 须把 signal 传给 OneBot，异步返回后、入库前检查 isCurrent()。
 * 只对等待者计时；在途操作必须真正结清才让出槽位，不能靠 Promise.race 假装 I/O 已结束。
 */
export function createHistoryGate({
  isReady, connectedAt, flow, now = () => Date.now(), maxPending = 8, maxWaitMs = 2_000, log = console.log
}) {
  const waiting = new Map(); // 按插入顺序出队；每个会话只有一个等待者和一个定时器
  const attempted = new Map();
  // Optional group catch-up only. Require two nonempty, entirely known pages
  // AND continuing fresh stored messages. Never extend this window on a skip.
  const repeated = new Map();
  function noteLive(key, login, messageAt) {
    const item = repeated.get(key);
    if (!item || item.login !== login) return;
    const at = now();
    if (!Number.isSafeInteger(messageAt) || messageAt > at || at - messageAt > 60_000 ||
        at < item.last || at - item.last > LIVE_GAP_MS || at >= item.until) {
      repeated.delete(key);
    } else item.last = at;
  }
  let running = null;
  let generation = new AbortController();
  let blockedUntil = 0;

  function observe(stage, message, durationMs) {
    // 日志或观察轨不可阻断排队者结算。
    try { flow?.mark(stage, { durationMs }); } catch {}
    try { if (message) log(`[lifecycle-catchup] ${message}`); } catch {}
  }

  function skip(reason) {
    if (reason === 'live-duplicate-pages') observe('historyLiveSkip', '');
    observe('historySkip', `skip=${reason}`);
    return 0;
  }

  function current(job) {
    try { return !job.signal.aborted && job.login === connectedAt() && isReady(); }
    catch { return false; }
  }

  function denied(job, at) {
    if (!current(job)) return 'inactive';
    if (job.login && at - job.login < LOGIN_GRACE_MS) return 'login-grace';
    if (at < blockedUntil) return 'global-cooldown';
    if (attempted.has(job.key) && at - attempted.get(job.key) < CHAT_COOLDOWN_MS) return 'chat-cooldown';
    const item = repeated.get(job.key);
    if (item) {
      if (item.login !== job.login || at < item.last || at - item.last > LIVE_GAP_MS || at >= item.until) repeated.delete(job.key);
      else if (item.twice) return 'live-duplicate-pages';
    }
    return '';
  }

  function remove(job) {
    waiting.delete(job.key);
    clearTimeout(job.timer);
  }

  async function pump() {
    while (!running && waiting.size) {
      const job = waiting.values().next().value;
      remove(job);
      const at = now();
      // 事件循环拥塞时，计时器可能还没运行；执行前再次核对实际等待时长和最新状态。
      const reason = at - job.queuedAt >= maxWaitMs ? 'wait-timeout' : denied(job, at);
      if (reason) { job.resolve(skip(reason)); continue; }
      running = job;
      // 按尝试时间排列，惰性清理冷却键，不为排队/跳过的群占用冷却。
      for (const [key, start] of attempted) {
        if (at - start < CHAT_COOLDOWN_MS) break;
        attempted.delete(key);
      }
      attempted.set(job.key, at);
      const isCurrent = () => current(job);
      try {
        observe('historyStart', '', at - job.queuedAt);
        let allKnown = false;
        const added = await job.work({ signal: job.signal, isCurrent, notePage(size, duplicates) {
          allKnown = Number.isSafeInteger(size) && size > 0 && size === duplicates;
        } });
        if (isCurrent()) {
          const last = repeated.get(job.key);
          repeated.delete(job.key);
          if (allKnown && added === 0 && job.key.startsWith('group:')) {
            const done = now();
            if (repeated.size >= 256) repeated.delete(repeated.keys().next().value);
            repeated.set(job.key, {login:job.login, last:done, until:done + REPEATED_PAGE_MS,
              twice:!!last && last.login === job.login && done >= last.last && done - last.last <= LIVE_GAP_MS && done < last.until});
            observe('historyDuplicatePage', 'page=all-duplicate');
          }
        }
        job.resolve(isCurrent() ? added : skip('cancelled'));
      } catch (error) {
        if (!isCurrent()) {
          job.resolve(skip('cancelled'));
        } else {
          repeated.delete(job.key);
          // 1502 是返回分类，并非拒绝证据。只记白名单码/来源，不写会话键或原文。
          let reason = '';
          try { reason = protectionReason(error); } catch {}
          if (reason) blockedUntil = now() + REJECT_COOLDOWN_MS;
          observe('historyError', reason ? `error=${reason} cooldown=15m` : 'error=other', now() - at);
          job.resolve(0);
        }
      } finally {
        running = null;
      }
    }
  }

  function run(key, work) {
    const job = { key, work, login: connectedAt(), signal: generation.signal, queuedAt: now() };
    // 旧代同键可能尚在收尾；优先合并新代等待项，绝不覆盖它的 promise 和计时器。
    const other = waiting.get(key) ?? (running?.key === key ? running : null);
    if (other && current(other)) {
      skip('merged');
      return other.promise;
    }
    const reason = denied(job, job.queuedAt);
    if (reason) return Promise.resolve(skip(reason));
    if (other && other !== running) {
      remove(other);
      other.resolve(skip('inactive'));
    }
    if (running && waiting.size >= maxPending) return Promise.resolve(skip('queue-full'));
    job.promise = new Promise(resolve => { job.resolve = resolve; });
    waiting.set(key, job);
    if (running) {
      job.timer = setTimeout(() => {
        remove(job);
        job.resolve(skip('wait-timeout'));
      }, maxWaitMs);
    } else void pump();
    return job.promise;
  }

  function cancel() {
    repeated.clear();
    const old = generation;
    generation = new AbortController();
    for (const job of waiting.values()) {
      remove(job);
      job.resolve(skip('cancelled'));
    }
    old.abort();
  }

  async function drain() {
    while (running) await running.promise;
  }

  return { run, cancel, drain, noteLive };
}
