import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { BotSupervisor } from '../linux/daemon/bot-registry.mjs';
import { CredentialVault } from '../linux/daemon/vault.mjs';
import { P2pHostServer } from '../linux/p2p/host-server.mjs';
import { readBehaviorConfig } from '../input/agent-app/src/features/bili-behavior/scheduler.mjs';

// Only the host script is copied. Both modules it loads are synthetic, with no
// platform access, QR generation or credentials. The host still runs
// through Node's real inherited pipes (on Windows fstat().isFIFO() is false).
const host = new URL('../android/bili-protocol-host.mjs',import.meta.url);
const synthetic = `
import fs from 'node:fs';
const scenario = () => fs.readFileSync('scenario','utf8');
export async function openOwnedBiliClient(o) {
  const test = scenario();
  if (process.argv.length !== 2 || Object.keys(process.env).some(k=>/TOKEN|COOKIE|VAULT|SECRET/.test(k))) throw Error();
  const user_id = o.selfId || '1234';
  if (o.interactive) {
    if (o.savedCookie || o.refreshMeta) throw Error();
    const url = test === 'bad_url' ? 'https://invalid.example/' : 'https://passport.bilibili.com/h5-app/passport/login/scan?qrcode_key=offline_fixture_key';
    await o.onQr({ url, expiresAt:Date.now()+5000 });
    if (test === 'waiting') await new Promise(()=>setInterval(()=>{},500));
    await o.onPersist('SESSDATA=fixture_' + test + '; bili_jct=my_fixture_csrf',user_id);
    await o.onRefreshMeta({ refreshToken:'fixture_refresh_' + test },user_id);
  } else if (!o.savedCookie || o.interactive !== false) throw Error();
  if (test === 'wrong_id') process.stdout.write(JSON.stringify({ state:'verified', selfId:'99', port:4301 })+'\\n');
  if (test === 'terminal') process.stdout.write(JSON.stringify({ state:'reauth_required', cookie:o.savedCookie })+'\\n');
  if (test === 'malformed') process.stdout.write('not_json_fixture_private\\n');
  if (test === 'verify_resume' && (!o.savedCookie.includes('fixture_rotation') || o.refreshMeta?.refreshToken !== 'fixture_refresh_rotation')) throw Error();
  return { identity:async()=>({user_id}), close:async()=>{}, o, test };
}`;
const service = `
import http from 'node:http';
import fs from 'node:fs';
export async function startBiliService({client,token,writeGrants,allowAccountWrites,allowDmReply,dmAllowUids,dmDenyUids}) {
  if (allowAccountWrites || !/^[\\w-]{40,128}$/.test(token)) throw Error();
  const { o,test }=client;
  if (test==='grants' && (JSON.stringify(writeGrants)!=='{"comment":false,"like":true,"favorite":false,"coin":true,"follow":false}' || !allowDmReply || dmAllowUids.join()!=='444' || dmDenyUids.join()!=='555')) throw Error();
  if (test==='rollback') throw Error();
  process.stderr.write('fixture_stderr_private');
  if (test==='rotate' || test==='partial') setImmediate(()=>{
    o.onPersist('SESSDATA=fixture_rotation; bili_jct=my_fixture_csrf');
    if (test==='rotate') o.onRefreshMeta({refreshToken:'fixture_refresh_rotation'});
    else process.stdout.write('{"state":"network_error"}\\n');
  });
  const server = http.createServer(async(req,res)=>{
    let body=''; for await (const chunk of req) body+=chunk;
    if(req.headers.authorization!=='Bearer '+token || JSON.parse(body).action!=='bili_dm_inbox') { res.writeHead(403); res.end(); return; }
    fs.writeFileSync('received','ok');
    res.end(JSON.stringify({status:'ok',retcode:0,data:{session_list:[]}}));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  return { bridge:{on(){},status:()=>({online:true,good:true})}, address:server.address(), close:async()=>{server.close();server.closeAllConnections();} };
}`;

