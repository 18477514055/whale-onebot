// Offline runtime. Supply a directory of normally-installed declared app dependencies under .tmp:
// node scripts/verify-bili-app.mjs .tmp/<isolated-install>/node_modules
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';
import { startBiliService } from '../src/platforms/bilibili/service.mjs';
import { agentInstance } from '../input/agent-app/src/core/bili-instance.js';
const root=path.resolve(import.meta.dirname,'..'), tmp=path.join(root,'.tmp'), src=path.join(root,'input','agent-app');
const deps=process.argv[2] && path.resolve(process.argv[2]);
if (!deps || !deps.startsWith(tmp+path.sep) || path.basename(deps)!=='node_modules') throw Error('Provide an isolated app dependency installation under .tmp');
const scratch=fs.mkdtempSync(path.join(tmp,'bili-verify-')); console.log('scratch:',scratch);
const app=path.join(scratch,'app'), data=path.join(scratch,'bilibili-900101'); fs.mkdirSync(app);
function copy(from,to){const st=fs.lstatSync(from);if(st.isSymbolicLink())throw Error('Link refused: '+from); if(st.isDirectory()){fs.mkdirSync(to);for(const name of fs.readdirSync(from)){if(name!=='.bin')copy(path.join(from,name),path.join(to,name));}}else if(st.isFile())fs.copyFileSync(from,to);else throw Error('Not a regular file: '+from);}
for (const name of ['src','roles','schemas','package.json','prices.json']) copy(path.join(src,name),path.join(app,name));
copy(deps,path.join(app,'node_modules'));
const nonce=randomBytes(5).toString('hex'), challenge=`hello fixture ${nonce}`, reply=`fixture answer ${nonce}`;
const self=900101, peer=900102, history=[], writes=[];let modelHits=0,service,child,childDone,stage='fixture startup';
const model=http.createServer(async(req,res)=>{try {assert.equal(req.method,'POST');assert.equal(req.url,'/v1/chat/completions');let body='';for await(const c of req)body+=c;const q=JSON.parse(body);assert.equal(q.model,'local-fixture');assert.ok(JSON.stringify(q.messages).includes(challenge));modelHits++;const calls=[['send_message',{messages:[reply]}],['finish',{summary:'fixture response sent'}]].map(([name,arg],i)=>({type:'function',id:`fixture-${i}`,function:{name,arguments:JSON.stringify(arg)}}));res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{index:0,finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:calls}}],usage:{prompt_tokens:5,completion_tokens:3,total_tokens:8}}));}catch{res.writeHead(400);res.end();}});
const listen=s=>new Promise((ok,bad)=>s.once('error',bad).listen(0,'127.0.0.1',()=>ok(s.address().port)));
const close=s=>s?.listening?new Promise(ok=>s.close(ok)):Promise.resolve();
async function until(fn){const deadline=Date.now()+30000;while(Date.now()<deadline){if(child?.exitCode!=null)throw Error(`app exited ${child.exitCode}`);const out=await fn();if(out)return out;await pause(100);}throw Error('deadline');}
try{
 const modelPort=await listen(model),temp=http.createServer(),consolePort=await listen(temp);await close(temp);const token=randomBytes(32).toString('hex');
 service=await startBiliService({selfId:self,peerId:peer,port:0,token,allowSend:true,pollMs:40,client:{identity:async()=>({user_id:self,nickname:'Fixture'}),messages:async end=>history.filter(m=>end===undefined||m.msg_seqno<Number(end)),sendText:async text=>{writes.push(text);return {msg_key:'300052'};}}});
 const env={SystemRoot:process.env.SystemRoot||'',HOME:scratch,USERPROFILE:scratch,APPDATA:scratch,LOCALAPPDATA:scratch,TMP:scratch,TEMP:scratch,QQ_AGENT_SKIP_NETWORK_PROBES:'1',QQ_AGENT_SKIP_INDEX_WARM:'1',QQ_AGENT_DATA_DIR:data,WHALE_AGENT_PLATFORM:'bilibili',WHALE_BILI_SELF_ID:String(self),WHALE_BILI_CONSOLE_PORT:String(consolePort),WHALE_ONEBOT_TOKEN:token,WHALE_ONEBOT_HTTP_URL:`http://127.0.0.1:${service.address.port}`,WHALE_ONEBOT_WS_URL:`ws://127.0.0.1:${service.wsAddress.port}/`};agentInstance(env);
 fs.writeFileSync(path.join(data,'config.json'),JSON.stringify({server:{singleInstanceLock:false},allow:{private:[String(peer)]},runtime:{mode:'active'},api:{baseUrl:`http://127.0.0.1:${modelPort}/v1`,model:'local-fixture',apiKey:'fixture-placeholder',vision:false},timeControl:{enabled:false}}));
 const guard=path.join(scratch,'offline.cjs');fs.writeFileSync(guard,`const net=require('node:net');const conn=net.Socket.prototype.connect, ports=${JSON.stringify([modelPort,service.address.port,service.wsAddress.port])};net.Socket.prototype.connect=function(...args){let o=Array.isArray(args[0])?args[0][0]:args[0];if(!o||o.host!=='127.0.0.1'||!ports.includes(+o.port))throw Error('Non-fixture socket blocked');return conn.apply(this,args)};const f=global.fetch;global.fetch=function(u,...a){let url=new URL(u?.url||u);if(url.hostname!=='127.0.0.1'||!ports.includes(+url.port))return Promise.reject(Error('Non-fixture fetch blocked'));return f(u,...a)};`);
 stage='server.js startup / guarded OneBot connection';
 const out=fs.openSync(path.join(scratch,'stdout.log'),'wx'),err=fs.openSync(path.join(scratch,'stderr.log'),'wx');
 try{child=spawn(process.execPath,['--permission',`--allow-fs-read=${scratch}`,`--allow-fs-write=${scratch}`,'--require',guard,'src/server.js'],{cwd:app,env,stdio:['ignore',out,err]});childDone=once(child,'exit');}finally{fs.closeSync(out);fs.closeSync(err);}
 const health=await until(async()=>{try{const v=await(await fetch(`http://127.0.0.1:${consolePort}/healthz`)).json();return v.name==='qq-agent-plus'&&v.onebotConnected&&v;}catch{return null;}});console.log('health:',health.name,health.version,'OneBot connected on console port',consolePort);
 history.unshift({sender_uid:peer,receiver_id:self,receiver_type:1,msg_type:1,msg_source:0,timestamp:Math.floor(Date.now()/1000),msg_seqno:1,msg_key:'300051',content:JSON.stringify({content:challenge})});
 const db=new DatabaseSync(path.join(data,'messages.sqlite'),{readOnly:true});try{
 const row=()=>db.prepare('SELECT mid,state FROM messages WHERE chat_key=? AND sender_id=? AND text=? AND self=0').get(`private:${peer}`,String(peer),challenge);
 stage='fresh inbound in ChatStore';await until(row);console.log('inbound SQLite:',row());stage='orchestrator called deterministic model with challenge';await until(()=>modelHits);stage='OneBot reply to fake upstream';await until(()=>writes.length);assert.deepEqual(writes,[reply]);stage='orchestrator ack';await until(()=>row()?.state==='acked'||row()?.state==='read');assert.equal(modelHits,1,'exactly one model round');assert.deepEqual(writes,[reply]);console.log('PASS',JSON.stringify({inbound:row(),modelHits,upstreamWrites:writes.length,reply}));
 }finally{db.close();}
}catch(e){console.error('NOT VERIFIED:',stage, e.message);process.exitCode=1;}finally{if(child&&child.exitCode==null)child.kill();if(childDone)await childDone;await service?.close();await close(model);}
