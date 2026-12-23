import assert from 'node:assert/strict';
import test from 'node:test';
import { checkAndroidLogin } from '../scripts/check-android-login.mjs';

const start=Date.UTC(2026,11,19,23,45), min=60000;
function fixture() {
  const marker={bootId:'boot-hidden',loginSegmentId:'login-123abcde-ab12-1234-abcd-123456789abc',startedAt:start,endedAt:0};
  const ev=(i,code,extra={})=>({src:'container',domain:'qq_auth',bootId:marker.bootId,loginSegmentId:marker.loginSegmentId,
    source:i?'local.lifecycle':'native.login',evidence:'observed',seq:i+1,tsWall:start+i*min,tsMono:i*min+100,code,
    snapshot:i?{intervalMs:min,authenticated:true}:null,detail:'hidden-original',...extra});
  const rows=[ev(0,'LOGIN_OK'),...Array.from({length:16},(_,i)=>ev(i+1,'LOGIN_SAMPLE'))];
  const flow=(i,minutes)=>({code:minutes===1?'FLOW_MINUTE':'FLOW_15M',src:'agent',platform:'qq',bootId:'core-hidden',
    loginSegmentId:marker.loginSegmentId,tsWall:start+(i+minutes)*min-1,snapshot:{minutes,startMs:start+i*min,endMs:start+(i+minutes)*min,
      partial:false,groups:1,connectedMs:minutes*min,groupIn:minutes,effective:minutes,history:0,duplicate:0,submit:0,protocolReturn:0,
      messageId:0,sendError:0,sendUnknown:0,disconnected:0,dropped:0,writeErrors:0,unresolved:0,peak:1,p50:1,p95:1,p99:1}});
  const f=[...Array.from({length:15},(_,i)=>flow(i,1)),flow(0,15),{...flow(0,15),platform:'bilibili'},
    {...flow(0,15),loginSegmentId:'other-hidden'}, {...flow(0,15),_segmentScope:'time_only'}];
  const entries={'events-20261219.jsonl':rows.slice(0,15),'events-20261220.jsonl':rows.slice(15),'flow-20261219.jsonl':f};
  const data=name=>Buffer.from(entries[name].map(r=>JSON.stringify(r)+'\n').join(''));
  const reader={version:()=>13017,now:()=>start+16*min+1000,marker:()=>({...marker}),
    names:()=>['../config.json','monitor-20261219.jsonl','events-20261119.jsonl',...Object.keys(entries)],
    size:n=>data(n).length,prefix:(name,n)=>data(name).subarray(0,n)};
  return {entries,marker,reader,ev,f};
}

test('跨午夜只核对指定段及 QQ，完整刻钟和分钟独立复算，输出不带原标记',()=>{
  const {reader,f}=fixture();const r=checkAndroidLogin(reader,168);
  assert.equal(r.state,'recent_samples');assert.equal(r.samples,16);assert.equal(r.targetCovered,false);
  assert.equal(r.recent.length,1);assert.equal(r.recent[0].verified,true);assert.equal(r.minutes.totals.effective,15);
  assert.doesNotMatch(JSON.stringify(r),/hidden|123abcde/);
  assert.deepEqual(r.missingTracks,['traffic']);
  f[1].bootId='another-boot';assert.equal(checkAndroidLogin(reader).recent[0].verified,false);f[1].bootId='core-hidden';
  f[15].snapshot.p95=2;assert.equal(checkAndroidLogin(reader).recent[0].verified,false);f[15].snapshot.p95=1;
  f[0].snapshot.effective=0;assert.equal(checkAndroidLogin(reader).recent[0].verified,false);
  f.push(f[1]);assert.equal(checkAndroidLogin(reader).minutes.totals,null);
});

test('区分原生终态、仅结束观测、超时缺测与过期标记，不凭计时判掉线',()=>{
  const {reader,marker,entries,ev}=fixture(); const last=entries['events-20261220.jsonl'];
  assert.equal(checkAndroidLogin({...reader,now:()=>start+20*min}).state,'review_needed');
  marker.endedAt=start+16*min+100;assert.equal(checkAndroidLogin(reader).state,'review_needed');
  last.push(ev(17,'LOGIN_OBSERVATION_END',{tsWall:marker.endedAt}));
  assert.equal(checkAndroidLogin(reader).state,'review_needed');
  last[last.length-1]=ev(17,'KICKED_OFFLINE',{source:'native.lifecycle',observedAt:marker.endedAt,tsWall:marker.endedAt+1});
  assert.equal(checkAndroidLogin(reader).state,'native_end_recorded');
  last.at(-1).source='local.ticket_rule';assert.equal(checkAndroidLogin(reader).state,'review_needed');
  last.splice(0,1);assert.equal(checkAndroidLogin(reader).state,'review_needed');
});

