import test from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {registerHooks} from 'node:module';
import {Socket} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const host = '127.0.0.1';
const rooms = '/api/rooms';
const grantFile = dir => join(dir, '.room-owner.json');

// Only the fake model may receive outbound connections. Install the guard before
// importing the core; even an unexpected background probe must stay offline.
async function worker() {
  const connect = Socket.prototype.connect;
  let blocked = 0;
  Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (options?.host !== host || Number(options.port) !== Number(process.env.MODEL_PORT)) {
      blocked++;
      throw Error('unexpected outbound connection in room test');
    }
    return connect.apply(this, args);
  };
  // Same dependency fallback as android-onebot-handoff.test.mjs for staged installations.
  const base = new URL('../.tools/agent-app-prod-modules/bootstrap.js', import.meta.url).href;
  registerHooks({resolve(specifier, context, next) {
    try { return next(specifier, context); } catch (e) {
      if (e.code !== 'ERR_MODULE_NOT_FOUND' || specifier.startsWith('.')) throw e;
      return next(specifier, {...context, parentURL: base});
    }
  }});
  const {createApp} = await import('../input/agent-app/src/console/app.js');
  const {DATA_DIR} = await import('../input/agent-app/src/core/config.js');
  assert.equal(DATA_DIR, process.env.QQ_AGENT_DATA_DIR);
  const app = createApp();
  try {
    const port = await app.start();
    assert.equal(app.server.address().address, host);
    assert.equal(app.server.address().port, port);
    const stop = once(process, 'disconnect');
    process.send({port});
    await stop;
  } finally {
    await app.stop();
    assert.equal(app.server.listening, false);
    assert.equal(existsSync(grantFile(DATA_DIR)), false);
    assert.equal(blocked, 0);
  }
}

