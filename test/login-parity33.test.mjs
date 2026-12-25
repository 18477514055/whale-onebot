// No QQ installation, account, remote peer or native module. Run the real worker state
// machine and /cmd loop in a VM, and the real flow writer in isolated Node processes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import { EventEmitter, once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { registerHooks } from 'node:module';
import { openManualQrRequests, validManualQrRequest, MANUAL_QR_HANDOFF_EXIT, CLEAN_REINIT_EXIT } from '../android/health/manual-qr-request.mjs';
import { inspectQuickLoginList, isAcceptableLoginIdentity, classifyLoginError, sanitizeVerifyUrl } from '../android/container-watchdog.mjs';

const hooks = registerHooks({ load(url, context, next) {
  if (url.endsWith('/linux/daemon/qq-client.mjs')) return { format:'module', shortCircuit:true,
    source:'export const findInstalledQqAppDir=()=>({appDir:"",installed:false});' };
  return next(url, context);
} });
const { BotSupervisor } = await import('../linux/daemon/bot-registry.mjs');
hooks.deregister();
const root = path.resolve(import.meta.dirname, '..');
const source = fs.readFileSync(path.join(root,'android/container-bot.mjs'),'utf8');
const slice = (begin,end,text=source) => {
  const i=text.indexOf(begin), j=text.indexOf(end,i+1);
  assert.ok(i>=0 && j>i, begin); return text.slice(i,j);
};
const setup = slice('const SLOT_ARG =','const BLACKBOX_FILE =')
  + slice('let authenticated = false;', 'login.addKernelLoginListener(listener);')
  + slice('async function handleManualQrRequest(request)','/** 手动热重连')
  + slice('function startLocalControlServer()', '\nstartLocalControlServer();')
  + slice('let cmdBusy = false;', '// 文件大小采样')
  + '\nglobalThis.listener = listener;';
const noop = () => {};
const turn = () => new Promise(resolve => setImmediate(resolve));
const json = file => JSON.parse(fs.readFileSync(file,'utf8'));
const write = (file,obj) => fs.writeFileSync(file,JSON.stringify(obj));
const account = { uin:'100000001', uid:'fixture', isQuickLogin:true };

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'login33-'));
  t.after(() => fs.rmSync(home,{recursive:true,force:true}));
  const sup = new BotSupervisor({ repoRoot:root, whaleHome:home });
  const bot = sup.loadRegistry().bots[0], bp=sup.botPaths(bot), id=bot.id;
  const launches=[];
  // Keep the real generation bookkeeping and exit callbacks, replacing only spawn, log and timers.
  const timers=[];
  const managed=vm.runInNewContext('({' + BotSupervisor.prototype._spawnManaged.toString() + '})._spawnManaged', {
    fs:{...fs,createWriteStream:()=>({write:noop,end:noop})}, path, process:{platform:process.platform},
    openManualQrRequests, MANUAL_QR_HANDOFF_EXIT, CLEAN_REINIT_EXIT,
    setTimeout(fn) { timers.push(fn); return {unref:noop}; },
    spawn(_cmd,args,{env}) {
      const child=Object.assign(new EventEmitter(),{pid:101+launches.length,exitCode:null,killed:false});
      launches.push({args,env,child}); return child;
    }
  });
  sup._spawnManaged=managed;
  return {sup,bp,id,launches,timers};
}