test('空启动没有登录段；本地票据规则停止和原生通知分开报告',()=>{
  const {reader,marker,entries,ev}=fixture();
  assert.equal(checkAndroidLogin({...reader,marker:()=>({...marker,loginSegmentId:'',startedAt:0})}).state,'no_login_segment');
  const rows=entries['events-20261220.jsonl'];
  rows.splice(1,0,ev(15,'MSF_SSO_ERR',{source:'native.msf',sourceCode:'-10004'}));
  const pending=checkAndroidLogin(reader);assert.equal(pending.state,'review_needed');assert.equal(pending.ticketPendingSamples,1);
  rows.at(-1).snapshot.lastInboundAt=start+16*min-1;
  assert.equal(checkAndroidLogin(reader).state,'recent_samples');
  marker.endedAt=start+16*min+100;
  rows.push(ev(17,'TOKEN_EXPIRED',{tsWall:marker.endedAt,source:'local.ticket_rule'}));
  assert.equal(checkAndroidLogin(reader).state,'local_stop_recorded');
});

test('原生通知晚写入，清理期的票据错误不算先兆；保留真实在先错误和待核状态',()=>{
  for(const pre of [true,false]) {
    const {reader,marker,entries,ev}=fixture(); const rows=entries['events-20261220.jsonl'];
    marker.endedAt=start+16*min+500;
    const err=dt=>ev(17,'MSF_SSO_ERR',{tsWall:marker.endedAt+dt,source:'native.msf',sourceCode:'-10003'});
    if(pre) rows.push(err(-200));
    rows.push(err(0),err(76),ev(18,'KICKED_OFFLINE',{source:'native.lifecycle',observedAt:marker.endedAt,tsWall:marker.endedAt+1286}));
    const r=checkAndroidLogin(reader);assert.equal(r.state,'native_end_recorded');assert.equal(r.terminalWindowErrors,2);
    assert.equal(r.firstTicketErrorAt,pre?new Date(marker.endedAt-200).toISOString():null);
  }
});

test('13031：原生通知前 51ms 的票据快照补齐末次收发，不接纳清理期或越界时间',()=>{
  const {reader,marker,entries,ev}=fixture();const rows=entries['events-20261220.jsonl'];
  const end=marker.endedAt=start+16*min+32200; reader.now=()=>end+2000;
  rows.at(-1).snapshot.lastInboundAt=end-35735;
  const err=(dt,snapshot,extra={})=>ev(17,'MSF_SSO_ERR',{tsWall:end+dt,source:'native.msf',sourceCode:'-10003',snapshot,...extra});
  rows.push(err(-51,{lastInboundAt:end-3054,lastOutboundOkAt:end-40000}),
    err(-40,{lastInboundAt:end-39,lastOutboundOkAt:start-1}),
    err(-30,{lastInboundAt:end-32},{loginSegmentId:'another'}),
    err(-20,{lastInboundAt:end-21,closing:true}),err(0,{lastInboundAt:end-1}),
    err(80,{lastOutboundOkAt:end+60}),ev(18,'KICKED_OFFLINE',{source:'native.lifecycle',observedAt:end,tsWall:end+1304}));
  const r=checkAndroidLogin(reader);assert.equal(r.state,'native_end_recorded');
  assert.equal(r.lastInboundAt,new Date(end-3054).toISOString());assert.equal(r.lastOutboundOkAt,new Date(end-40000).toISOString());
  assert.equal(r.firstTicketErrorAt,new Date(end-51).toISOString());assert.equal(r.terminalWindowErrors,3);
  assert.equal(r.ticketPendingSamples,0);assert.equal(r.samples,16);
});

test('换包、换代、截短和坏行均不可静默给出正常结论',()=>{
  const {reader,marker}=fixture();let n=0;
  assert.throws(()=>checkAndroidLogin({...reader,version:()=>13017+n++}));
  let reads=0;assert.throws(()=>checkAndroidLogin({...reader,marker:()=>({...marker,endedAt:reads++})}));
  assert.throws(()=>checkAndroidLogin({...reader,marker:()=>({...marker,bootId:'other'})}));
  assert.throws(()=>checkAndroidLogin({...reader,prefix:(name,n)=>reader.prefix(name,n-1)}));
  assert.throws(()=>checkAndroidLogin({...reader,size:()=>300*1024**2}));
  const corrupt={...reader,prefix:(name,n)=>{const b=reader.prefix(name,n);if(name.startsWith('events')) b[n-2]=33;return b;}};
  assert.equal(checkAndroidLogin(corrupt).state,'review_needed');
});
