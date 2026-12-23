import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {inspectQuickLoginList, isAcceptableLoginIdentity, classifyLoginError, sanitizeVerifyUrl,
  verifiedLocalListReader, inspectMsfCallback, isMsfDisconnectedStatus, isMsfZeroStatus, createSsoTicketStormTracker} from '../android/container-watchdog.mjs';
import {makeEvent, serializeEvent} from '../android/health/events.mjs';
import {openManualQrRequests, validManualQrRequest} from '../android/health/manual-qr-request.mjs';

const source = fs.readFileSync(new URL('../android/container-bot.mjs', import.meta.url), 'utf8');
const part = (a,b) => {
  const start = source.indexOf(a), end = source.indexOf(b, start + 1);
  assert.ok(start > 0 && end > start, a);
  return source.slice(start, end);
};
const actual = part('async function checkpointLoginDb(', 'async function writeKbStats(')
  + part('let authenticated = false;', 'login.addKernelLoginListener(listener);')
  + part('function scheduleSsoAnomalyObservation(', 'function healthCountHook(')
  + '\nglobalThis.callbacks = listener; globalThis.bindMsf = () => {'
  + part('const msfSegment = state.loginSegmentId;', 'const dispatcher = { dispatchRequest:')
  + 'return depends;};';
const bot = '100000001', owner = '100000002';
const account = {uin:bot, isQuickLogin:true, uid:'synthetic-identity'};
const list = [{uin:owner, isQuickLogin:true}, account];
const local = {action:'sso_ticket_revoked', code:'sso_ticket_revoked_-10003', phase:'token-expired'};
const noop = () => {};
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onebot-quick-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,'manual-quick.json');
  const click = (at=Date.now()) => {
    const req = {id:randomUUID(), at, force:false};
    fs.writeFileSync(file,JSON.stringify(req));
    return req;
  };
  const trace = [], events = [], logs = [];
  function boot(req, overrides={}, reader=verifiedLocalListReader) {
    const state = {startedAt:new Date().toISOString(),phase:'starting',quickRecord:'unknown',quickStage:'idle'};
    const timers = new Map();
    const timer = (fn,ms) => {
      const h = {unref:noop,ms}; timers.set(h,fn);
      if ([150,1200,1500].includes(ms)) queueMicrotask(() => {if (timers.delete(h)) fn();});
      return h;
    };
    const fire = ms => {
      const h = [...timers.keys()].find(x => x.ms === ms);assert.ok(h,'missing timer: '+ms);
      const fn = timers.get(h);timers.delete(h);fn();
    };
    const sandbox = vm.createContext({state, fs, path, STATE:dir, GLOBAL:dir, BOOT_ID:'fixture', randomUUID,
      manualQuickRequests:openManualQrRequests(dir, Date.now,'quick'), manualQrRequests:openManualQrRequests(dir),
      quickBootId:req?.id, manualQrBoot:false, IS_LINUX_NATIVE:false, BOT_UIN:bot, OWNER_UIN:owner,
      inspectQuickLoginList,isAcceptableLoginIdentity,classifyLoginError,sanitizeVerifyUrl,validManualQrRequest,
      verifiedLocalListReader:reader,inspectMsfCallback,isMsfDisconnectedStatus,isMsfZeroStatus,
      ssoStorm:createSsoTicketStormTracker(), totalSsoErr10003Count:0,activeObservations:[],segmentCounters:{},
      lastInboundAt:123,trafficBucket:{outboundAttempts:3,outboundFail:1},
      healthAnomaly:{noteMsfStatus:noop,evaluate:()=>({})},behaviorForensics:{recordMsf:noop},scheduleMsfDisconnectRecovery:noop,
      login:{getLoginList:() => {trace.push('list');return list;}, quickLoginWithUin: uin => {assert.equal(uin,bot);trace.push('submit');return {result:0};},
        getQRCodePicture:()=>trace.push('QR'),resetLoginInfo:()=>trace.push('reset'), ...overrides},
      session:{stop:()=>trace.push('stop'),close:()=>trace.push('close')}, initStarted:false, switchAccountPending:false,
      originalChat:{close:()=>trace.push('chat-off')}, onebot:{close:()=>trace.push('bridge-off')}, finished:false,
      save:(phase,p={})=>Object.assign(state,p,{phase}), process:{env:{},exit:rc=>trace.push(rc)},
      setTimeout:timer, clearTimeout:h=>timers.delete(h), setImmediate:f=>f(), log:s=>logs.push(s),
      healthEmit:e=>events.push({bootId:'fixture',loginSegmentId:state.loginSegmentId,...e}), silence:null, recordBlackbox:noop,flushHealth:noop, clearQrArtifacts:noop,
      endLoginObservation:noop,stopAuxiliaryWorkers:noop, syncDeviceBirthForAccount:noop,applyResolvedAccountToEnv:noop,
      beginLoginObservation:()=>{state.loginSegmentId='login-'+randomUUID();trace.push('LOGIN_OK');},msfDisconnectedSince:0,computeColdStartWarmup:()=>({}),applyRiskDefenseLevel:noop,
      riskProfileStore:{noteLogin:()=>({advisoryLevel:'normal'})},callbackObserver:{snapshot:noop},egressMonitor:{start:noop},
      resolveActiveEgressProxyUrl:noop,initializeSession:()=>trace.push('init'),fire});
    vm.runInContext(actual,sandbox);
    return sandbox;
  }
  return {dir,file,click,boot,trace,events,logs};
}

