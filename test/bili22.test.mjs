import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {acquireInstanceLock} from '../input/agent-app/src/core/instance-lock.js';
import {startOwnedProtocol, startSessionTimer} from '../android/bili-protocol-host.mjs';
import {startBiliService} from '../src/platforms/bilibili/service.mjs';
import {createBehavior,createLibrary} from '../input/agent-app/src/features/bili-behavior/index.mjs';
import {createKnowledgeHub} from '../input/agent-app/src/features/bili-behavior/knowledge-hub.mjs';
import {startBiliBehavior, createFetchCaller, BEHAVIOR_FILE, ACTIONS_FILE, PENDING_COMMAND_FILE} from '../input/agent-app/src/features/bili-behavior/scheduler.mjs';

const selfId = '611101', peerId = '622202', other = '633303';
const quiet = {log(){},warn(){}};
const base = {enabled:true, 'browse.enabled':false, 'dm.enabled':true, 'dm.pollSeconds':15, 'browse.windows':[], 'browse.jitterPercent':0};
function dirFor(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'bili22-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function clockAt(ms = Date.UTC(2026,11,20,11)) {
  return {now:()=>ms, advance:delta=>{ms+=delta;}};
}
function setEnv(t, vars) {
  for (const [key,value] of Object.entries(vars)) {
    const prev = process.env[key];
    if (value == null) delete process.env[key]; else process.env[key] = value;
    t.after(()=>{ if (prev == null) delete process.env[key]; else process.env[key]=prev; });
  }
}
const configure = (dir, cfg) => fs.writeFileSync(path.join(dir, BEHAVIOR_FILE), JSON.stringify(cfg));
const records = dir => fs.readFileSync(path.join(dir,ACTIONS_FILE),'utf8').trim().split('\n').map(line=>JSON.parse(line));

test('owned timer keeps one 12-beat counter and stops reporting after identity mismatch',async()=>{
  let beat, checks=0, reports=0;
  const end = [], ac = new AbortController();
  startSessionTimer({current:{checkSession:async()=>++checks===2?'reauth_required':'verified'},
    interval:(cb,ms)=>{assert.equal(ms,5000);beat=cb;},report:()=>reports++,signal:ac.signal,yieldSession:s=>end.push(s)});
  for(let i=0;i<30;i++) await beat();
  assert.deepEqual([checks,reports,...end],[2,23,'reauth_required']);
});

