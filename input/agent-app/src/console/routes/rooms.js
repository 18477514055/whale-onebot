// Local owner transport. Neither an existing remote-control pairing nor a platform
// message confers this authority. The grant expires with the running instance.
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {RoomStore, RoomError, roomText} from '../../rooms/store.js';
import {prepareCandidate} from '../../rooms/work.js';
import {ChatPair} from '../../rooms/pair.js';

export function registerRoomRoutes(router, {json, readBody, getConfig, dataDir, complete, isLoopbackRemote,
  binding = false, botId = process.env.WHALE_BOT_ID || 'default', audit = () => {}}) {
  const file = path.join(dataDir, '.room-owner.json');
  let grant, store, pairs;
  const active = new Set();
  function start(port) {
    if (binding || process.env.WHALE_ROOM_DISABLED==='1' || grant || !Number.isInteger(port) || port < 1 || port > 65535) return;
    const next = {botId, scopeId:randomUUID(), port, ownerKey:randomBytes(32).toString('hex')};
    const tmp = file+'.'+next.scopeId;
    try {
      fs.mkdirSync(dataDir,{recursive:true,mode:0o700});
      fs.writeFileSync(tmp,JSON.stringify(next),{mode:0o600,flag:'wx'});
      fs.renameSync(tmp,file);
      grant = next;
    } finally { try { fs.unlinkSync(tmp); } catch {} }
  }
  function stop() {
    const old = grant; grant = null;
    for (const controller of active) controller.abort();
    pairs?.close(); pairs=null;
    store?.close(); store = null;
    if (old) try {
      if (JSON.parse(fs.readFileSync(file,'utf8')).scopeId === old.scopeId) fs.unlinkSync(file);
    } catch {}
  }
  function owner(req) {
    const key = req.headers?.['x-whale-room-owner'];
    return grant && !binding && !req.headers.origin && isLoopbackRemote(req) &&
      typeof key === 'string' && /^[a-f0-9]{64}$/.test(key) && timingSafeEqual(Buffer.from(key),Buffer.from(grant.ownerKey));
  }
  function register(method, suffix, fn) {
    router.add(method,'/api/rooms'+suffix,async (req,res,params) => {
      res.setHeader?.('Cache-Control','no-store');
      if (!owner(req)) return json(res,403,{ok:false,error:'请从当前设备的机器人本体进入聊天室'});
      const initial = grant;
      try {
        let body = {};
        if (method==='POST') {
          try { body = await readBody(req); } catch { throw new RoomError('无效请求'); }
          if (body?.scopeId !== initial.scopeId) throw new RoomError('实例已切换，请重新进入',409);
        }
        if (grant!==initial) throw new RoomError('连接已切换',409);
        store ??= new RoomStore(dataDir,botId);
        pairs ??= new ChatPair(store,dataDir,reply);
        const payload = await fn(store,params,body);
        if (grant!==initial) throw new RoomError('连接已切换',409);
        return json(res,200,{ok:true,botId,scopeId:initial.scopeId,...payload});
      } catch(e) {
        return json(res,e instanceof RoomError?e.status:500,{ok:false,error:e instanceof RoomError?e.message:'本体聊天室操作未完成'});
      }
    });
  }
  async function ask(messages) {
    if (active.size>=4) throw new RoomError('机器人正忙，请稍后再试',429);
    const c = new AbortController(); active.add(c);
    const timer=setTimeout(()=>c.abort(),75000);
    try {
      const answer=await complete({messages,signal:c.signal,purpose:'chat',maxTokens:3200});
      const text=answer?.message?.content;
      if (c.signal.aborted || typeof text!=='string' || !text.trim()) throw new RoomError('未收到有效模型回复',502);
      return text.trim().slice(0,12000);
    } finally {clearTimeout(timer); active.delete(c);}
  }
  function reply(history,shared){
    const persona=shared?{}:getConfig()?.persona||{};
    const prompt=['你在 Whale 自有聊天室，以当前机器人的身份回答。不要声称执行过工具或修改，工作只能由独立任务卡发起。',
      shared?'这是纯聊天房间，任何人都不能在这里授权工作。':'',persona.botName,persona.roleText,persona.customRules].filter(x=>typeof x==='string').join('\n').slice(0,16000);
    return ask([{role:'system',content:roomText(prompt,16000)},...history]);
  }
  register('GET','',db=>({rooms:[...db.list(),...pairs.list()],friends:db.friends()}));
  register('POST','',(db,p,b)=>({room:db.create(b.title)}));
  register('POST','/join',(db,p,b)=>pairs.join(b));
  register('POST','/speak',async(db,p,b)=>({text:roomText(await reply([{role:'user',content:roomText(b.text)}],true))}));
  register('POST','/:id/turn',(db,p,b)=>db.turn(p.id,b));
  register('POST','/:id/turns',(db,p,b)=>({room:db.finishTurn(p.id,b)}));
  register('POST','/forget',(db,p,b)=>{db.forget(b.peer);return {friends:db.friends()};});
  register('POST','/:id/invite',(db,p,b)=>pairs.invite(p.id,b));
  register('POST','/:id/revoke',(db,p)=>pairs.revoke(p.id));
  register('POST','/:id/leave',(db,p)=>({left:pairs.leave(p.id)}));
  register('GET','/:id',async(db,p)=>({room:pairs.joined(p.id)?await pairs.view(p.id):db.view(p.id)}));
  register('POST','/:id/messages',async(db,p,b)=>{
    return {room:pairs.joined(p.id)?await pairs.say(p.id,b):await db.say(p.id,b.text,b.requestId,reply)};
  });
  register('POST','/:id/tasks',(db,p,b)=>({room:db.propose(p.id,b.title,b.permission,b.requestId)}));
  register('POST','/:id/tasks/:taskid',async(db,p,b)=>{
    if(b.decision==='deploy'||b.decision==='rollback'){
      const {deploySkill,rollbackSkill}=await import('../../rooms/deploy.js');
      if(store!==db)throw new RoomError('连接已切换',409);
      const room=db.applySkill(p.id,p.taskid,b.decision,b.decision==='deploy'?deploySkill:rollbackSkill);
      audit('rooms.task.'+b.decision,p.taskid);
      return {room};
    }
    const room=await db.decide(p.id,p.taskid,b.decision,task=>prepareCandidate(task,ask));
    audit('rooms.task.'+b.decision,p.taskid);
    return {room};
  });
  return {start, stop, scope:()=>grant?.scopeId};
}
