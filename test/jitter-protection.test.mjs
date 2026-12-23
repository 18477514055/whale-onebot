import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registerHooks} from 'node:module';
import {setImmediate as turn} from 'node:timers/promises';
import {EventEmitter} from 'node:events';

const dir=mkdtempSync(join(tmpdir(),'whale-jitter-'));
process.env.QQ_AGENT_DATA_DIR=dir;
process.env.WHALE_STATE_DIR=dir;
delete process.env.QQ_AGENT_BINDING_ID;
delete process.env.WHALE_HEALTH_DIR;
process.env.WHALE_STANDALONE_SELF_ID='100001';
writeFileSync(join(dir,'config.json'),JSON.stringify({onebot:{enabled:false},allow:{groups:['10002']},runtime:{mode:'active',paused:false},
  timeControl:{enabled:false},humanize:{enabled:false},asr:{provider:'openai'},send:{typingIndicator:false}}));
const hooks=registerHooks({resolve(s,c,next){
  try{return next(s,c);}catch(e){
    if(e.code!=='ERR_MODULE_NOT_FOUND'||s.startsWith('.'))throw e;
    return next(s,{...c,parentURL:new URL('../.tools/agent-app-prod-modules/bootstrap.js',import.meta.url).href});
  }
}});
after(()=>{hooks.deregister();rmSync(dir,{recursive:true,force:true});});
const {SendQueue,classifyTransportFailure}=await import('../input/agent-app/src/onebot/sender.js');
const {OneBotClient}=await import('../input/agent-app/src/onebot/onebot.js');
const {ChatStore}=await import('../input/agent-app/src/core/store.js');
const {getConfig,updateConfig}=await import('../input/agent-app/src/core/config.js');
const {readForwardMessages,readForwardNodesById}=await import('../input/agent-app/src/onebot/forward-reader.js');
const {IdentityPilotManager}=await import('../input/agent-app/src/identity/identity-pilot-core.js');
const chat='group:10002';
function fixture(t,onebot){
  const store=new ChatStore(0,{dataDir:mkdtempSync(join(dir,'store-'))});
  t.after(()=>store.close());
  const q=new SendQueue({onebot,store,onIncident:()=>true});
  return {q,state:()=>store.outboxStats().byState};
}
function client(t){
  const c=new OneBotClient({onEvent:()=>{}});
  c.socket=Object.assign(new EventEmitter(),{readyState:1,terminate(){}});c.connected=true;
  t.after(()=>c.close());return c;
}
const ok={status:'ok',retcode:0,data:{user_id:'100001'}};

test('群文本 1500：拦截同一轮同一内容再提交，其他文本和新轮正常',async t=>{
  let calls=0;
  const {q,state}=fixture(t,{async sendText(){
    if(++calls===1)throw Object.assign(Error('rejected'),{retcode:1500,outcome:'failed'});
    return {message_id:calls};
  }});
  await assert.rejects(q.sendTextBatch(chat,['one'],{runId:'r1'}),/rejected/);
  await assert.rejects(q.sendTextBatch(chat,['one'],{runId:'r1'}),{code:'REPEAT_REJECTED_TEXT'});
  assert.equal(calls,1);assert.deepEqual(state(),{failed:1});
  await q.sendTextBatch(chat,['two'],{runId:'r1'});
  await q.sendTextBatch(chat,['one'],{runId:'r2'});
  assert.equal(calls,3);assert.deepEqual(state(),{failed:1,sent:2});
});

test('真实 HTTP 客户端：写入后上游 502 文本包含 ECONNREFUSED 仍只提交一次',async t=>{
  let writes=0;
  t.mock.method(globalThis,'fetch',async url=>{
    if(String(url).endsWith('/get_login_info'))return Response.json(ok);
    writes++;return Response.json({status:'failed',wording:'downstream ECONNREFUSED'},{status:502});
  });
  const {q,state}=fixture(t,client(t));
  await assert.rejects(q.sendTextBatch(chat,['sample']));
  assert.equal(writes,1);assert.deepEqual(state(),{unknown:1});
});

