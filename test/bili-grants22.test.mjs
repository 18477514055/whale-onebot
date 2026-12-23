import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { startOwnedProtocol, readProtocolInput } from '../android/bili-protocol-host.mjs';
import { startBiliService } from '../src/platforms/bilibili/service.mjs';
import { processCommands, PENDING_COMMAND_FILE } from '../input/agent-app/src/features/bili-behavior/scheduler.mjs';

const selfId='611101';
const root=fileURLToPath(new URL('../android/app/src/com/whaleonebot/',import.meta.url));
const all={comment:true,like:true,favorite:true,coin:true,follow:true};
async function fixture(t, policy) {
  const token=randomUUID()+randomUUID(), requests=[];
  const client={identity:async()=>({user_id:selfId}), messages:assert.fail,sendText:assert.fail,
    request:async req=>{requests.push(req);return {rpid:'333'};}};
  const owned=await startOwnedProtocol({selfId,token,savedCookie:'offline',...policy},{openClient:async()=>client,startService:startBiliService,deviceId:randomUUID()});
  t.after(()=>owned.close());
  const call=async(action,params={})=>{
    const res=await fetch(`http://127.0.0.1:${owned.service.address.port}/`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({action,params})});
    return res.json();
  };
  const writes=(await call('bili_action_catalog')).data.filter(x=>x.write).map(x=>x.name).sort();
  const supported=(await call('get_supported_actions')).data;
  assert.ok(writes.every(name=>supported.includes(name)));
  return {call,writes,requests};
}

const cases=[
  ['comment','bili_send_comment',{oid:'1',message:'text',root:'111',parent:'222'},'parent','222'],
  ['like','bili_video_like',{aid:'1',like:true},'like',1],
  ['like','bili_comment_like',{aid:'1',rpid:'2',like:true},'action',1],
  ['favorite','bili_video_favorite',{aid:'1',media_id:'23',operation:'add'},'add_media_ids','23'],
  ['coin','bili_video_coin',{aid:'1',multiply:1},'select_like',0],
  ['follow','bili_relation_modify',{mid:'2',operation:'follow'},'act',1],
];
for(const [grant,action,params,field,expected] of cases) test(`grant ${grant} → guarded HTTP ${action} only`,async t=>{
  const {call,writes,requests}=await fixture(t,{writeGrants:{[grant]:true},allowAccountWrites:true});
  assert.deepEqual(writes,cases.filter(c=>c[0]===grant).map(c=>c[1]).sort());
  for (const [other,name,p] of cases) if(other!==grant)assert.equal((await call(name,p)).retcode,1403);
  assert.equal(requests.length,0);
  assert.equal((await call(action,params)).retcode,0);
  assert.equal(requests.length,1);assert.equal(requests[0].form[field],expected);
});

test('all five still exclude dynamic, submission, deletion, triple, private sends and reverse operations',async t=>{
  const {call,writes,requests}=await fixture(t,{writeGrants:all});
  assert.deepEqual(writes,cases.map(c=>c[1]).sort());
  for (const name of ['bili_dynamic_create','bili_article_submit','bili_comment_delete','bili_video_triple','bili_dm_send_text','bili_video_share','bili_favorite_folder_delete'])
    assert.equal((await call(name)).retcode,1403,name);
  for(const operation of ['unfollow','block','unblock','remove_follower','invalid'])
    assert.equal((await call('bili_relation_modify',{mid:'2',operation})).retcode,1403);
  assert.equal((await call('bili_video_favorite',{aid:'1',media_id:'2',operation:'remove'})).retcode,1403);
  assert.equal((await call('bili_comment_like',{aid:'1',rpid:'2',like:false})).retcode,1403);
  assert.equal((await call('bili_video_like',{aid:'1',like:false})).retcode,1403);
  assert.equal(requests.length,0);
  assert.equal((await call('bili_video_coin',{aid:'1',multiply:2,select_like:true})).retcode,0);
  assert.equal(requests[0].form.select_like,1);
});

test('coin cannot silently include a like; denied requests spend neither busy window nor upstream calls',async t=>{
  const {call,requests}=await fixture(t,{writeGrants:{coin:true,like:false}});
  for(const select_like of [true,1,'true',null])assert.equal((await call('bili_video_coin',{aid:'1',multiply:2,select_like})).retcode,1403);
  assert.equal(requests.length,0);
  assert.equal((await call('bili_video_coin',{aid:'1',multiply:1,select_like:false})).retcode,0);
  assert.equal(requests[0].form.select_like,0);
});

