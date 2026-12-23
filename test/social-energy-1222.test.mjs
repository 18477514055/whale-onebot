import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(),'whale-energy-'));
after(()=>rmSync(dir,{recursive:true,force:true}));
process.env.QQ_AGENT_DATA_DIR=dir;
process.env.QQ_AGENT_BOT_CONFIG=join(dir,'config.json');
const { behaviorOf, currentMood, moodOverview, moodPrompt, setMoodAbsolute }=await import('../input/agent-app/src/features/mood-engine.js');
const { updatePadState, classifyPadQuadrant, applyPadImpulse, advancePadState }=await import('../input/agent-app/src/features/pad-affect.js');
const { currentActivitySlice }=await import('../input/agent-app/src/memory/life-stream.js');
const { getConfig }=await import('../input/agent-app/src/core/config.js');
const night=Date.parse('2026-12-22T01:00:00+08:00');
const tired=/困|迷糊|疲惫|睡了|想睡|有点累|没力气|刚睡醒/;
test('精力决定困意，低社交电量只影响参与、主动性和表达长度',()=>{
  for (const energy of [0,19,39.9,40,100]) for (const socialBattery of [0,24,25,100]) for(const mood of [0,100]) {
    const pad={socialBattery,sleepPressure:energy<40?0:1,p:0.6,a:0.6};
    const b=behaviorOf({energy,mood,pad});
    assert.equal(tired.test(b.toneNote),energy<40,b.toneNote);
    assert.equal(classifyPadQuadrant({...pad,energy}).id==='sleepy',energy<40);
    if(socialBattery<25){assert.equal(b.proactiveAllowed,false);assert.equal(b.participationFactor,0.5);}
    if(energy>=40&&socialBattery<25)assert.match(b.toneNote,/少说|不想多聊|少接话/);
    const slice=currentActivitySlice(dir,{now:night,moodState:{energy,mood,pad,sleeping:true},sync:false});
    assert.equal(tired.test(slice.slice),energy<40,slice.slice);
  }
  const base=advancePadState({socialBattery:100,sleepPressure:0.9});
  assert.equal(applyPadImpulse(base,{dBattery:-100}).compatEnergy,base.compatEnergy);
  assert.equal(behaviorOf({energy:100,pad:{socialBattery:0}},{isPrivate:true}).participationFactor,1);
});
test('凌晨满精力满心情零社交：真实 SQLite 读取、提示及看板一致',()=>{
  Object.assign(getConfig().moodEngine,{enabled:true,sleepMode:'clock'});
  assert.equal(setMoodAbsolute(dir,{energy:100,mood:100,now:night}).ok,true);
  updatePadState(dir,{dBattery:-100,now:night});
  const cur=currentMood(dir,'',night);
  assert.equal(cur.energy,100);assert.equal(cur.mood,100);assert.equal(cur.pad.socialBattery,0);
  assert.equal(moodOverview(dir,{now:night}).pad.quadrant.id,'social_low');
  const prompt=moodPrompt(dir,'',night);
  assert.doesNotMatch(prompt,tired);assert.match(prompt,/不想多聊|少说|少接话/);
  assert.equal(setMoodAbsolute(dir,{energy:15,now:night}).ok,true);
  assert.match(moodPrompt(dir,'',night),/困/);
});