test('本地停止→退出42→仅启动→用户点击→受理→身份确认；不主动停原生会话或刷码',async t=>{
  const {dir,click,boot,trace,events,logs}=fixture(t);
  fs.writeFileSync(path.join(dir,'identity.json'),'fixture-only');
  const old=boot();old.state.terminalEvidence={source:'local.ticket_rule',observedAt:Date.now()};
  await old.cleanExitToManualLogin(local);
  assert.deepEqual(trace,['chat-off','bridge-off','list',42]);
  assert.equal(old.state.canQuickLogin,false);assert.equal(old.state.quickRecord,'eligible');
  assert.equal(events.at(-1).snapshot.quickStage,'local_stop');
  assert.equal(fs.readFileSync(path.join(dir,'identity.json'),'utf8'),'fixture-only');
  const next=boot();next.callbacks.onLoginConnected();
  assert.equal(next.state.restoredPrompt,true);assert.equal(next.state.quickRecord,'eligible');
  assert.equal(trace.length,4);assert.equal(events.filter(e=>e.code==='TOKEN_EXPIRED').length,1);
  const request=click();assert.equal(await next.submitManualQuickLogin(request),true);
  assert.equal(next.state.quickStage,'accepted');assert.equal(trace.includes('LOGIN_OK'),false);
  next.callbacks.onLoginSuccess(account);next.callbacks.onLoginSuccess(account);
  assert.equal(next.state.phase,'authenticated');assert.equal(next.state.quickStage,'authenticated');
  assert.deepEqual(trace.slice(4),['list','submit','LOGIN_OK','init']);
  assert.equal(await boot(request).submitManualQuickLogin(request),false);
  assert.ok(!JSON.stringify([events,logs]).includes(bot) && !JSON.stringify([events,logs]).includes(account.uid));
});

test('原生明确下线仍走原有关闭，不走本地保护实验分支',async t=>{
  const {boot,trace}=fixture(t);await boot().cleanExitToManualLogin({action:'kicked_offline',phase:'kicked-offline'});
  assert.deepEqual(trace,['chat-off','bridge-off','stop',42]);
});

test('快登拒绝后手动出码：重复通用回调不清二维码、不重复结算，专属失败仍生效', async t=>{
  const {click,boot,events}=fixture(t);const req=click();
  const b=boot(req,{quickLoginWithUin:()=>({result:140022015})});b.CLIENT_VER='fixture';
  b.callbacks.onLoginConnected();assert.equal(await b.submitManualQuickLogin(req),false);
  b.requestQrOnce();b.callbacks.onLoginFailed({result:140022015,errMsg:'PRIVATE'});
  assert.equal(b.state.phase,'requesting-qr');
  assert.equal(events.filter(e=>e.code==='QUICK_LOGIN_FAILED').length,1);
  assert.equal(events.filter(e=>e.code==='TOKEN_EXPIRED').length,0);
  assert.ok(!JSON.stringify(events).includes('PRIVATE'));
  b.callbacks.onQRCodeSessionFailed(1,3,'');assert.equal(b.state.offlineReason,'qr_expired');
  assert.equal(events.at(-1).code,'QR_SESSION_FAILED');
});

test('二维码流程未先发生快登拒绝，普通失败仍可结束请求',t=>{
  const b=fixture(t).boot();b.requestQrOnce();b.callbacks.onLoginFailed({result:140022015});
  assert.notEqual(b.state.phase,'requesting-qr');
});

