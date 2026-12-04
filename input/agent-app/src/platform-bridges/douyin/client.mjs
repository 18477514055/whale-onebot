import WebSocket from 'ws';
import {randomUUID} from 'node:crypto';

export const id = s => typeof s==='string' && /^[A-Za-z0-9_-]{1,96}$/.test(s);
const bad = () => {throw Error('Douyin binding not verified or operation not permitted');};
const limit=2*1024*1024;
const reads=new Set(['get_recent_context','get_feed','get_work_media','resolve_public_work']);
const guardedDispatch=new WeakMap();
// Internal module interface; never expose raw writes on ctx.onebot.
export const dispatchApproved=(c,a,p,signal,guard)=>guardedDispatch.get(c)(a,p,signal,guard);
export function endpoints(env) {
  return ['HTTP','WS'].map((k,i)=>{
    const u=new URL(env[`WHALE_ONEBOT_${k}_URL`]);
    if(u.protocol!==['http:','ws:'][i] || u.hostname!=='127.0.0.1' || !u.port || u.username || u.password || u.search || u.hash || !['/',i?'/ws':'/action'].includes(u.pathname)) bad();
    u.pathname=i?'/ws':'/action'; return u.href;
  });
}
export function messageParts(v){
  if(!Array.isArray(v)||!v.length||v.length>16) bad();
  return v.map(s=>{const key={text:'text',image:'media_id',share:'work_id',at:'user_id'}[s?.type];const val=s?.data?.[key];if(!key || (key==='text'?typeof val!=='string'||!val.trim()||val.length>2000:!id(val))) bad();return {type:s.type,data:{[key]:val}};});
}
export class BoundClient {
  #http; #ws; #token; #s; #pending=new Map(); #listeners=new Set(); #proof=null; #seen=new Set(); #queue=Promise.resolve(); #queued=0;
  constructor(instance,opts,env){
    if(instance?.platform!=='douyin'||!id(instance.botId)||!id(instance.selfId)||!env.WHALE_ONEBOT_TOKEN?.trim())bad();
    guardedDispatch.set(this,(...args)=>this.#business(...args));
    [this.#http,this.#ws]=endpoints(env); this.#token=env.WHALE_ONEBOT_TOKEN;
    Object.defineProperties(this,{botId:{value:instance.botId},account:{value:instance.selfId},simulation:{value:opts?.douyin?.simulation===true},skipQqCatalog:{value:true}});
    this.connected=false;this.everConnected=false;this.lastConnectError='';this.onEvent=opts?.onEvent;this.policy=opts?.douyin||{};
  }
  get dualVerified(){return this.#s?.readyState===1 && this.#proof===this.#s;}
  get selfId(){return this.dualVerified?this.account:'';}
  get selfNickname(){return this.selfInfo?.nickname??'';}
  get selfInfo(){return this.dualVerified?{platform:'douyin',user_id:this.account,nickname:'抖音'}:null;}
  onStatus(fn){this.#listeners.add(fn);return ()=>this.#listeners.delete(fn);}
  #status(ok){this.connected=ok;this.everConnected ||=ok;for(const f of this.#listeners){try{f({connected:ok,everConnected:this.everConnected});}catch{}}}
  #matches(x){return x?.account_id===this.account && x.bot_id===this.botId && x.simulation===this.simulation;}
  #invalidate(){this.#proof=null;for(const p of this.#pending.values())p.fail();this.#pending.clear();this.#status(false);this.onBindingProofRevoked?.();}
  close(){const s=this.#s;this.#s=null;this.#invalidate();s?.terminate();}
  reconnect(){return this.connect();}
  async connect(){
    this.close();const s=this.#s=new WebSocket(this.#ws,{headers:{Authorization:`Bearer ${this.#token}`},maxPayload:limit,handshakeTimeout:4000,followRedirects:false});
    s.on('error',()=>{if(this.#s===s)this.close();});s.on('close',()=>{if(this.#s===s)this.close();});
    s.on('message',b=>{if(s!==this.#s)return;let v;try{v=JSON.parse(String(b));}catch{return;}
      if(v?.echo!==undefined){this.#pending.get(v.echo)?.done(v);return;}
      if(!this.#matches(v)||v.self_id!==this.account||v.platform!=='douyin'||!this.dualVerified||this.#queued>=32)return;
      this.#queued++;this.#queue=this.#queue.then(async()=>{if(s!==this.#s)return;const caps=await this.discover();if(s===this.#s)await this.#deliver(v,caps.events,s);}).catch(()=>{}).finally(()=>this.#queued--);
    });
    try{await new Promise((ok,no)=>{s.once('open',ok);s.once('error',no);s.once('close',()=>no(Error('closed')));});await this.discover();this.#status(true);}catch{if(s===this.#s)this.close();throw Error('Douyin connection/identity unavailable');}
  }
  async #deliver(v,events,s){
    if(v.is_history!==false||!id(v.event_id)||this.#seen.has(v.event_id)||!id(v.user_id)||v.user_id===this.account)return;
    const kind=v.post_type==='message'?v.message_type:v.post_type==='notice'&&v.notice_type==='douyin_comment'?'comment':null;
    if(!events.includes(kind)||!['private','group','comment'].includes(kind))return;
    if(kind==='group'&&(!id(v.group_id)||(v.mentioned!==true&&!this.policy.groupIds?.includes(v.group_id))))return;
    if(kind==='comment'&&(!id(v.work_id)||!id(v.comment_id)))return;
    const message=messageParts(v.message);if(this.#seen.size>=65536)this.#seen.delete(this.#seen.values().next().value);this.#seen.add(v.event_id);this.lastEventAt=Date.now();
    const ev={event_id:v.event_id,message_id:v.message_id,simulation:this.simulation,bot_id:this.botId,account_id:this.account,platform:'douyin',self_id:this.account,user_id:v.user_id,sender:{user_id:v.user_id},message,raw_message:message.filter(x=>x.type==='text').map(x=>x.data.text).join(''),post_type:v.post_type,time:v.time,is_history:false};
    if(kind==='comment') {let used=false;await this.policy.onComment?.({...ev,notice_type:v.notice_type,work_id:v.work_id,comment_id:v.comment_id},async text=>{if(s!==this.#s||used)bad();used=true;return this.writePolicy('reply_comment',{work_id:v.work_id,comment_id:v.comment_id,text});});return;}
    await this.onEvent?.({...ev,message_type:kind,...kind==='group'?{group_id:v.group_id,mentioned:v.mentioned===true}:{}});
  }
  async #rpc(s,side,action,params,signal){
    signal?.throwIfAborted();if(s!==this.#s||s?.readyState!==1)bad();const echo=randomUUID(),body=JSON.stringify({action,params,echo});let v;
    if(side==='http'){
      const r=await fetch(this.#http,{method:'POST',redirect:'error',headers:{authorization:`Bearer ${this.#token}`,'content-type':'application/json'},body,signal:AbortSignal.any([AbortSignal.timeout(4500),...(signal?[signal]:[])])});if(!r.ok)bad();
      const chunks=[];let n=0;for await(const chunk of r.body){if((n+=chunk.length)>limit)bad();chunks.push(chunk);}v=JSON.parse(Buffer.concat(chunks).toString());
    }else v=await new Promise((resolve,reject)=>{const finish=(fn,val)=>{clearTimeout(t);signal?.removeEventListener('abort',fail);this.#pending.delete(echo);fn(val);};const fail=()=>finish(reject,Error('Douyin RPC interrupted'));const t=setTimeout(fail,4500);this.#pending.set(echo,{done:x=>finish(resolve,x),fail});signal?.addEventListener('abort',fail,{once:true});try{s.send(body,e=>{if(e)fail();});}catch{fail();}});
    if(v?.echo!==echo||s!==this.#s||s.readyState!==1)bad();
    if(v.status==='failed'&&this.#matches(v)&&[1400,1403,1404,1429,1503,1507].includes(v.retcode))throw Object.assign(Error('Protocol refused operation'),{outcome:'failed'});
    if(v.status!=='ok'||v.retcode!==0)bad();return v;
  }
  async discover(signal){const s=this.#s;try{
    const lists=await Promise.all(['http','ws'].map(async side=>{const [i,t,c]=await Promise.all(['get_login_info','get_status','get_capabilities'].map(async a=>(await this.#rpc(s,side,a,{},signal)).data));
      if(![i,t,c].every(v=>this.#matches(v)&&v.platform==='douyin'&&v.online===true)||i.user_id!==this.account||t.good!==true||![c.actions,c.events].every(a=>Array.isArray(a)&&a.length<=128&&a.every(v=>typeof v==='string')))bad();return c;}));
    if(s!==this.#s||s.readyState!==1)bad();this.#proof=s;return Object.fromEntries(['actions','events'].map(k=>[k,lists[0][k].filter(x=>lists[1][k].includes(x))]));
  }catch{if(s===this.#s)this.close();throw Error('Douyin identity/availability check failed');}}
  async perform(a,p,signal){if(!reads.has(a))bad();return this.#business(a,p,signal);}
  async #business(a,p,signal,beforeDispatch){const s=this.#s,c=await this.discover(signal);if(s!==this.#s||!c.actions.includes(a))bad();beforeDispatch?.();const v=await this.#rpc(s,'ws',a,p,signal);if(!this.#matches(v))bad();return v.data;}
  // Shared legacy helpers must not dispatch unchecked writes or read other chats.
  async call(a){if(a==='get_login_info'){await this.discover();return this.selfInfo;}bad();}
  async callViaWs(){bad();}
  async refreshSelfInfo(){return this.call('get_login_info');}
}
