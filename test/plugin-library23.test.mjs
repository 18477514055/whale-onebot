import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkLibraryArchive, registerPluginRoutes } from '../input/agent-app/src/console/routes/plugins.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const ui = 'android/app/src/com/whaleonebot/ui/';
const read = name => fs.readFileSync(path.join(root, ui + name + '.java'), 'utf8');
const library = read('PluginLibraryScreen');
const screen = read('PluginsScreen');
const digest = 'a'.repeat(64);
const broken = '0d5c0b3f6a7de6040128eee12c9219f352295e64b1f7783eeca28bd08c3f2f58';
const hit = { id:'demo', name:'Demo', version:'1.0.0', compatible:true, sha256:digest, source:'Local', url:'https://fixture.invalid/demo' };
const request = { id:hit.id, expectedSha256:digest, expectedVersion:hit.version, expectedSource:hit.source, confirm:true };

// Stop at the boundary immediately before download. No worker, package, network or account access.
function routes(t) {
  const base = path.join(root, '.tmp/b3a6-plugins');
  fs.mkdirSync(base,{recursive:true});
  const dataDir = fs.mkdtempSync(path.join(base,'route-'));
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}));
  const handlers = new Map();
  const state = {index:{plugins:[hit]},config:{},installed:[],revoked:[],downloads:0,account:'42'};
  const noop = () => {};
  registerPluginRoutes({add(method,uri,fn){handlers.set(method + ' ' + uri,fn);}}, {
    json:(_,status,body)=>({status,body}),readBody:async req=>req,getConfig:()=>({plugins:state.config}),
    updateConfig:()=>assert.fail('must not grant'),log:noop,dataDir,hostVersion:'0.9.13',pluginLog:noop,
    auditWrite:()=>assert.fail('must not install'),loadIndex:async()=>state.index,invalidateIndex:noop,
    pluginRegistry:{platform:'qq',getAccountId:()=>state.account,getIndexRevoked:()=>state.revoked,list:()=>({plugins:state.installed})},
    mirrorConfig:()=>{state.downloads++; throw Object.assign(new Error('dry boundary'),{code:'DRY'});}
  });
  state.get = ()=>handlers.get('GET /api/plugins/index')({},{});
  state.host = ()=>handlers.get('GET /api/plugins')({},{});
  state.toggle = body=>handlers.get('POST /api/plugins/toggle')(body,{});
  state.post = (body=request)=>handlers.get('POST /api/plugins/install')(body,{});
  return state;
}

test('library route requires confirmation, rejects changed bytes, stale index, forced or manual URL mode', async t => {
  const state = routes(t);
  const {body} = await state.get();
  assert.equal(body.pinnedInstall,true); assert.equal(body.stale,false);
  for (const patch of [{confirm:false},{expectedVersion:''},{expectedSha256:''},{expectedSha256:42},{url:hit.url},{sha256:digest},{force:true},{allowIndexMismatch:true}]) {
    assert.equal((await state.post({...request,...patch})).status,400);
  }
  for (const patch of [{expectedSha256:'b'.repeat(64)},{expectedSource:'Changed'},{expectedVersion:'1.0.1'}]) {
    assert.equal((await state.post({...request,...patch})).status,409);
  }
  state.index.stale=true; assert.equal((await state.get()).body.stale,true);
  assert.equal((await state.post()).status,409);
  state.index={plugins:[hit,hit]}; assert.equal((await state.post()).status,409);
  state.index={plugins:[{...hit,compatible:false}]}; assert.equal((await state.post()).status,409);
  state.index={plugins:[]}; assert.equal((await state.post()).status,404);
  assert.equal(state.downloads,0);
  state.index={plugins:[hit]};
  assert.equal((await state.post()).body.code,'DRY');
  assert.equal((await state.post({id:hit.id})).body.code,'DRY');
  assert.equal(state.downloads,2);
});

test('library pin cannot inherit grants, replace an installation, ignore scope/revocations or select known incomplete bytes', async t => {
  const state=routes(t);
  for (const config of [{enabledIds:['demo']},{revoked:['demo@v1.0']},{revoked:['demo']},
    {scopes:{demo:{chatKeys:[]}}},{scopes:{demo:{platforms:['bilibili']}}},{scopes:{demo:{accountIds:['43']}}}]) {
    state.config=config; assert.equal((await state.post()).status,409);
  }
  state.config={}; state.installed=[{id:'demo',installed:true}]; assert.equal((await state.post()).status,409);
  state.installed=[]; state.revoked=['demo@1.0.0+build'];
  assert.equal((await state.get()).body.plugins[0].compatible,false);
  assert.equal((await state.post()).status,409);
  state.revoked=[];
  for (const patch of [{revoked:true},{revokedVersions:['1.0']},{sha256:broken}]) {
    state.index.plugins=[{...hit,...patch}];
    assert.equal((await state.get()).body.plugins[0].compatible,false);
    assert.equal((await state.post({...request,expectedSha256:patch.sha256 || digest})).status,409);
  }
  assert.equal(state.downloads,0);
});