test('guarded HTTP + WS → owned service → managed late config → generator → one inbox reply, no peer echo or public grant',{timeout:12000},async t=>{
  const dir=dirFor(t), token=randomUUID()+randomUUID(), requests=[];
  const original=globalThis.fetch;
  globalThis.fetch=(url,...args)=>{assert.equal(new URL(url).hostname,'127.0.0.1');return original(url,...args);};
  t.after(()=>{globalThis.fetch=original;});
  let stamp = Math.floor(Date.now()/1000)-600;
  const client={identity:async()=>({user_id:selfId}),sendText:assert.fail,messages:assert.fail,
    request:async req=>{
      requests.push(req);
      if (req.url.endsWith('/get_sessions')) return {has_more:0,session_list:[peerId,other].map(talker_id=>({talker_id,session_ts:stamp*1e6,unread_count:1}))};
      if (req.url.endsWith('/fetch_session_msgs')) return {has_more:0,messages:[{sender_uid:peerId,receiver_id:selfId,receiver_type:1,msg_status:0,msg_type:1,msg_seqno:'123',msg_key:'456',timestamp:stamp,content:JSON.stringify({content:'hello'})}]};
      if (req.url.endsWith('/send_msg')) return {msg_key:'888'};
      throw Error('unexpected upstream action');
    }};
  const owned=await startOwnedProtocol({selfId,peerId,token,savedCookie:'offline',allowDmReply:true,dmAllowUids:[peerId,other],dmDenyUids:[other]},
    {openClient:async()=>client,startService:startBiliService,deviceId:randomUUID()});
  const {service}=owned;
  const route={WHALE_ONEBOT_HTTP_URL:`http://127.0.0.1:${service.address.port}`,WHALE_ONEBOT_WS_URL:`ws://127.0.0.1:${service.wsAddress.port}/`,WHALE_ONEBOT_TOKEN:token};
  setEnv(t,{...route,QQ_AGENT_DATA_DIR:dir,QQ_AGENT_SKIP_NETWORK_PROBES:'1',QQ_AGENT_SKIP_INDEX_WARM:'1',QQ_AGENT_LEGACY_COMPANION:null});
  const {createAgentOneBotClient}=await import('../input/agent-app/src/onebot/onebot.js');
  const {biliRuntimeToolDefs}=await import('../input/agent-app/src/platform-bridges/bilibili/tool-defs.js');
  const agent=createAgentOneBotClient({selfId:Number(selfId)},{heartbeat:'off'});
  let host;
  try {
    const connected=new Promise(resolve=>agent.onStatus(s=>{if(s.connected)resolve();}));
    await agent.connect(); await connected;
    const names=await agent.call('get_supported_actions');
    assert.equal(names.length,new Set(names).size);
    assert.ok(names.includes('bili_dm_send_text')); assert.ok(!names.includes('bili_send_comment'));
    const tools=await biliRuntimeToolDefs(agent,{kind:'private',proactive:false},{WHALE_AGENT_PLATFORM:'bilibili',WHALE_BILI_AGENT_TOOLS:'{"bili_dm_inbox":{}}'});
    assert.ok(tools.some(x=>x.name==='bili_dm_inbox'));
    const calls=[];
    host=startBiliBehavior({managed:true,dataDir:dir,platform:'bilibili',selfUid:selfId,app:{onebot:agent},log:quiet,initialDelayMs:60000,
      chat:async args=>{calls.push(args);return {message:{content:'hello back'}};}});
    assert.equal(host.behavior,null);
    configure(dir,{...base,selfId:other,behaviorOwner:'managed'}); host.refresh(); assert.equal(host.behavior,null);
    configure(dir,{...base,selfId,behaviorOwner:'worker'}); host.refresh(); assert.equal(host.behavior,null);
    configure(dir,{...base,selfId,behaviorOwner:'managed'}); host.refresh(); assert.ok(host.behavior);
    await host.behavior.tick(); assert.equal(requests.length,1,'old unread must not trigger history or a reply');
    stamp=Math.floor(Date.now()/1000)+2;
    configure(dir,{...base,selfId,'dm.maxPerDay':3,behaviorOwner:'managed'}); host.refresh();
    const result=await host.behavior.tick();
    assert.equal(result.dmReplies,1,JSON.stringify(result)); assert.equal(calls.length,1);
    assert.equal(requests.at(-1).form['msg[receiver_id]'],peerId);
    assert.equal(JSON.parse(requests.at(-1).form['msg[content]']).content,'hello back');
    assert.equal(await host.behavior.quota.getHourlyCount(),4);
    assert.equal((await host.behavior.quota.getDailyUsage()).dm,1);
    await service.bridge.pollOnce();
    configure(dir,{...base,enabled:false}); host.refresh(); assert.equal(host.behavior,null);
    const rejected=await service.bridge.dispatch({action:'bili_send_comment',params:{oid:'123',message:'offline'}});
    assert.equal(rejected.retcode,1403);
  } finally {host?.stop();agent.close();await owned.close();}
});

test('no peer discovery, blacklist on fixed bridge, explicit DM false overrides legacy account grant',async t=>{
  for (const peer of [undefined,peerId]) {
    const service=await startBiliService({selfId,peerId:peer,port:0,token:randomUUID(),allowSend:!!peer,accountActions:true,
      allowAccountWrites:true,allowDmReply:false,dmDenyUids:[peerId],client:{identity:async()=>({user_id:selfId}),request:assert.fail,messages:assert.fail,sendText:assert.fail}});
    try {
      const names=(await service.bridge.dispatch({action:'get_supported_actions'})).data;
      for (const k of ['send_private_msg','bili_dm_sessions','bili_dm_history','bili_dm_send_text']) assert.ok(!names.includes(k));
      assert.ok(names.includes('bili_send_comment'));
      assert.equal((await service.bridge.dispatch({action:'bili_dm_send_text',params:{talker_id:peerId,content:'test'}})).retcode,1403);
    } finally {await service.close();}
  }
  setEnv(t,{QQ_AGENT_LEGACY_COMPANION:'1'});
  assert.equal(startBiliBehavior({managed:true,platform:'bilibili',dataDir:dirFor(t),app:{onebot:{call:assert.fail}}}),null);
});