function worker(t, {args,env}, options={}) {
  const dir=env.WHALE_STATE_DIR, trace=[];
  const state={phase:'starting',startedAt:new Date().toISOString(),quickStage:'idle',loginGeneration:env.WHALE_LOGIN_GENERATION};
  const c = vm.createContext({
    path, fs, http, Buffer, randomUUID, randomBytes, timingSafeEqual, openManualQrRequests, validManualQrRequest, MANUAL_QR_HANDOFF_EXIT,
    process:{argv:args, env, pid:101, exit:code=>trace.push(code)}, state, ctlServer:null,
    initStarted:false, switchAccountPending:false, finished:false, BOT_UIN:account.uin, OWNER_UIN:'100000002',
    inspectQuickLoginList,isAcceptableLoginIdentity,classifyLoginError,sanitizeVerifyUrl,sanitizeQrUrl:()=>'',CLIENT_VER:'test',
    login:{getLoginList:()=>[account], quickLoginWithUin:()=>{trace.push('quick');return {result:0};},
      getQRCodePicture:()=>trace.push('qr'), connect:noop, ...options},
    save:(phase,patch)=>Object.assign(state,patch,{phase}), healthEmit:noop, flushHealth:noop,
    clearQrArtifacts:noop,stopAuxiliaryWorkers:noop,checkpointLoginDb:noop,endLoginObservation:noop,
    onebot:null,originalChat:null,log:noop,recordBlackbox:noop,applyResolvedAccountToEnv:noop,syncDeviceBirthForAccount:noop,
    beginLoginObservation:noop,msfDisconnectedSince:0,computeColdStartWarmup:()=>({}),applyRiskDefenseLevel:noop,
    callbackObserver:{snapshot:noop},riskProfileStore:{noteLogin:()=>({advisoryLevel:'normal'})},
    egressMonitor:{start:noop},resolveActiveEgressProxyUrl:noop,initializeSession:noop,setImmediate,
    setInterval(fn){ c.poll=fn;return {unref:noop}; },clearTimeout,
    setTimeout(fn,ms){ if(ms===150){fn();return {unref:noop};}return setTimeout(fn,ms).unref(); }
  });
  vm.runInContext(setup,c);
  t.after(()=>c.ctlServer?.close());
  return {c,trace,dir,ready:()=>c.listener.onLoginConnected(), tick:async()=>{c.poll();await turn();},
    control:async()=>{c.startLocalControlServer();await once(c.ctlServer,'listening');assert.ok(fs.existsSync(path.join(dir,'.ctl.json')));}};
}

for (const mode of ['linux','windows']) test(`${mode} 冷快登：就绪前零提交，同一意图一次；过期、换代、无点击、已消费不提交`,async t=>{
  const {sup,bp,id,launches}=fixture(t);
  const click=await sup.requestManualLogin(id,{kind:'quick'});
  assert.equal(click.stage,'saved'); const launch=launches[0]; launch.env.WHALE_RUNTIME=mode;
  assert.ok(launch.args.includes('--manual-quick='+click.intentId));
  const file=path.join(bp.stateDir,'manual-quick.json'),intent=json(file);
  for(const [args,patch] of [[[launch.args[0]],{}],[[launch.args[0],'--manual-quick='+randomUUID()],{}],
    [launch.args,{at:Date.now()-116000}],[launch.args,{id:randomUUID()}]]) {
    write(file,{...intent,...patch});
    write(path.join(bp.stateDir,'skip-auto-quick-once.json'),{action:'force_relogin',mode:'qr',at:Date.now()});
    const wrong=worker(t,{...launch,args});wrong.ready();await wrong.tick();assert.deepEqual(wrong.trace,[]);
  }
  write(file,intent);
  const live=worker(t,launch);await live.tick();assert.deepEqual(live.trace,[]);
  live.ready();await live.tick();live.ready();await live.tick();assert.deepEqual(live.trace,['quick']);
  assert.equal(live.c.state.quickStage,'accepted');
  const replay=worker(t,launch);replay.ready();await replay.tick();assert.deepEqual(replay.trace,[]);
});

test('热扫码：快/慢/失败回调、同步异常、文件与命令重放都至多一次',async t=>{
  for(const timing of ['fast','slow','failed','threw','promise-rejected']) {
    const {sup,id,launches}=fixture(t);sup.startQq(id);
    const picture=()=>w.c.listener.onQRCodeGetPicture({pngBase64QrcodeData:'AA=='});
    const w=worker(t,launches[0],{getQRCodePicture(){
      w.trace.push('qr'); if(timing==='fast') picture();
      if(timing==='failed') w.c.listener.onQRCodeSessionFailed(1,5,'');
      if(timing==='threw') throw Error('native fixture');
      if(timing==='promise-rejected') return Promise.reject(Error('native fixture'));
    }}); w.ready();await w.control();
    const result=sup.requestManualLogin(id,{kind:'qr'});
    await w.tick(); // Poll can run before the HTTP request arrives, too.
    if(['threw','failed','promise-rejected'].includes(timing)) await assert.rejects(result,{code:'login_rejected'});
    else assert.equal((await result).stage,timing==='fast'?'qr-ready':'submitted');
    if(timing==='slow') picture();
    const intent=json(path.join(w.dir,'manual-qr.json'));
    assert.equal((await w.c.executeCommand({action:'request_qr',intent})).ok,false);
    await w.tick();await w.tick();assert.deepEqual(w.trace,['qr']);
  }
});