test('真实 WS 客户端：发送回调 EPIPE 不证明帧未交付，清理回调且不重投',async t=>{
  const c=client(t);let writes=0;
  c.socket.send=(data,done)=>{
    const f=JSON.parse(data);
    if(f.action==='get_login_info'){
      const p=c.wsPending.get(f.echo);clearTimeout(p.timer);p.cleanupAbort?.();c.wsPending.delete(f.echo);p.resolve(ok);done();return;
    }
    writes++;done(Object.assign(Error('write EPIPE'),{code:'EPIPE'}));
  };
  c.sendText=()=>c.callViaWs('send_group_msg',{},500);
  const {q,state}=fixture(t,c);
  await assert.rejects(q.sendTextBatch(chat,['sample']));
  assert.equal(writes,1);assert.deepEqual(state(),{unknown:1});assert.equal(c.wsPending.size,0);
});

test('返回 1504 的错误帧即使文字像连接拒绝，也不可按普通失败重新提交',async t=>{
  let writes=0;
  t.mock.method(globalThis,'fetch',async url=>{
    if(String(url).endsWith('/get_login_info'))return Response.json(ok);
    writes++;return Response.json({status:'failed',retcode:1504,wording:'ECONNREFUSED'});
  });
  const {q,state}=fixture(t,client(t));
  await assert.rejects(q.sendTextBatch(chat,['sample']));
  assert.equal(writes,1);assert.deepEqual(state(),{unknown:1});
});

test('明确未建连允许一次重试，重试期间禁言生效则不再提交',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const mute of [true,false]){
    let writes=0;
    const {q,state}=fixture(t,{async sendText(){
      if(++writes===1)throw new TypeError('fetch failed',{cause:Object.assign(Error('connect'),{code:'ECONNREFUSED'})});
      return {message_id:7};
    }});
    const result=q.sendTextBatch(chat,['test']);
    const done=mute?assert.rejects(result):result;
    await turn();assert.equal(writes,1);
    if(mute)q.noteGroupBan('10002',30);
    t.mock.timers.tick(1501);await done;
    assert.equal(writes,mute?1:2);assert.deepEqual(state(),mute?{failed:1}:{sent:1});
  }
});

test('没有 runId 的同批分段文本，第一段结果未知则不再追加第二段',async t=>{
  let writes=0;
  const {q,state}=fixture(t,{async sendText(){writes++;throw Object.assign(Error('read ECONNRESET'),{outcome:'unknown'});}});
  await assert.rejects(q.sendTextBatch(chat,['part one','part two']));
  assert.equal(writes,1);assert.deepEqual(state(),{unknown:1});
});

test('结构化未知、5xx、业务错误或纯文字，不构成可重试的未建连证据',()=>{
  for(const e of [{outcome:'unknown',cause:{code:'ECONNREFUSED'}},{httpStatus:503,code:'EAI_AGAIN'},
    {message:'WS 发送失败: socket hang up'},{message:'用户消息 ECONNREFUSED'},
    {message:'connect ECONNREFUSED',retcode:1500},{code:'LOCAL_ACCOUNT_GUARD',message:'ECONNREFUSED'}]){
    assert.equal(classifyTransportFailure(e).definite,false);
  }
});

test('转发卡片同资源多入口并发超时：只发一次，不回落到另一个参数再试',async()=>{
  let calls=0;const c={async call(){calls++;await turn();throw Object.assign(Error('read timeout'),{name:'TimeoutError'});}};
  const seg=[{type:'forward',data:{id:'234123'}}];
  await Promise.allSettled([readForwardMessages(c,71,seg),readForwardMessages(c,71,seg),readForwardNodesById(c,'234123')]);
  assert.equal(calls,1);
  await Promise.allSettled([readForwardMessages(c,71,seg),readForwardNodesById(c,'234123')]);
  assert.equal(calls,1);
});

