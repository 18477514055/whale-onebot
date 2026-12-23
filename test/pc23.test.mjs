import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import {ExtensionLibrary} from '../linux/daemon/extension-library.mjs';
import {WhaleLinuxDaemon} from '../linux/daemon/host-daemon.mjs';
import {P2pHostServer} from '../linux/p2p/host-server.mjs';
import {deviceExtensions} from '../linux/web-ui/src/api.js';
import {describeRoute} from '../linux/web-ui/src/utils/tabSync.js';

const root = path.resolve(import.meta.dirname,'..');
const temporary = t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'pc23-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
};
const selected = (lib,op,kind,id,opts={}) => ({peerId:'local',op,kind,id,revision:lib.read().revision,confirm:true,...opts});
const limits = {timeoutMs:12000,maxCallsPerMinute:27};

test('device library: allowlisted persistent pins and numeric defaults, stale edits, no credentials or cross-device changes',async t=>{
  const home=temporary(t), library=new ExtensionLibrary(home,root);
  const before=library.read();
  assert.equal(before.items.length,0);
  assert(before.catalog.some(e=>e.kind==='mcp' && e.blocked));
  const add=selected(library,'add','mcp','context7-remote',limits);
  for (const overrides of [{peerId:'remote'},{confirm:false},{id:'filesystem'},{timeoutMs:0},{maxCallsPerMinute:121},
    {headers:{}},{env:{}},{url:'https://example.invalid/mcp'},{enabled:true},{toolGrants:{}}]) {
    await assert.rejects(library.change({...add,...overrides}));
  }
  assert.deepEqual(fs.readdirSync(home),[]);
  await library.change(add);
  await assert.rejects(library.change({...add,id:'deepwiki-remote'}),{status:409});
  await library.change(selected(library,'configure','mcp',add.id,{...limits,timeoutMs:48000}));
  const fresh=new ExtensionLibrary(home,root).read();
  assert.equal(fresh.items[0].timeoutMs,48000);
  assert.deepEqual(Object.keys(fresh.items[0]).sort(),['id','kind','maxCallsPerMinute','sha256','timeoutMs']);
  assert.equal(new ExtensionLibrary(temporary(t),root).read().items.length,0);
  await library.change(selected(library,'remove','mcp',add.id));
  assert.equal(library.read().items.length,0);
  const file=path.join(home,'extension-library.json');
  fs.writeFileSync(file,'malformed');
  await assert.rejects(library.change(add));
  assert.equal(fs.readFileSync(file,'utf8'),'malformed');
});

test('plugin and skill selection pins current snapshot, refuses old runtimes, drift, duplicate installs and missing confirmation',async t=>{
  const library=new ExtensionLibrary(temporary(t),root);
  const bot={botId:'bot-test',coreId:'core-test'};
  const scope={botId:bot.botId,scopeId:randomUUID(),revision:'v1'};
  const plugin=library.read().catalog.find(r=>r.kind==='plugins' && !r.blocked);
  const skill=library.read().catalog.find(r=>r.kind==='skills' && !r.blocked);
  for(const row of [plugin,skill]) await library.change(selected(library,'add',row.kind,row.id));
  const state={}; const writes=[];
  const request=async (botId,coreId,route,body)=>{
    assert.deepEqual({botId,coreId},bot);
    if(body) {
      writes.push({route,body});
      return {ok:true,id:plugin.id,skill:{id:skill.id},updated:false,upgraded:false};
    }
    if(route==='/api/plugins/index') return {pinnedInstall:!state.old,stale:false,plugins:[{...plugin,compatible:true,...state.patch}]};
    if(route==='/api/plugins') return {plugins:state.installed ? [plugin] : []};
    if(route==='/api/skills') return {...scope,skills:state.installed ? [skill] : []};
    assert.equal(route,`/api/skills/market/preview?full=1&id=${skill.id}`);
    return {...scope,entry:{...skill,...state.patch},stale:false,...state.preview};
  };
  const apply=(row,opts={})=>library.change(selected(library,'apply',row.kind,row.id,{...bot,...opts}),request);
  state.old=true; await assert.rejects(apply(plugin)); state.old=false;
  state.preview={botId:'other'}; await assert.rejects(apply(skill)); state.preview={};
  for(const row of [plugin,skill]) {
    await assert.rejects(apply(row,{confirm:false}));
    await assert.rejects(apply(row,{botId:''}));
    await assert.rejects(apply(row,{peerId:'remote'}));
    state.installed=true; await assert.rejects(apply(row)); state.installed=false;
    state.patch={sha256:'0'.repeat(64)}; await assert.rejects(apply(row)); state.patch={};
  }
  assert.equal(writes.length,0);
  await apply(plugin); await apply(skill);
  assert.deepEqual(writes,[
    {route:'/api/plugins/install',body:{id:plugin.id,expectedSha256:plugin.sha256,expectedVersion:plugin.version,confirm:true}},
    {route:'/api/skills/market/install',body:{id:skill.id,scopeId:scope.scopeId,revision:'v1',expectedSha256:skill.sha256,confirm:true}}
  ]);
});

