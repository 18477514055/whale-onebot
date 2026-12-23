#!/usr/bin/env node
// One shot only. No control socket, no login operation, no device writes, no raw files on disk.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { verifyTracks } from './verify-login-run.mjs';

const HELP = 'node scripts/check-android-login.mjs --device SERIAL [--hours 24|168] [--json]';
const ROOT = 'files/rootfs/opt/whale/qq-state/health/';
const PKG = 'com.whaleonebot';
const MiB = 1024 * 1024, MIN = 60_000;
const check = value => { if (!value) throw Error('snapshot incomplete'); };
const dateKey = ms => new Date(ms).toISOString().slice(0,10).replaceAll('-','');
const iso = t => Number.isSafeInteger(t) && t > 0 ? new Date(t).toISOString() : null;
const uint = n => Number.isSafeInteger(n) && n >= 0;
const metric = (s, key) => uint(s?.[key]) ? s[key] : null;

function adb(device) {
  check(typeof device === 'string' && /^[\w.:\[\]-]{1,128}$/.test(device) && !device.startsWith('-'));
  const read = (args, maxBuffer = MiB) => execFileSync('adb', ['-s', device, ...args], {
    maxBuffer, timeout: 45_000, windowsHide: true, stdio: ['ignore','pipe','pipe']
  });
  const app = (args, max) => read(['exec-out','run-as',PKG,...args],max);
  return {
    version() {
      const info = read(['shell','dumpsys','package',PKG]).toString();
      check(/pkgFlags=\[[^\]\n]*\bDEBUGGABLE\b/.test(info));
      const code = Number(/\bversionCode=(\d+)\b/.exec(info)?.[1]);
      check(uint(code) && code>0); return code;
    },
    now: () => Number(read(['shell','date','+%s']).toString().trim()) * 1000,
    marker: () => JSON.parse(app(['cat',ROOT+'login-segment.json'],4096)),
    names: () => app(['ls','-1',ROOT]).toString().split(/\r?\n/),
    size: name => Number(app(['stat','-c','%s',ROOT+name],128).toString().trim()),
    prefix: (name,n) => app(['head','-c',String(n),ROOT+name],n+1024)
  };
}