test('同一客户端切换连接后旧失败缓存不能污染新连接；不同客户端隔离',async()=>{
  const seg=[{type:'forward',data:{id:'fwd_123abc'}}];
  const c={socket:{},async call(){throw Error('retcode=1500');}};
  await assert.rejects(readForwardMessages(c,81,seg));
  const success=async()=>({messages:[{type:'node'}]});
  assert.equal((await readForwardMessages({call:success},81,seg)).length,1);
  c.socket={};c.call=success;assert.equal((await readForwardMessages(c,81,seg)).length,1);
});

test('好友列表自动同步连续失败：同一冷却内不重复请求，过期可恢复',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1_800_000_000_000});
  let calls=0,saved=0;
  const pilot=new IdentityPilotManager({store:{},config:()=>({identityPilot:{enabled:true}}),onebot:{connected:true,dualVerified:true,async call(){
    if(++calls<2)throw Object.assign(Error('read failed'),{retcode:1502});return [{user_id:123}];
  }}});
  pilot.identityStore={replaceKnownFriends(){saved++;}};
  assert.equal(await pilot.syncFriendsWhenReady(),false);
  await pilot.syncFriendsWhenReady();assert.equal(calls,1);assert.equal(saved,0);
  t.mock.timers.tick(30*60*1000+1);assert.equal(await pilot.syncFriendsWhenReady(),true);
  assert.equal(calls,2);assert.equal(saved,1);
});

test('同批未知结果传回调用方，另一批正常成功不被永久锁死',async t=>{
  let attempts=0;
  const {q,state}=fixture(t,{async sendText(){if(!attempts++)throw Error('');return {message_id:8};}});
  await assert.rejects(q.sendTextBatch(chat,['first']),{outcome:'unknown'});
  assert.deepEqual(state(),{unknown:1});
  const result=await q.sendTextBatch(chat,['separate request']);
  assert.equal(result.sent[0].messageId,8);assert.deepEqual(state(),{unknown:1,sent:1});
});

test('切换 socket、账号或中止均不会把旧请求带到新连接，持续未建连最多两次',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const mode of ['socket','account','abort','none']){
    let calls=0;
    const c={socket:{},selfId:'12',async sendText(){calls++;throw Object.assign(Error('connect'),{code:'ENOTFOUND'});}};
    const {q,state}=fixture(t,c),controller=new AbortController();
    const done=assert.rejects(q.sendTextBatch(chat,['one'],{signal:controller.signal}));
    await turn();assert.equal(calls,1);
    if(mode==='socket')c.socket={};
    if(mode==='account')c.selfId='13';
    if(mode==='abort')controller.abort();
    t.mock.timers.tick(1501);await done;
    assert.equal(calls,mode==='none'?2:1);assert.deepEqual(state(),{failed:1});
  }
});

test('转发：明确参数错误仍可兼容旧实现，超时不走兼容分支，负缓存到期恢复',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1_800_000_000_000});
  const calls=[];
  const c={async call(action,params){calls.push([action,params]);
    if(action==='get_msg')throw Object.assign(Error('timeout'),{name:'TimeoutError'});
    if(params.id)throw Object.assign(Error('invalid'),{retcode:1400});
    return {messages:[{type:'node'}]};
  }};
  await assert.rejects(readForwardMessages(c,91),/timeout/);
  await readForwardMessages(c,91);assert.equal(calls.length,1);
  t.mock.timers.tick(600001);
  const seg=[{type:'forward',data:{id:'legacy'}}];
  assert.equal((await readForwardMessages(c,91,seg)).length,1);
  assert.deepEqual(calls,[['get_msg',{message_id:91}],['get_forward_msg',{id:'legacy'}],['get_forward_msg',{message_id:91}]]);
});

