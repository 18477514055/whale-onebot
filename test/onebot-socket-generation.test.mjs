import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { setImmediate as flush } from 'node:timers/promises';

// Only replace the wire; keep the real client, account guard and RPC queue.
const transport = `import { EventEmitter } from 'node:events';
export default class Socket extends EventEmitter {
  static OPEN = 1;
  readyState = 0;
  sent = [];
  open() { this.readyState = 1; this.emit('open'); }
  send(data, cb) { this.sent.push(JSON.parse(data)); cb?.(); }
  terminate() { this.readyState = 3; this.emit('close', 1006); }
  receive(frame) { this.emit('message', JSON.stringify(frame)); }
}`;
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'ws' && context.parentURL?.endsWith('/onebot/onebot.js')) {
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(transport) };
  }
  return next(specifier, context);
} });
const { OneBotClient } = await import('../input/agent-app/src/onebot/onebot.js');
hooks.deregister();
const { EXPECTED_ACCOUNT_ID: id } = await import('../input/agent-app/src/onebot/local-account-guard.js');
const ok = { status: 'ok', retcode: 0, data: { user_id: id } };
async function setup(t) {
  t.mock.method(globalThis, 'fetch', async () => Response.json(ok));
  const events = [];
  const client = new OneBotClient({ onEvent: e => events.push(e.message_id) });
  client.skipQqCatalog = true;
  t.after(() => client.close());
  await client.connect();
  const old = client.socket;
  old.open();
  await flush();
  assert.equal(old.sent[0].action, 'get_login_info');
  return { client, old, events };
}

test('connect twice settles old RPC immediately; only verified new socket delivers messages', async t => {
  const { client, old, events } = await setup(t);
  assert.equal(client.wsPending.size, 1);
  await client.connect();
  assert.equal(client.connected, false);
  assert.equal(client.wsPending.size, 0);
  const next = client.socket;
  next.open();
  await flush();
  assert.equal(client.lastConnectError, '');
  assert.equal(next.sent[0].action, 'get_login_info');
  old.receive({ ...ok, echo: next.sent[0].echo });
  assert.equal(client.selfId, '');
  next.receive({ ...ok, echo: next.sent[0].echo });
  await flush();
  assert.equal(client.dualVerified, true);
  old.emit('pong');
  assert.equal(client.pongsSeen, 0);
  old.receive({ self_id: id, message_id: 1 });
  next.receive({ self_id: id, message_id: 2 });
  next.receive({ self_id: id === '99999999' ? '88888888' : '99999999', message_id: 3 });
  assert.deepEqual(events, [2]);
  assert.equal(client.dualVerified, false);
});

test('remote close invalidates socket during backoff and fences late errors and login failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, old } = await setup(t);
  old.terminate();
  old.emit('error', Error('stale'));
  old.emit('pong');
  await flush();
  assert.equal(client.lastConnectError, '');
  assert.equal(client.socket, null);
  assert.equal(client.pongsSeen, 0);
  assert.equal(client.connected, false);
  assert.ok(client.reconnectTimer);
  t.mock.timers.tick(3000);
  const next = client.socket;
  assert.ok(next && next !== old);
  next.open();
  await flush();
  next.receive({ ...ok, echo: next.sent[0].echo });
  await flush();
  assert.equal(client.dualVerified, true);
});

test('late login success cannot mark replacement handshake connected', async t => {
  const { client, old } = await setup(t);
  const login = Promise.withResolvers();
  t.mock.method(client, 'call', () => login.promise);
  await client.reconnect();
  const second = client.socket;
  second.open();
  await client.reconnect();
  login.resolve(ok.data);
  await flush();
  assert.notEqual(old, second);
  assert.equal(client.connected, false);
  assert.equal(client.selfId, '');
  assert.equal(client.lastConnectError, '');
});

test('WS 写失败、同步异常和冲突状态帧都不能被当成可重发，迟到帧不能复活请求',async t=>{
  const {client,old}=await setup(t);
  old.receive({...ok,echo:old.sent[0].echo});await flush();
  for(const mode of ['callback','throw','frame']){
    let writes=0;
    old.send=(data,cb)=>{
      const frame=JSON.parse(data);
      if(frame.action==='get_login_info'){cb();old.receive({...ok,echo:frame.echo});return;}
      writes++;
      if(mode==='throw')throw Error('write failed');
      if(mode==='callback')cb(Object.assign(Error('pipe'),{code:'EPIPE'}));
      else old.receive({echo:frame.echo,status:'ok',retcode:1504});
      old.receive({echo:frame.echo,status:'ok',retcode:0,data:{message_id:10}});
    };
    await assert.rejects(client.callViaWs('send_group_msg',{},1000),{outcome:'unknown'});
    assert.equal(writes,1);assert.equal(client.wsPending.size,0);
    assert.equal(client.dualVerified,true,'迟到 RPC 回执不能被当作缺身份的入站事件');
  }
});

test('WS 请求超时后迟到的回执不破坏原验身，带身份的错误事件仍然撤销',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {client,old,events}=await setup(t);
  old.receive({...ok,echo:old.sent[0].echo});await flush();
  const result=assert.rejects(client.callViaWs('send_group_msg',{},1000),{outcome:'unknown'});
  await flush();old.receive({...ok,echo:old.sent.at(-1).echo});await flush();
  assert.equal(old.sent.at(-1).action,'send_group_msg');const echo=old.sent.at(-1).echo;
  t.mock.timers.tick(1001);await result;
  old.receive({status:'ok',retcode:0,data:{message_id:17},echo});
  assert.equal(client.dualVerified,true);old.receive({self_id:id,message_id:42});
  assert.deepEqual(events,[42]);assert.equal(old.sent.length,3);
  old.receive({self_id:'invalid',post_type:'message',echo});assert.equal(client.dualVerified,false);
});

test('WS 已写帧后取消：自定义取消原因不构成未发送的证据，迟到结果不重复结算',async t=>{
  const {client,old}=await setup(t);
  old.receive({...ok,echo:old.sent[0].echo});await flush();
  const ctrl=new AbortController();
  const result=assert.rejects(client.callViaWs('send_group_msg',{},1000,ctrl.signal),{outcome:'unknown'});
  await flush();old.receive({...ok,echo:old.sent.at(-1).echo});await flush();
  assert.equal(old.sent.at(-1).action,'send_group_msg');
  ctrl.abort(Object.assign(Error('cancel'),{code:'ECONNREFUSED',outcome:'failed'}));
  await result;assert.equal(client.wsPending.size,0);
  old.receive({...ok,echo:old.sent.at(-1).echo});assert.equal(client.dualVerified,true);
});
