import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { registerHooks } from 'node:module';

test('交接已采纳新基线时，先前排队的自动迁移不能重写新文件；真实外改仍报冲突', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-timer-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  process.env.QQ_AGENT_DATA_DIR = dir;
  delete process.env.QQ_AGENT_BINDING_ID;
  const hooks = registerHooks({resolve(s,c,next) {
    try { return next(s,c); } catch (e) {
      if (e.code !== 'ERR_MODULE_NOT_FOUND' || s.startsWith('.')) throw e;
      return next(s,{...c,parentURL:new URL('../.tools/agent-app-prod-modules/bootstrap.js',import.meta.url).href});
    }
  }});
  t.after(()=>hooks.deregister());
  const file = path.join(dir,'config.json');
  const seed = {onebot:{enabled:false},runtime:{mode:'observe'},allow:{groups:['10002']},plugins:{enabled:false},asr:{provider:'openai'}};
  fs.writeFileSync(file, JSON.stringify(seed));
  const cfg = await import('../input/agent-app/src/core/config.js');
  assert.equal(cfg.CONFIG_FILE,file);
  t.mock.timers.enable({apis:['setTimeout']});
  cfg.getConfig(); // 自动迁移在 400ms 后回写
  t.mock.timers.tick(399);
  const wire={enabled:true,wsUrl:'ws://127.0.0.1:1234',httpUrl:'http://127.0.0.1:1234',accessToken:'fixture',httpAccessToken:'fixture'};
  const disk={...seed,onebot:wire};
  const text=JSON.stringify(disk,null,2)+'\n';
  fs.writeFileSync(file,text);
  assert.equal(cfg.acceptOneBotHandoff(wire,true),true);
  assert.equal(fs.readFileSync(file,'utf8')===text,true);
  t.mock.timers.tick(1);
  const sameAfterTick = fs.readFileSync(file,'utf8')===text;
  const external=JSON.stringify({...disk,allow:{groups:['10003']}});
  fs.writeFileSync(file,external);
  assert.throws(()=>cfg.acceptOneBotHandoff(wire,true),{code:'CONFIG_CONFLICT'});
  assert.throws(()=>cfg.updateConfig({runtime:{paused:true}}),{code:'CONFIG_CONFLICT'});
  assert.equal(fs.readFileSync(file,'utf8')===external,true);
  fs.writeFileSync(file,text);
  assert.doesNotThrow(()=>cfg.updateConfig({runtime:{paused:true}}),`unchanged after 400ms: ${sameAfterTick}`);
  assert.equal(sameAfterTick,true);
  assert.equal(JSON.parse(fs.readFileSync(file)).onebot.accessToken,wire.accessToken);
  cfg.getConfig().runtime.paused=false;
  cfg.scheduleConfigSave();
  const next = {...wire,wsUrl:'ws://127.0.0.1:1235'};
  const saved=JSON.parse(fs.readFileSync(file));
  saved.onebot={...saved.onebot,...next};
  fs.writeFileSync(file,JSON.stringify(saved));
  assert.equal(cfg.acceptOneBotHandoff(next,true),true);
  t.mock.timers.tick(400);
  assert.equal(JSON.parse(fs.readFileSync(file)).runtime.paused,false);
  assert.equal(JSON.parse(fs.readFileSync(file)).onebot.wsUrl,next.wsUrl);
});