test('好友读取：同时申请只打一次，旧连接的迟到响应不能交给新连接',async()=>{
  const hold=Promise.withResolvers();let calls=0;
  const c={socket:{},connected:true,dualVerified:true,async call(){calls++;return hold.promise;}};
  const p=new IdentityPilotManager({store:{},onebot:c,config:()=>({identityPilot:{enabled:true}})});
  const reads=Promise.allSettled([p.readFriends(),p.readFriends()]);await turn();assert.equal(calls,1);
  c.socket={};const late=assert.rejects(p.readFriends());hold.resolve([{user_id:'12'}]);await late;
  assert.deepEqual((await reads).map(r=>r.status),['rejected','rejected']);
  c.call=async()=>[{user_id:'13'}];assert.deepEqual(await p.readFriends(),[{user_id:'13'}]);
});

test('延迟已读：换连接后丢弃旧提示，同一新连接仍正常合并',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  t.mock.method(Math,'random',()=>0);
  const marked=[];
  const c={socket:{},selfId:'100001',connected:true,dualVerified:true,async markMessageRead(mid){marked.push(mid);}};
  const {q}=fixture(t,c);
  assert.ok(q.scheduleAutoReadReceipt(chat,1));
  c.socket={};
  t.mock.timers.tick(30000);await turn();
  assert.deepEqual(marked,[]);
  assert.ok(q.scheduleAutoReadReceipt(chat,2));assert.ok(q.scheduleAutoReadReceipt(chat,3));
  t.mock.timers.tick(30000);await turn();
  assert.deepEqual(marked,[3]);
});

test('延迟已读：旧计时器不提前消费新连接的同群消息，也不拖延新队列',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  t.mock.method(Math,'random',()=>0);
  const marked=[];
  const c={socket:{},connected:true,dualVerified:true,async markMessageRead(mid){marked.push(mid);}};
  const {q}=fixture(t,c);
  q.scheduleAutoReadReceipt(chat,1);
  q.scheduleAutoReadReceipt('group:10003',2);
  c.socket={};
  q.scheduleAutoReadReceipt(chat,3);
  t.mock.timers.tick(30000);await turn();assert.deepEqual(marked,[]);
  t.mock.timers.tick(30000);await turn();assert.deepEqual(marked,[3]);
});

test('延迟已读：断线、撤销验身、身份或代次变化、关闭功能都取消旧动作',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  t.mock.method(Math,'random',()=>0);
  const original=getConfig().antiRisk.autoReadReceipt.enabled;
  t.after(()=>updateConfig({antiRisk:{autoReadReceipt:{enabled:original}}}));
  for(const change of [{connected:false},{dualVerified:false},{selfId:'100002'},{connectionEpoch:2},null]){
    const marked=[];
    const c={socket:{},selfId:'100001',connected:true,dualVerified:true,connectionEpoch:1,async markMessageRead(mid){marked.push(mid);}};
    const {q}=fixture(t,c);
    assert.ok(q.scheduleAutoReadReceipt(chat,1));
    assert.ok(q.scheduleAutoReadReceipt('group:10003',2));
    if(change)Object.assign(c,change);
    else updateConfig({antiRisk:{autoReadReceipt:{enabled:false}}});
    t.mock.timers.tick(30000);await turn();
    assert.deepEqual(marked,[]);assert.equal(q._readQueue.size,0);assert.equal(q._readQueueRunning,false);
  }
});

test('延迟追补：原信号取消、换连接时不再提交，同连接保留正常追补',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const mode of ['abort','socket','none']){
    const sent=[],ctrl=new AbortController();
    const c={socket:{},connected:true,dualVerified:true,async sendText(k,id,text){sent.push(text);return {message_id:sent.length};}};
    const {q}=fixture(t,c);
    await q.sendTextBatch(chat,['first'],{persona:true,isDirect:true,afterthought:'extra',signal:ctrl.signal});
    if(mode==='abort')ctrl.abort();
    if(mode==='socket')c.socket={};
    t.mock.timers.tick(30000);await turn();
    assert.deepEqual(sent,mode==='none'?['first','extra']:['first']);
  }
});

