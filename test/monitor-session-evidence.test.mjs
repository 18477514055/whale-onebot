import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import {OneBotCore} from '../src/core.mjs';
import {BridgeError} from '../src/bridge/error.mjs';
import {BOT_UIN} from '../src/config/account.mjs';
import {createEventLog} from '../android/health/events.mjs';
import {BehaviorForensicsTracker} from '../src/protocol/monitor-telemetry.mjs';
import {createHealthAnomalyTracker, createSsoTicketStormTracker, createMinuteObservations} from '../android/container-watchdog.mjs';

// Exercise the production container functions with a synthetic bridge and a real temporary filesystem.
const src = fs.readFileSync(new URL('../android/container-bot.mjs',import.meta.url),'utf8');
function extract(start,end) {
  const a = src.indexOf(start), b = src.indexOf(end,a+1);
  assert.ok(a>=0 && b>a, start);
  return src.slice(a,b);
}
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'whale-session-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const boot='b-fixture';
  let now=1700000000000;
  const box=vm.createContext({
    fs,path,randomUUID,process,HEALTH_DIR:dir,BOOT_ID:boot, state:{phase:'authenticated',msfStatus:'1'},
    healthLog:createEventLog({src:'container',bootId:boot}),healthWriter:null,healthWriterState:'ok',healthWrittenLines:0,
    healthBatchSeq:0,pendingWrites:new Map(),healthWriteErrors:0,healthUnconfirmed:0,authenticated:true,
    setTimeout,clearTimeout,protocolLag:{count:0,reset(){}},silence:null,originalChat:null,lastInboundAt:0,
    localDayKey:()=> '20231201',Date:{now:()=>now},resetLimitedMsfRecovery(){},
    behaviorForensics:new BehaviorForensicsTracker(dir),createHealthAnomalyTracker,createSsoTicketStormTracker,createMinuteObservations
  });
  vm.runInContext([extract('function healthEmit(', 'let healthWriterStarting'),
    extract('function settleWrite(', 'function healthSnapshot('),extract('let trafficBucket =','function scheduleSsoAnomalyObservation('),
    extract('function healthCountHook(', 'async function initHealth(')].join('\n'),box);
  const read=track=>fs.readFileSync(path.join(dir,track+'-20231201.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const marker=()=>JSON.parse(fs.readFileSync(path.join(dir,'login-segment.json'),'utf8'));
  box.beginLoginObservation(now);
  return {box,read,marker,advance:n=>now+=n};
}

test('13017 票据错误时间线复算：连续错误保留停止保护，三次瞬时故障或陈旧孤例不靠静默触发',()=>{
  const start=1700000000000;
  const replay=times=>{
    const tracker=createSsoTicketStormTracker();
    times.forEach((dt,i)=>tracker.noteError(i?'-10003':'-10004',start+dt));
    return tracker.evaluate({now:start+191214,inboundSilentMs:202030});
  };
  assert.equal(replay([0,4861,6686,65029,125254,185434]).dead,true);
  assert.equal(replay([0,4861,6686]).dead,false);
  assert.equal(replay([0,180000,185434]).dead,false);
});

test('有会话错误时仍保留本地样本，但标待核；真实新入站后解除',t=>{
  const {box,advance,read}=fixture(t);
  vm.runInContext("ssoStorm.noteError('-10004',Date.now())",box);
  advance(60001);box.flushTrafficMinute();box.flushHealth({sync:true});
  assert.equal(read('events').filter(e=>e.code==='TICKET_TRAFFIC_PENDING').length,1);
  const first=read('events').find(e=>e.code==='LOGIN_SAMPLE').snapshot;
  assert.equal(first.ticketPending,true);assert.equal(first.ticketErrorCount,1);assert.equal(first.authenticated,true);
  box.healthCountHook('INBOUND_MESSAGE',{n:1});advance(60001);box.flushTrafficMinute();box.flushHealth({sync:true});
  assert.equal(read('events').filter(e=>e.code==='TICKET_INBOUND_RESUMED').length,1);
  assert.equal(read('events').filter(e=>e.code==='LOGIN_SAMPLE').at(-1).snapshot.ticketPending,false);
});

test('native login, idle samples and a six-message partial tail survive shutdown; re-login has a new segment',t=>{
  const {box,read,marker,advance}=fixture(t);
  const id=marker().loginSegmentId;
  assert.match(id,/^login-[a-f0-9-]{36}$/);
  assert.equal(read('events')[0].code,'LOGIN_OK');
  advance(60001); box.flushTrafficMinute();
  box.healthCountHook('INBOUND_MESSAGE',{n:6});
  advance(7500);box.state.terminalEvidence={observedAt:advance(0)};
  box.endLoginObservation('test',true);box.endLoginObservation('test',true);
  const rows=read('traffic');
  assert.deepEqual(rows.map(r=>[r.partial,r.inboundMessages]),[[false,0],[true,6]]);
  assert.equal(rows[1].coverageMs,7500);
  assert.ok(rows.every(r=>r.loginSegmentId===id && r.resource.rssBytes>0));
  assert.equal(marker().endedAt,rows[1].tsWall);
  assert.equal(read('events')[1].code,'LOGIN_SAMPLE');
  box.beginLoginObservation(advance(100));
  assert.notEqual(marker().loginSegmentId,id);
  assert.equal(marker().endedAt,0);
});

test('13023 快登冷启：旧段只作历史关联，空启动与失败不续算，再登录断开关联',t=>{
  const {box,marker,advance}=fixture(t);const old=marker().loginSegmentId;
  box.state.incidentId='end-'+randomUUID();advance(6000);box.endLoginObservation('local',true);
  const end=marker().endedAt; advance(12235310);
  for (let i=0;i<2;i++) {
    box.state={phase:'starting'};box.persistLoginMarker();const m=marker();
    assert.equal(m.startedAt,0);assert.equal(m.loginSegmentId,'');assert.equal(m.endedAt,0);
    assert.equal(m.previousEnd.loginSegmentId,old);assert.equal(m.previousEnd.endedAt,end);
    assert.deepEqual(Object.keys(m.previousEnd).sort(),['endedAt','incidentId','loginSegmentId','startedAt']);
  }
  box.beginLoginObservation(advance(100));assert.notEqual(marker().loginSegmentId,old);assert.ok(!marker().previousEnd);
  box.state={};box.persistLoginMarker();assert.ok(!marker().previousEnd,'active, unclosed marker is not a terminal event');
});

test('13023 静默期两次未确认发送：MSF 翻回 1 和读取个人资料均不能消除疑点，真实流量才重置',async t=>{
  const {box,read,advance}=fixture(t);
  for(const i of [1,2]){
    advance(12000);box.healthCountHook('OUTBOUND_FAIL',{code:1504});
    box.healthCountHook('OUTBOUND_RESULT',{action:'send_private_msg',bridgeCalled:true,retcode:0,acceptedWithoutReceipt:true});
    assert.equal(box.state.unconfirmedSinceTraffic,i);
  }
  vm.runInContext("healthAnomaly.noteMsfStatus(0,Date.now());healthAnomaly.noteMsfStatus(1,Date.now()+60);ssoStorm.noteError('-10003',Date.now())",box);
  Object.assign(box,{probeOneBotAction:async()=>({status:'ok'}),child:{},onebotToken:'',payload:{action:'get_stranger_info'},finished:false,nativeWatchdog:{recordSuccess(){}}});
  await vm.runInContext('(async()=>{'+extract('const probe = await probeOneBotAction(child.port, onebotToken, payload, 12000);','} else {\n        const now = Date.now();\n        const ql = await probeQuickLoginAvailable();')+'}})()',box);
  advance(60000);box.flushTrafficMinute();box.flushHealth({sync:true});const snap=read('events').filter(e=>e.code==='LOGIN_SAMPLE').at(-1).snapshot;
  assert.equal(snap.unconfirmedSinceTraffic,2);assert.equal(snap.ticketErrorCount,1);assert.equal(snap.firstUnconfirmedAt,1700000012000);
  box.healthCountHook('INBOUND_MESSAGE',{n:1,update:true});assert.equal(box.state.unconfirmedSinceTraffic,2);
  box.healthCountHook('INBOUND_MESSAGE',{n:1});assert.equal(box.state.unconfirmedSinceTraffic,0);
});

test('same send: timeout is local 1504, actual response accepted without receipt; one operation, no private payload',async t=>{
  const {box,read,advance}=fixture(t);
  const bridge=new EventEmitter();
  bridge.capabilities=()=>['send_group_msg'];
  bridge.probe=async()=>({user_id:Number(BOT_UIN),online:true,sessionId:'fixture-session',nickname:'test'});
  let calls=0;
  bridge.call=()=>{ calls++;return new Promise(()=>{}); };
  const core=new OneBotCore({bridge,minimumWriteIntervalMs:0,timeoutMs:25,onHealthEvent:box.healthCountHook});
  t.after(()=>core.close());
  const res=await core.dispatch({action:'send_group_msg',params:{group_id:20001,message:'NO_MESSAGE_IN_LOG'},echo:'PRIVATE_ECHO'});
  assert.equal(calls,1);assert.equal(res.retcode,0);assert.equal(res.data.accepted_without_receipt,true);
  advance(100);box.endLoginObservation('stop');
  const rows=read('events').filter(r=>r.code.startsWith('OUTBOUND_'));
  assert.deepEqual(rows.map(r=>r.code),['OUTBOUND_FAIL','OUTBOUND_RESULT']);
  assert.equal(rows[0].snapshot.failCode,'1504');assert.equal(rows[0].snapshot.bridgeRetcode,null);
  assert.equal(rows[0].sourceCode,undefined);assert.ok(rows[0].operationId);
  assert.equal(rows[0].incidentId,rows[1].incidentId);assert.equal(rows[1].snapshot.retcode,0);
  assert.equal(rows[1].snapshot.hasMessageId,false);
  const traffic=read('traffic')[0];
  assert.equal(traffic.operationResults.acceptedWithoutReceipt,1);
  assert.equal(traffic.nativeRejects['send_group_msg:rc1504'],1);
  assert.doesNotMatch(JSON.stringify({rows,traffic}),/NO_MESSAGE_IN_LOG|PRIVATE_ECHO|fixture-session/);
});

test('media terminal evidence separates index, readback, missing video, transfer and result shapes without locators',async t=>{
  const {box,read,advance}=fixture(t);
  const bridge=new EventEmitter();
  bridge.capabilities=()=>['get_message_images','get_message_videos'];
  bridge.probe=async()=>({user_id:Number(BOT_UIN),online:true,sessionId:'fixture-session'});
  const core=new OneBotCore({bridge,onHealthEvent:box.healthCountHook});
  t.after(()=>core.close());
  const cases=[['MESSAGE_NOT_FOUND',1404,'indexMiss'],['MEDIA_MESSAGE_NOT_FOUND',1404,'readbackUnverified'],
    ['MEDIA_NO_VIDEO',1404,'noVideo'],['VIDEO_TRANSFER_FAILED',1502,'transferFailed'],
    ['MEDIA_INDEX_CHANGED',1503,'mediaIndexChanged'],['STALE_SESSION',1503,'mediaCancelled'],
    [{videos:[{path:'/PRIVATE/clip'}]},0,'mediaPath'],[[],0,'mediaEmpty'],
    [[{data:{url:'base64://PRIVATE'}}],0,'mediaInline'],[[{data:{url:'https://PRIVATE'}}],0,'mediaLink']];
  for(const [value,retcode,stage] of cases){
    bridge.call=async()=>{if(retcode)throw new BridgeError(value,'PRIVATE',{retcode});return value;};
    const action=Array.isArray(value)?'get_message_images':'get_message_videos';
    const res=await core.dispatch({action,params:{message_id:73456432},echo:'PRIVATE'});
    assert.equal(res.retcode,retcode,stage);
  }
  box.healthCountHook('MEDIA_READ_RESULT',{action:'get_message_images',stage:'PRIVATE',retcode:0});
  advance(5);box.endLoginObservation('stop');
  const rows=read('events').filter(r=>r.code==='MEDIA_READ_RESULT');
  assert.deepEqual(rows.map(r=>[r.snapshot.retcode,r.snapshot.stage]),cases.map(c=>c.slice(1)));
  assert.doesNotMatch(JSON.stringify(rows),/PRIVATE|73456432|fixture-session/);
});

test('terminal snapshot uses login boundaries, not the last silence settlement window',t=>{
  const {box,read,advance}=fixture(t);
  Object.assign(box,{clearQrArtifacts(){},save(){},log(){},silence:{peek:()=>({onlineMs:3582653})}});
  vm.runInContext(extract('function enterManualOffline(', 'const SKIP_AUTO_QUICK_FLAG'),box);
  box.state.terminalEvidence={source:'native.lifecycle',observedAt:advance(10786295)};advance(1279);
  box.enterManualOffline({phase:'kicked-offline'},{terminalExit:true});
  const snap=read('events').find(r=>r.code==='KICKED_OFFLINE').snapshot;
  assert.equal(snap.onlineMs,10786295);assert.equal(snap.silenceWindowMs,3582653);
});

test('forward diagnostics separate outer rejection, inner rejection, empty and nodes; no text, IDs or raw errors',async t=>{
  const {box,read,advance}=fixture(t);
  const bridge=new EventEmitter();bridge.capabilities=()=>['get_forward_msg'];
  bridge.probe=async()=>({user_id:Number(BOT_UIN),online:true,sessionId:'fixture-session'});
  const core=new OneBotCore({bridge,onHealthEvent:box.healthCountHook});t.after(()=>core.close());
  for (const value of ['FORWARD_OUTER_REJECTED','FORWARD_INNER_REJECTED',[],[{type:'node',data:{content:'PRIVATE'}}]]) {
    bridge.call=async()=>{if(typeof value==='string')throw new BridgeError(value,'PRIVATE',{nativeResult:5,retcode:1500,outcome:'rejected'});return {message:value};};
    await core.dispatch({action:'get_forward_msg',params:{id:'PRIVATE'},echo:'PRIVATE'});
  }
  advance(5);box.endLoginObservation('stop');
  const rows=read('events').filter(r=>r.code==='FORWARD_READ_RESULT');
  assert.deepEqual(rows.map(r=>r.snapshot.stage),['forwardOuterRejected','forwardInnerRejected','forwardEmpty','forwardNodes']);
  assert.equal(rows[1].snapshot.nativeResult,5);assert.doesNotMatch(JSON.stringify(rows),/PRIVATE|fixture-session/);
});

test('writer accounting counts only acknowledged batches and does not replay uncertain writes',t=>{
  const {box,read}=fixture(t);let batch;
  const child={connected:true,send(m){ batch=m; }};
  box.healthWriter=child;
  box.healthEmit({code:'EXAMPLE',kind:'result'});box.flushHealth();
  assert.equal(box.healthWrittenLines,1);
  box.settleWrite({},batch.batchId,'ack');assert.equal(box.healthWrittenLines,1);
  box.settleWrite(child,batch.batchId,'write-failed');assert.equal(box.healthWriteErrors,1);
  assert.equal(box.healthWrittenLines,2);assert.equal(read('events')[1].code,'EXAMPLE');
  box.healthWriterState='ok';box.flushHealth();box.settleWrite(child,batch.batchId,'unconfirmed');
  assert.equal(box.healthUnconfirmed,1);assert.equal(read('events').length,2);
  assert.equal(box.pendingWrites.size,0);
});
