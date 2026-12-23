import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {RoomStore} from '../input/agent-app/src/rooms/store.js';
import {registerRoomRoutes} from '../input/agent-app/src/console/routes/rooms.js';
import {createRouter} from '../input/agent-app/src/console/router.js';
import {checkModule,prepareCandidate} from '../input/agent-app/src/rooms/work.js';
function tmp(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rooms-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
function harness(t,binding=false){
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'rooms-route-'));t.after(()=>{svc.stop();fs.rmSync(dataDir,{recursive:true,force:true});});const json=(res,status,d)=>Object.assign(res,{status,d});
  const router=createRouter({authorize:()=>true,json});const seen=[];
  const svc=registerRoomRoutes(router,{json,readBody:async req=>req.body,getConfig:()=>({persona:{botName:'Fi'}}),dataDir,botId:'localA',binding,
    complete:async ({messages})=>{seen.push(messages);return {message:{content:'reply'}};},isLoopbackRemote:req=>req.local});
  const owner=path.join(dataDir,'.room-owner.json'); svc.start(38400); t.after(()=>svc.stop());
  const grant=binding?{}:JSON.parse(fs.readFileSync(owner));
  async function request(suffix='',body,overrides={}){const res={};await router.handle({url:'/api/rooms'+suffix,method:body?'POST':'GET',body:{scopeId:grant.scopeId,...body},headers:{'x-whale-room-owner':grant.ownerKey},local:true,...overrides},res);return res;}
  return {svc,owner,request,seen};
}
test('room owner grant is independent of console authorization, transient and local',async t=>{
  const {svc,owner,request}=harness(t);
  assert.equal((await request('',null,{local:false})).status,403);
  assert.equal((await request('',null,{headers:{}})).status,403);
  assert.equal((await request('',{scopeId:'stale',title:'test'})).status,409);
  const result=await request();assert.equal(result.status,200);assert.deepEqual(result.d.rooms,[]);assert(!JSON.stringify(result).includes('ownerKey'));
  svc.stop();assert(!fs.existsSync(owner));svc.start(38401);assert.equal((await request()).status,403);
  const binding=harness(t,true);assert.equal((await binding.request()).status,403);assert(!fs.existsSync(binding.owner));
});
test('local chat follows model contract, isolates rooms, records messages once and confirms task once',async t=>{
  const {request,seen}=harness(t);const make=async()=>'/'+(await request('',{title:'new'})).d.room.id;
  const id=await make(),other=await make();const req={requestId:randomUUID(),text:'hello'};
  for(let i=0;i<2;i++)assert.equal((await request(id+'/messages',req)).d.room.messages.length,2);
  assert.equal(seen.length,1);assert.equal(seen[0].at(-1).content,'hello');assert.equal((await request(other)).d.room.messages.length,0);
  assert.equal((await request(id+'/messages',{...req,text:'other'})).status,409);
  const task=(await request(id+'/messages',{requestId:randomUUID(),text:'帮我写一个技能'})).d.room.tasks[0];
  assert.equal(task.permission,'limited');assert.equal(task.status,'pending');assert.equal(seen.length,1);
  assert.equal((await request(other+'/tasks/'+task.id,{decision:'confirm'})).status,404);
  for(let i=0;i<2;i++)assert.equal((await request(id+'/tasks/'+task.id,{decision:'confirm'})).d.room.tasks[0].status,'ready');
  assert.equal(seen.length,2);assert.equal(seen[1].length,2);assert(!JSON.stringify(seen[1]).includes('hello'));
});
test('human membership transition cancels pending work, fences late responses and never reopens work',async t=>{
  const dir=tmp(t);let db=new RoomStore(dir,'A');const {id}=db.create('private');const task=db.propose(id,'prepare').tasks[0];
  let release;const pending=db.decide(id,task.id,'confirm',()=>new Promise(resolve=>{release=resolve;}));
  db.membersChanged(id,2);release({summary:'secret',artifact:'forbidden'});const view=await pending;assert.deepEqual(view.tasks,[]);
  db.membersChanged(id,1);db.close();db=new RoomStore(dir,'A');assert(db.view(id).everMulti);
  assert.throws(()=>db.propose(id,'self-change'),{status:403});assert.equal((await db.say(id,'帮我写插件',randomUUID(),async()=> 'chat only')).tasks.length,0);db.close();
  db=new RoomStore(dir,'B');assert.throws(()=>db.view(id),{status:404});db.close();
});
test('cancel wins late completion; textual candidates never execute code',async t=>{
  const db=new RoomStore(tmp(t),'robot');const {id}=db.create('me');let go;
  const job=db.propose(id,'plugin','limited').tasks[0];const running=db.decide(id,job.id,'confirm',()=>new Promise(r=>{go=r;}));
  await db.decide(id,job.id,'cancel');go({summary:'stale',artifact:'do not display'});const room=await running;assert.equal(room.tasks[0].status,'cancelled');assert.equal(room.tasks[0].artifact,'');db.close();
  assert.equal(await checkModule('process.exit(8); export const f=1'),true);assert.equal(await checkModule('export const = 1;'),false);
  const out=await prepareCandidate({permission:'limited',title:'修改核心代码'},async messages=>messages[0].content);assert.match(out.summary,/分析建议/);
});
test('a second bot receives only the latest reply; one use, no work or late delivery',async t=>{
  const a=harness(t),b=harness(t);
  const id='/'+(await a.request('',{title:'a'})).d.room.id;
  const say=text=>a.request(id+'/messages',{text,requestId:randomUUID()});
  assert.equal((await say('WROOM1.not-a-chat-message')).status,400);
  assert.equal((await say('帮我写插件'+'x'.repeat(2000))).status,400);
  const seq=(await say('secret context')).d.room.turnSeq;
  const turn=await a.request(id+'/turn',{seq,botId:'B'});
  const answer=await b.request('/speak',{text:turn.d.text});
  assert.equal(b.seen[0].length,2);assert.equal(b.seen[0][1].content,'reply');
  const commit=()=>a.request(id+'/turns',{ticket:turn.d.ticket,text:answer.d.text});
  const room=(await commit()).d.room;assert.equal(room.messages.at(-1).author,'机器人 B');
  assert.equal((await commit()).status,409);
  const stale=await a.request(id+'/turn',{seq:room.turnSeq,botId:'B'});
  assert.equal((await say('帮我写一个插件')).d.room.turnSeq,0);
  assert.equal((await a.request(id+'/turns',{ticket:stale.d.ticket,text:'late'})).status,409);
});