function setup(t) {
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'whale-bili33-'));
  const src=path.join(base,'src','platforms','bilibili');
  fs.mkdirSync(src,{recursive:true}); fs.mkdirSync(path.join(base,'android'));
  fs.copyFileSync(host,path.join(base,'android','bili-protocol-host.mjs'));
  fs.writeFileSync(path.join(src,'authorized-client.mjs'),synthetic);
  fs.writeFileSync(path.join(src,'service.mjs'),service);
  const scenario = name=>fs.writeFileSync(path.join(base,'scenario'),name);
  scenario('normal');
  const home=path.join(base,'home');
  const events=[];
  const sup = new BotSupervisor({repoRoot:base,whaleHome:home,nodeBin:process.execPath,onEvent:e=>events.push(e)});
  const vault = sup.vault = new CredentialVault(sup.paths.secretsDir,{seed:'offline-test-only'});
  const api = new P2pHostServer({daemon:{supervisor:sup,vault,repoRoot:base}});
  const bot=sup.getBot();
  const rpc=(op,bindingId='initial-bilibili',params={})=>api.dispatchLocalRpc('bili.'+op,{botId:bot.id,bindingId,...params});
  const record=(id='initial-bilibili')=>vault.get('bili:'+bot.id+':'+id);
  const until=async (check)=>{
    const end=Date.now()+4500;
    while (!await check()) { if (Date.now()>end) assert.fail('fixture timeout: '+JSON.stringify(sup.biliSessions.logs,(_k,v)=>v instanceof Map?[...v]:v)); await delay(15); }
  };
  const state=(value,id)=>until(async()=> (await rpc('status',id)).state===value);
  const audit=async id=>{
    const sensitive=/fixture_|SESSDATA|bili_jct|refreshToken|savedCookie|qrcode_key|authLink|biliTicket/;
    const results=[events,sup.getBotStatus(bot.id),await rpc('status',id),await rpc('blackbox',id),await rpc('settingsGet',id),await rpc('actionLog',id)];
    assert.ok(!sensitive.test(JSON.stringify(results)),'private frame in public response');
    for (const name of fs.readdirSync(home,{recursive:true})) {
      const f=path.join(home,name);
      if (fs.statSync(f).isFile()) assert.ok(!sensitive.test(fs.readFileSync(f,'utf8')),'private frame in '+name);
    }
  };
  t.after(async()=>{ await sup.stopAll(); fs.rmSync(base,{recursive:true,force:true,maxRetries:3}); });
  return {rpc,record,sup,bot,vault,scenario,state,until,audit,api};
}

test('host pipe precondition: valid pipes reach resume check; NUL input is rejected',()=>{
  const input = JSON.stringify({selfId:'1234', token:'x'.repeat(43), interactive:false});
  for (const pipe of [true,false]) {
    const res=spawnSync(process.execPath,[fileURLToPath(host)],{ input:pipe ? input:undefined, stdio:[pipe?'pipe':'ignore','pipe','pipe'], encoding:'utf8' });
    assert.equal(res.status,1); assert.equal(res.stderr,'');
    assert.equal(JSON.parse(res.stdout).state,pipe?'reauth_required':'invalid_configuration');
  }
});

test('blank resume does not launch or enroll; cancellation is slot-local; no challenge in snapshot or logs',async t=>{
  const {sup,bot,rpc,record,scenario,state,audit,api}=setup(t);
  assert.equal(sup.startBili(bot.id).ok,false);
  assert.equal((await rpc('reauthorize')).ok,false);
  assert.equal((await rpc('enroll','../invalid')).ok,false);
  assert.equal((await rpc('enroll','X',{slot:'x'})).ok,false);
  assert.equal(sup.procs.size,0);
  scenario('waiting');
  const ack=await api.dispatchLocalRpc('bili.enroll',{botId:bot.id,slot:'test',fresh:true});
  assert.equal(ack.accepted,true); assert.equal(ack.state,'starting');
  await state('awaiting_confirmation','test');
  assert.ok((await rpc('status','test')).authLink);
  assert.equal((await rpc('status','test')).running,false);
  assert.equal((await rpc('enroll','test')).ok,false);
  assert.equal((await rpc('enrollCancel','other')).ok,false);
  assert.ok(!JSON.stringify(sup.getBotStatus(bot.id)).includes('qrcode_key'));
  assert.equal((await rpc('enrollCancel','test')).ok,true);
  assert.equal(sup.procs.size,0); assert.equal(record('test'),null);
  await audit('test');
});

