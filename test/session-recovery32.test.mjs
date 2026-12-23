import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {openOwnedBiliClient} from '../src/platforms/bilibili/authorized-client.mjs';
import {startOwnedProtocol} from '../android/bili-protocol-host.mjs';
import {NativeBridge} from '../src/bridge/native-bridge.mjs';

test('Android: overlapping wake, stale login, ticket in flight, degraded status, no transport changes',async()=>{
  const text=readFileSync('android/container-bot.mjs','utf8');
  const begin=text.indexOf('let pendingGentleSync ='), end=text.indexOf('const login = w.NodeIKernelLoginService',begin);
  assert.ok(begin>0 && end>begin);const wait=Promise.withResolvers(),calls=[];
  const bridge={attached:true,probeDegraded:true,msfDisconnected:true,msf:{getMsfStatus:()=>2,online:()=>calls.push('online')},
    session:{switchToBackGround:()=>calls.push('back'),switchToFront:()=>calls.push('front'),setOnNetworkChanged:()=>calls.push('net')},
    msg:{startMsgSync:()=>{calls.push('sync');return wait.promise;}},wakeSession:NativeBridge.prototype.wakeSession};
  let count=0;
  const ctx=vm.createContext({state:{loginSegmentId:'one'},originalChat:bridge,authenticated:true,finished:false,ssoStorm:{snapshot:()=>({count})}});
  vm.runInContext(text.slice(begin,end),ctx);
  const first=ctx.gentleSessionSync();assert.equal(await ctx.gentleSessionSync(),null);
  ctx.state.loginSegmentId='two';wait.resolve();assert.equal(await first,null);
  count=1;assert.equal(await ctx.gentleSessionSync(),null);assert.deepEqual(calls,['sync']);
  count=0;assert.deepEqual((await ctx.gentleSessionSync()).invoked,['msg.startMsgSync']);
  ctx.state.terminalEvidence={};assert.equal(await ctx.gentleSessionSync(),null);assert.deepEqual(calls,['sync','sync']);
});

const ok=data=>Response.json({code:0,data});
const profile=()=>ok({isLogin:true,mid:123,uname:'fixture'});
const key='0'.repeat(32);
const generate=()=>ok({qrcode_key:key,url:`https://account.bilibili.com/h5/account-h5/auth/scan-web?navhide=1&callback=close&qrcode_key=${key}&from=`});
const approved=(token='new-fixture')=>()=>Response.json({code:0,data:{code:0,refresh_token:token}},
  {headers:['SESSDATA=stub','bili_jct=stub'].map(c=>['set-cookie',c+'; Domain=.bilibili.com; Path=/'])});
const temporary=()=>new Response('',{status:503});
function run(sequence){
  const frames=[],paths=[];let now=0,qr=0,saved=0;
  const deps={now:()=>now,wait:async ms=>{now+=ms;},fetchImpl:async(url,opts)=>{
    paths.push(new URL(url).pathname.split('/').at(-1));assert.equal(opts.method,'GET');return sequence.shift()();}};
  const launch=startOwnedProtocol({selfId:'123',token:'x'.repeat(43),interactive:true,refreshMeta:{refreshToken:'stale-fixture'}},
    {openClient:opt=>openOwnedBiliClient(opt,deps),startService:async({client})=>{await client.identity();return {close:async()=>{}};},
     onQr:()=>qr++,onPersist:()=>saved++,onRefreshMeta:m=>frames.push(m.refreshToken??null)});
  return {launch,frames,paths,counts:()=>[qr,saved]};
}
test('B 站：重扫码 → 同码暂错 → 核验 → 首次维护，不丢票据也不沿用旧票据',async()=>{
  for(const token of ['new-fixture','']){
    const x=run([generate,()=>ok({code:86090}),temporary,approved(token),profile,()=>ok({b_3:'example-333',b_4:'example-444'}),()=>ok({refresh:false})]);
    const host=await x.launch;try{
      const result=await host.maintainSession();assert.deepEqual(x.counts(),[1,1]);
      assert.equal(result.reason,token?'not_needed':'no_refresh_token');assert.deepEqual(x.frames,token?[token,token]:[null]);
      assert.deepEqual(x.paths,['generate','poll','poll','poll','nav','spi',...(token?['info']:[])]);
    }finally{await host.close();}
  }
});
test('B 站：各阶段失败只给固定阶段，不重放批准、不落盘、不泄漏',async()=>{
  for(const [seq,phase] of [[[temporary],'qr_generate'],[[generate,temporary,temporary],'qr_poll'],
      [[generate,()=>ok({code:86090}),()=>new Response('',{status:429})],'qr_scanned'],
      [[generate,()=>ok({code:0})],'qr_session'],[[generate,approved(),temporary],'qr_identity'],
      [[generate,approved(),()=>ok({isLogin:true,mid:456,uname:'wrong'})],'qr_identity_mismatch']]){
    const n=seq.length,x=run(seq);await assert.rejects(x.launch,e=>e.phase===phase && e.message==='Bilibili authorization failed' && !JSON.stringify(e).includes('fixture'));
    assert.equal(x.paths.length,n);assert.equal(x.counts()[1],0);assert.deepEqual(x.frames,[]);
  }
});
test('B 站：心跳仅瞬时网络故障可复核一次，拒绝、限流不重试',async()=>{
  for(const [extra,result,checks] of [[[temporary,profile],'verified',2],[[temporary,temporary],'network_error',2],
    [[()=>Response.json({code:-101})],'reauth_required',1],[[()=>new Response('',{status:429})],'disconnected',1]]){
    const x=run([generate,approved(),profile,...extra]);const host=await x.launch;let waits=0;
    try{assert.equal(await host.checkSession({waitForNetwork:async()=>{waits++;}}),result);assert.equal(waits,checks-1);
      assert.deepEqual(x.counts(),[1,1]);assert.equal(x.paths.length,3+checks);
    }finally{await host.close();}
  }
});
