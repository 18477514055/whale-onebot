import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {loadBot} from '../input/agent-app/src/binding-supervisor.mjs';
import {managedInstance} from '../input/agent-app/src/core/managed-binding.js';
import {processCommands} from '../input/agent-app/src/features/bili-behavior/scheduler.mjs';

const repo = fileURLToPath(new URL('../',import.meta.url));
const pkg = path.join(repo,'android/app/src/com/whaleonebot');
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
  (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA,'Android/Sdk'));
const sources = sdk && path.join(sdk,'sources');
const jsonDir = sources && fs.existsSync(sources) && fs.readdirSync(sources).sort().reverse()
  .map(v=>path.join(sources,v,'org/json')).find(d=>fs.existsSync(path.join(d,'JSONObject.java')));

// Run Android org.json and the actual registry, settings, file channel and resource
// mount. Only the framework boundary is fake. No session store or process starts.
const fixture = {
  'UnsupportedAppUsage.java':'package android.compat.annotation; public @interface UnsupportedAppUsage {}',
  'SystemApi.java':'package android.annotation; public @interface SystemApi { enum Client {MODULE_LIBRARIES} Client client(); }',
  'NonNull.java':'package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface NonNull {}',
  'Nullable.java':'package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface Nullable {}',
  'SharedPreferences.java':`package android.content;
    public class SharedPreferences extends java.util.HashMap<String,String> {
      public SharedPreferences edit(){return this;}
      public SharedPreferences putString(String k,String v){put(k,v);return this;}
      public String getString(String k,String d){return getOrDefault(k,d);}
      public void apply(){}
    }`,
  'Context.java':`package android.content;
    import java.io.*;
    public class Context {
      public static final int MODE_PRIVATE=0;
      public final SharedPreferences prefs=new SharedPreferences();
      public SharedPreferences getSharedPreferences(String name,int mode){return prefs;}
      public File getFilesDir(){try{return new File("files").getCanonicalFile();}catch(IOException e){throw new AssertionError(e);}}
      public File getCacheDir(){throw new AssertionError();}
      public String getPackageName(){return "fixture";}
      public Context getPackageManager(){return this;}
      public Context getPackageInfo(String s,int flags){return this;}
      public long getLongVersionCode(){return 22;}
      public Context getAssets(){return this;}
      public String[] list(String name){return new File("assets",name).list();}
      public InputStream open(String name)throws IOException{return new FileInputStream(new File("assets",name));}
    }`,
  'RemoteBridge.java':`package com.whaleonebot.ui;
    class RemoteBridge {static boolean remote; static boolean isRemote(){return remote;}}`,
  'DouyinSessionStore.java':`package com.whaleonebot;
    public class DouyinSessionStore {
      public static class Summary { public boolean saved,verified,hasSessionId; public long savedAt,lastCheckAt;
        public int cookieFieldCount; public String uid,nickname,state,lastError; }
      public static Summary summary(Object... args){throw new AssertionError();}
      public static boolean save(Object... args){throw new AssertionError();}
      public static boolean forget(Object... args){throw new AssertionError();}
    }`,
  'CoreInstaller.java':`package com.whaleonebot.install; import java.io.File;
    public class CoreInstaller {
      public static File active(File f,String id){throw new AssertionError();}
      public static File environmentForApp(File f,File a){throw new AssertionError();}
    }`,
  'Mount.java':`package com.whaleonebot; import java.io.*;
    class InstalledRuntimeHost {
      static boolean valid(String id){throw new AssertionError();}
      static boolean owner(File f,String b,String c){throw new AssertionError();}
      static File data(File f,String core){throw new AssertionError();}
    }
    class ContainerService {static ProcessBuilder containerBuilder(File f,String s){throw new AssertionError();}}
    public class Mount {
      public static void main(String[] args)throws Exception {
        android.content.Context ctx=new android.content.Context();
        ProcessBuilder p=new ProcessBuilder("fixture","-r","readonly-root");
        ManagedBiliHost.mountProtocol(ctx,p);
        String mount=new File(ctx.getFilesDir(),"managed-adapters/bili/runtime-22").getCanonicalPath();
        if(!p.command().equals(java.util.Arrays.asList("fixture","-b",mount+":/opt/whale/bili-protocol/src/platforms/bilibili","-r","readonly-root")))throw new AssertionError();
      }
    }`,
  'Check.java':String.raw`package com.whaleonebot.ui;
    import android.content.Context;
    import org.json.JSONObject;
    import java.io.*;
    import java.nio.file.*;
    import java.util.*;
    public class Check {
      static Context ctx=new Context(); static File files=ctx.getFilesDir();
      static void ok(boolean value,String label){if(!value)throw new AssertionError(label);}
      static String read(File f)throws Exception{return new String(Files.readAllBytes(f.toPath()),"UTF-8");}
      static void write(File f,String s)throws Exception{Files.write(f.toPath(),s.getBytes("UTF-8"));}
      static File file(File dir,String name){return new File(dir,name);}
      static File pending(File dir){return file(dir,"bili-library/pending.jsonl");}
      static String row(String id,String uid,long t)throws Exception{
        return new JSONObject().put("id",id).put("accountId",uid).put("createdAt",t).put("status","pending").toString()+"\n";
      }
      public static void main(String[] args)throws Exception {
        BotRegistry.init(files);
        if(args[0].equals("dy")){
          DouyinSettings.Config cfg=DouyinSettings.loadConfig(files,"one");
          ok(!cfg.browseEnabled && cfg.actions.size()==6 && new HashSet<>(cfg.actions.values()).equals(Collections.singleton("require_approval")),"defaults");
          ok(!file(files,"douyin-config").exists() && DouyinSettings.listCandidates(files,"one").isEmpty(),"passive read");
          String url="https://www.douyin.com/video/1234567890123456789";
          ok(DouyinSettings.enqueueCandidate(files,"one",url) && DouyinSettings.enqueueCandidate(files,"one",url),"enqueue");
          ok(DouyinSettings.listCandidates(files,"one").equals(Collections.singletonList(url)) && DouyinSettings.listCandidates(files,"two").isEmpty(),"candidate isolation");
          ok(!DouyinSettings.sessionSummary(files,"one").verified && !file(files,"douyin-config").exists(),"candidate is not a session");
          return;
        }
        if(args[0].equals("old")){
          File dir=file(files,"rootfs/agent/data");
          ok(BiliRuntime.ownsBehavior("old","first") && !BiliRuntime.ownsBehavior("old","second") && !BiliRuntime.ownsBehavior("other","first"),"legacy primary only");
          ok(BiliRuntime.publish(ctx,"old","first")==0 && !dir.exists(),"no implicit creation");
          ok(dir.mkdirs() && BiliRuntime.publish(ctx,"old","first")==1,"legacy publish");
          JSONObject cfg=new JSONObject(read(file(dir,BiliRuntime.CONFIG_FILE)));
          ok(cfg.getString("behaviorOwner").equals("worker") && cfg.getString("selfId").equals("101"),"legacy owner");
          String dummy=UUID.randomUUID().toString();
          ok(BiliRuntime.publishProtocol(ctx,"old","first","101",14000,dummy),"legacy endpoint");
          File grant=file(dir,BiliRuntime.PROTOCOL_FILE);String original=read(grant);
          ok(!BiliRuntime.publishProtocol(ctx,"old","first","102",14001,dummy) && BiliRuntime.publish(ctx,"other","first")==0,"reject mismatched uid and secondary bot");
          BiliRuntime.clearSlot(ctx,"old","second");BiliRuntime.clearProtocol(ctx,"other");
          ok(original.equals(read(grant)),"foreign clear");BiliRuntime.clearSlot(ctx,"old","first");ok(!grant.exists(),"owner clear");
          ok(pending(dir).getParentFile().mkdirs(),"legacy library");
          write(pending(dir),row("foreign","102",1)+row("unattributed",null,2)+row("own","101",3));
          ok(BiliRuntime.pendingComments(ctx,"old").size()==1 && !BiliRuntime.commandPending(ctx,"old","approve","foreign")
             && !BiliRuntime.commandPending(ctx,"old","reject","unattributed"),"legacy worker cannot inherit another account's draft");
          return;
        }
        File a=new File(args[1]), b=new File(args[2]);
        if(args[0].equals("unowned")){
          ok(BiliRuntime.publish(ctx,"bot","a")==0 && BiliRuntime.publish(ctx,"bot","b")==0,"unclaimed or foreign worker");return;
        }
        ok(BiliRuntime.dataDirs(ctx,"bot").equals(Arrays.asList(a,b)),"supervisor directories");
        ok(!BiliRuntime.ownsBehavior("bot","external") && !BiliRuntime.ownsBehavior("bot","dy"),"exclude external and non-Bili");
        if(args[0].equals("read")){
          List<JSONObject> events=BiliRuntime.actionRecords(ctx,"bot");
          ok(BiliRuntime.pendingComments(ctx,"bot").size()==1 && events.size()==7,"read dashboard files");
          String[] expected={"skip","fail","unknown","record","ok","pending","ok"};
          for(int i=0;i<expected.length;i++)ok(expected[i].equals(events.get(i).getString("result")),"event result "+i);
          ok(BiliActionLog.todayCounts(ctx,"bot").get("dm")==1 && BiliActionLog.todayCounts(ctx,"bot").get("comment")==1,"only confirmed events count");
          ok(!BiliActionLog.resultLabel("unknown").equals(BiliActionLog.resultLabel("ok")),"unknown not success");
          ok(BiliRuntime.compose(ctx,"bot","a").getString("selfId").equals("201"),"compose in memory");
          return;
        }
        if(args[0].equals("remote")){
          String snapshot=BotRegistry.exportLocalSnapshotJson();
          for(int mode=0;mode<2;mode++){
            RemoteBridge.remote=mode==0;
            if(mode==1){BotRegistry.enterRemoteMode("peer");ok(BotRegistry.applyRemoteSnapshot("peer",snapshot),"projection");}
            ok(BiliRuntime.dataDirs(ctx,"bot").isEmpty() && BiliRuntime.pendingComments(ctx,"bot").isEmpty() && BiliRuntime.compose(ctx,"bot","a").length()==0,"remote reads blocked");
            ok(BiliRuntime.publish(ctx,"bot","a")==0 && BiliRuntime.disable(ctx,"bot")==0 && !BiliRuntime.commandPending(ctx,"bot","approve","draft"),"remote writes blocked");
            BiliRuntime.clearProtocol(ctx,"bot");
          }
          return;
        }
        if(args[0].equals("config")){
          File ca=file(a,BiliRuntime.CONFIG_FILE),cb=file(b,BiliRuntime.CONFIG_FILE);
          BiliSettings.put(ctx,"bot","a",new JSONObject().put("risk.maxPerHour",3));String original=read(ca);
          BiliSettings.put(ctx,"bot","b",new JSONObject().put("risk.maxPerHour",9));
          JSONObject cfg=new JSONObject(read(cb));
          ok(original.equals(read(ca)) && cfg.getString("bindingId").equals("b") && cfg.getString("selfId").equals("202") && cfg.getString("behaviorOwner").equals("managed") && cfg.getInt("risk.maxPerHour")==9,"settings by slot");
          ok(BiliRuntime.publishProtocol(ctx,"bot","b","202",14002,UUID.randomUUID().toString()) && !file(b,BiliRuntime.PROTOCOL_FILE).exists(),"no duplicate bearer");
          return;
        }
        String one=row("same","201",1), two=row("same","202",2);
        write(pending(a),one+row("stale","202",3));write(pending(b),two);
        List<JSONObject> rows=BiliRuntime.pendingComments(ctx,"bot");
        ok(rows.size()==2 && rows.get(0).getString("bindingId").equals("b"),"only correctly owned drafts, newest first");
        String key=rows.get(0).getString("decisionKey");
        ok(!BiliRuntime.commandPending(ctx,"bot","approve","same") && !BiliRuntime.commandPending(ctx,"bot","reject","stale"),"ambiguous and foreign drafts");
        write(pending(b),"");ok(!BiliRuntime.commandPending(ctx,"bot","approve",key),"stale click must not retarget");
        write(pending(b),two);ok(BiliRuntime.commandPending(ctx,"bot","reject",key),"bound reject");
        write(pending(a),row("unique","201",4));ok(BiliRuntime.commandPending(ctx,"bot","approve","unique"),"unique legacy command");
      }
    }`
};