test('read history, daily zero, deny-first, nontext and self never generate or send',async t=>{
  for (const config of [{},{'dm.maxPerDay':0},{'dm.denyUids':[peerId],'dm.allowUids':[peerId]},{'dm.allowUids':[other]},{type:2},{self:true}]) {
    const calls=[];
    const b=createBehavior({paths:dirFor(t),accountId:selfId,config:{...base,...config},generateDmReply:()=>{calls.push('model');return 'X';},
      call:async action=>{
        calls.push(action);
        if(action==='bili_dm_inbox')return {session_list:[{talker_id:peerId,unread_count:Object.keys(config).length?1:0,session_ts:100}]};
        return {messages:[{sender_uid:config.self?selfId:peerId,msg_key:'1',timestamp:100,msg_type:config.type??1,content:'text'}]};
      }});
    await b.tick(); assert.ok(!calls.includes('model'));assert.ok(!calls.includes('bili_dm_send_text'));
    if (!Object.keys(config).length || config['dm.allowUids']) assert.deepEqual(calls,['bili_dm_inbox']);
  }
});

test('1504 is unknown over HTTP; no replay after clock advance, additional records or full restart',async t=>{
  const dir=dirFor(t), clock=clockAt(); let sends=0;
  const unknown=createFetchCaller({httpUrl:'http://127.0.0.1:1234',token:'offline',fetchImpl:async()=>new Response(JSON.stringify({status:'failed',retcode:1504}))});
  await assert.rejects(unknown('test'),e=>e.outcome==='unknown');
  const make=()=>createBehavior({paths:dir,clock,accountId:selfId,config:base,generateDmReply:async()=>({text:'ok'}),call:async action=>{
    if(action==='bili_dm_inbox')return {session_list:[{talker_id:peerId,unread_count:1,session_ts:100}]};
    if(action==='bili_dm_peer_history')return {messages:[{sender_uid:peerId,timestamp:100,msg_key:'1',content:'text'}]};
    sends++;return unknown(action);
  }});
  const first=make();await Promise.all([first.tick(),first.tick()]);clock.advance(2700000);await first.tick();first.stop();
  assert.deepEqual((await first.library.readDm()).map(x=>x.kind),['in','unknown']);
  fs.appendFileSync(path.join(dir,'dm.jsonl'),'{"talker":"99","kind":"in","msgKey":"other"}\n'.repeat(405));
  await make().tick();assert.equal(sends,1);
});

test('independent clocks, no alternate requests after outage or quota, exact sliding release',async t=>{
  for(const mode of ['off','outside','active','disconnect','empty','full']) {
    const clock=clockAt(), calls=[];let job,delay;
    const b=createBehavior({clock,paths:dirFor(t),config:{...base,'browse.enabled':['outside','active','disconnect'].includes(mode),
      'browse.sources':['recommend'],'browse.windows':mode==='outside'?['01:00-02:00']:[],'browse.tzOffsetMinutes':0,
      'risk.maxPerHour':mode==='empty'?0:mode==='full'?1:30},
      timer:{setTimeout(fn,ms){job=fn;delay=ms;return 1;},clearTimeout(){}},call:async action=>{
        calls.push(action);if(mode==='disconnect')throw Object.assign(Error('offline'),{retcode:1503});return {session_list:[],videos:[]};
      }});
    b.start();await job();
    if(mode==='empty'){ assert.deepEqual(calls,[]);assert.equal((await b.quota.getBlockedLog()).length,1); }
    else if(mode==='full'){
      assert.equal(delay,3600000);clock.advance(delay);await job();assert.deepEqual(calls,['bili_dm_inbox','bili_dm_inbox']);
    } else if(mode==='disconnect'){assert.deepEqual(calls,['bili_dm_inbox']);}
    else {assert.equal(delay,15000);clock.advance(delay);await job();assert.equal(calls.filter(x=>x==='bili_dm_inbox').length,2);assert.equal(calls.filter(x=>x==='bili_recommend').length,mode==='active'?1:0);}
    b.stop();
  }
});