test('legacy broad grant still works; absent, empty or malformed per-action policies never grant additional writes',async t=>{
  const old=await fixture(t,{allowAccountWrites:true});
  assert.ok(old.writes.includes('bili_dynamic_create'));
  assert.equal((await old.call('bili_relation_modify',{mid:'2',operation:'unfollow'})).retcode,0);
  assert.equal(old.requests[0].form.act,2);
  for (const policy of [{},{writeGrants:{},allowAccountWrites:true}])assert.deepEqual((await fixture(t,policy)).writes,[]);
  for (const writeGrants of [null,[],{like:'true'},{post:true}])await assert.rejects(fixture(t,{writeGrants}),/Invalid Bilibili write grants/);
});

test('UTF-8 wire cap counts bytes across chunks, 200 entries per list, 201 fails before session access',async t=>{
  const exact=Buffer.from(JSON.stringify({s:'中'.repeat(5458)+'aa'}));
  assert.equal(exact.length,16384);
  assert.equal((await readProtocolInput([exact.subarray(0,7),exact.subarray(7)])).s.length,5460);
  await assert.rejects(readProtocolInput([exact,Buffer.from(' ')]),/configuration_too_large/);
  const ids=Array.from({length:200},(_,i)=>String(9007199254740000+i));
  const service=await fixture(t,{dmAllowUids:ids,dmDenyUids:ids,writeGrants:{}});assert.deepEqual(service.writes,[]);
  for(const key of ['dmAllowUids','dmDenyUids'])await assert.rejects(startOwnedProtocol({selfId,token:'x'.repeat(48),savedCookie:'offline',[key]:[...ids,'2']},{openClient:assert.fail}),/invalid_dm_list/);
});

const sdk=process.env.ANDROID_HOME||process.env.ANDROID_SDK_ROOT||(process.env.LOCALAPPDATA&&path.join(process.env.LOCALAPPDATA,'Android/Sdk'));
const sources=sdk&&path.join(sdk,'sources');
const jsonDir=sources&&fs.existsSync(sources)&&fs.readdirSync(sources).sort().reverse().map(s=>path.join(sources,s,'org/json')).find(p=>fs.existsSync(path.join(p,'JSONObject.java')));