test('热快登：原生拒绝、受理和验身确认分开；等待期间不可被第二次点击覆盖',async t=>{
  for (const stage of ['rejected','submitted','confirmed']) {
    const {sup,id,launches}=fixture(t);sup.startQq(id);
    const w=worker(t,launches[0],{ quickLoginWithUin(){
      w.trace.push('quick'); if(stage==='confirmed') w.c.listener.onLoginSuccess(account);
      return {result:stage==='rejected'?140022015:0};
    }});w.ready();await w.control();
    const work=sup.requestManualLogin(id,{kind:'quick'});
    await assert.rejects(sup.requestManualLogin(id,{kind:'quick'}),{code:'login_busy'});
    if(stage==='rejected') {await assert.rejects(work,{code:'login_rejected'});assert.equal(w.c.state.quickLoginResultCode,'140022015');}
    else assert.equal((await work).stage,stage);
    await w.tick();assert.deepEqual(w.trace,['quick']);
  }
});

test('HTTP 200 忙、非 2xx、拒绝、错号回执和丢回执均不写回退命令', async t=>{
  for (const [status,ack,code] of [[200,{ok:true,accepted:false,busy:true},'login_busy'],[409,{ok:false},'login_rejected'],
    [200,{ok:true,accepted:false},'login_rejected'],[200,{ok:true,accepted:true,intentId:randomUUID(),stage:'confirmed'},'login_unconfirmed'],
    [200,null,'login_unconfirmed']]) {
    const {sup,id,launches,bp}=fixture(t);sup.startQq(id);const w=worker(t,launches[0]);w.ready();
    const srv=http.createServer((req,res)=>{req.resume();res.writeHead(status);res.end(ack?JSON.stringify(ack):'');});
    srv.listen(0,'127.0.0.1');await once(srv,'listening');t.after(()=>srv.close());
    write(path.join(bp.stateDir,'.ctl.json'),{token:'fixture',port:srv.address().port,generation:launches[0].env.WHALE_LOGIN_GENERATION});
    await assert.rejects(sup.requestManualLogin(id,{kind:'quick'}),{code});
    assert.ok(!fs.existsSync(path.join(bp.stateDir,'cmd.json')));await w.tick();assert.deepEqual(w.trace,[]);
  }
});

test('真实 /cmd 忙时两种点击均拒绝，解锁后无补提交；快登读表中发生换代也不调用原生',async t=>{
  const {sup,id,launches,bp}=fixture(t);sup.startQq(id);
  const w=worker(t,launches[0],{getLoginList(){
    const file=path.join(bp.stateDir,'manual-quick.json');
    write(file,{...json(file),id:randomUUID()});return [account];
  }});w.ready();
  delete w.c.process.env.WHALE_LOGIN_GENERATION;
  await w.control();
  assert.equal(json(path.join(bp.stateDir,'.ctl.json')).generation,w.c.state.loginGeneration);
  vm.runInContext('cmdBusy = true;',w.c);
  for (const kind of ['quick','qr']) await assert.rejects(sup.requestManualLogin(id,{kind}),{code:'login_busy'});
  vm.runInContext('cmdBusy = false;',w.c);
  await w.tick();await w.tick();assert.deepEqual(w.trace,[]);
  await assert.rejects(sup.requestManualLogin(id,{kind:'quick'}),{code:'login_intent_invalid'});
  await w.tick();assert.deepEqual(w.trace,[]);assert.equal(w.c.state.quickStage,'cancelled');
});