test('real adapter → root 111 / child 222 → command queue; only confirmed sends count, every nested read metered',async t=>{
  for (const mode of ['accepted','blocked','unknown','rejected','no-receipt']) {
    const dir=dirFor(t), calls=[];
    configure(dir,{enabled:true,'browse.enabled':true,'browse.sources':['recommend'],'browse.windows':[],'browse.skipPercent':0,
      'write.enabled':true,'write.minChars':1,'write.reviewBeforeSend':true,'risk.maxPerHour':mode==='blocked'?5:30});
    const host=startBiliBehavior({managed:true,platform:'bilibili',selfUid:selfId,dataDir:dir,initialDelayMs:60000,log:quiet,
      chat:async args=>{assert.match(args.messages[1].content,/child/);return {message:{content:'reply'}};},
      call:async(action,params)=>{
        calls.push({action,params});
        if(action==='bili_recommend')return {videos:[{bvid:'BV1xx411c7mD',title:'sample'}]};
        if(action==='bili_video_info')return {aid:'123'};
        if(action==='bili_comments')return {replies:[{rpid:'111',text:'root'}]};
        if(action==='bili_comment_replies')return {replies:[{rpid:'222',text:'child'}]};
        if(mode==='unknown')throw Object.assign(Error('unknown'),{retcode:1504});
        return mode==='no-receipt'?{}:{rpid:'777'};
      }});
    try {
      const result=await host.behavior.tick(); const item=result.queuedComments[0];
      assert.equal(item.rootRpid,'111');assert.equal(item.parentRpid,'222');assert.equal(await host.behavior.quota.getHourlyCount(),4);
      if (mode==='blocked') await host.behavior.quota.recordAction({action:'other'});
      fs.writeFileSync(path.join(dir,PENDING_COMMAND_FILE),JSON.stringify({id:item.id,action:mode==='rejected'?'reject':'approve'})+'\n');
      await Promise.all([host.processCommands(),host.processCommands()]);
      const sent=calls.filter(x=>x.action==='bili_send_comment'); assert.equal(sent.length,['blocked','rejected'].includes(mode)?0:1);
      if(sent.length)assert.deepEqual(sent[0].params,{oid:'123',message:'reply',root:'111',parent:'222'});
      const rows=records(dir);assert.equal(rows.filter(r=>r.kind==='comment').length,mode==='accepted'?1:0);
      const status=(await host.behavior.library.readPending())[0].status;
      assert.equal(status,({accepted:'approved',blocked:'pending',rejected:'rejected'})[mode]??'unknown');
    } finally {host.stop();}
  }
});

test('real library → Bili-only search by description and newest timestamp; no DM or pending leak',async t=>{
  const dataDir=dirFor(t), lib=createLibrary({dir:path.join(dataDir,'bili-library')});
  await lib.appendVideo({bvid:'BV1',title:'sample',desc:'keyword',lastSeenAt:10});
  await lib.appendComment({rpid:'11',text:'keyword',storedAt:20});await lib.appendReply({rpid:'22',text:'keyword',storedAt:30});
  await lib.appendPending({text:'keyword'});await lib.appendDm({preview:'keyword'});
  const hub=createKnowledgeHub({dataDir});for(const q of ['keyword',''])assert.deepEqual(hub.search(q,{sources:['bili'],limit:3,perSource:3}).map(r=>r.ref),['22','11','BV1']);
});

test('duplicate standalone worker exits 75 without killing its predecessor; QQ lock remains independent',t=>{
  const dir=dirFor(t), entry=fileURLToPath(new URL('../input/agent-app/src/features/bili-behavior/worker.mjs',import.meta.url));
  const qq=acquireInstanceLock(dir), behavior=acquireInstanceLock(path.join(dir,'bili-library'));
  try {
    const child=spawnSync(process.execPath,[entry,dir],{env:{...process.env,QQ_AGENT_DATA_DIR:dir},timeout:5000,encoding:'utf8'});
    assert.equal(child.status,75,child.stderr);assert.match(child.stderr,/跳过重复启动/);
    assert.equal(JSON.parse(fs.readFileSync(behavior.file)).pid,process.pid);
    assert.equal(JSON.parse(fs.readFileSync(qq.file)).pid,process.pid);
  } finally {behavior.release();qq.release();}
});

test('metered production loop distributes 30 hourly actions and reserves headroom without blocked spam',async t=>{
  const clock=clockAt(), begin=clock.now(), calls=[]; let job,delay;
  const call=Object.assign(async action=>{
    calls.push(action); await b.quota.recordAction({action});return {session_list:[]};
  },{metered:true});
  const b=createBehavior({paths:dirFor(t),clock,config:base,call,
    timer:{setTimeout(fn,ms){job=fn;delay=ms;return 1;},clearTimeout(){}}});
  b.start();
  while(clock.now()<begin+3600000 && calls.length<=30){await job();assert.ok(delay>=15000);clock.advance(delay);}
  assert.equal(calls.length,27);assert.equal((await b.quota.getBlockedLog()).length,0);b.stop();
});