test('分段消息在段间切换连接：保留成功记录，剩余段不跨连接提交',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let writes=0;
  const c={socket:{},connected:true,dualVerified:true,async sendText(){return {message_id:++writes};}};
  const {q,state}=fixture(t,c);
  const job=q.sendTextBatch(chat,['first','second']);
  await turn();assert.equal(writes,1);c.socket={};
  t.mock.timers.tick(30000);const result=await job;
  assert.equal(writes,1);assert.equal(result.failed.length,1);assert.deepEqual(state(),{sent:1});
});

test('HTTP 已提交后取消：不把调用方取消原因记作明确失败',async t=>{
  const ctrl=new AbortController();let writes=0;
  t.mock.method(globalThis,'fetch',async (url,{signal})=>{
    if(String(url).endsWith('/get_login_info'))return Response.json(ok);
    writes++;
    ctrl.abort(Object.assign(Error('cancel'),{code:'ECONNREFUSED',outcome:'failed'}));
    signal.throwIfAborted();
  });
  const {q,state}=fixture(t,client(t));
  await assert.rejects(q.sendTextBatch(chat,['sample'],{signal:ctrl.signal}),{outcome:'unknown'});
  assert.equal(writes,1);assert.deepEqual(state(),{unknown:1});
});

test('同一 socket 撤销再验身：旧的转发和好友读取结果都失效',async()=>{
  const pending=Promise.withResolvers();let calls=0;
  const c={socket:{},selfId:'100001',connected:true,dualVerified:true,connectionEpoch:1,
    async call(action){calls++;await pending.promise;return action==='get_friend_list'?[{user_id:1}]:{messages:[{type:'node'}]};}};
  const pilot=new IdentityPilotManager({store:{},onebot:c});
  const operations=Promise.allSettled([pilot.readFriends(),readForwardNodesById(c,'abc')]);
  await turn();assert.equal(calls,2);c.connectionEpoch++;pending.resolve();
  assert.deepEqual((await operations).map(r=>r.status),['rejected','rejected']);
});

test('突发已读：10 个群各更新 100 次，只提交各群最新 ID，始终单路在途',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  t.mock.method(Math,'random',()=>0);
  const marked=[];
  let active=0,peak=0;
  const {q}=fixture(t,{socket:{},connected:true,dualVerified:true,async markMessageRead(mid){
    peak=Math.max(peak,++active);
    marked.push(mid);
    await Promise.resolve();
    active--;
    if(marked.length===1)throw Error('lost receipt');
  }});
  for(let i=0;i<1000;i++)assert.ok(q.scheduleAutoReadReceipt(`group:${10002+i%10}`,i+1));
  for(let i=0;i<11;i++){t.mock.timers.tick(30000);await turn();}
  assert.deepEqual(marked,Array.from({length:10},(_,i)=>991+i));
  assert.equal(peak,1);assert.equal(q._readQueueRunning,false);
});

test('突发转发读取：10 张卡片和嵌套入口共 1000 次请求，超时只读一次、冷却后可恢复',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1_800_000_000_000});
  const seg=[{type:'forward',data:{id:'resource_1'}}];
  let calls=0;
  const c={async call(){
    if(++calls===1)throw Object.assign(Error('timeout'),{name:'TimeoutError'});
    return {messages:[{type:'node'}]};
  }};
  const results=await Promise.allSettled(Array.from({length:1000},(_,i)=>i%11===10
    ?readForwardNodesById(c,'resource_1'):readForwardMessages(c,100+i%11,seg)));
  assert.equal(calls,1);
  assert.ok(results.every(r=>r.status==='rejected'&&r.reason.name==='TimeoutError'));
  assert.deepEqual(await readForwardMessages(c,111,seg),[]);assert.equal(calls,1);
  t.mock.timers.tick(600001);
  assert.deepEqual(await readForwardMessages(c,111,seg),[{type:'node'}]);assert.equal(calls,2);
});