test('real loopback daemon to real MCP selection: only selected core changes; no automatic enable, overwrite or forwarding',async t=>{
  const home=temporary(t);
  const daemon=new WhaleLinuxDaemon({whaleHome:home,host:'127.0.0.1',port:0});
  const sup=daemon.supervisor;
  const bot=sup.createBot({name:'selected',platforms:[]});
  const {dataDir}=sup.botPaths(bot);
  const state={health:0,api:0};
  const env={...process.env};
  t.after(()=>{process.env=env;});
  for(const k of ['QQ_AGENT_ROBOT_ID','QQ_AGENT_BOT_CONFIG','QQ_AGENT_BINDING_ID','WHALE_AGENT_PLATFORM','QQ_AGENT_DURABLE_DIR']) delete process.env[k];
  Object.assign(process.env,{QQ_AGENT_DATA_DIR:dataDir,WHALE_HOME:home,WHALE_BOT_ID:bot.id,WHALE_CORE_ID:bot.coreId,WHALE_SKILL_POOL_DIR:path.join(home,'pool')});
  const {getConfig,updateConfig,DATA_DIR}=await import('../input/agent-app/src/core/config.js');
  assert.equal(DATA_DIR,dataDir);
  const {registerMcpRoutes}=await import('../input/agent-app/src/console/routes/mcp.js');
  const {createRouter}=await import('../input/agent-app/src/console/router.js');
  const json=(res,status,value)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
  const router=createRouter({authorize:()=>true,json});
  registerMcpRoutes(router,{json,isLoopbackRemote:req=>req.socket.remoteAddress==='127.0.0.1',
    readBody:async req=>{let raw='';for await(const c of req)raw+=c;return JSON.parse(raw);},
    mcpManager:{status:()=>getConfig().mcp.servers.map(({id})=>({id}))}});
  const {acquireInstanceLock}=await import('../input/agent-app/src/core/instance-lock.js');
  const lock=acquireInstanceLock(dataDir);
  t.after(()=>lock.release());
  const agent=http.createServer((req,res)=>{
    assert(!req.headers['x-whale-room-owner']);
    if(req.url==='/healthz'){
      state.health++; state.socket=req.socket;
      return json(res,200,{ok:true,consoleRunId:state.stale ? randomUUID() : lock.runId});
    }
    state.api++;
    if(!state.console) assert(req.socket===state.socket);
    return router.handle(req,res);
  });
  t.after(async()=>{sup.procs.clear();await daemon.stop();await new Promise(resolve=>agent.close(resolve));});
  await new Promise(resolve=>agent.listen(0,'127.0.0.1',resolve));
  const port=agent.address().port;
  const reg=sup.loadRegistry(); reg.activeBotId=reg.bots[0].id;
  reg.bots.find(b=>b.id===bot.id).agentPort=port; sup.saveRegistry(reg);
  const other=sup.botPaths(reg.bots[0]).dataDir;
  const previous=fs.readdirSync(other);
  sup.procs.set(`${bot.id}:agent`,{pid:process.pid,startedAt:Date.now()-1000,child:{exitCode:null}});
  assert.equal(fs.existsSync(path.join(dataDir,'.room-owner.json')),false);
  updateConfig({server:{port,host:'127.0.0.1'},mcp:{enabled:false,servers:[{id:'prior',transport:'http',url:'https://example.org/mcp',enabled:false}]}});
  const existing=structuredClone(getConfig().mcp.servers[0]);
  const {url}=await daemon.start();
  const api='/api/extension-library?peerId=local';
  const call=(body,route=api,headers={})=>fetch(url+route,{method:body?'POST':'GET',
    headers:{origin:url,'x-whale-library':'desktop','sec-fetch-site':'same-origin','content-type':'application/json',...headers},
    ...(body ? {body:JSON.stringify(body)} : {})});
  const library=daemon.extensionLibrary;
  const row='context7-remote';
  const add=selected(library,'add','mcp',row,limits);
  assert.equal((await call(add,api+'&peerId=local')).status,403);
  assert.equal((await call(add,api,{origin:'https://example.org'})).status,403);
  assert.equal((await call(add,api,{'x-forwarded-for':'127.0.0.1'})).status,403);
  assert.equal((await call(add)).status,200);
  const data=await (await call()).json();
  assert.equal(data.items[0].id,row);
  const body=selected(library,'apply','mcp',row,{botId:bot.id,coreId:bot.coreId});
  assert.equal((await call({...body,coreId:reg.bots[0].coreId})).status,412);
  state.stale=true; assert.equal((await call(body)).status,412); state.stale=false;
  assert.equal(state.api,0);
  const result=await call(body);
  assert.equal(result.status,200,await result.text());
  assert.equal(state.api,2);
  assert.equal((await call(body)).status,409);
  const mcp=getConfig().mcp;
  assert.equal(mcp.enabled,false); assert.deepEqual(mcp.servers[0],existing);
  assert.equal(mcp.servers.length,2); assert.equal(mcp.servers[1].enabled,false);
  assert.equal(mcp.servers[1].id,row); assert.equal(mcp.servers[1].timeoutMs,limits.timeoutMs);
  assert.equal(mcp.servers[1].maxCallsPerMinute,limits.maxCallsPerMinute);
  assert.equal(mcp.servers[1].toolMounting,'meta'); assert.deepEqual(fs.readdirSync(other),previous);
  await call(selected(library,'remove','mcp',row)); assert.equal(getConfig().mcp.servers.length,2);
  // The authenticated device RPC must hit the same generation-checked core, not
  // the generic HTTP forwarder (which deliberately blocks /api/mcp/select).
  const remote=(body)=>P2pHostServer.prototype.dispatchLocalRpc.call({daemon},'extensionLibrary.change',body);
  const second=library.read().catalog.find(x=>x.kind==='mcp' && x.id!==row && !x.blocked);
  assert.ok(second);
  const ack=await remote({op:'add',kind:'mcp',id:second.id,revision:library.read().revision,confirm:true,...limits});
  const pick={op:'apply',kind:'mcp',id:second.id,revision:ack.revision,confirm:true,botId:bot.id,coreId:bot.coreId};
  await assert.rejects(remote({...pick,coreId:reg.bots[0].coreId}));
  assert.equal((await remote(pick)).botId,bot.id);
  assert.equal(getConfig().mcp.servers.find(e=>e.id===second.id)?.enabled,false);
  const hits=state.api;
  for(const route of ['/api/mcp/select','api/mcp/%73elect','/api/mcp/x/../select','/api/extension-library?peerId=local']) {
    for(const rpc of ['dash.post','dash.get','console_http']) {
      const r=await P2pHostServer.prototype.dispatchLocalRpc.call({daemon},rpc,{botId:bot.id,path:route});
      assert.equal(r.status??r.code,403);
    }
  }
  for(const peer of ['remote','local-wsl2']) {
    assert.equal((await call({},`/api/peers/${peer}/console/api/mcp/select?botId=${bot.id}`)).status,403);
  }
  assert.equal(state.api,hits);
  state.console=true;
  // Real local console still reaches the agent, which rejects a missing explicit confirmation.
  assert.equal((await call({},`/api/peers/local/console/api/mcp/select?botId=${bot.id}`)).status,409);
  assert.equal(state.api,hits+1);
});

test('desktop routing and browser guard: unsupported peers never fall back to the local store',async t=>{
  const requests=[];
  t.mock.method(globalThis,'fetch',async (url,opts)=>{requests.push([url,opts]);return Response.json({ok:true});});
  await assert.rejects(deviceExtensions('remote'));
  await assert.rejects(deviceExtensions('local',{peerId:'local-wsl2'}));
  assert.equal(requests.length,0);
  const prev=globalThis.window;
  globalThis.window={localStorage:{getItem:()=>null}};
  t.after(()=>{if(prev===undefined)delete globalThis.window;else globalThis.window=prev;});
  await deviceExtensions('local');
  assert.equal(requests[0][0],'/api/extension-library?peerId=local');
  assert.equal(requests[0][1].redirect,'error');
  assert.equal(describeRoute({page:'extensions'}).title,'扩展库');
});