test('回退文件与启动参数的领取互斥，换代、过期和裸命令不能补提交',async t=>{
  for (const kind of ['quick','qr']) for(const variant of ['normal','expired','generation']) {
    const {sup,id,launches,bp}=fixture(t);sup.startQq(id);
    const result=await sup.requestManualLogin(id,{kind});assert.equal(result.stage,'saved');
    const file=path.join(bp.stateDir,'cmd.json'),cmd=json(file);
    if(variant==='generation')launches[0].env.WHALE_LOGIN_GENERATION=randomUUID();
    if(variant==='expired'){cmd.intent.at-=116000;write(file,cmd);write(path.join(bp.stateDir,`manual-${kind}.json`),cmd.intent);}
    const w=worker(t,launches[0]);w.ready();await w.tick();write(file,cmd);await w.tick();
    assert.equal((await w.c.executeCommand({action:cmd.action})).ok,false);
    assert.deepEqual(w.trace,variant==='normal'?[kind]:[]);
  }
});

test('43 仅交接已领取的同一意图；42、交接中停止、替换或无凭据的 43 不重拉',async t=>{
  for(const variant of ['ok','stop','replace','42','spurious']) {
    const {sup,id,launches,timers,bp}=fixture(t);sup.startQq(id);
    const old=worker(t,launches[0]);old.ready();await old.control();old.c.initStarted=true;
    if(variant!=='spurious') {
      const r=await sup.requestManualLogin(id,{kind:'qr',force:true});assert.equal(r.stage,'handoff');
      assert.deepEqual(old.trace,[43]);
    } else {write(path.join(bp.stateDir,'manual-qr.json'),{at:Date.now(),id:randomUUID(),force:true});}
    const child=launches[0].child;child.exitCode=variant==='42'?42:43;child.emit('exit',child.exitCode);
    if(variant==='stop') await sup.stopRole(id,'qq');
    if(variant==='replace')write(path.join(bp.stateDir,'manual-qr.json'),{at:Date.now(),id:randomUUID(),force:true});
    timers.forEach(fn=>fn());assert.equal(launches.length,variant==='ok'?2:1);
    if(variant==='ok') {const w=worker(t,launches[1]);w.ready();await w.tick();await w.tick();assert.deepEqual(w.trace,['qr']);}
  }
});

test('Linux 分离模式：启动和热命令只到 listener；拒绝隐式换代、运行中切模式和已退出听筒',async t=>{
  const {sup,id,bp,launches}=fixture(t);
  const registry=fs.readFileSync(path.join(root,'linux/daemon/bot-registry.mjs'),'utf8');
  const split=fs.readFileSync(path.join(root,'linux/split-gui/split-gui-host.mjs'),'utf8');
  sup.setQqRunMode('split-gui');
  const methods = vm.runInNewContext(slice('function qqCommandError(', 'function tailLines(', registry)
    +'({' + [sup.requestManualLogin,sup.startQq].map(fn=>fn.toString()).join(',') + '})',{
    fs,path,os,process:{platform:'linux',env:{},pid:101},crypto:{randomUUID},openManualQrRequests,
    shouldSpoofLinuxHostIdentity:()=>false,findInstalledQqAppDir:()=>({appDir:''}),isLaaOrInvalidMac:()=>false,
    readJsonSafe:(file,fallback)=>fs.existsSync(file)?json(file):fallback
  });
  Object.assign(sup,methods);
  const click=await sup.requestManualLogin(id,{kind:'quick'}), launch=launches[0];
  assert.equal(path.basename(launch.args[0]),'split-gui-host.mjs');
  const listenerDir=path.join(bp.stateDir,'listener');
  assert.equal(json(path.join(listenerDir,'manual-quick.json')).id,click.intentId);
  assert.equal(fs.existsSync(path.join(bp.stateDir,'manual-quick.json')),false);
  let child;
  vm.runInNewContext(slice('const listenerEnv =', '  listenerProc.stdout',split),{
    process:{argv:['node',...launch.args],env:launch.env,execPath:'node'},path,LISTENER_STATE:listenerDir,
    listenerNativeDir:'fixture',LISTENER_PORT:0,LISTENER_WS_PORT:0,LISTENER_TOKEN:'fixture',listenerPreload:[],
    STATE:bp.stateDir,listenerScript:'fixture',spawn(_cmd,args,{env}){child={args,env};}
  });
  assert.equal(child.env.WHALE_HEALTH_DIR,path.join(listenerDir,'health'));
  const w=worker(t,child,{quickLoginWithUin(){w.trace.push('quick');return {result:140022015};}});
  w.ready();await w.tick();await w.control();
  assert.equal((await sup.requestManualLogin(id,{kind:'qr'})).stage,'submitted');
  await w.tick();assert.deepEqual(w.trace,['quick','qr']);
  assert.equal(fs.existsSync(path.join(bp.stateDir,'manual-qr.json')),false);
  w.c.listener.onQRCodeGetPicture({pngBase64QrcodeData:'AA=='});
  fs.writeFileSync(path.join(bp.stateDir,'qr.png'),'wrong-mode');
  const info={...w.c.state,loginGeneration:child.env.WHALE_LOGIN_GENERATION};
  write(path.join(listenerDir,'bot.json'),info);
  const qq=()=>sup.getBotStatus(id).runtime.qq;
  assert.equal(qq().qrBase64,'AA==');
  write(path.join(listenerDir,'bot.json'),{...info,qrAt:Date.now()-116000});
  assert.equal(qq().qrLive,false);assert.equal(qq().qrBase64,'');
  await assert.rejects(sup.requestManualLogin(id,{kind:'qr',force:true}),{code:'login_split_unsupported'});
  sup.setQqRunMode('native-wrapper');await assert.rejects(sup.requestManualLogin(id),{code:'login_mode_changed'});
  sup.setQqRunMode('split-gui');write(path.join(listenerDir,'listener-exit.json'),{generation:child.env.WHALE_LOGIN_GENERATION,code:42});
  await assert.rejects(sup.requestManualLogin(id),{code:'login_split_unsupported'});
});

