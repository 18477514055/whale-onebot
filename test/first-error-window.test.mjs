import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createFirstErrorWindow, inspectMsfCallback, createSsoTicketStormTracker } from '../android/container-watchdog.mjs';

const start = 1800000000000;
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'first-error-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const folder = path.join(dir,'first-error');
  const read = id => JSON.parse(fs.readFileSync(path.join(folder,id+'.json'),'utf8'));
  function begin() {
    let clock = 0;
    const id = 'login-'+randomUUID();
    const recorder = createFirstErrorWindow({dir,loginSegmentId:id,bootId:'b-abc-123',startedAt:start,mono:()=>clock});
    recorder.setActions({send_group_msg:{},get_msg:{},mark_msg_as_read:{}});
    return {id,read:()=>read(id),record(ms,code,data,wall=start+ms){clock=ms;recorder.record(code,data,wall);}};
  }
  return {dir,folder,begin,read};
}

test('first error freezes inclusive -10m/+5m; recovery, clock rollback and subsequent errors never re-arm', t=>{
  const {folder,begin} = fixture(t), {record,read} = begin();
  record(0,'INBOUND_MESSAGE',{n:3});
  record(1,'ACTION_OBSERVED',{action:'get_msg',ok:false,retcode:1502});
  record(5,'MSF_SSO_ERR',{ticketCode:'other'});
  assert.ok(!fs.existsSync(folder));
  record(600001,'MSF_SSO_ERR',{ticketCode:'-10004',msfStatus:'1'});
  assert.equal(read().status,'collecting');
  assert.deepEqual(read().before,[{tsWall:start+1,tsMono:1,code:'ACTION_OBSERVED',action:'get_msg',ok:false,retcode:1502}]);
  record(600002,'INBOUND_MESSAGE',{n:1,update:true});
  record(600003,'INBOUND_MESSAGE',{n:2});
  record(600004,'MSF_SSO_ERR',{ticketCode:'-10003'});
  record(660001,'TICK');
  assert.equal(read().after.length,2);
  record(900001,'OUTBOUND_OK',{action:'send_group_msg'},start-5);
  record(900002,'OUTBOUND_FAIL',{action:'send_group_msg'});
  record(990000,'NATIVE_KICKED_OFFLINE');
  const win = read();
  assert.deepEqual([win.status,win.preMs,win.postMs,win.terminal],['elapsed',600000,300000,null]);
  assert.deepEqual([win.anchor.ticketCode,win.anchor.tsWall,win.anchor.msfStatus],['-10004',start+600001,'1']);
  assert.deepEqual(win.after.map(r=>r.code),['INBOUND_MESSAGE','MSF_SSO_ERR','OUTBOUND_OK']);
  assert.equal(win.after.at(-1).tsWall,start-5);
});

test('idle tick seals the post-window; re-login and an early end do not overwrite it', t=>{
  const {begin} = fixture(t), a = begin();
  a.record(0,'MSF_SSO_ERR',{ticketCode:'-10003'});
  a.record(300001,'TICK');
  const b = begin();
  b.record(1,'MSF_SSO_ERR',{ticketCode:'-10004'});
  b.record(20,'END');
  assert.deepEqual([a.read().status,a.read().postMs,b.read().status,b.read().postMs],['elapsed',300000,'ended',19]);
  assert.notEqual(a.read().loginSegmentId,b.read().loginSegmentId);
});

test('native termination alone immediately saves anonymous queue, network, action and resource observations', t=>{
  const {record,read} = fixture(t).begin();
  const junk = {message:'PRIVATE',uin:'23456789',operationId:'PRIVATE',token:'PRIVATE',url:'PRIVATE'};
  record(1,'SAMPLE',{phase:'PRIVATE',msfStatus:'PRIVATE',fdCount:47,resource:{...junk,pendingBatches:1,rssBytes:128},
    metrics:{asyncAccepted:7,asyncCompleted:1,asyncCancelled:0,asyncFailed:1,...junk},
    egress:{baselineComparable:true,baselineAt:start,changedSinceLogin:true,currentIp:'192.0.2.3',...junk}});
  record(2,'ACTION_OBSERVED',{action:'get_private_secret',retcode:23456789,nativeResult:23456789,...junk});
  record(3,'OUTBOUND_RESULT',{action:'send_group_msg',retcode:0,acceptedWithoutReceipt:true,hasMessageId:false,...junk});
  record(3,'ACTION_OBSERVED',{action:'mark_msg_as_read',ok:false,nativeResult:2});
  record(4,'NATIVE_KICKED_OFFLINE',junk);
  record(5,'MSF_SSO_ERR',{ticketCode:'-10003'});
  const win = read(), [sample,action,result] = win.before;
  assert.deepEqual([win.status,win.preMs,win.postMs,win.anchor.code],['ended',4,0,'NATIVE_KICKED_OFFLINE']);
  assert.deepEqual([sample.fdCount,sample.rssBytes,sample.asyncPending,sample.pendingBatches,sample.egressChanged],[47,128,5,1,true]);
  assert.equal(action.action,'unknown');
  assert.equal(win.before.at(-1).nativeResult,2);
  assert.deepEqual([result.action,result.retcode,result.acceptedWithoutReceipt,result.hasMessageId],['send_group_msg',0,true,false]);
  assert.doesNotMatch(JSON.stringify(win),/PRIVATE|23456789|192\.0\.2\.3|get_private_secret/);
});

