import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {WhaleLinuxDaemon} from '../linux/daemon/host-daemon.mjs';
import {P2pHostServer} from '../linux/p2p/host-server.mjs';
import {registerRoomRoutes} from '../input/agent-app/src/console/routes/rooms.js';
import {createRouter} from '../input/agent-app/src/console/router.js';

const daemonFile = fileURLToPath(new URL('../linux/daemon/host-daemon.mjs', import.meta.url));
const endpoint = '/api/desktop-chat';
async function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'desktop-rooms-'));
  const daemon = new WhaleLinuxDaemon({whaleHome:home, host:'127.0.0.1', port:0});
  const sup = daemon.supervisor;
  const bot = sup.createBot({name:'Chat test',platforms:[]});
  const botId = bot.id;
  const dataDir = sup.botPaths(bot).dataDir;
  const token = randomUUID();
  const state = {signed:0,health:0};
  const json = (res,status,obj) => {
    res.writeHead(status,{'Content-Type':'application/json'});
    res.end(JSON.stringify(obj));
  };
  const router = createRouter({json,authorize:req=>req.headers['x-console-token'] === token});
  const svc = registerRoomRoutes(router,{json,botId,dataDir,isLoopbackRemote:req=>req.socket.remoteAddress === '127.0.0.1',
    getConfig:()=>({}), complete:async()=>({message:{content:state.answer || 'reply'}}),
    readBody:async req=>{let text=''; for await(const data of req) text+=data; return JSON.parse(text);}});
  const agent = http.createServer(async (req,res)=>{
    if (req.url === '/healthz') {
      state.health++;
      assert(!req.headers['x-console-token'] && !req.headers['x-whale-room-owner']);
      state.socket=req.socket;
      if (state.close) res.setHeader('Connection','close');
      return json(res,200,{ok:true,roomScopeId:state.wrong ? randomUUID() : svc.scope()});
    }
    if (req.url.startsWith('/api/status')) {
      let body=''; for await(const chunk of req) body+=chunk;
      return json(res,200,{botId,method:req.method,body});
    }
    state.signed++;
    assert(req.socket === state.socket && !req.headers.origin && !req.headers.cookie && !req.headers.authorization);
    if (state.redirect) { res.writeHead(302,{Location:'/api/rooms'}); return res.end(); }
    if (state.group) return json(res,200,{ok:true,scopeId:svc.scope(),botId,room:state.group});
    void router.handle(req,res);
  });
  t.after(async()=>{
    sup.procs.clear(); svc.stop(); await daemon.stop();
    await new Promise(resolve=>agent.close(resolve)); fs.rmSync(home,{recursive:true,force:true});
  });
  await new Promise(resolve=>agent.listen(0,'127.0.0.1',resolve));
  const port = agent.address().port;
  const reg = sup.loadRegistry();
  reg.bots.find(b=>b.id===botId).agentPort=port;
  reg.activeBotId=reg.bots[0].id;
  sup.saveRegistry(reg);
  fs.writeFileSync(path.join(dataDir,'config.json'),JSON.stringify({server:{port,token}}));
  svc.start(port);
  const procKey = `${botId}:agent`;
  sup.procs.set(procKey,{pid:process.pid,startedAt:Date.now()-1000,child:{exitCode:null}});
  const {url} = await daemon.start();
  const headers = {'Content-Type':'application/json',origin:url,'sec-fetch-site':'same-origin','x-whale-chat':'desktop'};
  const request = async (op, params={}, extra={}) => {
    const r = await fetch(url+endpoint,{method:'POST',headers:{...headers,...extra},
      body:JSON.stringify({op,botId,challenge:state.challenge,...params})});
    const text = await r.text();
    assert(!text.includes(token) && !text.includes('ownerKey') && !text.includes('scopeId') && !text.includes('instance-data'));
    const doc = JSON.parse(text);
    if (doc.challenge) {
      const cookie=r.headers.get('set-cookie');
      assert(cookie.includes('HttpOnly') && cookie.includes('SameSite=Strict') && cookie.includes('Path='+endpoint));
      headers.cookie=cookie.split(';')[0]; state.challenge=doc.challenge;
    }
    return {status:r.status,...doc};
  };
  function approve() {
    return new Promise((resolve,reject)=>{
      const child=spawn(process.execPath,[daemonFile,'approve-chat',botId,state.challenge,String(daemon.port)],
        {env:{...process.env,WHALE_HOME:home},stdio:'ignore'});
      child.once('error',reject); child.once('exit',resolve);
    });
  }
  return {daemon,request,approve,botId,token,state,svc,port,url,procKey,reg,dataDir};
}