export async function runCore(root, modelPort, {botId, extra=false, listenPort=0}, check) {
  const dir = join(root, extra ? 'rootfs/opt/whale/instance-data/core-second' : 'rootfs/agent/data');
  mkdirSync(dir, {recursive:true});
  assert.equal(existsSync(grantFile(dir)), false);
  // start() treats port 0 as the production default, so allocate a local port first.
  const probe = createServer().listen(listenPort, host);
  await once(probe, 'listening');
  const port = probe.address().port;
  const token = extra ? '' : 'room-test-console-only';
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    server:{host, port, strictPort:true, token}, onebot:{enabled:false}, plugins:{enabled:false},
    api:{model:'room-test', baseUrl:`http://${host}:${modelPort}/v1`, priceRemoteUrl:'none'},
    persona:{botName:'离线本体'}, runtime:{mode:'active', paused:false}
  }));
  await new Promise(resolve => probe.close(resolve));
  const child = fork(import.meta.filename, ['--room-worker'], {
    cwd:root, execArgv:[], timeout:30000, windowsHide:true,
    env:{SystemRoot:process.env.SystemRoot, HOME:root, USERPROFILE:root, TEMP:root, TMP:root,
      QQ_AGENT_DATA_DIR:dir, WHALE_STATE_DIR:join(root, 'state'), WHALE_SKILL_POOL_DIR:join(root, 'pool'),
      QQ_AGENT_SKIP_INDEX_WARM:'1', QQ_AGENT_SKIP_NETWORK_PROBES:'1', QQ_AGENT_RUNTIME:'container',
      MODEL_PORT:String(modelPort), ...(botId ? {WHALE_BOT_ID:botId} : {WHALE_ROOM_DISABLED:'1'}),
      ...(extra ? {WHALE_CORE_ID:'core-second'} : {})}
  });
  const exit = once(child, 'exit');
  try {
    const [ready] = await Promise.race([once(child, 'message'), exit]);
    assert.equal(ready?.port, port, 'core failed to start on the configured port');
    const origin = `http://${host}:${port}`;
    const consoleAuth = token ? {'x-console-token':token} : {};
    if (!botId) {
      assert.equal(existsSync(grantFile(dir)), false);
      const health = await fetch(origin+'/healthz', {redirect:'error', signal:AbortSignal.timeout(5000)});
      assert.equal(health.status, 200);
      assert.equal((await health.json()).roomScopeId, undefined);
      const denied = await fetch(origin+rooms, {headers:consoleAuth, redirect:'error', signal:AbortSignal.timeout(5000)});
      assert.equal(denied.status, 403);
      await denied.text();
      return;
    }
    const grant = JSON.parse(readFileSync(grantFile(dir), 'utf8'));
    assert.equal(grant.port, port);
    assert.equal(grant.botId, botId);
    assert.match(grant.scopeId, /^[a-f0-9-]{36}$/);
    assert.ok(/^[a-f0-9]{64}$/.test(grant.ownerKey));
    const owner = {'X-Whale-Room-Owner':grant.ownerKey};
    const headers = {...consoleAuth, ...owner};
    async function request(path, body, status=200, auth=headers) {
      const res = await fetch(origin + path, {headers:auth, redirect:'error', signal:AbortSignal.timeout(5000),
        ...(body && {method:'POST', headers:{...auth,'Content-Type':'application/json; charset=utf-8'},
          body:JSON.stringify({scopeId:grant.scopeId, ...body})})});
      assert.equal(res.status, status, path);
      const raw = await res.text();
      assert.ok(!raw.includes(grant.ownerKey) && (!token || !raw.includes(token)));
      const doc = JSON.parse(raw);
      if (status === 200 && path.startsWith(rooms)) {
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(doc.ok, true);
        assert.equal(doc.botId, grant.botId);
        assert.equal(doc.scopeId, grant.scopeId);
      }
      return doc;
    }
    const health = await request('/healthz', null, 200, {});
    assert.equal(health.ok, true);
    assert.equal(health.onebotConnected, false);
    assert.equal(health.roomScopeId, grant.scopeId);
    const forwarded = {'X-Forwarded-For':'192.0.2.1'};
    assert.equal((await request('/healthz', null, 200, forwarded)).roomScopeId, undefined);
    if (token) await request(rooms, null, 401, owner);
    await request(rooms, null, 403, consoleAuth);
    // Without a console token the outer console gate itself rejects forwarded requests.
    await request(rooms, null, token ? 403 : 401, {...headers, ...forwarded});
    await request(rooms, null, 403, {...headers, Origin:origin});
    await request(rooms, {title:'失效请求', scopeId:randomUUID()}, 409);
    return await check({request, grant, consoleAuth});
  } finally {
    if (child.connected) child.disconnect();
    assert.deepEqual(await exit, [0, null]);
    assert.equal(existsSync(grantFile(dir)), false);
  }
}

