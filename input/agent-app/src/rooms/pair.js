// Chat has its own TLS listener and short-lived capabilities. No HTTP forwarding,
// control identities, bot tokens, tools or task routes exist on this transport.
import tls from 'node:tls';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes,randomUUID,createHash,createPrivateKey,createPublicKey,generateKeyPairSync,sign,verify,constants} from 'node:crypto';
import {RoomError} from './store.js';

const opts={minVersion:'TLSv1.2',maxVersion:'TLSv1.2',ciphers:'DHE-PSK-AES256-GCM-SHA384',secureOptions:constants.SSL_OP_NO_TICKET};
const random=n=>randomBytes(n).toString('hex');
const valid=(ip,local)=>net.isIPv4(ip)&&(/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip)||local&&ip==='127.0.0.1');
function frame(s,limit,ms){
  return new Promise((resolve,reject)=>{
    const chunks=[];let size=0;
    const fail=()=>{s.destroy();reject(new RoomError('聊天主机不可达或邀请已失效，未自动重试',409));};
    const timer=setTimeout(fail,ms);timer.unref();
    s.once('close',()=>{clearTimeout(timer);fail();});
    s.on('data',b=>{
      if((size+=b.length)>limit)return fail();
      chunks.push(b);
      if(!b.includes(10))return;
      clearTimeout(timer);s.pause();
      try {resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{fail();}
    });
  });
}
function prove(s,dir,side,bot){
  // Opt-in contact identity, not a room access grant. Sign only TLS channel binding.
  const owner=createHash('sha256').update(bot).digest('hex');
  const keyFile=path.join(dir,'whale-rooms','friend-'+owner+'.der');
  if(!fs.existsSync(keyFile)){
    const {privateKey}=generateKeyPairSync('ed25519');
    fs.writeFileSync(keyFile,privateKey.export({type:'pkcs8',format:'der'}),{mode:0o600,flag:'wx'});
  }
  const stat=fs.lstatSync(keyFile);
  if(!stat.isFile()||stat.nlink!==1||stat.size>512)throw Error('identity');
  const key=createPrivateKey({key:fs.readFileSync(keyFile),format:'der',type:'pkcs8'});
  return {pub:createPublicKey(key).export({format:'der',type:'spki'}).toString('hex'),sig:sign(null,s.exportKeyingMaterial(32,'whale-room-friend-'+side),key).toString('hex')};
}
function peer(s,proof,side){
  if(!/^[0-9a-f]{88}$/.test(proof?.pub)||!/^[0-9a-f]{128}$/.test(proof?.sig))throw Error('proof');
  const der=Buffer.from(proof.pub,'hex');
  const key=createPublicKey({key:der,type:'spki',format:'der'});
  if(key.asymmetricKeyType!=='ed25519'||!verify(null,s.exportKeyingMaterial(32,'whale-room-friend-'+side),key,Buffer.from(proof.sig,'hex')))throw Error('proof');
  return createHash('sha256').update(der).digest('hex');
}
const project=(room,guest)=>({id:room.id,title:room.title,humanCount:room.humanCount,everMulti:true,joined:true,updatedAt:room.updatedAt,busy:room.busy,tasks:[],
  messages:room.messages.filter(m=>m.seq>guest.cutoff).map(m=>({...m,author:m.role==='user'?(m.author===guest.label?'':m.author||'房主'):(m.author?'受邀机器人':'')}))});

export class ChatPair {
  #db; #dir; #reply; #local; #hosts=new Map(); #joined=new Map(); #sockets=new Set(); #closed=false;
  constructor(db,dir,reply,{loopbackTest=false}={}){this.#db=db;this.#dir=dir;this.#reply=reply;this.#local=loopbackTest;}
  close(){this.#closed=true;for(const h of this.#hosts.values())this.#drop(h);for(const s of this.#sockets)s.destroy();this.#joined.clear();}
  #drop(h){
    this.#hosts.delete(h.id);clearTimeout(h.timer);h.grants.clear();
    for(const s of h.sockets)s.destroy();h.server.close();
  }
  revoke(id){
    if(this.#joined.has(id))throw new RoomError('仅限房主',403);
    const h=this.#hosts.get(id);if(h)this.#drop(h);
    if(this.#db.view(id).humanCount>1)this.#db.membersChanged(id,1);
    return {room:{...this.#db.view(id),joined:false}};
  }
  async invite(id,{host,friend,friendId}){
    const db=this.#db;const room=db.view(id);
    if(!valid(host,this.#local)||!Object.values(os.networkInterfaces()).flat().some(n=>n.address===host))throw new RoomError('请指定本设备的局域网 IPv4 地址');
    if(friendId&&(!db.friends().some(x=>x.peer===friendId)||friend!==true))throw new RoomError('未保存该聊天好友');
    if(room.humanCount>=32)throw new RoomError('房间已满',409);
    let h=this.#hosts.get(id);
    if(h&&(h.host!==host||!h.server.listening))throw new RoomError('请先关闭原邀请或等待监听就绪',409);
    if(!h){
      if(this.#hosts.size>=8)throw new RoomError('请先关闭不使用的房间邀请',409);
      h={id,host,grants:new Map(),sockets:new Set()};this.#hosts.set(id,h);
      try{
        const authenticated=new WeakMap();
        h.server=tls.createServer({...opts,dhparam:'auto',handshakeTimeout:5000,pskCallback:(s,identity)=>{
          const g=h.grants.get(identity);if(!g||g.expiresAt<=Date.now())return null;
          authenticated.set(s,g);return Buffer.from(g.key,'hex');
        }},s=>{
          const g=authenticated.get(s);s.on('error',()=>{});
          if(!g||s.isSessionReused())return s.destroy();
          h.sockets.add(s);s.once('close',()=>h.sockets.delete(s));
          this.#serve(h,s,g).catch(()=>s.destroy());
        });
        h.server.maxConnections=32;
        await new Promise((resolve,reject)=>{h.server.once('error',reject);h.server.listen({host,port:0,exclusive:true},resolve);});
        if(this.#closed||this.#hosts.get(id)!==h)throw Error('closed');
        h.server.unref();
      }catch{if(this.#hosts.get(id)===h)this.#hosts.delete(id);h.server?.close();throw new RoomError('独立聊天监听不可用，请检查网络与运行环境',409);}
    }
    if(h.invite)h.grants.delete(h.invite);
    const name=random(16),key=random(32),expiresAt=Date.now()+600000;
    h.invite=name;h.grants.set(name,{name,key,expiresAt,friend:friend===true,friendId,invite:true});
    clearTimeout(h.timer);h.timer=setTimeout(()=>{h.grants.delete(name);if(!h.grants.size)this.#drop(h);},600000);h.timer.unref();
    return {code:`WROOM1.${host}:${h.server.address().port}:${name}:${key}`,expiresAt};
  }
  async #serve(h,s,g){
    const body=await frame(s,32768,6000);
    if(h.grants.get(g.name)!==g||g.expiresAt<=Date.now())throw Error('expired');
    const db=this.#db;const send=v=>s.end(JSON.stringify(v)+'\n');
    if(g.invite){
      if(body.op!=='join')throw Error('invite only');
      const remember=g.friend&&body.friend===true;
      const who=remember?peer(s,body.proof,'guest'):null;
      if(g.friendId&&(who!==g.friendId||!db.friends().some(x=>x.peer===who)))throw Error('wrong friend');
      const proof=remember?prove(s,this.#dir,'host',db.botId):null;
      const count=db.view(h.id).humanCount+1;if(count>32)throw Error('full');
      h.grants.delete(g.name);
      db.membersChanged(h.id,count);
      const guest={name:random(16),id:randomUUID(),key:random(32),label:'成员 '+count,cutoff:db.cutoff(h.id),expiresAt:Infinity};
      if(who)db.remember(who);
      h.grants.set(guest.name,guest);
      return send({name:guest.name,key:guest.key,proof,room:project(db.view(h.id),guest)});
    }
    if(!['say','view'].includes(body.op))throw Error('chat only');
    if(body.op==='say'){
      if(g.next>Date.now())throw Error('busy');g.next=Date.now()+1500;
      await db.say(h.id,body.text,body.requestId,this.#reply,g);
    }
    if(h.grants.get(g.name)===g)send({room:project(db.view(h.id),g)});
  }
  async #call(target,body){
    if(this.#closed||this.#sockets.size>=16)throw new RoomError('聊天连接暂不可用',409);
    // PSK-only cipher, no certificate or plaintext fallback. Never transmit
    // an application frame before the authenticated TLS handshake completes.
    const s=tls.connect({...opts,host:target.host,port:target.port,rejectUnauthorized:false,
      pskCallback:()=>({identity:target.name,psk:Buffer.from(target.key,'hex')})});
    this.#sockets.add(s);s.on('error',()=>s.destroy());
    s.once('secureConnect',()=>{
      try{
        if(s.isSessionReused()||s.getCipher().name!==opts.ciphers)return s.destroy();
        if(body.friend)body.proof=prove(s,this.#dir,'guest',this.#db.botId);
        s.write(JSON.stringify(body)+'\n');
      }catch{s.destroy();}
    });
    try{
      const data=await frame(s,5*1024*1024,body.op==='say'?85000:9000);
      if(body.friend&&data.proof)this.#db.remember(peer(s,data.proof,'host'));
      const r=data.room;
      if(!r||typeof r.title!=='string'||!Number.isSafeInteger(r.humanCount)||r.humanCount<2||r.humanCount>32||!Array.isArray(r.messages)||r.messages.length>100)throw Error('invalid');
      const room={id:target.id,title:r.title.slice(0,80),everMulti:true,joined:true,humanCount:r.humanCount,busy:r.busy===true,tasks:[],updatedAt:Number(r.updatedAt)||0,
        messages:r.messages.map(m=>{if(!['user','assistant','system'].includes(m.role)||typeof m.text!=='string')throw Error('message');return {role:m.role,text:m.text.slice(0,12000),author:String(m.author||'').slice(0,60),seq:Number(m.seq),at:Number(m.at)};})};
      if(body.op==='join'){
        if(!/^[a-f0-9]{32}$/.test(data.name)||!/^[a-f0-9]{64}$/.test(data.key))throw Error('invalid');
        target.name=data.name;target.key=data.key;
      }
      target.brief={...room,messages:undefined,tasks:undefined};return room;
    }catch{throw new RoomError('聊天主机不可达或邀请已失效，请刷新核对。未自动重发。',409);}
    finally{s.destroy();this.#sockets.delete(s);}
  }
  async join({code,friend}){
    const m=typeof code==='string'&&/^WROOM1\.([\d.]{7,15}):(\d{1,5}):([a-f0-9]{32}):([a-f0-9]{64})$/.exec(code);
    if(!m||!valid(m[1],this.#local)||+m[2]<1024||+m[2]>65535)throw new RoomError('无效的内网聊天邀请');
    if(this.#joined.size>=32||[...this.#hosts.values()].some(h=>h.grants.has(m[3])))throw new RoomError('请使用另一设备的有效邀请',409);
    const target={id:randomUUID(),host:m[1],port:+m[2],name:m[3],key:m[4]};
    const room=await this.#call(target,{op:'join',friend:friend===true});
    this.#joined.set(target.id,target);return {room};
  }
  list(){return [...this.#joined.values()].map(g=>g.brief);}
  joined(id){return this.#joined.has(id);}
  leave(id){return this.#joined.delete(id);}
  view(id){return this.#call(this.#joined.get(id),{op:'view'});}
  say(id,{text,requestId}){return this.#call(this.#joined.get(id),{op:'say',text,requestId});}
}
