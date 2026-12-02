import {randomUUID,createHash} from 'node:crypto';
import {id,messageParts,dispatchApproved} from './client.mjs';
import {minimalClip} from './browse.mjs';
const deny=()=>{throw Error('Action skipped');};
const text=(s,n=2000)=>typeof s==='string'&&s.trim().length>0&&s.length<=n;
const validators={id,txt:text,flag:x=>typeof x==='boolean',ids:x=>Array.isArray(x)&&x.length>=1&&x.length<=9&&x.every(id),msg:x=>{messageParts(x);return x.every(s=>['text','image','share'].includes(s.type)&&Object.keys(s).length===2&&Object.keys(s.data).length===1);}};
export const fields={send_private_msg:{user_id:'id',message:'msg'},send_group_msg:{group_id:'id',message:'msg'},reply_comment:{work_id:'id',comment_id:'id',text:'txt'},post_comment:{work_id:'id',text:'txt'},set_like:{work_id:'id',enabled:'flag'},set_favorite:{work_id:'id',enabled:'flag'},set_follow:{user_id:'id',enabled:'flag'},publish_images:{media_ids:'ids',text:'txt'},update_profile:{nickname:'txt',bio:'txt'}};
function check(a,p){if(!Object.hasOwn(fields,a)||!p||Object.getPrototypeOf(p)!==Object.prototype)deny();const keys=Object.keys(p);if(!keys.length||keys.some(k=>!Object.hasOwn(fields[a],k)||!validators[fields[a][k]](p[k]))||(a!=='update_profile'&&keys.length!==Object.keys(fields[a]).length))deny();if(a==='update_profile'&&((p.nickname?.length??0)>64||(p.bio?.length??0)>256))deny();}
export function installPolicy(c){
  c.writePolicy=async(a,params,signal,stillAllowed=()=>true)=>{
    const p=structuredClone(params);check(a,p);const mode=c.policy.modes?.[a];if(!['auto','review'].includes(mode))deny();
    const caps=await c.discover(signal);if(!caps.actions.includes(a))deny();
    const req=randomUUID();let gate=signal,timer,abort;
    try{if(mode==='review'){
      if(typeof c.policy.approve!=='function')deny();const ttl=c.policy.approvalMs??60000;if(!Number.isInteger(ttl)||ttl<1||ttl>300000)deny();
      abort=new AbortController();timer=setTimeout(()=>abort.abort(),ttl);gate=AbortSignal.any([abort.signal,...signal?[signal]:[]]);gate.throwIfAborted();
      const preview={bot_id:c.botId,account_id:c.account,request_id:req,action:a,params:structuredClone(p),expires_at:Date.now()+ttl};const digest=createHash('sha256').update(JSON.stringify(preview)).digest('hex');
      let cancel;const timeout=new Promise((_,no)=>{cancel=()=>no(Error('Approval expired'));gate.addEventListener('abort',cancel,{once:true});});let choice;
      const deadline=preview.expires_at;try{choice=await Promise.race([c.policy.approve({...preview,digest},{signal:gate}),timeout]);}finally{gate.removeEventListener('abort',cancel);}
      if(Date.now()>=deadline||choice?.approved!==true||choice.digest!==digest||choice.request_id!==req)deny();
    }
    gate?.throwIfAborted();if(c.policy.modes?.[a]!==mode||!stillAllowed())deny();let dispatched=false;
    try{const d=await dispatchApproved(c,a,{...p,request_id:req},gate,()=>{if(c.policy.modes?.[a]!==mode||!stillAllowed())deny();dispatched=true;});if(d?.accepted!==true)deny();return {accepted:true,simulation:c.simulation};}
    catch(e){if(!dispatched||e?.outcome==='failed')throw Object.assign(Error('Write not executed'),{outcome:'failed'});const record={bot_id:c.botId,account_id:c.account,action:a,request_id:req};try{await c.policy.onWriteUnknown?.(record);}catch{}throw Object.assign(Error('Write outcome unknown; do not retry this attempt'),{outcome:'unknown',request_id:req});}
    }finally{clearTimeout(timer);abort?.abort();}
  };
  return c;
}
const string={type:'string',minLength:1,maxLength:2000},sid={type:'string',pattern:'^[A-Za-z0-9_-]{1,96}$'};
const specs={id:sid,txt:string,flag:{type:'boolean'},ids:{type:'array',items:sid,minItems:1,maxItems:9}};
function schema(props,optional=false){return {type:'object',properties:props,additionalProperties:false,...optional?{}:{required:Object.keys(props)}};}
export async function toolDefs(c,{kind,proactive,signal}={}){
  if(!['private','group'].includes(kind)||proactive)return [];let caps;try{caps=await c.discover(signal);}catch{return [];}
  const defs=[],seen=new Set();const out=(content,isError=false)=>({content,isError,reportIncident:false});
  function add(name,description,parameters,execute){defs.push({name:`douyin_${name}`,description:(c.simulation?'仅隔离模拟，不代表真实账号能力。':'')+description,parameters,async execute(ctx,args){try{if(ctx?.onebot!==c||ctx.kind!==kind||!(id(ctx.chatId)||(Number.isSafeInteger(ctx.chatId)&&ctx.chatId>0))||ctx.signal?.aborted||signal?.aborted||!args||Array.isArray(args)||Object.keys(args).some(k=>!Object.hasOwn(parameters.properties,k)))deny();return out(JSON.stringify(await execute(ctx,args)));}catch{return out('未完成；不可重试不确定的写入。',true);}}});}
  const send=kind==='private'?'send_private_msg':'send_group_msg',key=kind==='private'?'user_id':'group_id';
  const allowed=a=>caps.actions.includes(a)&&(c.policy.modes?.[a]==='auto'||(c.policy.modes?.[a]==='review'&&typeof c.policy.approve==='function'));
  function once(a,p){const k=JSON.stringify([a,p]);if(seen.has(k))deny();seen.add(k);}
  if(allowed(send))for(const [suffix,k,t] of [['text','text','text'],['image','media_id','image'],['share','work_id','share']])add(`reply_${suffix}`,'回复当前会话，不能选择其他对象。',schema({[k]:k==='text'?string:sid}),async(ctx,args)=>{const p={[key]:String(ctx.chatId),message:[{type:t,data:{[k]:args[k]}}]};once(send,p);return c.writePolicy(send,p,ctx.signal);});
  if(caps.actions.includes('get_recent_context')&&c.policy.allowContext===true)add('recent','仅读本会话近期内容；不触发历史回复。',schema({limit:{type:'integer',minimum:1,maximum:10}}),async(ctx,{limit})=>{if(c.policy.allowContext!==true||!Number.isInteger(limit)||limit<1||limit>10)deny();const r=await c.perform('get_recent_context',{[key]:String(ctx.chatId),limit},ctx.signal);return r.messages.slice(-limit).map(v=>({message:messageParts(v.message)}));});
  if(kind==='private'&&id(c.policy.ownerId))for(const a of ['set_like','set_favorite','set_follow','publish_images','update_profile'])if(allowed(a))add(a,'仅绑定主人私聊使用；受各项授权控制。',schema(Object.fromEntries(Object.entries(fields[a]).map(([k,t])=>[k,specs[t]])),a==='update_profile'),async(ctx,p)=>{if(String(ctx.chatId)!==c.policy.ownerId)deny();once(a,p);return c.writePolicy(a,p,ctx.signal);});
  return defs;
}
// Trusted host command, not an LLM tool. Recipient is selected in the owner UI.
export function namedChat(c,{ownerId,userId,message},signal){if(!id(ownerId)||ownerId!==c.policy.ownerId||!id(userId))deny();return c.writePolicy('send_private_msg',{user_id:userId,message},signal);}
// Original conversation owns the reply closure; no account-derived private fallbacks.
export async function explainPublic(c,share,reply,signal){let work=share;if(!id(work)){let u;try{u=new URL(share);}catch{deny();}if(u.origin!=='https://www.douyin.com'||u.username||u.password||u.search||u.hash)deny();work=/^\/video\/([A-Za-z0-9_-]{1,96})\/?$/.exec(u.pathname)?.[1];}if(!id(work))deny();const r=await c.perform('resolve_public_work',{work_id:work},signal);if(r.work_id!==work||r.visibility!=='public'||r.evidence!=='anonymous'||!text(r.title,500))deny();const out={work_id:work,title:r.title,scope:'public_metadata_only'};const clip=minimalClip(r.public_clip,work),units=c.policy.publicModelUnits; if(clip&&Number.isSafeInteger(units)&&units>0&&units<=1e8&&typeof c.policy.analyzePublic==='function'){const d=await c.policy.analyzePublic(clip,{signal,maxUnits:units});if(d?.understood===true&&text(d.visualEvidence,500)&&text(d.audioEvidence,500))Object.assign(out,{scope:'public_excerpt_only',visual:d.visualEvidence,audio:d.audioEvidence});}signal?.throwIfAborted();await reply(out);}