test('pressure is explicit, terminal is never dropped; only the last eight owned snapshots are kept', t=>{
  const {folder,begin} = fixture(t), {record,read} = begin();
  for(let i=0;i<4100;i++) record(i,'INBOUND_MESSAGE',{n:1});
  record(5000,'MSF_SSO_ERR',{ticketCode:'-10003'});
  for(let i=0;i<2050;i++) record(5001+i,'OUTBOUND_ATTEMPT',{action:'send_group_msg'});
  record(9000,'LOCAL_TICKET_STOP');
  const win = read();
  assert.deepEqual([win.preTruncated,win.before.length,win.preCapacityDropsSinceLogin,win.after.length,win.postCapacityDrops],[true,4096,4,2048,2]);
  assert.equal(win.terminal.code,'LOCAL_TICKET_STOP');
  fs.writeFileSync(path.join(folder,'unrelated.json'),'{}');
  for(let i=0;i<10;i++) {
    const next = begin(); next.record(i,'MSF_KICKED');
    assert.equal(next.read().before.length,0);
  }
  const files = fs.readdirSync(folder);
  assert.ok(files.includes('unrelated.json'));
  assert.equal(files.length,9);
});

test('disk failure stays diagnostic; normal stop without an anchor creates no file', t=>{
  const {dir,folder,begin} = fixture(t);
  begin().record(2,'END');
  assert.ok(!fs.existsSync(folder));
  fs.writeFileSync(folder,'not a directory');
  let errors = 0;
  const rec = createFirstErrorWindow({dir,loginSegmentId:'login-'+randomUUID(),startedAt:start,onError:()=>errors++});
  rec.record('MSF_SSO_ERR',{ticketCode:'-10003'});
  assert.equal(errors,1);
});

test('real container hooks keep the first ticket through traffic recovery, reject stale segment and stop on native notice', t=>{
  const {dir,read} = fixture(t);
  const source = fs.readFileSync(new URL('../android/container-bot.mjs',import.meta.url),'utf8').replaceAll('\r\n','\n');
  const part = (a,b) => {
    const i=source.indexOf(a), j=source.indexOf(b,i+1);
    assert.ok(i>=0 && j>i,a); return source.slice(i,j);
  };
  let now=start;
  const noop=()=>{};
  const box=vm.createContext({state:{msfStatus:'1',phase:'agent-running',sessionId:'synthetic'},randomUUID,
    createFirstErrorWindow:opts=>createFirstErrorWindow({...opts,mono:()=>now-start}),HEALTH_DIR:dir,BOOT_ID:'b-abc-123',
    firstErrorWindow:null,activeObservations:[],segmentCounters:{},trafficBucket:{inboundMessages:0},lastTrafficFlushAt:0,
    Date:{now:()=>now},persistLoginMarker:noop,healthEmit:noop,flushHealth:noop,flushTrafficMinute:noop,
    log:noop,inspectMsfCallback,ssoStorm:createSsoTicketStormTracker(),totalSsoErr10003Count:0,observeQuickPoint:noop,
    lastInboundAt:0,finished:false,silence:null,healthAnomaly:{noteInbound:noop},resetLimitedMsfRecovery:noop,
    originalChat:null,authenticated:true,behaviorForensics:{recordAction:noop},scheduleSsoAnomalyObservation:noop});
  vm.runInContext(part('function beginLoginObservation(', 'let healthWriterStarting')+
    part('function healthCountHook(', 'async function initHealth(')+
    'beginLoginObservation(Date.now());firstErrorWindow.setActions({get_msg:{}});'+
    part('const msfSegment = state.loginSegmentId;','const dispatcher = { dispatchRequest:')+
    'globalThis.msf=depends;globalThis.kick=()=>{const expectedSession=state.sessionId, expectedSegment=state.loginSegmentId;'+
    part('const observedAt = Date.now();\n        if (state.sessionId !== expectedSession','const ki = ev?.kick_info')+'};',box);
  const id=box.state.loginSegmentId;
  box.healthCountHook('ACTION_OBSERVED',{action:'get_msg',ok:true,retcode:0});
  box.healthCountHook('ACTION_OBSERVED',{action:'get_msg',ok:false,retcode:123},'old');
  now+=17; box.msf.onMSFSsoError(-10003);
  now+=20; box.healthCountHook('INBOUND_MESSAGE',{n:7});
  assert.equal(box.ssoStorm.snapshot(now).count,0);
  now+=21; box.msf.onMSFSsoError(-10004);
  now+=1; box.kick();
  const win=read(id);
  assert.deepEqual(win.before.map(r=>r.action),['get_msg']);
  assert.deepEqual([win.anchor.tsWall,win.anchor.ticketCode,win.terminal.code,win.postMs],[start+17,'-10003','NATIVE_KICKED_OFFLINE',42]);
  assert.deepEqual(win.after.map(r=>r.code),['INBOUND_MESSAGE','MSF_SSO_ERR']);
  assert.equal(box.state.phase,'agent-running');
});