test('两个实例的独立核心从各自协议标记读取真实 15 分钟有效群量、群数及收发，不串段',t=>{
  const {sup,id,launches}=fixture(t);
  const other=sup.createBot({name:'second'});
  const flow=new URL('../input/agent-app/src/core/flow-evidence.js',import.meta.url).href;
  const script=`import {createFlowEvidence} from '${flow}';
    let at=1800000000000; const f=createFlowEvidence({now:()=>at});f.start();f.connection(true,true);
    for(let m=0;m<15;m++) {
      const x=f.inbound({post_type:'message',message_type:'group',group_id:m%Number(process.argv[1])+1,user_id:3,message_id:m+1,time:at/1000},4);
      f.finish(x,'stored');f.mark('submit');f.receipt({}, {message_id:m+1});at+=60000;f.tick();
    }await f.stop();`;
  for(const [botId,groups] of [[id,2],[other.id,3]]) {
    sup.startQq(botId);sup.startAgent(botId);
    const q=launches.at(-2).env, a=launches.at(-1).env;
    assert.equal(a.WHALE_HEALTH_DIR,path.join(q.WHALE_STATE_DIR,'health'));assert.equal(a.WHALE_STATE_DIR,q.WHALE_STATE_DIR);
    assert.equal(a.WHALE_HEALTH_DIR,q.WHALE_HEALTH_DIR);assert.equal(a.WHALE_HEALTH_BOOT_ID,'');
    const segment='login-'+randomUUID(),dir=a.WHALE_HEALTH_DIR;
    vm.runInNewContext(slice('function persistLoginMarker()', 'function beginLoginObservation(')+'persistLoginMarker();',{
      fs,path,HEALTH_DIR:dir,BOOT_ID:'fixture',state:{loginSegmentId:segment,loginObservedAt:1800000000000}});
    const p=spawnSync(process.execPath,['--input-type=module','-e',script,String(groups)],{encoding:'utf8',env:{
      WHALE_HEALTH_DIR:dir,WHALE_STATE_DIR:a.WHALE_STATE_DIR,WHALE_HEALTH_BOOT_ID:a.WHALE_HEALTH_BOOT_ID}});
    assert.equal(p.status,0,p.stderr);assert.equal(p.stderr,'');
    const rows=fs.readdirSync(dir).filter(n=>n.startsWith('flow-')).flatMap(n=>fs.readFileSync(path.join(dir,n),'utf8').trim().split('\n').map(JSON.parse));
    const windows=rows.filter(r=>r.code==='FLOW_15M');assert.equal(windows.length,1);
    assert.equal(windows[0].loginSegmentId,segment);
    const s=windows[0].snapshot;assert.deepEqual([s.partial,s.minutes,s.groups,s.effective,s.groupIn,s.submit,s.messageId],[false,15,groups,15,15,15,15]);
  }
});