test('desktop room: browser or paired identity alone is not an owner; local approval is single-use',async t=>{
  const {request,approve,daemon,state,botId,url}=await setup(t);
  assert.equal((await request('list')).status,403);
  for (const headers of [{origin:'https://example.invalid'},{'sec-fetch-site':'same-site'},{'x-forwarded-for':'127.0.0.1'},{'x-whale-chat':''}]) {
    assert.equal((await request('begin',{},headers)).status,403);
  }
  assert.equal((await request('begin')).status,200);
  assert.equal((await request('list',{}, {authorization:'Bearer '+daemon.daemonToken})).status,428);
  assert.equal((await fetch(url+endpoint+'/approve',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({challenge:state.challenge,botId,proof:'0'.repeat(64)})})).status,403);
  assert.equal(state.signed,0);
  assert.equal(await approve(),0); assert.equal(await approve(),1);
  assert.equal((await request('list',{}, {cookie:''})).status,403);
  assert.equal((await request('list',{botId:'bot-local-1'})).status,403);
  assert.deepEqual((await request('list')).rooms,[]);
  assert.equal((await request('lock')).status,200);
  assert.equal((await request('list')).status,403);
  daemon.requireToken=true;
  assert.equal((await request('begin')).status,401);
  const auth = {authorization:'Bearer '+daemon.daemonToken};
  assert.equal((await request('begin',{},auth)).status,200);
  assert.equal(await approve(),0);
  assert.equal((await request('list')).status,401);
  assert.equal((await request('list',{},auth)).status,200);
});

test('desktop room: non-active instance, messages, idempotency, task cards, redaction and guest-only history',async t=>{
  const {request,approve,state,token}=await setup(t);
  await request('begin'); assert.equal(await approve(),0);
  const roomId=(await request('create',{title:'本机话题'})).room.id;
  assert.equal((await request('list')).rooms[0].id,roomId);
  const msg={roomId,text:'hello',requestId:randomUUID()};
  for(let i=0;i<2;i++) assert.equal((await request('send',msg)).room.messages.length,2);
  state.answer=token;
  assert.equal((await request('send',{...msg,requestId:randomUUID()})).room.messages.at(-1).text,'[已隐藏敏感内容]');
  state.answer='candidate';
  const task=(await request('propose',{roomId,title:'修改配置',permission:'limited',requestId:randomUUID()})).room.tasks[0];
  assert.equal(task.status,'pending');
  assert.equal((await request('decide',{roomId,taskId:task.id,decision:'confirm'})).room.tasks[0].status,'ready');
  const auto=(await request('send',{roomId,text:'写一个插件',requestId:randomUUID()})).room.tasks[0];
  assert.equal((await request('decide',{roomId,taskId:auto.id,decision:'cancel'})).room.tasks[0].status,'cancelled');
  assert.equal((await request('view',{roomId:'../config'})).status,400);
  assert.equal((await request('proxy',{path:'/api/config'})).status,400);
  state.group={id:roomId,title:'guest',joined:true,everMulti:false,humanCount:1,tasks:[task],messages:[{role:'user',author:'访客',text:'hello'}]};
  const guest=(await request('view',{roomId})).room;
  assert(guest.joined && !guest.tasks.length && guest.messages[0].author==='访客');
});

