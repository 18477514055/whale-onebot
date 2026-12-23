import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

export class RoomError extends Error {
  constructor(message,status=400){super(message);this.status=status;}
}
export function roomText(value,max=12000){
  if(typeof value!=='string'||!value.trim()||value.length>max||value.includes('\0'))throw new RoomError(`内容须为 1–${max} 字符`);
  if(/WROOM1\.|-----BEGIN [^\n]*PRIVATE KEY|\b(?:bearer\s+\S+|(?:sk-|ghp_|github_pat_)[\w-]{12,})|(?:api[_-]?key|ownerKey|password|token|secret|cookie|SESSDATA|bili_jct|密钥|令牌|密码)["']?\s*[:=：]\s*\S+/i.test(value))throw new RoomError('请先移除邀请码或疑似凭据');
  return value.trim();
}
const text=roomText;
function requestKey(value){
  if(typeof value!=='string'||!/^[a-zA-Z0-9_-]{8,80}$/.test(value)) throw new RoomError('缺少有效请求编号');
  return value;
}
const isWork = s => /^(?:\/work\b|(?:请|帮我|请帮我|给我|麻烦你|你来|帮忙|给自己|自己|现在|直接|能不能|可以|\s)*(?:修复|排查|检查|诊断|开发|编写|创建|写|改|更改|修改|更新|安装|部署|重启|调整|新增|添加|做|生成|制作|调试).{0,80}(?:插件|技能|MCP|核心|协议|配置|设置|代码|机器人|报错|日志|故障|自己|问题|提示词|行为|终端))/iu.test(s);

// Per-instance ledger. Transactions never span network/model awaits. A membership
// epoch fences late results, including the transition from private to group chat.
export class RoomStore {
  #db; #busy = new Map(); #bot; #turns=new Map();
  constructor(root,botId) {
    this.#bot=botId;
    const dir=path.join(root,'whale-rooms');fs.mkdirSync(dir,{recursive:true,mode:0o700});
    if(fs.lstatSync(dir).isSymbolicLink()) throw new RoomError('异常房间目录',409);
    const file=path.join(dir,'rooms.sqlite');
    if(fs.existsSync(file)&&!fs.lstatSync(file).isFile())throw new RoomError('异常房间存储',409);
    this.#db=new DatabaseSync(file);
    this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, bot TEXT NOT NULL,title TEXT NOT NULL, updated INTEGER NOT NULL,
        humans INTEGER NOT NULL DEFAULT 1, ever INTEGER NOT NULL DEFAULT 0, epoch INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY,room TEXT REFERENCES rooms(id),role TEXT,text TEXT,at INTEGER,request TEXT,UNIQUE(room,request));
      CREATE INDEX IF NOT EXISTS room_history ON messages(room,seq);
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,room TEXT REFERENCES rooms(id),title TEXT,permission TEXT,status TEXT,summary TEXT,artifact TEXT,at INTEGER,request TEXT,UNIQUE(room,request));
      CREATE INDEX IF NOT EXISTS room_jobs ON jobs(room,at);
      CREATE TABLE IF NOT EXISTS room_boundary(room TEXT PRIMARY KEY REFERENCES rooms(id), cutoff INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS room_authors(seq INTEGER PRIMARY KEY REFERENCES messages(seq), label TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_friends(bot TEXT, peer TEXT, added INTEGER, PRIMARY KEY(bot,peer));`);
    this.#db.prepare("UPDATE jobs SET status='failed',summary='上次服务已中断，未自动重试' WHERE status='confirmed' AND room IN (SELECT id FROM rooms WHERE bot=?)").run(this.#bot);
  }
  close(){this.#busy.clear();this.#turns.clear();this.#db?.close();this.#db=null;}
  get botId(){return this.#bot;}
  #transaction(fn){
    this.#db.exec('BEGIN IMMEDIATE');
    try {const r=fn();this.#db.exec('COMMIT');return r;}
    catch(e){this.#db.exec('ROLLBACK');throw e;}
  }
  #room(id){
    const r=this.#db?.prepare('SELECT * FROM rooms WHERE id=? AND bot=?').get(id,this.#bot);
    if(!r)throw new RoomError('当前本体没有这个房间',404);return r;
  }
  #brief(r){return {id:r.id,title:r.title,humanCount:r.humans,everMulti:!!r.ever,updatedAt:r.updated,joined:false};}
  list(){return this.#db.prepare('SELECT * FROM rooms WHERE bot=? ORDER BY updated DESC').all(this.#bot).map(r=>this.#brief(r));}
  create(title){
    if(this.list().length>=256)throw new RoomError('当前房间数量已达上限',409);
    const id=randomUUID();this.#db.prepare('INSERT INTO rooms(id,bot,title,updated) VALUES(?,?,?,?)').run(id,this.#bot,text(title,80),Date.now());return this.view(id);
  }
  view(id){
    const r=this.#room(id);
    const messages=this.#db.prepare('SELECT m.seq,role,text,at,coalesce(a.label,\'\') AS author FROM messages m LEFT JOIN room_authors a ON m.seq=a.seq WHERE room=? ORDER BY m.seq DESC LIMIT 100').all(id).reverse();
    const tasks=r.ever?[]:this.#db.prepare('SELECT id,title,permission,status,summary,artifact,at FROM jobs WHERE room=? ORDER BY at DESC,rowid DESC LIMIT 30').all(id);
    const last=messages.at(-1),busy=this.#busy.has(id);
    const turnSeq=!busy&&last?.role==='assistant'&&last.seq>this.cutoff(id)?last.seq:0;
    return {...this.#brief(r),messages,tasks,busy,turnSeq};
  }
  // A native owner mediates a single turn between two independently authorized
  // local bots. No selection of files, URLs, credentials or models by the speaker.
  turn(id,{seq,botId}){
    const room=this.view(id);
    if(!room.turnSeq||room.turnSeq!==seq)throw new RoomError('房间已变化，请刷新话题',409);
    if(typeof botId!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(botId)||botId===this.#bot)throw new RoomError('请选择另一台本机机器人');
    const ticket=randomUUID();
    this.#turns.set(id,{ticket,botId,seq,epoch:this.#room(id).epoch,expires:Date.now()+90000});
    return {ticket,text:text(room.messages.at(-1).text,12000)};
  }
  finishTurn(id,{ticket,text:value}){
    const turn=this.#turns.get(id);
    if(!turn||turn.ticket!==ticket)throw new RoomError('本轮接话无效',409);
    this.#turns.delete(id);
    if(turn.expires<=Date.now()||turn.epoch!==this.#room(id).epoch||turn.seq!==this.view(id).turnSeq)throw new RoomError('房间已变化，未写入接话',409);
    this.#transaction(()=>this.#append(id,'assistant',text(value,12000),null,'机器人 '+turn.botId));
    return this.view(id);
  }
  #append(id,role,content,request=null,author=''){
    const at=Date.now();const result=this.#db.prepare('INSERT INTO messages(room,role,text,at,request) VALUES(?,?,?,?,?)').run(id,role,content,at,request);
    if(author)this.#db.prepare('INSERT INTO room_authors VALUES(?,?)').run(result.lastInsertRowid,author);
    this.#db.prepare('UPDATE rooms SET updated=? WHERE id=?').run(at,id);
  }
  #private(r){if(r.ever||r.humans!==1)throw new RoomError('此房间仅可聊天，请另建私有工作话题',403);}
  // Called only by the host after the separate chat membership layer commits a change.
  membersChanged(id,n){
    if(!Number.isSafeInteger(n)||n<1)throw new RoomError('无效的成员数');
    this.#transaction(()=>{
      this.#room(id);
      this.#db.prepare('INSERT OR REPLACE INTO room_boundary SELECT ?,COALESCE(MAX(seq),0) FROM messages WHERE room=?').run(id,id);
      this.#db.prepare('UPDATE rooms SET humans=?,ever=MAX(ever,?),epoch=epoch+1 WHERE id=?').run(n,Number(n>1),id);
      this.#db.prepare("UPDATE jobs SET status='cancelled',summary='成员变化，已停止' WHERE room=? AND status IN ('pending','confirmed')").run(id);
    });
  }
  cutoff(id){return this.#db.prepare('SELECT cutoff FROM room_boundary WHERE room=?').get(id)?.cutoff ?? 0;}
  friends(){return this.#db.prepare('SELECT peer,added FROM chat_friends WHERE bot=? ORDER BY added DESC').all(this.#bot);}
  remember(peer){
    if(!/^[a-f0-9]{64}$/.test(peer))throw new RoomError('无效的聊天好友标识');
    const current=this.friends();
    if(current.length>=2048&&!current.some(x=>x.peer===peer))throw new RoomError('聊天好友数量已达上限',409);
    this.#db.prepare('INSERT OR IGNORE INTO chat_friends VALUES(?,?,?)').run(this.#bot,peer,Date.now());
  }
  forget(peer){this.#db.prepare('DELETE FROM chat_friends WHERE bot=? AND peer=?').run(this.#bot,peer);}
  #insertJob(id,title,permission,request){
    this.#private(this.#room(id));
    if(!['read','limited','full'].includes(permission))throw new RoomError('未知的工作权限');
    const at=Date.now();this.#db.prepare(`INSERT INTO jobs(id,room,title,permission,status,summary,artifact,at,request)
      VALUES(?,?,?,?,'pending','等待本人确认，未执行','',?,?)`).run(randomUUID(),id,text(title,2000),permission,at,request);
    this.#db.prepare('UPDATE rooms SET updated=? WHERE id=?').run(at,id);
  }
  propose(id,title,permission='limited',request=randomUUID()){
    this.#private(this.#room(id));requestKey(request);
    const existing=this.#db.prepare('SELECT title,permission FROM jobs WHERE room=? AND request=?').get(id,request);
    if(existing && (existing.title!==text(title,2000)||existing.permission!==permission))throw new RoomError('请求编号已使用',409);
    if(!existing)this.#transaction(()=>this.#insertJob(id,title,permission,request));
    return this.view(id);
  }
  async say(id,value,request,reply,guest=null){
    const r=this.#room(id),content=text(value,6000);requestKey(request);
    if(guest){
      if(!r.ever||r.humans<2)throw new RoomError('房间邀请已失效',403);
      request='guest:'+guest.id+':'+request;
    }
    const prior=this.#db.prepare('SELECT text FROM messages WHERE room=? AND request=?').get(id,request);
    if(prior){if(prior.text!==content)throw new RoomError('请求编号已使用',409);return this.view(id);}
    if(this.#busy.has(id))throw new RoomError('上条消息仍在处理',409);
    const work=!guest&&!r.ever&&r.humans===1&&isWork(content);
    if(work&&content.length>2000)throw new RoomError('任务目标超过 2000 字，请拆成独立任务');
    this.#transaction(()=>{
      this.#append(id,'user',content,request,guest?.label);
      if(work){this.#insertJob(id,content,'limited','auto:'+request);this.#append(id,'system','已生成待确认任务卡，未执行。');}
    });
    if(work)return this.view(id);
    this.#busy.set(id,request);
    try {
      const history=this.#db.prepare("SELECT role,text AS content FROM messages WHERE room=? AND seq>? AND role IN ('user','assistant') ORDER BY seq DESC LIMIT 16").all(id,this.cutoff(id)).reverse();
      const value=await reply(history,!!r.ever);
      if(this.#room(id).epoch===r.epoch)this.#append(id,'assistant',text(value,12000));
    }catch{
      if(this.#db&&this.#room(id).epoch===r.epoch)this.#append(id,'system','模型未返回可用回复，请检查模型配置和连接。未自动重试。');
    }finally{this.#busy.delete(id);}
    return this.view(id);
  }
  applySkill(id,job,decision,operation){
    this.#private(this.#room(id));
    const deploy=decision==='deploy';
    if(!deploy&&decision!=='rollback')throw new RoomError('无效的部署决定');
    if(this.#busy.has(id))throw new RoomError('本话题正在处理其他请求',409);
    const task=this.#db.prepare('SELECT id,status,title,summary,permission,artifact FROM jobs WHERE room=? AND id=?').get(id,job);
    if(!task||task.permission==='read'||!task.summary.startsWith('SKILL.md 草稿')||task.status!==(deploy?'ready':'deployed'))throw new RoomError('技能候选状态已变化，未操作',409);
    let result;
    try {result=operation(task);}catch{throw new RoomError('技能内容、安装条件或文件版本不匹配，未覆盖已有文件',409);}
    if(!result?.id)throw new RoomError('请核实技能安装状态',409);
    const summary='SKILL.md 草稿 · '+(deploy?'已安装，未自动启用':'已撤销安装');
    this.#db.prepare('UPDATE jobs SET status=?,summary=? WHERE id=?').run(deploy?'deployed':'rolled_back',summary,job);
    return this.view(id);
  }
  async decide(id,job,decision,prepare){
    const r=this.#room(id);this.#private(r);
    if(!['cancel','confirm'].includes(decision))throw new RoomError('必须明确确认或取消');
    const t=this.#db.prepare('SELECT id,title,permission,status FROM jobs WHERE room=? AND id=?').get(id,job);
    if(!t)throw new RoomError('找不到任务',404);
    if(decision==='cancel'){
      this.#db.prepare("UPDATE jobs SET status='cancelled',summary='已取消，未应用' WHERE id=? AND status IN ('pending','confirmed')").run(job);
      return this.view(id);
    }
    if(t.status!=='pending')return this.view(id);
    if(this.#busy.has(id))throw new RoomError('本话题正在处理其他请求',409);
    if(!this.#db.prepare("UPDATE jobs SET status='confirmed',summary='正在准备候选，不会直接上线' WHERE id=? AND status='pending'").run(job).changes)return this.view(id);
    this.#busy.set(id,job);
    try {
      const result=await prepare(t);
      if(this.#room(id).epoch===r.epoch)this.#db.prepare("UPDATE jobs SET status='ready',summary=?,artifact=? WHERE id=? AND status='confirmed'").run(text(result.summary,300),text(result.artifact,12000),job);
    }catch{
      this.#db?.prepare("UPDATE jobs SET status='failed',summary='候选生成或校验未完成，未应用' WHERE id=? AND status='confirmed'").run(job);
    }finally{this.#busy.delete(id);}
    return this.view(id);
  }
}