test('enrollment, rollback, verified reauthorization, paired rotation and resume preserve private generations',async t=>{
  const {rpc,record,sup,bot,scenario,state,until,audit}=setup(t);
  await rpc('enroll'); await state('enrolled');
  assert.equal(record().selfId,'1234'); assert.equal(sup.procs.size,0);
  assert.equal((await rpc('enroll')).ok,false);
  assert.equal(sup.biliBindings(bot.id)[0].accountId,'1234');
  const original=record();
  scenario('rollback'); await rpc('reauthorize'); await state('failed');
  await until(()=>!sup.procs.size); assert.deepEqual(record(),original);
  scenario('replace'); await rpc('reauthorize'); await state('verified');
  const replaced=record(); assert.notEqual(replaced.cookie,original.cookie); assert.notEqual(replaced.refreshMeta.refreshToken,original.refreshMeta.refreshToken);
  await rpc('stop'); scenario('partial'); await rpc('start'); await state('network_error');
  await until(()=>!sup.procs.size); assert.deepEqual(record(),replaced);
  scenario('rotate'); await rpc('start'); await state('verified');
  await until(()=>record().refreshMeta.refreshToken==='fixture_refresh_rotation');
  scenario('verify_resume'); await rpc('restart'); await state('verified');
  assert.ok((await rpc('status')).port>=1024);
  await audit();
  await rpc('forget'); assert.deepEqual(record(),{selfId:'1234'}); assert.equal(sup.procs.size,0);
  assert.equal((await rpc('start')).ok,false); assert.equal((await rpc('status')).hasSaved,false);
  scenario('replace');
  assert.equal((await rpc('reauthorize')).ok,true); await state('verified');
});

test('untrusted frames, mismatched identities, invalid challenge and terminal followed by verified fail closed',async t=>{
  const {rpc,scenario,state,sup,record,audit,until}=setup(t);
  scenario('bad_url'); await rpc('enroll'); await state('protocol_failed'); await until(()=>!sup.procs.size);
  for (const test of ['wrong_id','malformed','terminal']) {
    scenario(test);
    const response=await rpc('importCookie',undefined,{rawCookie:'SESSDATA=fixture_new; bili_jct=my_fixture_csrf; DedeUserID=5432'});
    assert.equal(response.ok,false); await until(()=>!sup.procs.size);
    assert.equal(record(),null); assert.equal((await rpc('status')).running,false);
    await audit();
  }
});

test('flat behavior policy, independent grants, DM lists, live revocation and multi-slot stopAll',async t=>{
  const {rpc,scenario,sup,bot,record,until,audit}=setup(t);
  const config={'browse.enabled':false,'write.likeEnabled':true,'write.coinEnabled':true,'dm.enabled':true,'dm.allowUids':['444'],'dm.denyUids':['555'],cookie:'fixture_drop',token:'fixture_drop'};
  const saved=await rpc('settingsSet',undefined,{json:JSON.stringify(config)});
  assert.equal(saved.ok,true); assert.equal('cookie' in saved.settings,false);
  const settings=await rpc('settingsGet'); assert.equal(settings['write.likeEnabled'],true); assert.deepEqual(settings.settings,JSON.parse(settings.json));
  assert.equal(readBehaviorConfig(sup.botPaths(bot).dataDir)['write.likeEnabled'],true);
  assert.equal((await rpc('settingsSet','other',{settings:{'dm.allowUids':['invalid']}})).ok,false);
  assert.equal((await rpc('settingsSet','other',{settings:{'write.enabled':'true'}})).ok,false);
  scenario('grants');
  const cookie='SESSDATA=fixture_new; bili_jct=my_fixture_csrf; DedeUserID=';
  const imp=await rpc('importCookie',undefined,{rawCookie:cookie+'9876',acTimeValue:'fixture_refresh'});
  assert.equal(imp.state,'verified'); assert.equal(imp.uid,'9876');
  const dir=sup.biliSessions.dataDir(bot,'initial-bilibili');
  assert.equal(readBehaviorConfig(dir).enabled,true); assert.equal(readBehaviorConfig(dir).selfId,'9876');
  assert.ok(!fs.existsSync(path.join(dir,'bili-protocol.json')));
  await [...sup.biliSessions.runs.values()][0].scheduler.behavior.runOnce();
  assert.equal(fs.readFileSync(path.join(sup.repoRoot,'received'),'utf8'),'ok');
  scenario('normal');
  assert.equal((await rpc('importCookie','other',{rawCookie:cookie+'9876'})).ok,false);
  await until(()=>sup.procs.size===1);
  assert.equal((await rpc('importCookie','other',{rawCookie:cookie+'9999'})).ok,true);
  assert.equal(sup.procs.size,2); assert.equal(record('other').selfId,'9999');
  fs.writeFileSync(path.join(dir,'bili-actions.jsonl'),JSON.stringify({at:Date.now(),kind:'comment_sent',cookie:'fixture_drop'})+'\n');
  assert.equal((await rpc('actionLog')).rows[0].kind,'comment_sent'); assert.equal((await rpc('actionLog','other')).total,0);
  fs.unlinkSync(path.join(dir,'bili-actions.jsonl'));
  const revoke=await rpc('settingsSet',undefined,{settings:{'write.likeEnabled':false}});
  assert.equal(revoke.restartRequired,true); await until(()=>sup.procs.size===1);
  assert.equal(readBehaviorConfig(dir).enabled,false); assert.equal((await rpc('status','other')).running,true);
  assert.equal((await rpc('start')).ok,true); await until(async()=> (await rpc('status')).running);
  await sup.stopAll(); assert.equal(sup.procs.size,0); await audit();
});