test('Android saved-policy migration, confirmation, real Java pipe projection → Node dispatcher',{skip:!jsonDir},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bili-grants-'));t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const control=fs.readFileSync(path.join(root,'BiliProtocolControl.java'),'utf8');
  const methods=control.slice(control.indexOf('private static final int MAX_WIRE_BYTES'),control.indexOf('private static void launch('));
  const files={
    'UnsupportedAppUsage.java':'package android.compat.annotation; public @interface UnsupportedAppUsage {}',
    'SystemApi.java':'package android.annotation; public @interface SystemApi { enum Client {MODULE_LIBRARIES} Client client(); }',
    'NonNull.java':'package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface NonNull {}',
    'Nullable.java':'package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface Nullable {}',
    'Context.java':`package android.content; public class Context {public static final int MODE_PRIVATE=0; public final SharedPreferences sp=new SharedPreferences();public SharedPreferences getSharedPreferences(String n,int m){return sp;}}`,
    'SharedPreferences.java':`package android.content;public class SharedPreferences extends java.util.HashMap<String,String>{public SharedPreferences edit(){return this;}public void apply(){}public SharedPreferences putString(String k,String v){put(k,v);return this;}public String getString(String k,String v){return getOrDefault(k,v);}}`,
    'BiliRuntime.java':`package com.whaleonebot.ui;public class BiliRuntime {public static void publish(Object... unused){} public static boolean ownsBehavior(String a,String b){return true;}}`,
    'Check.java':`import org.json.*;import android.content.Context;import java.io.*;import java.util.*;import java.nio.charset.StandardCharsets;import com.whaleonebot.ui.BiliSettings;
      public class Check {
        static class Run{boolean enrollment,interactive;String self="611101",peer="",token="",botId="bot",bindingId="slot";}
        static class BiliSystemResolver{String name;}
        static class Pipe extends Process {ByteArrayOutputStream wire=new ByteArrayOutputStream();public OutputStream getOutputStream(){return wire;}public InputStream getInputStream(){return null;}public InputStream getErrorStream(){return null;}public int waitFor(){return 0;}public int exitValue(){return 0;}public void destroy(){}}
        ${methods}
        public static void main(String[] a)throws Exception{
          Context ctx=new Context();Run r=new Run();
          JSONObject defaults=BiliSettings.get(ctx,"bot","slot");
          assert !BiliSettings.legacyWrites(defaults)&&!defaults.getBoolean("write.reviewBeforeSend");
          assert !BiliSettings.writeGrants(defaults).getBoolean("comment");
          String old=new JSONObject().put("write.enabled",true).put("keep",17).toString();ctx.sp.put("bot::slot",old);
          JSONObject p=BiliSettings.get(ctx,"bot","slot");assert BiliSettings.legacyWrites(p)&&p.getBoolean("write.reviewBeforeSend");
          Pipe broad=new Pipe();writeInput(ctx,broad,r,null,null,null);assert new JSONObject(broad.wire.toString("UTF-8")).getBoolean("allowAccountWrites");
          try {BiliSettings.put(ctx,"bot","slot",p);throw new AssertionError();}catch(IllegalStateException expected){}
          assert ctx.sp.get("bot::slot").equals(old);
          p.put("write.confirmMigration",true).put("dm.enabled",true).put("dm.maxPerDay",0);
          for(String action:new String[]{"like","favorite","coin","follow"})p.put("write."+action+"Enabled",false);
          BiliSettings.put(ctx,"bot","slot",p);p=BiliSettings.get(ctx,"bot","slot");
          assert !BiliSettings.legacyWrites(p)&&!p.has("write.confirmMigration")&&p.getInt("keep")==17;
          Pipe out=new Pipe();writeInput(ctx,out,r,null,null,null);System.out.print(out.wire.toString("UTF-8"));
          Pipe tooBig=new Pipe();try{writeInput(ctx,tooBig,r,String.join("",Collections.nCopies(6000,"中")),null,null);throw new AssertionError();}catch(ConfigException expected){assert tooBig.wire.size()==0;}
          JSONArray ids=new JSONArray();for(int i=0;i<201;i++)ids.put("123");p.put("dm.allowUids",ids);BiliSettings.put(ctx,"bot","slot",p);
          try{writeInput(ctx,new Pipe(),r,null,null,null);throw new AssertionError();}catch(ConfigException expected){}
        }
      }`,
  };
  for(const [name,content] of Object.entries(files))fs.writeFileSync(path.join(dir,name),content);
  const json=fs.readdirSync(jsonDir).filter(n=>n.endsWith('.java')).map(n=>path.join(jsonDir,n));
  execFileSync('javac',['--release','8','-Xlint:-options','-encoding','UTF-8','-d','.',...json,...Object.keys(files),path.join(root,'ui/BiliSettings.java')],{cwd:dir});
  const wire=await readProtocolInput([execFileSync('java',['-ea','-cp','.','Check'],{cwd:dir})]);
  assert.equal(wire.allowDmReply,true);assert.equal(wire.allowAccountWrites,undefined);
  const service=await fixture(t,{writeGrants:wire.writeGrants,allowDmReply:wire.allowDmReply});
  assert.deepEqual(service.writes,['bili_dm_send_text','bili_send_comment']);
  assert.equal((await service.call('bili_video_coin',{aid:'1',multiply:1})).retcode,1403);
  assert.equal((await service.call('bili_send_comment',{oid:'1',message:'hello'})).retcode,0);
});

test('approval and rejection check command and draft ownership before dispatch',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bili-cmd-'));t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const owner={accountId:selfId,bindingId:'slot',botId:'bot'}, commands=[], records=[], calls=[];
  for (const action of ['approve','reject']) {
    for (const field of Object.keys(owner)) commands.push({...owner,id:'valid',action,[field]:'another'});
    commands.push({...owner,id:'foreign',action},{...owner,id:'valid',action});
  }
  fs.writeFileSync(path.join(dir,PENDING_COMMAND_FILE),commands.map(row=>JSON.stringify(row)).join('\n'));
  await processCommands(dir,{quota:{accountId:selfId},config:{...owner,selfId},listPending:async()=>[
    {...owner,id:'foreign',accountId:'77777'},{...owner,id:'valid'}],
    approve:id=>{calls.push(['approve',id]);return {ok:true,rpid:'222'};},
    reject:id=>{calls.push(['reject',id]);return {ok:true};}},row=>records.push(row));
  assert.deepEqual(calls,[['approve','valid'],['reject','valid']]);
  assert.equal(records.filter(row=>row.kind==='comment_blocked').length,8);
});
