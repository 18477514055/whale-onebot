import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {id} from './client.mjs';
const nat=(n,max)=>Number.isSafeInteger(n)&&n>=0&&n<=max;
const string=(x,max)=>typeof x==='string'&&x.trim()&&x.length<=max;
const bytes=(v,max)=>{if(typeof v!=='string'||!v.length||v.length>Math.ceil(max/3)*4)return null;const b=Buffer.from(v,'base64');return b.length<=max&&b.toString('base64')===v?b:null;};
export function minimalClip(r,work){if(!r||r.work_id!==work||!Array.isArray(r.frames)||!r.frames.length||r.frames.length>4)return null;const frames=[];for(const f of r.frames){if(!f||!nat(f.ms,10000)||!nat(f.width,320)||!nat(f.height,320)||!f.width||!f.height||bytes(f.rgb24,f.width*f.height*3)?.length!==f.width*f.height*3)return null;frames.push({ms:f.ms,width:f.width,height:f.height,rgb24:f.rgb24});}const a=r.audio;if(!a||!nat(a.rate,48000)||a.rate<8000)return null;const b=bytes(a.pcm16le,a.rate*20);if(!b||!b.length||b.length%2)return null;return {frames,audio:{rate:a.rate,pcm16le:a.pcm16le}};}
// Private directory owned by this worker; an O_EXCL claim survives kills/restarts.
export function slotClaims(dir){if(!path.isAbsolute(dir)||fs.realpathSync(dir)!==path.resolve(dir))throw Error('Dedicated directory required');return key=>{const name=createHash('sha256').update(key).digest('hex');try{fs.writeFileSync(path.join(dir,`.douyin-slot-${name}`),'',{flag:'wx',mode:0o600});return true;}catch(e){if(e.code==='EEXIST')return false;throw e;}};}
export function due(plan,c,date){if(!plan||plan.enabled!==true||!Number.isFinite(date.valueOf()))return null;const day=[date.getFullYear(),date.getMonth()+1,date.getDate()].join('-'), minute=date.getHours()*60+date.getMinutes(),key=JSON.stringify([c.botId,c.account,day]);let target;
  if(plan.schedule?.type==='fixed')target=plan.schedule.minute;
  else if(plan.schedule?.type==='random'){const {start,end}=plan.schedule;if(!nat(start,1439)||!nat(end,1439)||end<start)return null;target=start+createHash('sha256').update(key).digest().readUInt32BE()%(end-start+1);}else return null;
  return nat(target,1439)&&minute===target?key:null;
}
function until(p,signal){return new Promise((ok,no)=>{const stop=()=>no(Error('Budget expired'));if(signal.aborted)return stop();signal.addEventListener('abort',stop,{once:true});Promise.resolve(p).then(ok,no).finally(()=>signal.removeEventListener('abort',stop));});}
export function startBrowser(c,options){const timerStop=new AbortController(),tick=createBrowser(c,{...options,shutdown:timerStop.signal});const timer=setInterval(()=>void tick(),15000);timer.unref?.();void tick();return ()=>{clearInterval(timer);timerStop.abort();};}
export function createBrowser(c,{getPlan,claim,background,analyze,now=()=>new Date(),shutdown}){
  let busy=false;
  return async function tick(){const result={viewed:0,attempts:0,comments:0,reservedUnits:0,reason:'not_due'};if(busy||shutdown?.aborted)return {...result,reason:'busy_or_stopped'};busy=true;let timer;
    try{const plan=structuredClone(getPlan()),key=due(plan,c,now());if(!key)return result;
      const {durationMs,maxComments,maxUnits,unitsPerView,maxWorks,source,value,interests=[]}=plan;
      if(!nat(durationMs,3600000)||!durationMs||!nat(maxComments,100)||!nat(maxUnits,1e8)||!nat(unitsPerView,1e8)||!unitsPerView||!nat(maxWorks,32)||!maxWorks||!Array.isArray(interests)||interests.length>32||!interests.every(s=>string(s,64))||!['recommended','following','author','topic','search'].includes(source)||(['author','topic','search'].includes(source)&&!string(value,96)))return {...result,reason:'invalid_plan'};
      // Claim before any work: a locked/occupied/unavailable phone skips the slot, no catch-up.
      if(await claim(key)!==true)return {...result,reason:'claimed'};
      if(background()!==true)return {...result,reason:'background_unavailable'};
      const stop=new AbortController(),end=performance.now()+durationMs;timer=setTimeout(()=>stop.abort(),durationMs);const signal=shutdown?AbortSignal.any([shutdown,stop.signal]):stop.signal;
      const active=()=>!signal.aborted&&performance.now()<end&&background()===true&&JSON.stringify(getPlan())===JSON.stringify(plan);
      const c0=await c.discover(signal);if(!['get_feed','get_work_media'].every(a=>c0.actions.includes(a)))return {...result,reason:'unavailable'};
      if(maxUnits<unitsPerView||!active())return {...result,reason:'limited'};
      const feed=await c.perform('get_feed',{source,...['author','topic','search'].includes(source)?{value}:{},limit:maxWorks},signal);
      const score=x=>Array.isArray(x.tags)?interests.filter(s=>x.tags.includes(s)).length:0, seen=new Set();
      for(const item of feed.items.slice(0,maxWorks).filter(x=>id(x?.work_id)).sort((a,b)=>score(b)-score(a))){if(!active()||result.reservedUnits+unitsPerView>maxUnits)break;if(seen.has(item.work_id))continue;seen.add(item.work_id);
        const clip=minimalClip(await c.perform('get_work_media',{work_id:item.work_id},signal),item.work_id);if(!clip||!active())continue;
        // Reserve worst case before invoking any configured model (errors are not refunded).
        result.reservedUnits+=unitsPerView;result.viewed++;
        const d=await until(analyze(clip,{signal,maxUnits:unitsPerView}),signal);if(!active()||d?.understood!==true||!string(d.visualEvidence,1000)||!string(d.audioEvidence,1000)||!string(d.comment,500)||result.attempts>=maxComments||!c0.actions.includes('post_comment')||!['auto','review'].includes(c.policy.modes?.post_comment))continue;
        result.attempts++;await c.writePolicy('post_comment',{work_id:item.work_id,text:d.comment},signal,active);result.comments++;
      }
      return {...result,reason:'finished'};
    }catch{return {...result,reason:'stopped'};}finally{clearTimeout(timer);busy=false;}
  };
}