const slot = (id,accountId)=>({id,accountId,platform:'bilibili'});
const legacy = {schemaVersion:2,bots:[{id:'old',bindings:[slot('empty',''),slot('first','101'),slot('second','102')]},
  {id:'other',bindings:[slot('first','103')]}]};
const registry = {schemaVersion:3,coreInstances:[{id:'core',kind:'builtin',legacy:false,version:'1'}],
  bots:[{id:'bot',coreInstanceId:'core',bindings:[slot('a','201'),slot('b','202'),
    {...slot('external','203'),httpUrl:'http://127.0.0.1:17001'}, {id:'dy',platform:'douyin',accountId:'204'}]}]};

function prepare(files, binding, marked) {
  const instance=path.join(files,'rootfs/opt/whale/instance-data/core'), dir=path.join(instance,'channels',binding.id,'bot');
  fs.mkdirSync(dir,{recursive:true});
  const config=path.join(instance,'config.json'), manifest=path.join(dir,'fixture.json');
  fs.writeFileSync(config,'{}');
  fs.writeFileSync(manifest,JSON.stringify({version:1,botId:'bot',bindings:[{id:binding.id,platform:'bilibili',selfId:binding.accountId,
    httpUrl:'http://127.0.0.1:14000',wsUrl:'ws://127.0.0.1:14001',consolePort:14002,tokenEnv:'WHALE_BINDING_TOKEN_TEST'}]}));
  const {env}=loadBot(manifest,{QQ_AGENT_BOT_CONFIG:config,QQ_AGENT_INSTANCE_ROOT:instance,WHALE_BINDING_TOKEN_TEST:'fixture-only'}).rows[0];
  if (marked) {
    managedInstance(env);
    fs.mkdirSync(path.join(env.QQ_AGENT_DATA_DIR,'bili-library'));
  } else fs.mkdirSync(env.QQ_AGENT_DATA_DIR,{recursive:true});
  return env.QQ_AGENT_DATA_DIR;
}

