import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createFlowEvidence } from '../input/agent-app/src/core/flow-evidence.js';

const MIN = 60_000;
const START = new Date(2026, 11, 18, 23, 45).getTime();
const SEG = 'login-cc5cf911-77a0-43ea-896e-0e2354438768';
const SELF = '9966227711', GROUP = '8899116633', BODY = 'SYNTHETIC_MESSAGE';
function dirFor(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function rows(dir) {
  const files = fs.readdirSync(dir).filter(f => /^flow-\d{8}\.jsonl$/.test(f));
  const text = files.sort().map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('');
  for (const forbidden of [SELF, GROUP, BODY, 'message_id', 'user_id', 'cookie', 'model prompt', 'raw-secret']) {
    assert.ok(!text.includes(forbidden), forbidden);
  }
  assert.ok(text.endsWith('\n'));
  const all = text.trim().split('\n').map(s => JSON.parse(s));
  assert.ok(all.every(r => r.bootId && r.tsWall && r.src === 'agent' && r.domain === 'flow'));
  return all;
}
const event = (at, mid, group_id = GROUP) => ({ post_type: 'message', message_type: 'group',
  user_id: '7071663444', group_id, message_id: mid, time: Math.floor(at / 1000), raw_message: BODY });

if (process.argv[2] === '--flow-child') {
  await replayApp(process.env.QQ_AGENT_DATA_DIR, process.argv[3]);
} else {
test('15 个墙钟分钟跨午夜：同一群不重复累加，历史、回显、无年龄、私聊和重复量单列', async t => {
  const dir = dirFor(t);
  let at = START;
  const flow = createFlowEvidence({ dir, now: () => at, sample: () => ({ pending: 3, body: BODY }) });
  flow.start(); flow.connection(true);
  function feed(e, stage = 'stored', kind) {
    const ticket = flow.inbound(e, SELF, kind, kind && GROUP);
    flow.finish(ticket, stage);
    flow.finish(ticket, 'stored'); // 重入不能二次记账
  }
  for (let m = 0; m < 15; m++) {
    for (let i = 0; i < m; i++) feed(event(at, `raw-secret-${m}-${i}`, i % 3 + 1));
    feed(event(at, 'raw-secret-duplicate'), 'duplicate');
    feed(event(at - 6 * 60 * MIN, 'old'));
    feed(event(at, 'recentHistory'), 'stored', 'group');
    feed({ ...event(at, 'unknown'), time: undefined });
    feed({ ...event(at, 'ahead'), time: at / 1000 + 2 });
    feed({ ...event(at, 'echo'), post_type: 'message_sent' });
    feed({ ...event(at, 'self'), user_id: SELF });
    feed({ ...event(at, 'private'), message_type: 'private', group_id: undefined });
    feed(event(at, null));
    for (let i = 0; i < 12; i++) { at += 5000; flow.tick(); }
  }
  feed(event(at, 'nextDay'));
  at += 42;
  await flow.stop();
  const all = rows(dir);
  const minutes = all.filter(r => r.code === 'FLOW_MINUTE').map(r => r.snapshot);
  assert.equal(minutes.length, 16);
  assert.ok(minutes[0].heapBytes > 0 && minutes[0].rssBytes > 0);
  assert.equal(minutes[0].pending, 3);
  assert.equal(minutes[0].startup, 8);
  assert.deepEqual(minutes.map(m => m.effective), [...Array.from({ length: 15 }, (_, i) => i), 1]);
  const [q, end] = all.filter(r => r.code === 'FLOW_15M').map(r => r.snapshot);
  assert.deepEqual([q.startMs, q.endMs, q.partial, q.minutes, q.effective, q.groups, q.peak, q.p50, q.p95, q.p99],
    [START, START + 15 * MIN, false, 15, 105, 3, 14, 7, 14, 14]);
  assert.deepEqual([q.history, q.catchup, q.ageUnknown, q.echo, q.privateIn, q.duplicate, q.missingId], [15,15,30,30,15,15,15]);
  assert.equal(end.partial, true);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['flow-20261218.jsonl', 'flow-20261219.jsonl']);
  assert.ok(!all.some(r => r.code === 'FLOW_STAGE' && r.snapshot.stage === 'groupIn'));
});

test('异常前后各 5 分钟：滚动明细有界、关键链可关联、重复触发不重写前窗', async t => {
  const dir = dirFor(t);
  let at = START;
  const flow = createFlowEvidence({ dir, now: () => at });
  flow.start(); flow.connection(true);
  const runId = 'raw-secret-run', opId = 'raw-secret-op';
  for (let i = 0; i <= 12; i++) {
    flow.mark('allowed', { n: i, cookie: BODY });
    if (i === 6) {
      flow.mark('modelStart', { runId });
      flow.mark('modelReturn', { runId, durationMs: 11 });
      flow.mark('submit', { runId, opId });
      flow.mark('sendError', { runId, opId });
      flow.mark('incident');
    }
    at += MIN; flow.tick();
  }
  await flow.stop();
  const all = rows(dir);
  const stages = all.filter(r => r.code === 'FLOW_STAGE').map(r => r.snapshot);
  assert.deepEqual(stages.filter(r => r.stage === 'allowed').map(s => s.n), [1,2,3,4,5,6,7,8,9,10,11]);
  const submit = stages.find(s => s.stage === 'submit');
  assert.equal(submit.run, stages.find(s => s.stage === 'modelReturn').run);
  assert.equal(submit.op, stages.find(s => s.stage === 'sendError').op);
  assert.ok(all.some(r => r.code === 'FLOW_WINDOW' && r.snapshot.trigger === 'closed' && !r.snapshot.partial));
});

test('按登录代次切开，未决富化按到达时刻入桶；挂起或缺测不补零', async t => {
  const dir = dirFor(t);
  let at = START;
  const save = (startedAt, endedAt) => fs.writeFileSync(path.join(dir, 'login-segment.json'), JSON.stringify({ loginSegmentId: SEG, startedAt, endedAt }));
  save(at - MIN, at - 1);
  const flow = createFlowEvidence({ dir, now: () => at, sample: () => { throw Error(BODY); } });
  flow.start(); flow.connection(true);
  at += 10_000; save(at, 0); flow.tick();
  at += 49_000;
  const ticket = flow.inbound(event(at, 'delayed'), SELF);
  at += 2000; flow.tick(); flow.finish(ticket, 'stored');
  at += 1000; flow.tick();
  at += 5000; save(at - MIN, at); flow.tick();
  flow.mark('modelStart', { runId: BODY });
  at += 3 * MIN; flow.tick();
  at += 1; await flow.stop();
  const all = rows(dir);
  const minutes = all.filter(r => r.code === 'FLOW_MINUTE');
  assert.equal(minutes[0].loginSegmentId, '');
  assert.equal(minutes[1].loginSegmentId, SEG);
  assert.equal(minutes[1].snapshot.effective, 1);
  assert.equal(minutes[1].snapshot.resourceGap, true);
  assert.equal(minutes[1].snapshot.endMs, START + MIN);
  assert.equal(minutes.at(-1).loginSegmentId, '');
  assert.ok(all.some(r => r.code === 'FLOW_WINDOW' && r.snapshot.trigger === 'gap'));
  assert.ok(all.some(r => r.code === 'FLOW_STAGE' && r.snapshot.stage === 'modelStart' && !r.loginSegmentId));
  assert.ok(all.every(r => r.code !== 'FLOW_15M' || r.snapshot.partial));
});

test('高密度突发保留聚合，超出 8192 条明细环和未决超时均留缺口', async t => {
  const dir = dirFor(t);
  let at = START;
  const flow = createFlowEvidence({ dir, now: () => at });
  flow.start(); flow.connection(true);
  const late = flow.inbound(event(at, 'late-observation'), SELF);
  for (let i = 0; i < 3000; i++) {
    const ticket = flow.inbound(event(at, i + 1, i % 20 + 1), SELF);
    flow.mark('allowed', { ticket });
    flow.finish(ticket, 'stored');
  }
  flow.mark('ingressError');
  at += MIN + 21000; flow.tick();
  flow.finish(late, 'stored');
  await flow.stop();
  const all = rows(dir);
  const [minute, tail] = all.filter(r => r.code === 'FLOW_MINUTE').map(r => r.snapshot);
  assert.deepEqual([minute.effective, minute.groups, minute.unresolved, minute.partial], [3000, 20, 1, true]);
  assert.equal(tail.late, 1);
  assert.equal(tail.effective, 0);
  const win = all.find(r => r.code === 'FLOW_WINDOW').snapshot;
  assert.ok(win.partial && win.dropped > 0);
  assert.equal(all.filter(r => r.code === 'FLOW_STAGE' && r.tsWall === START && r.snapshot.stage !== 'connected').length, 8192);
  assert.ok(all.some(r => r.code === 'FLOW_WINDOW' && r.snapshot.trigger === 'stop' && r.snapshot.partial));
});

test('写入故障不会中断业务；恢复后的分钟携带失败量，敏感字段不进入观察轨', async t => {
  const dir = dirFor(t);
  const append = fs.promises.appendFile.bind(fs.promises);
  const attempted = Promise.withResolvers();
  t.mock.method(fs.promises, 'appendFile', async (...args) => {
    if (args[0].startsWith(dir)) { attempted.resolve(); throw Error('raw-secret'); }
    return append(...args);
  }, { times: 1 });
  let at = START;
  const flow = createFlowEvidence({ dir, now: () => at });
  flow.start(); flow.connection(true);
  await attempted.promise;
  await new Promise(resolve => setImmediate(resolve));
  flow.mark('raw-secret');
  flow.mark('accountingError', { runId: 'raw-secret', durationMs: 'cookie', n: BODY });
  at += MIN;
  await flow.stop();
  const min = rows(dir).find(r => r.code === 'FLOW_MINUTE').snapshot;
  assert.deepEqual([min.connected, min.writeErrors, min.dropped, min.accountingError], [1, 1, 1, 1]);
});

test('组合根离线回放：真实 ChatStore 跨群去重、白名单与 SendQueue 协议成功/拒绝/回显分离', t => {
  const dir = dirFor(t);
  // SQLite 句柄按进程持有，隔离环境与配置，只把测试目录传入子进程。
  const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--flow-child'], {
    timeout: 20_000, encoding: 'utf8', env: { QQ_AGENT_DATA_DIR: dir, HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir,
      SystemRoot: process.env.SystemRoot || '', PATH: process.env.PATH || '' }
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
});

test('连接前推送分流、实际补拉准入和重新验身的隔离回放', t => {
  for (const mode of ['earlier','reads']) {
    const dir = dirFor(t);
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--flow-child', mode], {
      timeout: 30_000, encoding:'utf8', env: { QQ_AGENT_DATA_DIR: dir, HOME: dir, USERPROFILE: dir,
        TEMP: dir, TMP: dir, SystemRoot: process.env.SystemRoot || '', PATH: process.env.PATH || '' }
    });
    assert.equal(r.status, 0, r.error?.message || r.stderr || r.stdout);
  }
});
if (process.env.WHALE_BENCH_FLOW) test('本地组合根压力对照：单群及 11 群同轮各 251 条', t => {
  const budgets = { '1':[0,8,8,0,0,8], compare:[0,8,16,8,16,0,16,0,8], confirm:[16,0,0,16,16,0] }[process.env.WHALE_BENCH_FLOW];
  assert.ok(Array.isArray(budgets), 'WHALE_BENCH_FLOW=1 | compare | confirm');
  for (const groups of [1,11]) for (const budget of budgets) {
    const dir = dirFor(t);
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--flow-child', `bench:${budget}:${groups}`], {
      timeout: 30_000, encoding:'utf8', env: { QQ_AGENT_DATA_DIR:dir, HOME:dir, USERPROFILE:dir, TEMP:dir, TMP:dir,
        SystemRoot:process.env.SystemRoot || '', PATH:process.env.PATH || '' }
    });
    assert.equal(r.status,0,r.error?.message || r.stderr || r.stdout);
    t.diagnostic(r.stdout.trim());
  }
});
}