// Synthetic metadata block only, no executable or package is saved, installed or started.
function manifestBlock(manifest) {
  const bytes=Buffer.from(JSON.stringify(manifest));
  const header=Buffer.alloc(512);
  header.write('plugin.json'); header.write(bytes.length.toString(8).padStart(11,'0'),124);
  header.fill(32,148,156); header[156]=48;
  header.write(header.reduce((a,b)=>a+b,0).toString(8).padStart(6,'0')+'\0 ',148);
  return Buffer.concat([header,bytes,Buffer.alloc(512-bytes.length)]);
}

test('standalone bot: pinned to one run, no QQ login, account, inherited grant or platform plugin', async t => {
  const old = process.env.WHALE_BOT_ID;
  process.env.WHALE_BOT_ID='synthetic-standalone';
  let state;
  try { state=routes(t); } finally { if (old===undefined) delete process.env.WHALE_BOT_ID; else process.env.WHALE_BOT_ID=old; }
  const target=(await state.host()).body.pluginTarget;
  assert.equal(target.botId,'synthetic-standalone');
  const selected={...request,coreRunId:target.runId};
  assert.equal((await state.post(selected)).status,409);
  state.account='';
  assert.equal((await state.post({...selected,coreRunId:'wrong'})).status,409);
  state.config={scopes:{demo:{platforms:['qq']}}};
  assert.equal((await state.post(selected)).status,409);
  state.config={}; state.index.plugins=[{...hit,id:'bilibili'}];
  assert.equal((await state.post({...selected,id:'bilibili'})).status,409);
  state.index.plugins=[hit];
  state.installed=[{id:'demo',installed:true,scope:{platforms:['qq'],configured:{},hostAllowed:true}}];
  assert.equal((await state.toggle({id:'demo',enabled:true,coreRunId:target.runId})).status,409);
  state.installed=[];
  assert.equal(state.downloads,0);
  assert.equal((await state.post(selected)).body.code,'DRY');
  const host={platform:'qq',account:'',coreOnly:true};
  assert.throws(()=>checkLibraryArchive(manifestBlock({...hit,platforms:['qq']}),hit,host),{code:'E_LIBRARY_PIN'});
  assert.doesNotThrow(()=>checkLibraryArchive(manifestBlock({id:hit.id,version:hit.version}),hit,host));
  assert.match(screen,/bot\.bindings\.isEmpty\(\)\) slots\.add\(null\)/);
  assert.match(screen,/ContainerService\.isExtraBotAgentRunning\(bot\.id\)/);
  assert.match(screen,/port != 41930 \+ Math\.abs\(bot\.id\.hashCode\(\) % 400\)/);
  assert.match(screen,/boolean qq\(\) \{ return !coreOnly/);
});

test('archive metadata and plugin declared platform must match the pinned selection before installation', () => {
  const host={platform:'qq',account:'42'};
  const meta={id:'demo',version:'1.0.0',platforms:['qq']};
  assert.doesNotThrow(()=>checkLibraryArchive(manifestBlock(meta),hit,host));
  for (const patch of [{id:'other'},{version:'1.0.1'},{platforms:['bilibili']},{platforms:[]}]) {
    assert.throws(()=>checkLibraryArchive(manifestBlock({...meta,...patch}),hit,host),{code:'E_LIBRARY_PIN'});
  }
  const two=Buffer.concat([manifestBlock(meta),manifestBlock({...meta, version:'1.0.1'})]);
  assert.throws(()=>checkLibraryArchive(two,hit,host),{code:'E_LIBRARY_PIN'});
});