export function checkAndroidLogin(reader, hours = 24) {
  const version = reader.version(), marker = reader.marker(), now = reader.now();
  const {startedAt:start, endedAt:end, loginSegmentId:segment, bootId:boot} = marker;
  if (segment === '' && start === 0 && end === 0 && typeof boot === 'string' && boot && uint(now)) {
    const after = reader.marker();
    check(['bootId','loginSegmentId','startedAt','endedAt'].every(k=>marker[k]===after[k]) && reader.version()===version);
    return {version,state:'no_login_segment',observedAt:iso(now),start:null,through:null,samples:0,targetHours:hours,targetCovered:false};
  }
  check(typeof boot==='string' && boot.length > 0 && /^login-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(segment));
  check(uint(now) && uint(start) && start>0 && start<=now+999 && uint(end) && (!end || (end>=start && end<=now+999)));
  // Container day keys may differ from the host time zone. Freeze finite prefixes before consuming them.
  const first = dateKey(start-12*3600_000), last = dateKey(Math.min(now,end ? end+5*MIN : now)+14*3600_000);
  const files = new Map(), minutes = [], quarters = [];
  let total = 0;
  for (const name of reader.names().sort()) {
    const m = /^(events|flow|traffic)-(20\d{6})\.jsonl$/.exec(name);
    if (!m || m[2]<first || m[2]>last) continue;
    const n = reader.size(name);
    check(uint(n) && n<=256*MiB && (total+=n)<=1536*MiB && files.size<128 && !files.has('health/'+name));
    files.set('health/'+name, () => {
      const data = reader.prefix(name,n);
      check(data.length===n && (!n || data[n-1]===10));
      if (m[1]==='flow') {
        for (let pos=0;pos<n;) {
          const next = data.indexOf(10,pos);
          check(next>=pos && next-pos<=256*1024);
          const line = data.subarray(pos,next); pos=next+1;
          if (!line.includes('FLOW_MINUTE') && !line.includes('FLOW_15M')) continue;
          const row = JSON.parse(line);
          if (row.platform!=='qq' || row.src!=='agent' || !row.bootId || row.loginSegmentId!==segment
            || (Object.hasOwn(row,'_segmentScope') && row._segmentScope!=='matched')) continue;
          const s = row.snapshot;
          if (!uint(s?.startMs) || !uint(s?.endMs) || s.startMs<start || s.endMs<=s.startMs || row.tsWall!==s.endMs-1) continue;
          if (row.code==='FLOW_MINUTE') minutes.push({...s,boot:row.bootId});
          if (row.code==='FLOW_15M') quarters.push({...s,boot:row.bootId});
          check(minutes.length<=60000 && quarters.length<=4096);
        }
      }
      return data;
    });
  }
  const result = verifyTracks(files,{hours,marker});
  const after = reader.marker();
  check(['bootId','loginSegmentId','startedAt','endedAt'].every(k=>marker[k]===after[k]) && reader.version()===version);
  const clock = reader.now(); check(uint(clock) && clock>=now);
  const run = result.runs[result.selected-1];
  const endRecorded = ['KICKED_OFFLINE','TOKEN_EXPIRED'].includes(run.stop) && run.endSource==='native.lifecycle'
    && end>0 && run.stopAt===end && !run.conflict && !result.quality.eventLoss;
  const fresh = run.samples>0 && clock-run.through<=2*MIN && run.through<=clock+999;
  const state = endRecorded ? 'native_end_recorded'
    : run.stop==='TOKEN_EXPIRED' && run.endSource==='local.ticket_rule' && end>0 && run.stopAt===end && !run.conflict && !result.quality.eventLoss ? 'local_stop_recorded'
    : run.ticketPending ? 'review_needed'
    : !end && run.stop==='unclosed' && fresh && !result.quality.eventLoss ? 'recent_samples' : 'review_needed';
  // These are wall-clock windows, not proof of uninterrupted auth. Keep all available rows until the
  // last continuous sample, even after meeting the first 24h goal. Never sum across overlaps.
  const until = Math.min(run.through,end||Infinity,clock+999);
  const ms = minutes.filter(s=>s.endMs<=until).sort((a,b)=>a.startMs-b.startMs);
  const sums = ['groupIn','effective','history','duplicate','submit','protocolReturn','messageId','sendError','sendUnknown','disconnected'];
  const sum = (rows,k) => rows.length && rows.every(v=>uint(v[k])) ? rows.reduce((a,v)=>a+v[k],0) : null;
  const overlaps = ms.some((m,i)=>i && m.startMs<ms[i-1].endMs);
  const adjacent = ms.length>0 && ms[0].startMs===start && ms.every((m,i)=>!i || m.startMs===ms[i-1].endMs);
  const windows = quarters.filter(q=>q.endMs<=until).sort((a,b)=>a.startMs-b.startMs);
  const buckets = new Map();
  for(const m of ms){const key=Math.floor(m.startMs/(15*MIN));if(!buckets.has(key))buckets.set(key,[]);buckets.get(key).push(m);}
  const recent = windows.slice(-4).map(q=>{
    const rows = (buckets.get(Math.floor(q.startMs/(15*MIN)))||[]).filter(m=>m.startMs>=q.startMs && m.endMs<=q.endMs);
    const values = rows.map(r=>metric(r,'effective')).sort((a,b)=>a-b);
    const verified = !overlaps && q.partial===false && q.minutes===15 && q.endMs-q.startMs===15*MIN && rows.length===15
      && q.connectedMs===15*MIN && q.dropped===0 && q.writeErrors===0 && q.unresolved===0
      && rows.every((r,i)=>r.boot===q.boot && r.startMs===q.startMs+i*MIN && r.endMs-r.startMs===MIN && r.connectedMs===MIN
        && r.partial===false && r.dropped===0 && r.writeErrors===0 && r.unresolved===0)
      && values[7]===q.p50 && values[14]===q.p95 && values[14]===q.p99 && values[14]===q.peak
      && sums.every(k=>uint(q[k]) && sum(rows,k)===q[k]) && uint(q.groups)
      && !windows.some(w=>w!==q && w.startMs<q.endMs && w.endMs>q.startMs);
    return {from:iso(q.startMs),to:iso(q.endMs),verified,groups:metric(q,'groups'),effective:metric(q,'effective')};
  });
  const missingTracks = ['flow','traffic'].filter(type=>![...files.keys()].some(name=>name.startsWith('health/'+type+'-')));
  return {version, state, observedAt:iso(clock), start:iso(start), through:iso(run.through), samples:run.samples,
    coveredMs:run.coveredMs, targetHours:hours, targetCovered:result.covered, stop:run.stop, terminalSource:run.endSource,
    firstTicketErrorAt:iso(run.firstTicketErrorAt),ticketPendingSamples:run.ticketPendingSamples,terminalWindowErrors:run.terminalWindowErrors,lastInboundAt:iso(run.lastInboundAt),lastOutboundOkAt:iso(run.lastOutboundOkAt),
    stopAt:iso(run.stopAt), maxGapMs:Math.max(run.maxWallMs,run.maxMonoMs,run.maxReportedMs),
    minutes:{count:ms.length,through:iso(ms.at(-1)?.endMs),adjacent,overlaps,
      totals:overlaps ? null : Object.fromEntries(sums.map(k=>[k,sum(ms,k)]))},
    recent, missingTracks, quality:result.quality, resourcesThrough:iso(result.business.to),protocol:result.business.protocol,core:result.business.core};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try {
    const args=process.argv.slice(2);
    if (args.length===1 && args[0]==='--help') { console.log(HELP); }
    else {
      check(args.shift()==='--device'); const device=args.shift();
      let hours=24;
      if(args[0]==='--hours'){args.shift();hours=Number(args.shift());}
      check([24,168].includes(hours) && (!args.length || (args.length===1 && args[0]==='--json')));
      const r=checkAndroidLogin(adb(device),hours);
      if(args[0]==='--json') console.log(JSON.stringify(r));
      else if(r.state==='no_login_segment') console.log(`Debug ${r.version} · no_login_segment · 当前启动尚无登录段；不能据此推断上次登录失效原因。`);
      else {
        console.log(`Debug ${r.version} · ${r.state} · UTC ${r.start} → ${r.through} · 认证样本 ${r.samples} · 最大间隔 ${r.maxGapMs}ms`);
        console.log(`本地采样 ${r.targetHours}h：${r.targetCovered?'已覆盖':'待核'}；${r.stop} ${r.terminalSource??''} ${r.stopAt??''}`);
        console.log(`已观测分钟至 ${r.minutes.through??'—'} · 相接=${r.minutes.adjacent} · 重叠=${r.minutes.overlaps} · 业务坏行=${r.quality.businessLoss} · 未找到轨道=${r.missingTracks.join(',')||'—'}`);
        if(r.minutes.totals) console.log(JSON.stringify(r.minutes.totals));
        for(const w of r.recent) console.log(`${w.from} – ${w.to} · ${w.verified?'分钟复算一致':'部分或待核'} · 有效 ${w.effective??'—'} 条 / ${w.groups??'—'} 群`);
        console.log('快照不证明平台在线、同号或送达，不触发任何操作；失效后先导出原始匿名证据。');
      }
      if(r.state!=='recent_samples') process.exitCode=1;
    }
  } catch { console.error('快照未完成：检查指定 Debug 设备、登录段变化、轨道完整性和读取上限。\n'+HELP);process.exitCode=2; }
}