test('Android offline runtime integration', {skip:jsonDir ? false : 'requires Android SDK sources/org/json'}, async t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'whale-host22-')));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  for(const [name,text] of Object.entries(fixture)) fs.writeFileSync(path.join(tmp,name),text);
  const json=fs.readdirSync(jsonDir).filter(f=>f.endsWith('.java')).map(f=>path.join(jsonDir,f));
  const ui=['BotRegistry','BotStore','CoreInventory','RuntimeUiLink','BiliRuntime','BiliSettings','DouyinSettings','BiliActionLog'];
  execFileSync('javac',['--release','8','-Xlint:-options','-encoding','UTF-8','-d','.',...json,...Object.keys(fixture),
    ...ui.map(n=>path.join(pkg,'ui',n+'.java')),path.join(pkg,'ManagedBiliHost.java')],{cwd:tmp,stdio:'inherit',timeout:30000});
  function run(cwd,main,...args){execFileSync('java',['-cp',tmp,'com.whaleonebot.'+main,...args],{cwd,stdio:'inherit',timeout:10000});}
  for(const [mode,label] of Object.entries({old:'legacy primary only',config:'real supervisor paths and saved per-binding settings',
    unowned:'unclaimed and foreign worker remain unchanged',read:'dashboard reads leave worker files unchanged',remote:'remote projections cannot read or overwrite local data',
    pending:'review decision remains bound to its original slot',dy:'Douyin approval defaults and candidate queue only'})) {
    await t.test(label,async()=>{
      const cwd=path.join(tmp,mode), files=path.join(cwd,'files'); fs.mkdirSync(files,{recursive:true});
      fs.writeFileSync(path.join(files,'bots.json'),JSON.stringify(mode==='old'?legacy:registry));
      const dirs=['old','dy'].includes(mode)?[]:registry.bots[0].bindings.slice(0,2).map(b=>prepare(files,b,mode!=='unowned'));
      if(mode==='unowned')fs.writeFileSync(path.join(dirs[1],'.whale-binding'),JSON.stringify(['bot','b','bilibili','201']));
      if(mode==='remote'||mode==='read') {
        fs.writeFileSync(path.join(dirs[0],'bili-library/pending.jsonl'),'{"id":"draft","accountId":"201","status":"pending"}\n');
        fs.writeFileSync(path.join(dirs[0],'bili-actions.jsonl'),['blocked','dm_reply_failed','dm_reply_unknown','dm_received','dm_replied','comment_queued','comment_sent'].map((kind,i)=>JSON.stringify({at:Date.now()+i,kind,action:'bili_dm_inbox'})).join('\n'));
        fs.writeFileSync(path.join(dirs[0],'bili-behavior.json'),'sentinel');
        fs.writeFileSync(path.join(dirs[0],'bili-protocol.json'),'sentinel');
      }
      const snapshot=()=>fs.readdirSync(files,{recursive:true}).sort().map(name=>{
        const f=path.join(files,name);return [name,fs.statSync(f).isFile()?fs.readFileSync(f,'utf8'):null];
      });
      const before=snapshot();run(cwd,'ui.Check',mode,...dirs);
      if(['remote','read','unowned'].includes(mode))assert.deepEqual(snapshot(),before);
      if(mode==='pending') {
        const calls=[];
        for(const dir of dirs)await processCommands(dir,{approve:id=>calls.push(['approve',dir,id]),reject:id=>calls.push(['reject',dir,id])},()=>{});
        assert.deepEqual(calls,[['approve',dirs[0],'unique'],['reject',dirs[1],'same']]);
      }
    });
  }
  await t.test('real mount copies the Bili protocol module tree without changing the core',async()=>{
    const build=fs.readFileSync(path.join(repo,'android/build.ps1'),'utf8');
    assert.match(build,/\$biliTree = Join-Path \$assetsDir 'bili-runtime'/);
    assert.ok(/Get-ChildItem -File -Recurse -Filter '?\*\.mjs'? -Path \$biliSource/.test(build));
    const src=path.join(repo,'src/platforms/bilibili'), dst=path.join(tmp,'assets/bili-runtime');
    const names=fs.readdirSync(src,{recursive:true}).filter(n=>n.endsWith('.mjs') && !n.endsWith('.test.mjs') && n!=='cli.mjs');
    for(const name of names){fs.mkdirSync(path.dirname(path.join(dst,name)),{recursive:true});fs.copyFileSync(path.join(src,name),path.join(dst,name));}
    run(tmp,'Mount');
    const mount=path.join(tmp,'files/managed-adapters/bili/runtime-22');
    for(const name of names)assert.deepEqual(fs.readFileSync(path.join(mount,name)),fs.readFileSync(path.join(src,name)),name);
    // Emulate only the shared core dependencies, using the installed ws module.
    const shared=path.resolve(mount,'../..');
    for(const name of ['transport/server.mjs','segments.mjs']){
      fs.mkdirSync(path.dirname(path.join(shared,name)),{recursive:true});fs.copyFileSync(path.join(repo,'src',name),path.join(shared,name));
    }
    const ws=path.join(tmp,'node_modules/ws'), entry=JSON.stringify(import.meta.resolve('ws'));
    fs.mkdirSync(ws,{recursive:true});
    fs.writeFileSync(path.join(ws,'package.json'),JSON.stringify({type:'module',exports:'./index.js'}));
    fs.writeFileSync(path.join(ws,'index.js'),`export * from ${entry}; export {default} from ${entry};`);
    const module=name=>import(pathToFileURL(path.join(mount,name)).href);
    assert.equal(typeof (await module('service.mjs')).startBiliService,'function');
    const {createAccountActions}=await module('account-actions.mjs');
    const actions=createAccountActions({client:{request:assert.fail},selfId:'201',allowWrites:false,allowDmReply:false});
    assert.ok(actions.names().includes('bili_dm_inbox') && !actions.names().includes('bili_send_comment'));
  });
});