test('device screen is independent of any default bot and saving is distinct from installing', () => {
  assert.match(library,/onAttach\(\) \{ load\(null\)/);
  assert.doesNotMatch(library,/currentBotId\(|BotRegistry\.primary\(|\/api\/plugins\/install|\/api\/plugins\/toggle/);
  for (const method of ['list','put','remove','catalog']) assert.ok(library.includes(`ExtensionLibrary.${method}(`));
  assert.match(library,/RemoteBridge\.isRemote\(\) \|\| BotRegistry\.isRemoteMode\(\)/);
  assert.match(screen,/shell\.pushExtensionLibrary\("plugins"\)/);
  assert.match(screen,/pin == null \|\| stillSaved\(pin\)/);
  assert.match(screen,/PluginPins\.matches\(row,hit\)/);
  assert.match(screen,/PluginPins\.receipt\(pin, result\)/);
  assert.match(screen,/owner instanceof PluginLibraryScreen && \(body != null/);
});

test('JVM device definition is a minimal immutable pin, without per-robot state', t => {
  const base=path.join(root,'.tmp/b3a6-plugins'); fs.mkdirSync(base,{recursive:true});
  const dir=fs.mkdtempSync(path.join(base,'library-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const helper=library.slice(library.indexOf('final class PluginPins {'));
  const fixture = {...hit,grants:['admin'],scope:{accountIds:['42']},chatKeys:['group:1'],enabled:true,secret:'not-copied'};
  const q = o=>JSON.stringify(JSON.stringify(o));
  const receipt = {ok:true,id:'demo',version:hit.version,plugins:[{id:'demo',installed:true,manifest:{version:hit.version},enabled:false,revoked:'',install:{sha256:digest}}]};
  const identity={pluginTarget:{botId:'bot-a',coreId:'core-a',managed:false,runId:'aaaa0000-1111-2222-3333-444455556666'},hostAccountId:''};
  const file=path.join(dir,'DevicePins.java');
  fs.writeFileSync(file,`package com.whaleonebot.ui;
import java.util.*;
import static com.whaleonebot.ui.BotConfigJson.get;
${helper}
class DevicePins {
 static Object parse(String s){ return BotConfigJson.parse(s); }
 static void check(boolean b){ if(!b) throw new AssertionError(); }
 public static void main(String[] args) {
  Object core=parse(${q(identity)});
  check(PluginPins.coreIdentity(core,"bot-a","core-a"));
  check(!PluginPins.coreIdentity(core,"bot-b","core-a"));
  check(!PluginPins.coreIdentity(core,"bot-a",""));
  check(!PluginPins.coreIdentity(parse(${q({...identity,hostAccountId:'42'})}),"bot-a","core-a"));
  check(PluginPins.unrestricted(parse(${q({id:'demo',scope:{configured:{},platforms:null,hostAllowed:true}})})));
  check(!PluginPins.unrestricted(parse(${q({id:'demo',scope:{configured:{},platforms:['qq'],hostAllowed:true}})})));
  check(!PluginPins.unrestricted(parse(${q({id:'bilibili',scope:{configured:{},platforms:null,hostAllowed:true}})})));
  Object hit=parse(${q(fixture)});
  Map<String,Object> pin=PluginPins.payload(hit,true);
  check(pin.equals(parse(${q({version:hit.version,sha256:digest,source:'runtime'})})));
  Map<String,Object> saved=new HashMap<>(); saved.put("payload",pin); saved.put("id","demo"); saved.put("digest","${digest}");
  check(PluginPins.validSaved(saved)); check(PluginPins.matches(saved,hit));
  check(PluginPins.receipt(saved,parse(${q(receipt)})));
  check(!PluginPins.receipt(saved,parse(${q(receipt)}.replace("${digest}","changed"))));
  check(!PluginPins.receipt(saved,parse(${q(receipt)}.replace("false","true"))));
  check(PluginPins.fresh(parse(${q({ok:true,stale:false,pinnedInstall:true})})));
  check(!PluginPins.fresh(parse(${q({ok:true,stale:true,pinnedInstall:true})})));
  check(!PluginPins.fresh(parse(${q({ok:true})})));
  for(String other:new String[]{${[{id:'other'},{version:'2.0.0'},{sha256:'b'.repeat(64)},{compatible:false},{revoked:'withdrawn'},{revokedVersions:['1.0.0']}].map(p=>q({...hit,...p})).join(',')}}) check(!PluginPins.matches(saved,parse(other)));
  check(!PluginPins.eligible(parse(${q({...hit,sha256:broken})}),false));
  check(PluginPins.eligible(parse(${q({...hit,compatible:undefined})}),false));
  check(!PluginPins.eligible(parse(${q({...hit,compatible:undefined})}),true));
  System.out.println(PluginPins.body(saved,hit));
  pin.put("grants",true); check(!PluginPins.validSaved(saved));
 }
}`);
  const compile=spawnSync('javac',['--release','8','-Xlint:-options','-encoding','UTF-8','-d',dir,ui+'BotConfigJson.java',file],{cwd:root,encoding:'utf8'});
  assert.equal(compile.status,0,compile.stderr);
  const run=spawnSync('java',['-cp',dir,'com.whaleonebot.ui.DevicePins'],{encoding:'utf8'});
  assert.equal(run.status,0,run.stderr);
  assert.deepEqual(JSON.parse(run.stdout),request);
});