test('stopAll wins a concurrent restart; rejected spawns are not accepted or kept in the registry',async t=>{
  const {rpc,sup,until}=setup(t);
  const res=await rpc('importCookie',undefined,{rawCookie:'SESSDATA=fixture_new; bili_jct=my_fixture_csrf; DedeUserID=8765'});
  assert.equal(res.ok,true);
  const restarting=rpc('restart');
  await sup.stopAll();
  assert.equal((await restarting).ok,false);
  assert.equal(sup.procs.size,0);
  sup.nodeBin=path.join(sup.repoRoot,'missing-node');
  assert.equal((await rpc('start')).ok,false);
  await until(()=>!sup.procs.size);
});

test('old encrypted default session migrates only on verified resume; shared core and case-distinct slots stay separate',async t=>{
  const {sup,bot,rpc,record,vault,scenario,state,until,audit}=setup(t);
  const legacy='bili:'+bot.id;
  vault.set(legacy,{cookie:'DedeUserID=8899; SESSDATA=fixture_old; bili_jct=my_fixture_csrf'});
  assert.equal((await rpc('start','other')).ok,false);
  scenario('terminal'); await rpc('start'); await state('reauth_required'); await until(()=>!sup.procs.size);
  assert.ok(vault.get(legacy)); assert.equal(record(),null);
  scenario('normal'); await rpc('start'); await state('verified');
  assert.equal(record().selfId,'8899'); assert.equal(vault.get(legacy),null);
  const other=sup.createBot({coreId:bot.coreId,platforms:['bilibili']});
  sup.saveBiliSettings(bot.id,'ABC',{'write.coinEnabled':true});
  sup.saveBiliSettings(bot.id,'abc',{'write.favoriteEnabled':true});
  sup.saveBiliSettings(other.id,'ABC',{'write.likeEnabled':true});
  for (const [owner,id,permission] of [[bot,'ABC','coin'],[bot,'abc','favorite'],[other,'ABC','like']]) {
    const cfg=readBehaviorConfig(sup.biliSessions.dataDir(owner,id));
    assert.equal(cfg.botId,owner.id); assert.equal(cfg.bindingId,id);
    for(const action of ['coin','favorite','like']) assert.equal(cfg[`write.${action}Enabled`],action===permission);
  }
  await audit();
});

test('Web accepts direct Android, wrapped and JSON settings; failed or queued commands are not completed',async()=>{
  const ui=fs.readFileSync(new URL('../linux/web-ui/src/components/PlatformDetailPage.jsx',import.meta.url),'utf8');
  const parse=ui.match(/const parsed = (bsRes\?.+);/)[1];
  const direct={'write.enabled':false,'dm.allowUids':['88']};
  for (const bsRes of [direct,{settings:direct},{json:JSON.stringify(direct)}]) assert.equal(JSON.stringify(vm.runInNewContext(parse,{bsRes})),JSON.stringify(direct));
  const results=[];
  const action=vm.runInNewContext('('+ui.match(/const runAction = (async \(label, fn\) => \{[\s\S]*?\n  \});/)[1]+')',{setBusy(){},notify:x=>results.push(x),refresh:async()=>{}});
  await action('启动 B 站',async()=>({ok:false,msg:'not accepted'}));
  await action('申请授权二维码',async()=>({ok:true}));
  await action('快登',async()=>({accepted:true,msg:'waiting'}));
  assert.match(results[0],/失败.*not accepted/); assert.doesNotMatch(results[1],/已完成/); assert.equal(results[2],'waiting');
});
