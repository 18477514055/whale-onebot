// Accelerated local counter test. This is not a wall-clock soak and not a platform login.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createFlowEvidence} from '../input/agent-app/src/core/flow-evidence.js';

test('24 simulated hours, 11 groups: no missing minutes or quarter-hour double counts',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'whale-day-replay-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let at=new Date(2026,11,18,13,45).getTime();
  const loginSegmentId=`login-${randomUUID()}`;
  fs.writeFileSync(path.join(dir,'login-segment.json'),JSON.stringify({loginSegmentId,startedAt:at,endedAt:0}));
  const flow=createFlowEvidence({dir,now:()=>at});
  flow.start();flow.connection(true);
  try {
    for(let minute=0;minute<1440;minute++) {
      for(let i=0;i<30;i++) {
        const packet={post_type:'message',message_type:'group',message_id:`local-${minute}-${i}`,
          group_id:100+i%11,user_id:10+i,time:Math.floor(at/1000),raw_message:'NEVER_STORE_BODY'};
        flow.finish(flow.inbound(packet,'1'),'stored');
        if(i===0) flow.finish(flow.inbound(packet,'1'),'duplicate');
      }
      at+=60000;flow.tick();
      if(minute%60===0) await new Promise(resolve=>setImmediate(resolve));
    }
  } finally { await flow.stop(); }
  const files=fs.readdirSync(dir).filter(name=>name.startsWith('flow-'));
  assert.equal(files.length,2);
  const rows=files.sort().flatMap(f=>fs.readFileSync(path.join(dir,f),'utf8').trim().split('\n').map(JSON.parse));
  const mins=rows.filter(r=>r.code==='FLOW_MINUTE');
  const quarters=rows.filter(r=>r.code==='FLOW_15M');
  assert.equal(mins.length,1440);
  assert.equal(quarters.length,96);
  assert.equal(new Set(mins.map(r=>r.snapshot.startMs)).size,1440);
  assert.equal(mins.reduce((sum,r)=>sum+r.snapshot.effective,0),43200);
  for (const row of quarters) {
    assert.equal(row.loginSegmentId,loginSegmentId);
    const s=row.snapshot;
    assert.deepEqual([s.effective,s.groups,s.duplicate,s.p50,s.p95,s.peak,s.partial,s.dropped,s.writeErrors],
      [450,11,15,30,30,30,false,0,0]);
  }
  assert.doesNotMatch(JSON.stringify(rows),/NEVER_STORE_BODY|local-\d+-\d+|raw_message/);
});
