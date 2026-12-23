// [layer: shell-linux] Exercise the browser -> HTTP -> peer dispatcher path, not just the handler.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {WhaleLinuxDaemon} from '../linux/daemon/host-daemon.mjs';
import {P2pHostServer} from '../linux/p2p/host-server.mjs';
import {ControllerPool} from '../linux/p2p/controller-pool.mjs';
import {generateEcKeyPair} from '../linux/p2p/crypto.mjs';
import {callPeerRpc, remoteDeviceExtensions} from '../linux/web-ui/src/api.js';

const repoRoot = path.resolve(import.meta.dirname,'..');
function daemon(t) {
  const whaleHome = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'whale-peer33-'));
  const d = new WhaleLinuxDaemon({whaleHome,repoRoot,host:'127.0.0.1',port:0});
  d.p2pHost = new P2pHostServer({daemon:d,host:'127.0.0.1',port:0});
  t.after(async()=>{await d.stop();fs.rmSync(whaleHome,{recursive:true,force:true})});
  return d;
}

async function browser(t,d) {
  const {url}=await d.start(), original=globalThis.fetch, prev=globalThis.window;
  globalThis.window={localStorage:{getItem:()=>null}};
  t.after(()=>{if(prev===undefined)delete globalThis.window;else globalThis.window=prev});
  t.mock.method(globalThis,'fetch',(route,opts)=>original(url+route,{...opts,headers:{
    origin:url,'sec-fetch-site':'same-origin',...opts.headers
  }}));
  return (route,opts)=>original(url+route,opts);
}

test('paired library keeps peer identity and revisions, never writes on controller or falls back',async t=>{
  const client=daemon(t),peer=daemon(t),fetchRaw=await browser(t,client);
  const calls=[];
  client.controllerPool={callRpc:async(id,method,p)=>{
    calls.push([id,method]);assert.equal(id,'fixture');return peer.p2pHost.dispatchLocalRpc(method,p);
  }};
  const before=await remoteDeviceExtensions('fixture');
  assert.equal(before.peerId,'fixture');assert.equal(before.supportsApply,true);
  const add={kind:'mcp',id:'context7-remote',op:'add',confirm:true,revision:before.revision,timeoutMs:10000,maxCallsPerMinute:5};
  const next=await remoteDeviceExtensions('fixture',add);
  assert.equal(next.items[0].id,add.id);assert.equal(next.peerId,'fixture');assert.equal(next.supportsApply,true);
  assert.equal(client.extensionLibrary.read().items.length,0);
  await assert.rejects(remoteDeviceExtensions('fixture',add));
  await assert.rejects(remoteDeviceExtensions('fixture',{...add,revision:next.revision,op:'configure',url:'https://example.org/'}));
  const removed=await remoteDeviceExtensions('fixture',{kind:add.kind,id:add.id,op:'remove',confirm:true,revision:next.revision});
  assert.equal(removed.items.length,0);
  const n=calls.length;
  await assert.rejects(remoteDeviceExtensions('local-wsl2'));
  await assert.rejects(remoteDeviceExtensions('fixture',{...add,confirm:false}));
  assert.equal((await fetchRaw('/api/peers/fixture/extension-library')).status,403);
  assert.equal((await fetchRaw('/api/peers/local/rpc',{method:'POST',body:JSON.stringify({method:'extensionLibrary.get'})})).status,403);
  assert.equal(calls.length,n);
  client.controllerPool.callRpc=async()=>({ok:true});
  await assert.rejects(remoteDeviceExtensions('fixture'));
  client.controllerPool=null;await assert.rejects(remoteDeviceExtensions('fixture'));
  assert.equal(client.extensionLibrary.read().items.length,0);
});

test('loopback pairing: browser selects the actual peer, not a stub controller or its own catalog',async t=>{
  const peer=daemon(t),client=daemon(t);
  const pool=new ControllerPool({stateDir:client.supervisor.paths.home,identity:generateEcKeyPair(),deviceName:'controller-fixture',myOs:'linux'});
  client.controllerPool=pool;
  await peer.p2pHost.start();
  const ticket=peer.p2pHost.createPairingTicket();
  const {peerId}=await pool.pairAndConnect({uri:ticket.uri,endpointOverride:`127.0.0.1:${peer.p2pHost.listenPort}`,os:'linux'});
  await browser(t,client);
  const lib=await remoteDeviceExtensions(peerId);
  const item=lib.catalog.find(row=>row.kind==='skills' && !row.blocked);
  const after=await remoteDeviceExtensions(peerId,{op:'add',kind:item.kind,id:item.id,revision:lib.revision,confirm:true});
  assert.equal(after.items[0].id,item.id);assert.equal(after.peerId,peerId);
  assert.equal(client.extensionLibrary.read().items.length,0);
  assert.equal(peer.extensionLibrary.read().revision,after.revision);
  const report=await callPeerRpc(peerId,'health.archive',{});
  assert.equal(report.archive.schemaVersion,3);assert.equal(JSON.parse(report.archiveJson).archiveVersion,2);
});

test('login receipts distinguish saving, busy and failed; force QR uses same intent; archive carries v2 and v3',async t=>{
  const d=daemon(t);const raw=await browser(t,d),s=d.supervisor,id=s.getBot().id;
  const seen=[];
  s.sendQqCommand=()=>assert.fail('must use manual login path');
  s.requestManualLogin=async(bot,options)=>{seen.push([bot,options]);return {ok:true,stage:'saved',mode:'started-'+options.kind,intentId:'one'}};
  const q=await callPeerRpc('local','login.quickLogin',{botId:id});assert.equal(q.stage,'saved');assert.equal(q.intentId,'one');
  await callPeerRpc('local','login.forceRelogin',{botId:id,mode:'qr'});
  const r=await raw(`/api/host/bots/${id}/qq/cmd`,{method:'POST',body:JSON.stringify({action:'force_relogin',mode:'qr'})});
  assert.equal((await r.json()).stage,'saved');assert.deepEqual(seen.map(x=>x[1].kind),['quick','qr','qr']);assert.ok(seen.slice(1).every(x=>x[1].force));
  s.requestManualLogin=async()=>{throw Object.assign(new Error('busy'),{code:'login_busy'})};
  const rejected=await raw(`/api/host/bots/${id}/qq/quick-login`,{method:'POST',body:'{}'});assert.equal(rejected.status,409);assert.equal((await rejected.json()).sent,false);
  await assert.rejects(callPeerRpc('local','login.quickLogin',{botId:'not-a-bot'}));
  const a=await callPeerRpc('local','health.archive',{botId:id});assert.equal(a.archive.schemaVersion,3);assert.equal(JSON.parse(a.archiveJson).archiveVersion,2);
});

test('CLI reads its own pinned library without impersonating browser or reaching daemon',t=>{
  const d=daemon(t);
  const out=execFileSync(process.execPath,['linux/cli/whale.mjs','extensions','--home',d.supervisor.paths.home,'--url','http://127.0.0.1:1'],{cwd:repoRoot,encoding:'utf8'});
  assert.deepEqual(JSON.parse(out),d.extensionLibrary.read());
});
