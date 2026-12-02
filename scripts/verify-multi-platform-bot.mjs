// Offline acceptance only. Never discover accounts, existing profiles, online models or devices.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createTransport } from '../src/transport/server.mjs';
import { startBiliService } from '../src/platforms/bilibili/service.mjs';

const root = path.resolve(import.meta.dirname, '..'), tmp = path.join(root, '.tmp');
const deps = path.resolve(process.argv[2] || '.');
assert.equal(fs.realpathSync(tmp), tmp, 'redirected .tmp');
assert.ok(deps.startsWith(tmp + path.sep) && path.basename(deps) === 'node_modules' && fs.realpathSync(deps) === deps,
  'Supply a normally installed app node_modules in project .tmp; no install or fallback is performed');
function copy(source, target) {
  const st = fs.lstatSync(source);
  if (st.isDirectory()) {
    fs.mkdirSync(target);
    for (const name of fs.readdirSync(source)) if (name !== '.bin') copy(path.join(source,name),path.join(target,name));
  } else if (st.isFile()) fs.copyFileSync(source,target,fs.constants.COPYFILE_EXCL);
  else throw Error('Refusing links or non-regular inputs: ' + source);
}
const mode=process.argv[3]||'both', allPlatforms=['qq','bilibili'];
assert.ok(mode==='both'||allPlatforms.includes(mode),'mode must be both, qq or bilibili');
const multi=mode==='both', platformNames=multi?allPlatforms:[mode];
const scratch = fs.mkdtempSync(path.join(tmp,'multi-bot-')), botId='bot-2';
const installedHost=process.argv[4]==='installed-host';if(installedHost)assert.ok(!multi);
const stateBase=path.join(scratch,'instance-data'), instance=path.join(stateBase,'core-1');
const bot = installedHost?path.join(instance,'channels','b-'+mode,botId):path.join(scratch,botId), manifestPath = path.join(bot,installedHost?'manifest.json':'bindings.json');
const app=multi?path.join(scratch,'app'):path.join(scratch,'store',botId,'agent-app');
fs.mkdirSync(bot,{recursive:true}); console.log('scratch:',scratch);
let installedModules;
if(multi){
  fs.mkdirSync(app);
  for (const name of ['src','roles','schemas','package.json','prices.json']) copy(path.join(root,'input','agent-app',name),path.join(app,name));
} else {
  const pack=(...args)=>JSON.parse(execFileSync('python',['-I','-B',path.join(root,'scripts','bot-modules.py'),...args],{cwd:scratch,encoding:'utf8',windowsHide:true,timeout:120000}));
  const built=pack('build','--out',path.join(scratch,'bundles'),'--version','fixture','--module','core','--module',mode);
  assert.deepEqual(built.artifacts.map(a=>a.id),['core',mode]);
  const r=pack('install','--store',path.join(scratch,'store'),'--bot',botId,'--catalog',built.catalog,'--pin',built.pin,'--platform',mode);
  installedModules=r.installed;assert.deepEqual(installedModules,['core',mode]);
  assert.deepEqual(fs.readdirSync(path.join(app,'src','platform-modules')),[mode]);
}
copy(deps,path.join(app,'node_modules'));
const ids={qq:900111,bilibili:900101}, peer=900102;
const nonce=randomBytes(8).toString('hex'), token=Object.fromEntries(platformNames.map(k=>[k,randomBytes(32).toString('hex')]));
const challenge=k=>`fixture ${k} challenge ${nonce}`, answer=k=>`fixture ${k} reply ${nonce}`;
const kbFact='fixtureguide '+randomBytes(12).toString('hex');
const history=[], events=new EventEmitter(), writes={qq:[],bilibili:[]}, hits={qq:0,bilibili:0};
const modelErrors=[],qqActions=[], resources=[], dbs={}; let child, exited, stage='fixture setup';
const listen=s=>new Promise((resolve,reject)=>s.once('error',reject).listen(0,'127.0.0.1',()=>resolve(s.address().port)));
const closeServer=s=>new Promise(resolve=>{s.close(resolve);s.closeAllConnections()});
const endpoint=(protocol,p)=>`${protocol}://127.0.0.1:${p}/`;
function qqMessage(text,extra={}) {
  events.emit('event',{post_type:'message',platform:'qq',self_id:ids.qq,message_type:'private',sub_type:'friend',user_id:peer,
    time:Math.floor(Date.now()/1000),message_id:71111,raw_message:text,message:[{type:'text',data:{text}}],sender:{user_id:peer,nickname:'TestPeer'},...extra});
}
function fakeModel() {
  return http.createServer(async(req,res)=>{try {
    assert.equal(req.method,'POST');assert.equal(req.url,'/v1/chat/completions');
    let raw='';for await (const c of req) raw+=c;
    const q=JSON.parse(raw), text=JSON.stringify(q.messages);
    assert.equal(q.model,'offline-only');const matches=platformNames.filter(k=>text.includes(challenge(k)));
    assert.equal(matches.length,1,'model turn must contain exactly one binding challenge');const [k]=matches;hits[k]++;
    let actions=[['send_message',{messages:[answer(k)]}],['finish',{summary:'done'}]];
    if(k==='bilibili'&&multi) {
      if(hits[k]===1){assert.ok(q.tools.some(t=>t.function?.name==='knowledge_search'),'knowledge tool advertised');actions=[['knowledge_search',{query:'fixtureguide'}]];}
      else assert.ok(q.messages.some(m=>m.role==='tool'&&String(m.content).includes(kbFact)), 'Bili knowledge tool must return the fresh QQ-only document');
    }
    const calls=actions.map(([name,args],i)=>({id:`fixture-${i}`,type:'function',function:{name,arguments:JSON.stringify(args)}}));
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{index:0,finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:calls}}],usage:{prompt_tokens:5,completion_tokens:3,total_tokens:8}}));
  } catch(e){modelErrors.push(e.message);res.writeHead(400);res.end();}});
}
async function until(label,fn){stage=label;const end=Date.now()+55000;while(Date.now()<end){if(child?.exitCode!=null||child?.signalCode)throw Error('supervisor exited');if(modelErrors.length)throw Error(modelErrors[0]);const r=await fn();if(r)return r;await delay(100);}throw Error('deadline');}
function save(name,data){fs.writeFileSync(name,JSON.stringify(data,null,2),{mode:0o600,flag:'wx'});}
// Stringified into the disposable preload. Workers inherit Node filesystem permissions,
// never child-process permission. The supervisor may spawn ONLY the fenced worker binary.
function offlineGuard(spec) {
  const net=require('node:net'), fs=require('node:fs'), cp=require('node:child_process'), path=require('node:path');
  const reject=()=>{throw Error('Offline fence: non-fixture destination or operation')};
  const connect=net.Socket.prototype.connect;
  net.Socket.prototype.connect=function(...args){const o=Array.isArray(args[0])?args[0][0]:args[0];if(o?.host!=='127.0.0.1'||!spec.dial.includes(+o.port))reject();return connect.apply(this,args)};
  const fetch=global.fetch;global.fetch=(input,opts)=>{const u=new URL(input?.url||input);if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||!spec.dial.includes(+u.port))reject();return fetch(input,{...opts,redirect:'error'})};
  require('node:dgram').createSocket=reject;
  for(const d of [require('node:dns'),require('node:dns').promises]) {
    const lookup=d.lookup.bind(d); d.lookup=(host,...args)=>host==='127.0.0.1'?lookup(host,...args):reject();
    for(const key of Object.keys(d))if(/^(lookupService|reverse|resolve|Resolver)/.test(key))d[key]=reject;
  }
  const listen=net.Server.prototype.listen;
  net.Server.prototype.listen=function(...args){let [port,host]=args;if(port&&typeof port==='object')({port,host}=port);if(!spec.listen.includes(+port)||host!=='127.0.0.1')reject();return listen.apply(this,args)};
  const worker=path.join(spec.app,'src','server.js'), supervisor=path.join(spec.app,'src','binding-supervisor.mjs');
  if(path.resolve(process.argv[1])===supervisor){const original=cp.ChildProcess.prototype.spawn;cp.ChildProcess.prototype.spawn=function(o){
    if(path.resolve(o.file)!==process.execPath||o.args.length!==3||path.resolve(o.args[1])!==worker||o.args[2]!=='--whale-binding-worker')reject();
    // Do not trust child environment filtering to preserve the fencing options.
    o.envPairs=o.envPairs.filter(s=>!/^node_options=/i.test(s));o.envPairs.push('NODE_OPTIONS='+spec.workerOptions);
    return original.call(this,o);
  };}else { if(!process.permission||process.permission.has('child')||process.permission.has('fs.read',spec.forbidden))reject();
    // Node 24 denies fsyncSync(fd) even for an explicitly permitted scratch file.
    // Delegate ONLY the production instance-lock temp-file flush to the fixture parent.
    // The lock publication/link and all other app logic remain in the real worker.
    const open=fs.openSync, close=fs.closeSync, sync=fs.fsyncSync, owned=new Map();
    fs.openSync=function(file,flags,...args){const fd=open.call(fs,file,flags,...args);if(flags==='wx'&&typeof file==='string'&&path.dirname(file)===process.env.QQ_AGENT_DATA_DIR&&/^\.server\.lock\.\d+\.[0-9a-f]+\.tmp$/.test(path.basename(file)))owned.set(fd,file);return fd};
    fs.closeSync=function(fd){owned.delete(fd);return close.call(fs,fd)};
    fs.fsyncSync=function(fd){if(!owned.has(fd))return sync.call(fs,fd);const req=path.join(spec.scratch,'lock-flush-'+process.pid);
      fs.writeFileSync(req+'.tmp',owned.get(fd));fs.renameSync(req+'.tmp',req);const end=Date.now()+5000;
      while(!fs.existsSync(req+'.ok')){if(Date.now()>end)throw Error('Fixture fsync broker deadline');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10)}fs.unlinkSync(req+'.ok');};
    fs.writeFileSync(path.join(spec.scratch,`worker-${process.pid}.json`),JSON.stringify({platform:process.env.WHALE_AGENT_PLATFORM,pid:process.pid,scope:process.env.QQ_AGENT_MEMORY_SCOPE,durable:process.env.QQ_AGENT_DURABLE_DIR,data:process.env.QQ_AGENT_DATA_DIR})); }
  require('node:module').syncBuiltinESMExports();
}
try {
  const {projectManifest}=await import('../android/binding-host.mjs');
  const qq=platformNames.includes('qq')&&await createTransport({events,selfId:ids.qq,platform:'qq',token:token.qq,dispatch:async({action,params})=>{
    qqActions.push(action);const ok=data=>({status:'ok',retcode:0,data});
    if(action==='get_login_info')return ok({platform:'qq',user_id:ids.qq,nickname:'FixtureQQ'});
    if(action==='get_status')return ok({online:true,good:true});
    if(action==='get_stranger_info')return ok({user_id:peer,nickname:'TestPeer'});
    if(action==='get_friend_list'||action==='get_group_list')return ok([]);
    if(action==='send_private_msg'||action==='send_msg') {writes.qq.push({target:params.user_id,message:params.message});return ok({message_id:71112});}
    return {status:'failed',retcode:1404,data:null};
  }});if(qq)resources.push(qq.close);
  const bili=platformNames.includes('bilibili')&&await startBiliService({selfId:ids.bilibili,peerId:peer,port:0,token:token.bilibili,allowSend:true,pollMs:40,client:{
    identity:async()=>({user_id:ids.bilibili,nickname:'FixtureBili'}),messages:async end=>history.filter(m=>end===undefined||m.msg_seqno<Number(end)),
    sendText:async text=>{writes.bilibili.push(text);return {msg_key:'31112'}}}});if(bili)resources.push(bili.close);
  const model=fakeModel(), modelPort=await listen(model);resources.push(()=>closeServer(model));
  const listeners=[qq,bili].filter(Boolean),reserved=listeners.map(()=>http.createServer());const ports=[];
  if(multi)for(const [i,s] of listeners.entries()) {const r=await fetch(endpoint('http',s.address.port)+'get_login_info',{redirect:'error',headers:{authorization:'Bearer '+token[platformNames[1-i]]}});assert.equal(r.status,403,'listener must reject the other binding token');await r.arrayBuffer();}
  for(const s of reserved){ports.push(await listen(s));resources.push(()=>s.listening?closeServer(s):null)}
  const registry={schemaVersion:2,bots:[{id:botId,name:'Fixture',runtimeKind:'builtin',enabled:true,platforms:platformNames,
    bindings:platformNames.map((k,i)=>({id:`b-${k}`,platform:k,accountId:String(ids[k]),memoryMode:'shared',httpUrl:endpoint('http',listeners[i].address.port),wsUrl:endpoint('ws',listeners[i].wsAddress.port)}))}]};
  save(path.join(scratch,'bots.json'),registry);const manifest=projectManifest(JSON.parse(fs.readFileSync(path.join(scratch,'bots.json'))),botId,{ports});save(manifestPath,manifest);
  save(path.join(installedHost?instance:bot,'config.json'),{server:{singleInstanceLock:true},bindingAccess:Object.fromEntries(platformNames.map(k=>[`${k}:${ids[k]}`,{allow:{private:[String(peer)]}}])),runtime:{mode:'active'},timeControl:{enabled:false},api:{model:'offline-only',apiKey:'fixture-placeholder',baseUrl:endpoint('http',modelPort)+'v1',fallback:{enabled:false},vision:false},knowledge:{enabled:true},humanize:{enabled:true,respectPersonaCard:false,personaState:{enabled:true}}});
  const guard=path.join(scratch,'offline.cjs'), quote=p=>'"'+p.split(path.sep).join('/')+'"';
  const opts=`--permission --allow-fs-read=${quote(scratch)} --allow-fs-write=${quote(scratch)} --require=${quote(guard)}`;
  const spec={app,scratch,workerOptions:opts,forbidden:path.join(root,'input','agent-app','data'),dial:[modelPort,...listeners.flatMap(s=>[s.address.port,s.wsAddress.port]),...ports],listen:ports};
  fs.writeFileSync(guard,`(${offlineGuard.toString()})(${JSON.stringify(spec)});`);
  const env={SystemRoot:process.env.SystemRoot||'',HOME:scratch,USERPROFILE:scratch,APPDATA:scratch,LOCALAPPDATA:scratch,TMP:scratch,TEMP:scratch,
    QQ_AGENT_SKIP_NETWORK_PROBES:'1',QQ_AGENT_SKIP_INDEX_WARM:'1',NODE_OPTIONS:`--require=${quote(guard)}`};
  for(const binding of manifest.bindings)env[binding.tokenEnv]=token[binding.platform];
  for(const s of reserved)await closeServer(s);
  const workerDirs=manifest.bindings.map(b=>path.join(bot,'workers',b.id,`${b.platform}-${b.selfId}`));
  const flushTimer=setInterval(()=>{for(const name of fs.readdirSync(scratch).filter(n=>/^lock-flush-\d+$/.test(n))){
    const req=path.join(scratch,name);try{const file=fs.readFileSync(req,'utf8');
      assert.ok(workerDirs.includes(path.dirname(file))&&/^\.server\.lock\.\d+\.[0-9a-f]+\.tmp$/.test(path.basename(file))&&fs.realpathSync(file)===file&&fs.statSync(file).nlink===1);
      const fd=fs.openSync(file,'r+');try{fs.fsyncSync(fd)}finally{fs.closeSync(fd)}fs.unlinkSync(req);fs.writeFileSync(req+'.ok','ok',{flag:'wx'});
    }catch(e){modelErrors.push('Lock flush broker: '+e.message);}
  }},25);resources.push(()=>clearInterval(flushTimer));
  const out=fs.openSync(path.join(scratch,'stdout.log'),'wx'),err=fs.openSync(path.join(scratch,'stderr.log'),'wx');
  try{if(installedHost){const {launchBoundHost}=await import('../android/binding-host.mjs');child=await launchBoundHost({installedCoreId:'core-1',bot:registry.bots[0],tokens:{['b-'+mode]:token[mode]}},{mountedApp:app,stateBase,spawnSupervisor(exe,args,o){assert.equal(args[0],path.join(app,'src','binding-supervisor.mjs'));assert.equal(args[1],manifestPath);const projected=JSON.parse(fs.readFileSync(manifestPath));spec.listen=[projected.bindings[0].consolePort];fs.writeFileSync(guard,`(${offlineGuard.toString()})(${JSON.stringify(spec)});`);return spawn(exe,args,{...o,env:{...o.env,NODE_OPTIONS:env.NODE_OPTIONS,QQ_AGENT_SKIP_NETWORK_PROBES:'1',QQ_AGENT_SKIP_INDEX_WARM:'1',SystemRoot:env.SystemRoot},stdio:['ignore',out,err]});}});}else child=spawn(process.execPath,[path.join(app,'src','binding-supervisor.mjs'),manifestPath],{cwd:app,env,stdio:['ignore',out,err]});exited=once(child,'exit');}finally{fs.closeSync(out);fs.closeSync(err)}
  const statusPath=path.join(bot,'binding-status.json');
  const status=await until('all configured worker identities verified',()=>{try{const s=JSON.parse(fs.readFileSync(statusPath));return s.bindings.length===platformNames.length&&s.bindings.every(b=>b.state==='verified'&&String(ids[b.platform])===String(b.selfId))&&s}catch{return false}});
  console.log('verified:',status.bindings.map(b=>`${b.platform}:${b.selfId}`).join(', '));
  const workerReceipts=fs.readdirSync(scratch).filter(n=>/^worker-\d+\.json$/.test(n)).map(n=>JSON.parse(fs.readFileSync(path.join(scratch,n))));assert.equal(workerReceipts.length,platformNames.length);
  for(const rec of workerReceipts){assert.ok(rec.data.startsWith(bot+path.sep));dbs[rec.platform]=new DatabaseSync(path.join(rec.data,'messages.sqlite'),{readOnly:true});}
  const bad='wrong-platform '+nonce, badId='wrong-account '+nonce;
  qqMessage(bad,{platform:'bilibili',message_id:71110});qqMessage(badId,{self_id:ids.bilibili,message_id:71109});
  const api=async(k,route,body)=>{const url=endpoint('http',ports[platformNames.indexOf(k)])+route;const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(4000),...(body&&{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})});assert.equal(res.status,200,`${k} ${route}`);return res.json()};
  if(multi){
  stage='QQ console KB write, Bili console KB read';
  assert.deepEqual((await api('bilibili','api/knowledge/files')).files,[]);
  assert.equal((await api('qq','api/knowledge/files',{name:'guide.md',content:kbFact})).ok,true);
  assert.deepEqual((await api('bilibili','api/knowledge/files')).files.map(f=>f.name),['guide.md']);
  const persona='api/humanize/state?chatKey=private:'+peer;
  stage='Bili initial persona before any legitimate frame';const initial=await api('bilibili',persona);assert.equal(initial.injected,true);assert.equal(initial.lastInteractionAt,0);
  qqMessage(challenge('qq'));await until('QQ reply before Bili input',()=>writes.qq.length);
  const shared=await until('Bili reads QQ persona change before Bili receives any DM',async()=>{const s=await api('bilibili',persona);return s.lastInteractionAt>0&&s});
  assert.equal((await api('qq',persona)).lastInteractionAt,shared.lastInteractionAt);
  }else if(qq)qqMessage(challenge('qq'));
  if(bili)history.unshift({sender_uid:peer,receiver_id:ids.bilibili,receiver_type:1,msg_type:1,msg_source:0,timestamp:Math.floor(Date.now()/1000),msg_seqno:1,msg_key:'31111',content:JSON.stringify({content:challenge('bilibili')})});
  const rows={};for(const k of platformNames){rows[k]=await until(k+' persisted inbound and ack',()=>{const row=dbs[k].prepare('SELECT state FROM messages WHERE self=0 AND chat_key=? AND sender_id=? AND text=?').get(`private:${peer}`,String(peer),challenge(k));return ['acked','read'].includes(row?.state)&&row;});
    assert.equal(dbs[k].prepare('SELECT count(*) AS n FROM messages WHERE text IN (?,?,?)').get(bad,badId,challenge(platformNames.find(x=>x!==k))).n,0);}
  assert.deepEqual(hits,{qq:qq?1:0,bilibili:bili?(multi?2:1):0});assert.deepEqual(writes.bilibili,bili?[answer('bilibili')]:[]);assert.equal(writes.qq.length,qq?1:0);
  if(qq){assert.equal(String(writes.qq[0].target),String(peer));const sent=writes.qq[0].message;assert.equal(Array.isArray(sent)?sent.filter(s=>s.type==='text').map(s=>s.data.text).join(''):sent,answer('qq'));assert.ok(qqActions.filter(x=>x==='get_login_info').length>=2);}
  for(const rec of workerReceipts){assert.equal(rec.scope,'robot');assert.ok(rec.durable);assert.equal(rec.durable,workerReceipts[0].durable);}
  const report={mode,installedModules,identities:status.bindings.map(({platform,selfId,state})=>({platform,selfId,state})),rows,modelCalls:hits,qqReplies:writes.qq.length,biliUpstreamWrites:writes.bilibili.length,...(multi&&{foreignFramesStored:0,sharedPersonaBeforeBiliDM:true,qqDocumentFoundByBiliTool:true})};
  save(path.join(scratch,'result.json'),report);console.log('PASS',JSON.stringify(report));
}catch(e){console.error('NOT VERIFIED:',stage,e.message);process.exitCode=1;}finally{
  if(child&&child.exitCode===null&&!child.signalCode)child.kill();if(exited)await exited;
  for(const db of Object.values(dbs))db.close();
  for(const close of resources.reverse())await close();
}
