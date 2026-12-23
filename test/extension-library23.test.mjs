import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runCore} from './room-core22.test.mjs';

const source=name=>readFileSync(new URL('../android/app/src/com/whaleonebot/ui/'+name+'.java',import.meta.url),'utf8');
test('device settings and home pair both libraries; device pages neither select nor start a bot',()=>{
  const settings=source('SettingsScreen'),home=source('HomeScreen'),shell=source('AppShell');
  for(const view of [settings,home])assert.match(view,/"全局模型库"[\s\S]*?pushModelLibrary\(\)[\s\S]*?"全局扩展库"[\s\S]*?pushExtensionLibrary\(null\)/);
  const page=source('ExtensionLibraryScreen');
  assert.match(page,/KINDS = \{"plugins", "mcp", "skills"\}/);
  assert.doesNotMatch(page,/BotRegistry\.primary|currentBotId|startBot|loadConfigJson|saveConfigJson|DashApi/);
  assert.match(shell,/e\.kind!=P_EXTENSION_LIBRARY/);
  assert.match(shell,/kind != P_EXTENSION_LIBRARY/);
  for(const name of ['Extension','Plugin','Mcp','Skill'])assert.ok(shell.includes(`new ${name}LibraryScreen(this)`));
  assert.ok(source('BotConfigScreen').includes('case EXTENSIONS: shell.pushExtensionLibrary(null)'));
});

test('two running cores select independent, disabled MCP definitions; reject stale instances and preserve existing secrets',async t=>{
  const root=mkdtempSync(join(tmpdir(),'whale-lib23-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const server={id:'docs',transport:'http',url:'https://docs.example.org/mcp',timeoutMs:20000,maxCallsPerMinute:30,enabled:false,toolMounting:'meta'};
  const origin='/api/mcp',select=origin+'/select';
  const stored=()=>JSON.parse(readFileSync(join(root,'rootfs/agent/data/config.json'),'utf8')).mcp;
  const previous={id:'old',transport:'http',url:'https://old.example.org/mcp',enabled:false,headers:{'X-Local':'fixture-only'}};
  await runCore(root,1,{botId:'first'},async a=>{
    const holder=JSON.parse(readFileSync(join(root,'rootfs/agent/data/.server.lock'),'utf8'));
    assert.equal(holder.botId,'first');assert.equal(holder.managed,false);assert.match(holder.runId,/^[a-f0-9-]{36}$/);
    assert.equal((await a.request('/healthz',null,200,{})).consoleRunId,holder.runId);
    assert.equal((await a.request('/healthz',null,200,{'X-Forwarded-For':'192.0.2.10'})).consoleRunId,undefined);
    const state=await a.request(origin,null,200,a.consoleAuth);
    assert.equal(state.botId,'first');assert.equal(state.managed,false);assert.ok(state.scopeId);
    const payload={server,confirm:true,scopeId:state.scopeId,botId:state.botId};
    await a.request('/api/config',{mcp:{enabled:false,servers:[previous]}});
    const original=stored();assert.equal(original.servers[0].headers['X-Local'],'fixture-only');
    const snapshot=(await a.request('/api/config',null,200,a.consoleAuth)).mcp;
    assert.equal(snapshot.servers[0].headers['X-Local'],'******');
    for(const patch of [{confirm:false},{scopeId:'expired'},{botId:'second'}])await a.request(select,{...payload,...patch},409);
    await a.request(select,payload,403,{...a.consoleAuth,'X-Forwarded-For':'192.0.2.10'});
    for(const extra of [{enabled:true},{transport:'stdio'},{command:'unused'},{env:{}},{headers:{}},{url:'https://localhost/mcp'},
      {url:'https://docs.example.org/mcp?token=test'},{url:'https://example.org/private/tenant'},{toolMounting:'direct'},
      {id:'BAD ID'},{timeoutMs:999},{maxCallsPerMinute:121}])await a.request(select,{...payload,server:{...server,...extra}},400);
    assert.deepEqual(stored(),original);
    await runCore(root,1,{botId:'second',extra:true},async b=>{
      const second=await b.request(origin);assert.notEqual(state.scopeId,second.scopeId);
      await b.request(select,payload,409);
      const results=await Promise.all([a.request(select,payload),a.request(select,{...payload,server:{...server,id:'independent'}})]);
      assert.ok(results.every(r=>r.enabled===false&&r.botId==='first'&&r.scopeId===state.scopeId));
      await a.request(select,payload,409);
      assert.equal(stored().enabled,false);assert.deepEqual(stored().servers[0],previous);
      assert.equal(stored().servers.length,3);
      await a.request('/api/config',{mcp:snapshot,__expectedMcp:snapshot},409,a.consoleAuth);
      const fresh=(await a.request('/api/config',null,200,a.consoleAuth)).mcp;
      await a.request('/api/config',{mcp:fresh,__expectedMcp:fresh},200,a.consoleAuth);
      assert.equal(stored().servers[0].headers['X-Local'],'fixture-only');
      assert.equal(stored().servers.length,3);
      assert.equal((await b.request(origin)).status.length,0);
      const picked=await b.request(select,{...payload,botId:second.botId,scopeId:second.scopeId});
      assert.equal(picked.id,'docs');assert.equal(picked.enabled,false);
      const row=(await b.request(origin)).status.find(s=>s.id==='docs');
      assert.equal(row.serverEnabled,false);assert.equal(row.ready,false);assert.equal(row.hasHeaders,false);
      assert.equal(stored().servers.length,3);
    });
  });
});

test('real skill preview and create-only install for each offline pack use console auth, not chat authorization',async t=>{
  const root=mkdtempSync(join(tmpdir(),'whale-skill23-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const assets=new URL('../market/skills/',import.meta.url);
  const packs=JSON.parse(readFileSync(new URL('index.json',assets))).skills;
  assert.equal(packs.length,3);
  await runCore(root,1,{botId:'first'},async a=>{
    const call=(op,data,status=200)=>a.request('/api/skills'+op,data,status,a.consoleAuth);
    for (const {id} of packs) {
      const files=Object.fromEntries(['SKILL.md','skill.json'].map(n=>[n,readFileSync(new URL(`packs/${id}/${n}`,assets),'utf8')]));
      for (const duplicate of [false,true]) {
        const {scopeId,revision}=await call('');
        const preview=await call('/import/preview',{id,files,scopeId,revision});
        assert.equal(preview.updated,duplicate);
        const result=await call('/import/install',{id,expectedSha256:preview.sha256,scopeId,revision,confirm:true,createOnly:true},duplicate?400:200);
        if(!duplicate)assert.equal(result.skill.id,id);
        const state=await call('');
        assert.equal(state.skills.find(s=>s.id===id).enabled,false);
      }
    }
  });
});

test('packaged desktop and both standalone shells carry only the three market indexes for device selection',()=>{
  const asset=JSON.parse(readFileSync(new URL('../desktop/package.json',import.meta.url))).build.extraResources.find(e=>e.to==='app-runtime/market');
  assert.equal(asset.from,'../market');
  assert.deepEqual(asset.filter.slice().sort(),['mcp/index.json','plugins/index.json','skills/index.json']);
  for(const platform of ['windows','linux']) {
    const pack=readFileSync(new URL(`../scripts/pack-${platform}-release.mjs`,import.meta.url),'utf8');
    assert.match(pack,/for \(const kind of \['plugins', 'mcp', 'skills'\]\) \{\s*if \(!copyIfExists\(`market\/\$\{kind\}\/index.json`\)\) throw/);
  }
});
