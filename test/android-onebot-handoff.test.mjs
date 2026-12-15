import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { registerHooks } from 'node:module';
import { setTimeout as pause } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { execFileSync } from 'node:child_process';

test('Android persisted handoff: real console, authenticated HTTP+WS, isolation and receipt', {timeout:15000}, async t => {
  if (!process.argv.includes('--fixture')) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-handoff-'));
    try {
      const env = {...process.env}; delete env.NODE_TEST_CONTEXT;
      execFileSync(process.execPath,[import.meta.filename,'--fixture',tmp],{env,stdio:'inherit',timeout:14000});
    } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
    return;
  }
  const dir = process.argv.at(-1);
  const file = path.join(dir,'config.json');
  process.env.QQ_AGENT_DATA_DIR = dir;
  const base = new URL('../.tools/agent-app-prod-modules/bootstrap.js',import.meta.url).href;
  const hooks = registerHooks({resolve(s,c,next) {
    try { return next(s,c); } catch(e) {
      if (e.code !== 'ERR_MODULE_NOT_FOUND' || s.startsWith('.')) throw e;
      return next(s,{...c,parentURL:base});
    }
  }});
  t.after(()=>hooks.deregister());
  const {createApp} = await import('../input/agent-app/src/console/app.js');
  const cfg = await import('../input/agent-app/src/core/config.js');
  const id = '10000001';
  const original = {onebot:{enabled:false},runtime:{mode:'observe'},allow:{groups:['10002']},plugins:{enabled:false},asr:{provider:'openai'}};
  fs.writeFileSync(file,JSON.stringify(original));
  const app = createApp();
  const {IdentityPilotManager} = await import('../input/agent-app/src/identity/identity-pilot.js');
  let calls=0;
  const local={connected:false,dualVerified:false,async call(){calls++;return [{user_id:'10002'}];}};
  const pilot=new IdentityPilotManager({store:app.store,onebot:local,dataDir:dir,config:cfg.getConfig});
  try {
    await pilot.start();
    assert.equal(calls,0);
    local.connected=true;
    assert.equal(await pilot.syncFriendsWhenReady(),false);
    local.dualVerified=true;
    assert.equal(await pilot.syncFriendsWhenReady(),true);
    assert.equal(calls,1);
    local.call=async()=>({data:null});
    await pilot.reindex();
    assert.equal(pilot.friendSnapshotAt,0);
    assert.equal(pilot.identityStore.listKnownFriends().length,1);
  } finally {pilot.stop();}
  const ack = (action) => ({status:'ok',retcode:0,data:action==='get_login_info'?{user_id:id,nickname:'fixture'}:{message_id:17}});
  let httpProbes=0, wsProbes=0;
  const wire = http.createServer(async(req,res)=>{
    if(req.headers.authorization!=='Bearer fixture')return res.writeHead(403).end();
    let text='';for await(const b of req)text+=b;
    const action=JSON.parse(text).action || req.url.slice(1);
    if(action==='get_login_info')httpProbes++;
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(ack(action)));
  });
  const ws=new WebSocketServer({server:wire});
  ws.on('connection',(s,req)=>{
    if(req.headers.authorization!=='Bearer fixture')return s.close();
    s.on('message',data=>{const {action,echo}=JSON.parse(data);if(action==='get_login_info')wsProbes++;s.send(JSON.stringify({...ack(action),echo}));});
  });
  try {
    app.onebot.skipQqCatalog=true;
    wire.listen(0,'127.0.0.1');await once(wire,'listening');
    app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
    const url=`http://127.0.0.1:${app.server.address().port}/api/core/onebot/reconnect`;
    const post=body=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const port=wire.address().port;
    const patch={enabled:true,wsUrl:`ws://127.0.0.1:${port}`,httpUrl:`http://127.0.0.1:${port}`,accessToken:'fixture'};
    const old=JSON.parse(fs.readFileSync(file));
    const disk={...old,onebot:{...old.onebot,...patch,httpAccessToken:patch.accessToken}};
    const text=JSON.stringify(disk,null,2)+'\n';fs.writeFileSync(file,text);
    assert.throws(()=>cfg.updateConfig({onebot:disk.onebot}),{code:'CONFIG_CONFLICT'});
    const res=await post({...patch,persisted:true});assert.equal(res.status,200,await res.text());
    for(let i=0;i<100&&!app.onebot.dualVerified;i++)await pause(25);
    assert.ok(httpProbes && wsProbes);assert.equal(app.onebot.dualVerified,true);assert.equal(app.onebot.selfId,id);
    assert.equal(cfg.getConfigConflict(),null);
    assert.equal(fs.readFileSync(file,'utf8'),text);
    assert.equal((await app.onebot.call('send_group_msg',{group_id:10002,message:'fixture'})).message_id,17);
    const external=JSON.stringify({...disk,allow:{groups:['10003']}});fs.writeFileSync(file,external);
    assert.equal((await post({...patch,persisted:true})).status,409);
    assert.equal((await post({...patch,persisted:true,accessToken:'stale'})).status,409);
    assert.equal((await post([])).status,400);
    assert.equal(fs.readFileSync(file,'utf8'),external);
    assert.equal(app.onebot.dualVerified,true);
    fs.writeFileSync(file,text);
    cfg.updateConfig({runtime:{paused:true}});
    assert.equal(JSON.parse(fs.readFileSync(file)).onebot.accessToken,patch.accessToken);
  } finally {
    app.onebot.close();for(const s of ws.clients)s.terminate();ws.close();wire.close();app.server.close();await app.stop();
  }
});