test('原生下线与 attach / 创建服务交错，迟到结果只关闭不报就绪；正常启动对照',async()=>{
  const code=part('async function startBot() {','  if (WITH_AGENT) {')
    .replace(/await import\(pathToFileURL\(path.join\(PROJECT, '([^']+)'\)\).href\)/g, 'await load("$1")')+'\n  handoff();\n}';
  for (const stage of ['attach','service','normal']) {
    let kick;const held=Promise.withResolvers(), entered=Promise.withResolvers(),trace=[];
    const pause=async point=>{if(stage===point){entered.resolve();await held.promise;}};
    const box=vm.createContext({PROJECT:'fixture',fs:{existsSync:()=>false,rmSync:noop},path,log:noop,
      load:async()=>({createOriginalChatBridge:()=>({on:(_,fn)=>{kick=fn;},attach:()=>pause('attach')}),
        createOneBotService:async()=>{trace.push('create');await pause('service');return {close:()=>trace.push('close'),address:{port:1},wsAddress:{port:2}};}}),
      state:{sessionId:'A'},session:{getSessionId:()=>'A'},authenticated:true,finished:false,initStarted:true,
      originalChat:null,onebot:null,onebotToken:'',onlineSegmentStartAt:0,ENV_ONEBOT_TOKEN:'x'.repeat(20),
      BOT_UIN:bot,CLIENT_VER:'fixture',STATE:'fixture',LISTENER_READ_ONLY:false,w:{},resolveActiveEgressProxyUrl:noop,
      healthCountHook:noop,healthEmit:e=>trace.push(e.code),randomUUID,desensitizeMonitorText:()=>'',
      riskProfileStore:{recordKick:noop},monitorLog:{record:noop},applyRiskDefenseLevel:noop,riskDefenseState:{},
      cleanExitToManualLogin:()=>{box.finished=true;box.state.phase='stopping';},
      pickOneBotPorts:()=>({skipped:[]}),loadAntiRiskRuntimeConfig:()=>({}),computeColdStartWarmup:()=>({}),
      save:phase=>{box.state.phase=phase;},handoff:()=>trace.push('handoff')});
    const work=vm.runInContext(code+'\nstartBot()',box);
    if(stage!=='normal'){await Promise.race([entered.promise,work]);kick({meta_event_type:'lifecycle',reason:'kicked_offline'});held.resolve();}
    await work;
    assert.deepEqual(trace,stage==='normal'?['create','ONEBOT_READY','handoff']:stage==='service'?['create','close']:[],stage);
    assert.equal(box.state.phase,stage==='normal'?'onebot-ready':'stopping');
    if(stage!=='normal')assert.equal(box.onebot,null);
  }
});

test('停止时读列表挂起仍在宽限期内放行退出，迟到结果不覆盖终态',async t=>{
  const {boot,trace}=fixture(t); const listWait=Promise.withResolvers();
  const b=boot(null,{getLoginList:()=>listWait.promise});const p=b.cleanExitToManualLogin(local);
  await new Promise(setImmediate);b.fire(800);await p;listWait.resolve(list);await new Promise(setImmediate);
  assert.equal(b.state.quickRecord,'read_timeout');assert.equal(trace.at(-1),42);
});

test('冷启动等就绪，先到的身份回调不越过提交；复现原生140022015拒绝且不改报第二次下线',async t=>{
  const {click,boot,trace,events,logs}=fixture(t);const req=click(Date.now()-5000);
  const b=boot(req,{quickLoginWithUin:()=>{trace.push('submit');return {result:140022015,errMsg:'PRIVATE'};}});
  b.state.previousEnd={loginSegmentId:'login-'+randomUUID(),incidentId:'end-'+randomUUID(),endedAt:req.at-100};
  const work=b.submitManualQuickLogin(req); b.callbacks.onLoginSuccess(account);
  assert.deepEqual(trace,[]);b.callbacks.onLoginConnected();assert.equal(await work,false);
  b.callbacks.onLoginFailed({result:123});b.callbacks.onLoginSuccess(account);
  assert.equal(b.state.quickRecord,'eligible');assert.equal(b.state.quickStage,'rejected');
  assert.equal(b.state.quickLoginResultCode,'140022015');assert.equal(b.state.phase,'waiting-manual-login');
  const failed=events.filter(e=>e.code==='QUICK_LOGIN_FAILED');assert.equal(failed.length,1);
  assert.equal(failed[0].sourceCode,'140022015');assert.ok(!events.some(e=>e.code==='TOKEN_EXPIRED'));
  for (const e of [failed[0],events.at(-1)]) {
    assert.equal(e.operationId,req.id);assert.equal(e.snapshot.previousEndedAt,req.at-100);
    assert.equal(e.snapshot.previousSegmentId,b.state.previousEnd.loginSegmentId);
    assert.equal(e.incidentId,'');assert.ok(e.snapshot.nativeElapsedMs>=0);assert.equal(e.snapshot.nativeEntry,'method_return');
  }
  assert.equal(events.at(-1).snapshot.point,'T5');assert.equal(events.at(-1).snapshot.gap,'locality_unverified');
  assert.deepEqual(trace,['list','submit']);assert.equal(b.manualQuickRequests.pending(),null);
  assert.ok(!JSON.stringify([logs,events,b.state]).includes('PRIVATE'));
});

test('同次成功回调早于原生返回，迟到返回不覆盖 LOGIN_OK',async t=>{
  const {click,boot,trace}=fixture(t);const req=click();
  const b=boot(req,{quickLoginWithUin:()=>{b.callbacks.onQRCodeLoginSucceed(account);return {result:0};}});
  b.callbacks.onLoginConnected();assert.equal(await b.submitManualQuickLogin(req),true);
  assert.equal(b.state.quickStage,'authenticated');assert.deepEqual(trace,['list','LOGIN_OK','init']);
});

test('列表状态独立：空、接口缺失、异常、非零结果、非目标、未开放、歧义和主号均不调用登录',async t=>{
  for (const [kind,read,target] of [ ['missing',()=>[]],['unavailable',undefined],['read_error',()=>{throw Error('PRIVATE');}],
    ['read_error',()=>({})],['read_error',()=>({result:1,list})],['mismatch',()=>[list[0]]],['not_eligible',()=>[{...account,isQuickLogin:false}]],
    ['ambiguous',()=>[account,{...account,uin:'100000003'}],''],['mismatch',()=>list,owner] ]) {
    const {click,boot,trace}=fixture(t);const req=click();const b=boot(req,{getLoginList:read});b.BOT_UIN=target??bot;
    b.callbacks.onLoginConnected();assert.equal(await b.submitManualQuickLogin(req),false);
    assert.equal(b.state.quickRecord,kind);assert.equal(b.state.quickStage,'not_submitted');assert.deepEqual(trace,[]);
  }
});

test('手动点击过期、上次遗留、换代、主动取消、通道超时及列表中途断开均不登录',async t=>{
  for(const kind of ['expired','other_boot','cancel','timeout','disconnect','replace']) {
    const {click,boot,trace,file}=fixture(t);const req=click(Date.now()-(kind==='expired'?116000:5000));
    const b=boot(kind==='other_boot'?null:req,{getLoginList:()=>{b.callbacks.onLoginDisConnected();return list;}});
    const work=b.submitManualQuickLogin(req);
    if(kind==='cancel') fs.unlinkSync(file);if(kind==='replace') click();
    if(kind==='timeout') b.fire(10000);
    b.callbacks.onLoginConnected();assert.equal(await work,false,kind);assert.deepEqual(trace,[],kind);
  }
});

test('拒绝回调、主号回调、调用异常均不建立会话；重复回调不重复写入',async t=>{
  for(const kind of ['rejected','identity_rejected','exception','verification']) {
    const {boot,click,trace,events}=fixture(t);const req=click();
    const b=boot(req,{quickLoginWithUin:()=>{
      if(kind==='identity_rejected') b.callbacks.onLoginSuccess({...account,uin:owner});
      else if(kind==='exception') throw Error('PRIVATE');
      else if(kind==='verification') b.callbacks.onLoginFailed({errCode:123,verifyUrl:'https://ssl.captcha.qq.com/test'});
      else b.callbacks.onQRCodeSessionQuickLoginFailed({result:140022015});
      return {result:0};
    }});b.callbacks.onLoginConnected();assert.equal(await b.submitManualQuickLogin(req),false);
    b.callbacks.onLoginFailed({result:444});assert.equal(b.state.quickStage,kind);
    assert.deepEqual(trace,['list']);assert.equal(events.filter(e=>e.code==='QUICK_LOGIN_FAILED').length,1);
  }
});

test('已受理无验身与原生挂起均报告未知，不自动重试，迟到身份成功仍可确认',async t=>{
  for(const hanging of [true,false]) {
    const {boot,click,trace}=fixture(t);const req=click();
    const b=boot(req,{quickLoginWithUin:()=>{trace.push('submit');return hanging?new Promise(noop):{result:0};}});
    b.callbacks.onLoginConnected();const work=b.submitManualQuickLogin(req);await new Promise(setImmediate);
    b.fire(30000);assert.equal(await work,!hanging);assert.equal(b.state.quickStage,'unconfirmed');
    assert.equal(await b.submitManualQuickLogin(req),false);assert.deepEqual(trace,['list','submit']);
    b.callbacks.onLoginSuccess(account);assert.equal(b.state.quickStage,'authenticated');
  }
});

test('超过观察窗口后返回拒绝仍记原生码，空返回不编造拒绝',async t=>{
  const {boot,click}=fixture(t); const req=click(), wait=Promise.withResolvers();
  const b=boot(req,{quickLoginWithUin:()=>wait.promise}); b.callbacks.onLoginConnected();
  const work=b.submitManualQuickLogin(req); await new Promise(setImmediate);b.fire(30000);
  assert.equal(await work,false);assert.equal(b.state.quickStage,'unconfirmed');
  wait.resolve({result:140022015});await new Promise(setImmediate);
  assert.equal(b.state.quickStage,'rejected');assert.equal(b.state.quickLoginResultCode,'140022015');
  const next=click();b.login.quickLoginWithUin=()=>undefined;
  assert.equal(await b.submitManualQuickLogin(next),false);assert.equal(b.state.quickStage,'unconfirmed');
  assert.equal(b.state.quickLoginResultCode,null);
});

const points = events => events.filter(e=>e.code==='QUICK_LOGIN_OBSERVATION');
const tick = () => new Promise(setImmediate);
function signedIn(b) {
  b.callbacks.onLoginConnected(); b.requestQrOnce(); b.callbacks.onLoginSuccess(account);
  return b.bindMsf();
}

test('实际 MSF 回调：区分实参数量、类型、原文与过滤；第二参数永远不控制判停',t=>{
  const {boot,events,logs}=fixture(t), b=boot(), msf=signedIn(b);
  const privateText='PRIVATE https://example.invalid/ 1006501 kicked -10003 '+owner;
  const opaque={secret:privateText, big:1n, get code(){throw Error('PRIVATE');}};opaque.self=opaque;
  const hostile=new Proxy({}, {getOwnPropertyDescriptor(){throw Error('PRIVATE');}});
  for (const args of [[],[7],[7,undefined],[7,null],[7,''],[7,'  '],[7,privateText,opaque],[opaque,opaque],
    [hostile,1n],[Symbol('PRIVATE'),privateText],[owner,privateText],[{detail:privateText},privateText]]) msf.onMSFSsoError(...args);
  const errors=events.filter(e=>e.code==='MSF_SSO_ERR');
  assert.deepEqual(errors.slice(0,7).map(e=>e.snapshot.argc),[0,1,2,2,2,2,3]);
  assert.deepEqual(errors.slice(1,4).map(e=>e.snapshot.secondType),['omitted','undefined','null']);
  assert.deepEqual(errors.slice(4,7).map(e=>e.snapshot.secondContent),['empty','blank','filtered']);
  assert.equal(b.ssoStorm.snapshot().count,0);assert.equal(b.state.phase,'authenticated');
  msf.onMSFStatusChange(0,0);assert.equal(events.at(-1).snapshot.changeReasonType,0);
  msf.onMSFStatusChange(opaque,123456789);assert.equal(events.at(-1).snapshot.changeReasonType,undefined);
  msf.onMSFStatusChange('2',privateText);assert.equal(b.state.msfStatus,'2');
  msf.onMSFSsoError({errCode:-10004,secret:privateText},'D2Key2NotExisted');
  const first=events.find(e=>e.sourceCode==='-10004');assert.equal(first.snapshot.codeField,'errCode');
  assert.equal(first.snapshot.lastInboundAt,123);assert.equal(first.snapshot.outboundAttempts,3);assert.equal(first.snapshot.outboundFail,1);
  assert.equal(first.snapshot.msfDescription,'D2Key2NotExisted');
  assert.equal(events.at(-1).snapshot.cachedCanQuickLogin,false);assert.ok(!('canQuickLogin' in events.at(-1).snapshot));
  msf.onMSFSsoError(-10003,privateText);msf.onMSFSsoError(-10003,'InvalidD2');
  assert.equal(b.ssoStorm.snapshot().count,3);assert.equal(b.state.phase,'authenticated');
  assert.equal(points(events).filter(e=>e.snapshot.point==='T1').length,1);
  assert.doesNotMatch(JSON.stringify([events,logs,b.state.lastMsfError,b.state.msfStatus]),/PRIVATE|100000002|https:|1006501|kicked/);
  msf.onMSFSsoError(1006501);assert.equal(b.state.phase,'kicked-offline');
});

test('Android 的 QQ 进程即使缺失环境标记也不代启 B 站；独立桌面仍可启动',()=>{
  const code=part('let biliWorkerProc = null;', 'async function startAgent(');
  for (const [native,external,expected] of [[false,undefined,0],[false,'1',0],[true,'1',0],[true,undefined,1]]) {
    let launches=0;
    const box=vm.createContext({IS_LINUX_NATIVE:native,process:{env:{WHALE_BILI_EXTERNAL_WORKER:external}},
      AGENT_APP_DIR:'.',AGENT_DATA_DIR:'.',RUNTIME:'.',AGENT_HOME_DIR:'.',CHILD_PATH_ENV:'',path,
      fs:{existsSync:()=>true,openSync:()=>1,closeSync:noop},log:noop,spawn:()=>{launches++;return {on:noop};}});
    vm.runInContext(code+'\nstartBiliWorker();startBiliWorker();',box);assert.equal(launches,expected);
  }
});

test('终态已经确定：清理期回调只留证，不触发新的判停或状态翻转',t=>{
  const {boot,events}=fixture(t),b=boot(),msf=signedIn(b);
  b.state.terminalEvidence={observedAt:Date.now(),source:'local.ticket_rule'};
  b.state.phase='stopping';b.finished=true;
  msf.onMSFSsoError(-10003);msf.onMSFSsoError(-10004);msf.onMSFSsoError(1006501);msf.onMSFStatusChange(2,1);
  assert.equal(b.state.phase,'stopping');assert.equal(b.state.msfStatus,'online');assert.equal(b.ssoStorm.snapshot().count,0);
  assert.equal(events.filter(e=>e.snapshot?.closing).length,4);assert.equal(events.filter(e=>e.code==='KICKED_OFFLINE').length,0);
});

test('默认路径：六时点不补读，关桥返回后及点击前各一次原读；缺口不继承资格',async t=>{
  const {click,boot,events,trace}=fixture(t), b=boot(), msf=signedIn(b);
  msf.onMSFSsoError(-10003);msf.onMSFSsoError(-10004);b.state.incidentId='end-'+randomUUID();
  await b.cleanExitToManualLogin(local);
  const req=click(), next=boot(req,{quickLoginWithUin:()=>{trace.push('submit');return {result:140022015};}});
  next.callbacks.onLoginConnected();await next.submitManualQuickLogin(req);
  const rows=points(events).map(e=>JSON.parse(serializeEvent(makeEvent({src:'container',...e}))));
  assert.deepEqual(rows.map(e=>e.snapshot.point),['T0','T1','T2','T3','T4','T5']);
  assert.deepEqual(trace,['QR','LOGIN_OK','init','chat-off','bridge-off','list',42,'list','submit']);
  for (const i of [0,1,2,5]) {
    assert.equal(rows[i].snapshot.gap,'locality_unverified');assert.equal(rows[i].evidence,'unknown');
    assert.ok(!('quickFlag' in rows[i].snapshot));assert.doesNotMatch(rows[i].detail,/EVIDENCE_VALIDATION/);
  }
  assert.ok(rows.slice(0,4).every(e=>e.loginSegmentId===b.state.loginSegmentId));
  assert.ok(rows.slice(2,4).every(e=>e.incidentId===b.state.incidentId));
  assert.ok(rows.slice(4).every(e=>e.operationId===req.id && !e.loginSegmentId));
  assert.equal(rows[3].snapshot.bridgeClose,'returned');assert.equal(rows[4].snapshot.targetBound,true);
  assert.equal(rows[4].snapshot.count,2);assert.equal(rows[4].snapshot.candidateCount,1);
  assert.doesNotMatch(JSON.stringify(rows),/10000000[12]|synthetic-identity|"hit"/);
});

test('已验证本地适配器模拟：关桥前后及拒绝后同进程分开取值，不覆盖提交证据',async t=>{
  const {click,boot,events,trace}=fixture(t);
  const read=()=>{trace.push('local');return {result:0,LocalLoginInfoList:list};};
  const b=boot(null,{getLoginList:()=>[{...account,isQuickLogin:false}]},read),msf=signedIn(b);
  await tick();msf.onMSFSsoError(-10004);msf.onMSFSsoError(-10003);await tick();await b.cleanExitToManualLogin(local);
  assert.deepEqual(trace,['QR','LOGIN_OK','init','local','local','local','chat-off','bridge-off',42]);
  const req=click(), next=boot(req,{quickLoginWithUin:()=>{
    next.callbacks.onQRCodeSessionQuickLoginFailed({result:140022015});return {result:140022015};
  }},()=>[{uin:bot}]);next.callbacks.onLoginConnected();await next.submitManualQuickLogin(req);await tick();
  const rows=points(events);assert.deepEqual(rows.map(e=>e.snapshot.point),['T0','T1','T2','T3','T4','T5']);
  assert.deepEqual(rows.map(e=>e.snapshot.quickFlag),['enabled','enabled','enabled','disabled','enabled','absent']);
  assert.equal(rows[0].snapshot.listResult,'0');assert.equal(rows[5].snapshot.nativeEntry,'quick_callback');
  assert.equal(next.state.quickFlag,'enabled');assert.equal(next.state.quickStage,'rejected');
});

test('列表标志与可提交分开；既有复查保留两次不同结果且只提交一次',async t=>{
  const flag=row=>inspectQuickLoginList(row,bot,owner).quickFlag;
  assert.equal(flag([{uin:bot}]),'absent');assert.equal(flag([{uin:bot,isQuickLogin:false}]),'disabled');
  for(const x of [undefined,null,0,'true',1]) assert.equal(flag([{uin:bot,isQuickLogin:x}]),'non_boolean');
  assert.equal(flag([{uin:bot},account]),'mixed');assert.equal(flag([list[0]]),'unknown');
  const {click,boot,events,dir,trace}=fixture(t),req=click();let calls=0;
  fs.writeFileSync(path.join(dir,'identity.json'),'fixture');
  const b=boot(req,{getLoginList:()=>++calls===1?[{uin:bot}]:list});b.callbacks.onLoginConnected();
  assert.equal(await b.submitManualQuickLogin(req),true);assert.deepEqual(trace,['submit']);
  assert.deepEqual(points(events).map(e=>[e.snapshot.attempt,e.snapshot.quickFlag]),[[1,'absent'],[2,'enabled']]);
});

test('读表超时仍在途时跳过附加观测，旧回调与迟到结果不串段',async t=>{
  const {boot,events}=fixture(t),wait=Promise.withResolvers();let reads=0;
  const b=boot(null,{},()=>{reads++;return wait.promise;}),msf=signedIn(b);await tick();b.fire(800);await tick();
  msf.onMSFSsoError(-10003);await tick();assert.equal(reads,1);
  assert.equal(points(events)[0].snapshot.quickRecord,'read_timeout');assert.equal(points(events)[1].snapshot.gap,'read_busy');
  b.state.loginSegmentId='login-'+randomUUID();wait.resolve(list);await tick();msf.onMSFSsoError(-10003);await tick();
  msf.onMSFStatusChange(2,7);msf.onMSFSsoError(1006501);
  assert.equal(b.state.phase,'authenticated');assert.equal(b.state.msfStatus,'online');assert.equal(b.ssoStorm.snapshot().count,1);
  assert.equal(points(events).length,2);assert.equal(reads,1);
  b.bindMsf().onMSFSsoError(-10003);await tick();assert.equal(points(events).at(-1).loginSegmentId,b.state.loginSegmentId);
  assert.equal(reads,2);
});

test('关桥前等待到期、关桥异常与关桥后读取分开记录，迟到不回填，写入失败仍退出',async t=>{
  const {boot,trace,events}=fixture(t),wait=Promise.withResolvers();
  const b=boot(null,{},()=>wait.promise);b.onebot.close=()=>{throw Error('PRIVATE');};
  await b.cleanExitToManualLogin(local);wait.resolve([{uin:bot}]);await tick();
  const [before,after]=points(events).map(e=>e.snapshot);
  assert.equal(before.point,'T2');assert.equal(before.quickRecord,'read_timeout');
  assert.equal(after.point,'T3');assert.equal(after.bridgeClose,'error');assert.equal(after.quickRecord,'eligible');
  assert.deepEqual(trace,['chat-off','list',42]);assert.equal(points(events).length,2);
  const c=boot();c.healthEmit=()=>{throw Error('PRIVATE');};await c.cleanExitToManualLogin(local);
  assert.equal(trace.at(-1),42);assert.equal(c.state.phase,'token-expired');
});

test('通用失败回调早于返回：只记一次拒绝，查询异常不改写原生码与资格',async t=>{
  const {boot,click,events,logs}=fixture(t),req=click();let calls=0;
  const b=boot(req,{quickLoginWithUin:()=>{b.callbacks.onLoginFailed({errCode:140022015});return {result:140022015};}},
    ()=>{calls++;throw Error('PRIVATE');});b.callbacks.onLoginConnected();await b.submitManualQuickLogin(req);await tick();
  const rows=points(events).filter(e=>e.snapshot.point==='T5');assert.equal(rows.length,1);assert.equal(calls,1);
  assert.equal(rows[0].snapshot.nativeEntry,'login_callback');assert.equal(rows[0].snapshot.quickRecord,'read_error');
  assert.equal(b.state.quickLoginResultCode,'140022015');assert.equal(b.state.quickRecord,'eligible');
  assert.doesNotMatch(JSON.stringify([events,logs]),/PRIVATE/);
});

test('拒绝后列表迟到不覆盖新操作，额外验证、调用异常、空值、未提交均不触发 T5',async t=>{
  const {boot,click,events}=fixture(t), wait=Promise.withResolvers(), req=click();let reads=0;
  const b=boot(req,{quickLoginWithUin:()=>({result:140022015})},()=>{reads++;return wait.promise;});
  b.callbacks.onLoginConnected();await b.submitManualQuickLogin(req);await tick();assert.equal(reads,1);
  b.login.getLoginList=()=>[];await b.submitManualQuickLogin(click());wait.resolve(list);await tick();
  assert.equal(b.state.quickRecord,'missing');assert.ok(!points(events).some(e=>e.snapshot.point==='T5'));
  for(const ret of [undefined,{result:140022010},{result:123,verifyUrl:'https://ssl.captcha.qq.com/test'},
    {result:'PRIVATE'},{result:0},{result:1006514},{result:140022012},new Error('PRIVATE')]) {
    const f=fixture(t),r=f.click(),box=f.boot(r,{quickLoginWithUin:()=>{if(ret instanceof Error)throw ret;return ret;}},()=>{reads++;return list;});
    box.callbacks.onLoginConnected();await box.submitManualQuickLogin(r);await tick();
    assert.equal(reads,1);assert.ok(!points(f.events).some(e=>e.snapshot.point==='T5'));assert.doesNotMatch(JSON.stringify([f.events,f.logs]),/PRIVATE/);
  }
});

test('Android 宿主真实原子投递→Node 独占消费→重启防重放；停机窗口和写失败不能假报已保存', t=>{
  const sdk=process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(process.env.LOCALAPPDATA||'', 'Android', 'Sdk');
  const sources=path.join(sdk,'sources');
  const jsonDir=fs.existsSync(sources) && fs.readdirSync(sources).sort().reverse().map(v=>path.resolve(sources,v,'org','json'))
    .find(d=>fs.existsSync(path.join(d,'JSONObject.java')));
  if (!jsonDir) return t.skip('Android SDK org.json sources not installed');
  const {dir}=fixture(t);
  const src=path.resolve('android/app/src/com/whaleonebot');
  const svc=fs.readFileSync(path.join(src,'ContainerService.java'),'utf8');
  const start=svc.indexOf('private static String publishManualLogin('), end=svc.indexOf('public static Runnable enrollBiliAccount(',start);
  assert.ok(start>0 && end>start);
  const files={
    'SystemClock.java':'package android.os; public class SystemClock {public static long elapsedRealtime(){return 5000;}}',
    'Log.java':'package android.util; public class Log {public static int w(String tag,String message){return 0;}}',
    'UnsupportedAppUsage.java':'package android.compat.annotation; public @interface UnsupportedAppUsage {}',
    'SystemApi.java':'package android.annotation; public @interface SystemApi {enum Client {MODULE_LIBRARIES} Client client();}',
    'NonNull.java':'package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface NonNull {}',
    'Nullable.java':'package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface Nullable {}',
    'Check.java':`import java.io.*;
      import com.whaleonebot.ui.QqAuthState;
      class Context { File getFilesDir(){return new File(".");} }
      public class Check extends Context {
        static final String MANUAL_QR_FILE="manual-qr.json";
        static final long MANUAL_QR_WINDOW_MS=115000;
        static boolean running=true,botStopRequested=false,live=true;
        static long lastQuickClick; static String launched, raw;
        final java.util.concurrent.atomic.AtomicReference<String> pendingQuickBoot=new java.util.concurrent.atomic.AtomicReference<>();
        static boolean botRunning(){return live;} static boolean canResumeWorkers(){return true;}
        static File svcFilesDir(){return new File(".");}
        static void mkdirs(File f){f.mkdirs();} static long botStateAgeMs(File f){return 0;}
        static String readBotStateJson(File f){return raw;}
        static void setBotStopRequested(Context c,boolean stop){botStopRequested=stop;}
        static void start(Context c){throw new AssertionError();}
        static void startBot(Context c,boolean qr,String id){assert !qr && id!=null; launched=id;}
        ${svc.slice(start,end)}
        public static void main(String[] args) throws Exception {
          Check c=new Check(); File dir=new File("rootfs/opt/whale/qq-state"), req=new File(dir,"manual-quick.json");
          if (args.length>0) {assert !isPendingLogin(new File("."),"quick",args[0]);return;}
          for (String phase:new String[]{"stopping","token-expired","quick-login","qr-ready","scanned"}) {
            raw=new org.json.JSONObject().put("phase",phase).toString();
            assert !startQuickLogin(c).contains("已保存") && !req.exists() && launched==null;
          }
          live=false; assert dir.getParentFile().mkdirs() && dir.createNewFile();
          assert startQuickLogin(c).contains("未能保存") && launched==null;
          assert dir.delete(); assert startQuickLogin(c).contains("已保存") && req.isFile();
          assert isPendingLogin(new File("."),"quick",launched);
          assert !isPendingLogin(new File("."),"quick","wrong") && !canHandOffManualQr(new File("."));
          assert startQuickLogin(c).contains("等待结果"); System.out.print(launched);
        }
      }`
  };
  for(const [name,text] of Object.entries(files))fs.writeFileSync(path.join(dir,name),text);
  const json=fs.readdirSync(jsonDir).filter(f=>f.endsWith('.java')).map(f=>path.join(jsonDir,f));
  const ui=['BotConfigJson','QqAuthState'].map(f=>path.join(src,'ui',f+'.java'));
  execFileSync('javac',['--release','8','-Xlint:-options','-encoding','UTF-8','-d','.',...json,...ui,...Object.keys(files)],{cwd:dir});
  const check=(...args)=>execFileSync('java',['-ea','-cp','.','Check',...args],{cwd:dir,encoding:'utf8'}).trim();
  const id=check(),state=path.join(dir,'rootfs/opt/whale/qq-state');
  const reader=openManualQrRequests(state,Date.now,'quick'), req=reader.pending();
  assert.ok(req && req.id===id && !req.force);assert.ok(reader.claim(req,'submitted') && reader.isCurrent(req));
  assert.equal(openManualQrRequests(state,Date.now,'quick').pending(),null);check(id);
});