test('desktop room: no keys on mismatch, disconnect, restart, process replacement, expiry or wrong core',async t=>{
  const {daemon,request,approve,state,svc,port,procKey,reg,dataDir}=await setup(t);
  const open=async()=>{assert.equal((await request('begin')).status,200);assert.equal(await approve(),0);};
  await open(); state.wrong=true; assert.equal((await request('list')).status,412); state.wrong=false;
  await open(); state.close=true; assert.equal((await request('list')).status,412); state.close=false;
  await open(); svc.stop(); svc.start(port); assert.equal((await request('list')).status,412);
  await open(); const procs=daemon.supervisor.procs; procs.set(procKey,{...procs.get(procKey)});
  assert.equal((await request('list')).status,412);
  await open(); daemon.chatSessions.get(state.challenge).until=0; assert.equal((await request('list')).status,403);
  assert.equal(state.signed,0);
  await open(); state.redirect=true; assert.equal((await request('list')).status,502); assert.equal(state.signed,1);
  reg.cores.at(-1).ownerId='not-selected'; daemon.supervisor.saveRegistry(reg);
  assert.equal((await request('begin')).status,412);
  reg.cores.at(-1).ownerId=reg.bots.at(-1).id; daemon.supervisor.saveRegistry(reg);
  const startedAt=procs.get(procKey).startedAt;
  procs.get(procKey).startedAt=Date.now()+60000;
  assert.equal((await request('begin')).status,412);
  procs.get(procKey).startedAt=startedAt;
  fs.writeFileSync(path.join(dataDir,'config.json'),JSON.stringify({server:{port:port+1}}));
  assert.equal((await request('begin')).status,412);
});

test('desktop room: console and P2P cannot forward chat, ordinary console selects exact botId',async t=>{
  const {url,daemon,botId,state}=await setup(t);
  const rpc=(name,params)=>P2pHostServer.prototype.dispatchLocalRpc.call({daemon},name,params);
  for(const route of ['/api/console/rooms','/api/peers/local/console/api/rooms','/api/peers/remote/console/api/%72ooms','/api/peers/local/console/api/desktop-chat']) {
    assert.equal((await fetch(url+route+'?botId='+botId)).status,403);
  }
  for(const name of ['dash.get','dash.post','console_http']) {
    const r=await rpc(name,{botId,path:'/api/rooms'}); assert.equal(r.status??r.code,403);
  }
  assert.equal(state.signed,0);
  assert.equal((await rpc('console_http',{botId:'bot-local-1',path:'/api/status?botId='+botId})).status,400);
  assert.equal((await rpc('console_http',{path:'/api/status?botId=a&botId=b'})).status,400);
  assert.equal(JSON.parse((await rpc('console_http',{path:'/api/status?botId='+botId})).body).botId,botId);
  let seen;
  daemon.controllerPool={callRpc:async(peer,name,params)=>{seen=params;return {status:200,body:'{}'};}, closeAll(){}};
  assert.equal((await fetch(url+'/api/peers/remote/console/api/status?botId='+botId)).status,200);
  assert.equal(seen.botId,botId);
});

test('legacy dashboard RPCs preserve verbs, response shape, and exact bot selection',async t=>{
  const {daemon,botId}=await setup(t);
  const rpc=(name,params)=>P2pHostServer.prototype.dispatchLocalRpc.call({daemon},name,params);
  const path='/api/status?botId='+botId;
  for (const name of ['dash.get','dash.post','console_http']) {
    const status=r=>name==='dash.post'?r.code:r.status;
    for (const args of [{path,botId:''},{path,botId:'bot-local-1'},{path:path+'&botId='+botId},{path,coreId:'wrong'}]) {
      assert.equal(status(await rpc(name,args)),400);
    }
    for (const method of ['GET','PUT','DELETE','POST']) {
      const r=await rpc(name,{path,method,body:'123'});
      if (name==='dash.get' && method!=='GET') {assert.equal(r.ok,false);assert.equal(status(r),405);continue;}
      assert.equal(status(r),200);
      if (name==='dash.get') assert.equal(r.ok,true);
      assert.deepEqual(JSON.parse(r.body),{botId,method,body:method==='GET'?'':'123'});
    }
  }
  assert.deepEqual(JSON.parse((await rpc('dash.post',{path})).body),{botId,method:'POST',body:'{}'});
});