test('adapter cannot submit a second wire request when the first one exhausts budget',async t=>{
  const dir=dirFor(t), calls=[];
  configure(dir,{enabled:true,'browse.windows':[],'browse.sources':['recommend'],'risk.maxPerHour':2});
  const host=startBiliBehavior({managed:true,platform:'bilibili',dataDir:dir,initialDelayMs:60000,log:quiet,call:async action=>{
    calls.push(action);return action==='bili_recommend'?{videos:[{bvid:'BV1xx411c7mD'}]}:{aid:'123'};
  }});
  try {
    await host.behavior.tick();await host.behavior.tick();
    assert.deepEqual(calls,['bili_recommend','bili_video_info']);
    assert.equal((await host.behavior.quota.getBlockedLog()).length,1);
  }finally{host.stop();}
});

test('standalone worker with a late endpoint and configuration consumes the inbox once, even with QQ absent',t=>{
  const dir=dirFor(t), entry=new URL('../input/agent-app/src/features/bili-behavior/worker.mjs',import.meta.url).href;
  // 只压缩宿主计时器；真实 worker、读配置、端点鉴权、调度、记录与关停保持不变。
  const script=[
    "import fs from 'node:fs'; import path from 'node:path';",
    "const dir=process.argv[2], delay=setTimeout, interval=setInterval;",
    "globalThis.setInterval=(fn,ms,...args)=>interval(fn,ms===20000?40:ms,...args);",
    "globalThis.setTimeout=(fn,ms,...args)=>delay(fn,ms===5000?10:ms,...args);",
    "globalThis.fetch=async (url,opts)=>{",
    "  if (url!=='http://127.0.0.1:18881/' || JSON.parse(opts.body).action!=='bili_dm_inbox') process.exit(91);",
    "  console.log('offline inbox');delay(()=>process.emit('SIGTERM','SIGTERM'),80);",
    "  return new Response(JSON.stringify({status:'ok',retcode:0,data:{session_list:[]}}));",
    "};",
    `await import(${JSON.stringify(entry)});`,
    "const identity={behaviorOwner:'worker',selfId:'611101',botId:'owner',bindingId:'slot'};",
    "fs.writeFileSync(path.join(dir,'bili-protocol.json'),JSON.stringify({...identity,httpUrl:'http://127.0.0.1:18881',token:'x'.repeat(48)}));",
    "delay(()=>fs.writeFileSync(path.join(dir,'bili-behavior.json'),JSON.stringify({...identity,enabled:true,'browse.enabled':false,'dm.enabled':true,'dm.maxPerDay':0})),60);",
    "delay(()=>process.exit(92),2500);",
  ].join('\n');
  const child=spawnSync(process.execPath,['--input-type=module','-e',script,'fixture',dir],
    {env:{...process.env,QQ_AGENT_DATA_DIR:dir},timeout:5000,encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);assert.equal(child.stderr,'');
  assert.equal(child.stdout.split('offline inbox').length-1,1);
  assert.equal(fs.existsSync(path.join(dir,'bili-library','.server.lock')),false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'bili-library','quota.json'))).hourlyActions.length,1);
});

test('allowed old fixed peer retains inbound bridge routing when inbox grant is off',async()=>{
  const events=[];let seq=1;
  const service=await startBiliService({selfId,peerId,port:0,token:randomUUID(),accountActions:true,
    allowSend:true,allowDmReply:false,dmAllowUids:[peerId],client:{identity:async()=>({user_id:selfId}),request:assert.fail,
      messages:async end=>end?[]:[{sender_uid:peerId,receiver_id:selfId,receiver_type:1,msg_type:1,msg_seqno:String(seq),msg_key:String(seq),timestamp:123,content:'{"content":"hello"}'}],
      sendText:async()=>({msg_key:'45'})}});
  try {
    service.bridge.on('event',e=>events.push(e));seq++;await service.bridge.pollOnce();await service.bridge.pollOnce();
    assert.equal(events.length,1);assert.equal(String(events[0].user_id),peerId);
    assert.equal((await service.bridge.dispatch({action:'send_private_msg',params:{user_id:peerId,message:'ok'}})).retcode,0);
  }finally{await service.close();}
});