async function replayApp(dir, mode) {
  assert.ok(dir && path.basename(dir).startsWith('flow-test-') && !fs.existsSync(path.join(dir,'config.json')));
  globalThis.fetch = async () => { throw Error('offline replay'); };
  process.env.WHALE_STATE_DIR = dir; // 独立 Android 核心仅提供状态目录
  process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
  process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
  // 打包前源码目录没有 node_modules 时，仅解析仓内已有的生产依赖，不联网安装。
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === '../pricing/price-feed.js' && context.parentURL.endsWith('/console/app.js')) {
      return { shortCircuit: true, url: 'data:text/javascript,export function initPriceFeed(){};export function priceFeedStatus(){}' };
    }
    if (specifier === '../onebot/onebot.js' && context.parentURL.endsWith('/console/app.js')) {
      // 在组合根注入纯内存适配器，保留真实的消息格式化/媒体解析；不构造或修改任何真实连接。
      const source = `export * from ${JSON.stringify(next(specifier, context).url)};
        export function createAgentOneBotClient(instance, { onEvent }) {
          const statusListeners = new Set();
          return { statusListeners, onEvent, onStatus: fn => statusListeners.add(fn), close() {}, selfId: '${SELF}' };
        }`;
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
    }
    try { return next(specifier, context); } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !/^[a-z-]+$/.test(specifier)) throw error;
      return next(specifier, { ...context, parentURL: new URL('../.tools/agent-app-prod-modules/index.js', import.meta.url).href });
    }
  } });
  const groups = [GROUP, '8811774466', ...Array.from({length:9},(_,i)=>String(300000+i))];
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ allow: { groups, private:['7071663444'] },
    runtime: { mode: 'active', paused: false }, asr: { provider: 'openai' }, timeControl: { enabled: false },
    onebot: { enabled: false }, mcp: { enabled: false }, plugins: { enabled: false }, humanize: { enabled: false } }));
  const { createApp } = await import('../input/agent-app/src/console/app.js');
  const logs = [];
  const realNow = Date.now;
  let clockOffset = 0;
  if (mode === 'reads') Date.now = () => realNow() + clockOffset;
  const app = createApp({ log(...args) { logs.push(args); }, ingressYieldEvery: mode?.startsWith('bench') ? Number(mode.split(':')[1]) : undefined });
  if (mode) {
    app.sender.flow.start();
    app.onebot.connected = true;
    for (const fn of app.onebot.statusListeners) fn({ connected: true });
    const sentToOrchestrator = [];
    app.orchestrator.onIncoming = (key, msg) => sentToOrchestrator.push([key, msg.mid]);
    try {
      if (mode === 'earlier') {
        const old = Date.now() - 3600_000, chat = `group:${GROUP}`;
        const observed = [];
        app.stickers.autoCollect = (key, msg) => observed.push(msg.mid);
        app.store.appendSelf(chat, {mid:'99', ts:old-100, text:'quote'});
        const seg = (type,data) => [ {type,data}, {type:'text',data:{text:BODY}} ];
        const packets = [event(old,'1'), event(old,'1'), { ...event(old,'2'),message:seg('at',{qq:SELF}) },
          { ...event(old,'3'),message:seg('reply',{id:'99'}) }, { ...event(old,'4'),message:seg('reply',{id:'1'}) },
          { ...event(old,'5'),message_type:'private',group_id:undefined }, event(Date.now(),'6'),
          {...event(old,'7'),time:undefined}, event(old,'8','8811774455')];
        await Promise.all(packets.map(x=>app.onebot.onEvent(x)));
        for (let i=0;i<100 && app.store.queueStats().byState.deferred;i++) await new Promise(resolve=>setImmediate(resolve));
        assert.deepEqual(sentToOrchestrator.map(x=>x[1]).sort(), ['2','3','5','6','7']);
        assert.deepEqual(observed.sort(), ['2','3','5','6','7']);
        for (const id of ['1','4']) assert.equal(app.store.findByMid(chat,id).state, 'acked');
        assert.equal(app.store.findByMid('group:8811774455','8'),null);
        const before = app.store.queueStats();
        assert.equal(before.byState.deferred,0);
        assert.equal(before.byState.pending,5);
        app.store.db.prepare("UPDATE messages SET state='held',ts=? WHERE mid='7'").run(old-86400000);
        const queues = app.store.queueStats();
        assert.equal(queues.ageByState.heldAgeMs,queues.oldestAgeMs);
        assert.ok(queues.ageByState.pendingAgeMs < queues.ageByState.heldAgeMs);
        assert.equal(queues.ageByState.leasedAgeMs,0);
      } else if (mode === 'reads') {
        const ask = i => app.orchestrator.ensureChatHistoryOnCycleStart('group',groups[i]);
        const attempts = [];
        app.onebot.call = async (action,params,budget,signal) => {
          attempts.push(action);
          assert.ok(signal instanceof AbortSignal);
          await new Promise(resolve=>setImmediate(resolve));
          throw Object.assign(Error('test'),{retcode:1502});
        };
        await ask(0); assert.equal(attempts.length,0);
        clockOffset += 16_000;
        for (const fn of app.onebot.statusListeners) fn({connected:true});
        await Promise.all([ask(0),ask(1),ask(1),ask(2)]);
        await ask(3);assert.deepEqual(attempts,['get_group_msg_history']);
        clockOffset += 901_000;
        let cancelled;
        app.onebot.call = async (action,params,budget,signal) => {
          cancelled=signal;
          for(const fn of app.onebot.statusListeners) fn({connected:false});
          return {messages:[event(Date.now(),'42','8811774466')]};
        };
        await ask(1); assert.equal(cancelled.aborted,true);
        assert.equal(app.store.findByMid('group:8811774466','42'),null);
      } else if (mode.startsWith('bench:')) {
        const at = Date.now(), n = Number(mode.split(':')[2]);
        const list = Array.from({length:251}, (_,i)=>event(at,String(i+1),groups[i%n]));
        await new Promise(resolve=>setImmediate(resolve));
        const delays=[];
        const append=app.store.appendIncoming.bind(app.store);
        app.store.appendIncoming=(...args)=>{delays.push(performance.now()-start);return append(...args);};
        const start=performance.now(); let last=start,lag=0;
        const timer=setInterval(()=>{const now=performance.now();lag=Math.max(lag,now-last-10);last=now;},10);
        try {
          await Promise.all(list.map(x=>app.onebot.onEvent(x)));
          const elapsed=performance.now()-start;
          await new Promise(resolve=>setTimeout(resolve,12));
          assert.equal(delays.length,251);
          console.log(JSON.stringify({mode,elapsed:Math.round(elapsed),lag:Math.round(lag),beforeAppendP95:Math.round(delays[Math.ceil(251*0.95)-1])}));
        } finally {clearInterval(timer);}
        for(const g of groups.slice(0,n)) assert.deepEqual(sentToOrchestrator.filter(([k])=>k===`group:${g}`).map(x=>x[1]),list.filter(x=>x.group_id===g).map(x=>x.message_id));
        assert.equal(sentToOrchestrator.length,251);
      } else throw Error('bad test mode');
    } finally {await app.stop();hooks.deregister();Date.now=realNow;}
    const mins=rows(path.join(dir,'health')).filter(x=>x.code==='FLOW_MINUTE').map(r=>r.snapshot);
    const sum=k=>mins.reduce((n,r)=>n+r[k],0);
    assert.equal(sum('ingressError'),0);
    if(mode==='earlier') {
      assert.deepEqual(['earlierGroupRecordOnly','earlierDirect','recordOnly','forwarded','duplicate','denied','stored'].map(sum),[2,3,2,5,1,1,7]);
      assert.ok(mins.at(-1).heldAgeMs > mins.at(-1).pendingAgeMs);
    } else if(mode==='reads') {
      assert.equal(sum('historyError'),1);
      assert.equal(sum('historyStart'),2);
      assert.ok(sum('historySkip')>=5);
    } else {
      assert.equal(sum('stored'),251);assert.equal(sum('effective'),251);
      assert.equal(mins.at(-1).ingressPending,0);
      assert.equal(mins.at(-1).ingressPeak,251);
    }
    return;
  }
  const calls = [], forwarded = [];
  try {
    // 不执行 app.start，不开端口、不连接协议或模型；仅在本地驱动同一个回调。
    app.sender.flow.start();
    app.onebot.connected = true;
    for (const fn of app.onebot.statusListeners) fn({ connected: true });
    app.orchestrator.onIncoming = key => forwarded.push(key);
    const msg = event(Date.now(), 'raw-secret-mid');
    for (const item of [msg, msg, { ...msg, group_id: '8811774466' }, { ...msg, group_id: '8811774455' }]) {
      await app.onebot.onEvent(item);
    }
    assert.deepEqual(forwarded, [`group:${GROUP}`, 'group:8811774466'], JSON.stringify(logs));
    app.onebot.sendText = async (...args) => {
      calls.push(args);
      if (calls.length === 2) throw Object.assign(Error('synthetic rejection'), { retcode: 1504, outcome: 'unknown' });
      return { message_id: 'raw-secret-receipt' };
    };
    const chat = `group:${GROUP}`;
    const result = await app.sender.sendTextBatch(chat, [BODY]);
    assert.equal(result.sent[0].messageId, 'raw-secret-receipt');
    await app.onebot.onEvent({ ...msg, post_type: 'message_sent', user_id: SELF, message_id: 'raw-secret-receipt' });
    await assert.rejects(app.sender.sendTextBatch(chat, [BODY]), /synthetic rejection/);
    await assert.rejects(app.sender.sendTextBatch(chat, [BODY]), /1504/);
    assert.equal(calls.length, 2);
  } finally { await app.stop(); hooks.deregister(); }
  const all = rows(path.join(dir, 'health'));
  const snapshots = all.filter(r => r.code === 'FLOW_MINUTE').map(r => r.snapshot);
  const sum = k => snapshots.reduce((n, row) => n + row[k], 0);
  assert.deepEqual(['groupIn','allowed','duplicate','effective','denied','forwarded','submit','protocolReturn',
    'messageId','echo','protocolReject','sendError','sendUnknown'].map(sum), [5,4,2,2,1,2,2,1,1,1,1,1,1]);
  const stage = k => all.find(r => r.code === 'FLOW_STAGE' && r.snapshot.stage === k).snapshot;
  assert.ok(stage('messageId').ref > 0);
  assert.equal(stage('messageId').ref, stage('echo').ref);
  assert.equal(sum('verified'), 1);
  assert.equal(sum('sendBlocked'), 1);
  assert.ok(snapshots.every(s => !s.resourceGap));
}