if (process.argv[2] === '--room-worker' && process.send) {
  await worker();
} else if (import.meta.main) test('real core: loopback room grants, chat, task permissions, restart and per-bot storage', async t => {
  const root = mkdtempSync(join(tmpdir(), 'whale-room-core-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const calls = [];
  const model = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let text = ''; req.setEncoding('utf8');
    for await (const chunk of req) text += chunk;
    calls.push(JSON.parse(text));
    res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({
      choices:[{message:{role:'assistant', content:'离线回复'}}]
    }));
  }).listen(0, host);
  await once(model, 'listening');
  t.after(() => new Promise(resolve => model.close(resolve)));
  const run = (instance, check) => runCore(root, model.address().port, instance, check);
  const primary = {botId:'whale-1'};
  const {grant:old, path} = await run(primary, async ({request, grant}) => {
    assert.deepEqual((await request(rooms)).rooms, []);
    const {room} = await request(rooms, {title:'私有话题'});
    assert.equal(room.humanCount, 1);
    assert.equal(room.everMulti, false);
    const path = rooms + '/' + room.id;
    const msg = {requestId:randomUUID(), text:'你好'};
    for (let i=0; i<2; i++) {
      const {room} = await request(path+'/messages', msg);
      assert.deepEqual(room.messages.map(m => [m.role,m.text]), [['user','你好'],['assistant','离线回复']]);
    }
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, 'room-test');
    assert.match(calls[0].messages[0].content, /离线本体/);
    assert.equal(calls[0].messages.at(-1).content, msg.text);
    const auto = (await request(path+'/messages', {text:'帮我写一个技能', requestId:randomUUID()})).room.tasks[0];
    assert.equal(auto.permission, 'limited');
    assert.equal(auto.status, 'pending');
    const cancelled = await request(path+'/tasks/'+auto.id, {decision:'cancel'});
    assert.equal(cancelled.room.tasks[0].status, 'cancelled');
    assert.equal(calls.length, 1);
    await request(path+'/tasks', {title:'未知权限', permission:'other', requestId:randomUUID()}, 400);
    for (const [permission, expected] of [['read','分析建议'],['limited','分析建议'],['full','候选补丁']]) {
      const count = calls.length;
      const job = {title:'检查核心源码', permission, requestId:randomUUID()};
      const pending = (await request(path+'/tasks', job)).room.tasks[0];
      assert.equal(pending.permission, permission);
      assert.equal(pending.status, 'pending');
      assert.equal(calls.length, count);
      const decision = path+'/tasks/'+pending.id;
      const ready = (await request(decision, {decision:'confirm'})).room.tasks[0];
      assert.equal(ready.status, 'ready');
      assert.ok(ready.summary.startsWith(expected));
      assert.equal(ready.artifact, '离线回复');
      await request(decision, {decision:'confirm'});
      assert.equal(calls.length, count+1);
      assert.deepEqual(calls.at(-1).messages.map(m => m.role), ['system','user']);
      assert.equal(calls.at(-1).tools, undefined);
    }
    return {grant, path};
  });
  // Android may change the primary bot without changing /agent/data. A switch
  // must isolate the old records, not erase them or expose them to the new bot.
  await run({botId:null}); // No valid owner: ContainerService sets WHALE_ROOM_DISABLED.
  const otherPath = await run({botId:'whale-2'}, async ({request}) => {
    assert.deepEqual((await request(rooms)).rooms, []);
    await request(path, null, 404);
    await request(path+'/tasks', {title:'另一主机器人', permission:'read', requestId:randomUUID()}, 404);
    return rooms + '/' + (await request(rooms, {title:'另一主话题'})).room.id;
  });
  await run(primary, async ({request, grant, consoleAuth}) => {
    assert.notEqual(grant.scopeId, old.scopeId);
    assert.ok(grant.ownerKey !== old.ownerKey);
    await request(path, null, 403, {...consoleAuth, 'X-Whale-Room-Owner':old.ownerKey});
    await request(rooms, {scopeId:old.scopeId, title:'旧实例'}, 409);
    assert.deepEqual((await request(rooms)).rooms.map(r => r.title), ['私有话题']);
    await request(otherPath, null, 404);
    const {room} = await request(path);
    assert.equal(room.title, '私有话题');
    assert.equal(room.messages.length, 4);
    assert.deepEqual(room.tasks.map(t => t.status), ['ready','ready','ready','cancelled']);
  });
  await run({botId:'whale-2', extra:true}, async ({request}) => {
    assert.deepEqual((await request(rooms)).rooms, []);
    await request(path, null, 404);
    await request(otherPath, null, 404);
    const {room}=await request(rooms, {title:'独立话题'});
    assert.equal(room.title, '独立话题');
    const endpoint=rooms+'/'+room.id+'/tasks';
    const draft=(await request(endpoint,{title:'写一个纯文本技能',permission:'limited',requestId:randomUUID()})).room.tasks[0];
    const decision=endpoint+'/'+draft.id;
    await request(decision,{decision:'deploy'},409);
    const change=async op=>(await request(decision,{decision:op})).room.tasks[0].status;
    assert.equal(await change('confirm'),'ready');
    assert.equal(await change('deploy'),'deployed');
    const installed=async()=> (await request('/api/skills')).skills.find(s=>s.id==='room-'+draft.id);
    assert.equal((await installed()).enabled,false);
    await request(decision,{decision:'deploy'},409);
    assert.equal(await change('rollback'),'rolled_back');
    assert.equal(await installed(),undefined);
  });
  assert.equal(calls.length, 5);
});
