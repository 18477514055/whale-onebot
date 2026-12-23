import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { configIndex, selectConfig, readBotConfig } from '../linux/web-ui/src/utils/configIndex.js';
import { marketAction } from '../linux/web-ui/src/utils/marketActions.js';
import { callPeerConsole } from '../linux/web-ui/src/api.js';

const schema = JSON.parse(readFileSync(new URL('../runtime-core/config-schema.json', import.meta.url), 'utf8'));
const index = configIndex(schema);
const fields = group => group.sections.flatMap(section => section.fields);

test('workbench: all schema paths reachable, including new groups; dedicated pages are not fields', () => {
  const paths = schema.groups.flatMap(fields).map(f => f.path);
  assert.equal(index.total, paths.length);
  assert.equal(index.total, schema.totalItems);
  assert.deepEqual(index.groups.flatMap(g => fields(selectConfig(index, { groupId:g.id }))).map(f => f.path), paths);
  for (const group of schema.groups.filter(g => !fields(g).length)) {
    assert.ok(selectConfig(index, {query:group.title}).pages.some(p => p.group === group.id));
  }
  const extra = { id:'future', sections:[{ fields:[{ path:'future.enabled' }] }] };
  assert.equal(configIndex({groups:[...schema.groups, extra]}).total, paths.length + 1);
  for (const [query, id] of [['投币', 'bilibili'], ['抖音', 'douyin'], ['技能', 'market'], ['工具开关', 'tools']]) {
    assert.ok(selectConfig(index,{query}).pages.some(p => p.id === id));
  }
});

test('search covers both scopes even in quick mode and from QQ', () => {
  const settings = { basic:true, qqOnly:true };
  for (const query of ['onebot.wsUrl','memory.injectPerPerson','persona.selfNickname','platform.quotas.reactionsPerHour']) {
    const result = selectConfig(index,{ ...settings, query:query.toUpperCase() });
    assert.ok(fields(result).some(f => f.path === query));
  }
  assert.equal(selectConfig(index,{...settings,query:'记忆 injectPerPerson'}).sections[0].owner,'core');
  assert.equal(selectConfig(index,{query:'会话放行 允许的群号'}).sections[0].owner,'qq');
  assert.equal(selectConfig(index,{query:'___unknown___'}).count,0);
  assert.deepEqual(selectConfig(index,{query:'  '}).groups,index.groups);
  assert.equal(fields(selectConfig(index,{query:'store.sliderMode'}))[0].readOnly,true);
});

test('failed/missing reads never become a writable empty configuration', () => {
  for (const res of [null,{}, { ok:false, config:{} }, {json:'[]'}, {config:'invalid'}]) assert.throws(()=>readBotConfig(res));
  assert.deepEqual(readBotConfig({json:'{"enabled":true}'}), {enabled:true});
});

test('market: real API serializer emits one JSON object and never sends catalog URLs', async t => {
  const writes=[];
  const oldWindow = globalThis.window;
  globalThis.window = { localStorage:{getItem:()=>null} };
  t.after(()=>{ if(oldWindow === undefined) delete globalThis.window; else globalThis.window=oldWindow; });
  const skills={managed:true,botId:'second',scopeId:'scope2',revision:'r',skills:[{id:'mine',source:'user'},{id:'core',source:'builtin'}]};
  const entry={id:'mine',sha256:'a'.repeat(64)};
  t.mock.method(globalThis,'fetch',async (url, options) => {
    assert.match(url,/^\/api\/peers\/node2\/console\/api\//);
    assert.equal(new URL(url,'https://mock.invalid').searchParams.get('botId'),skills.botId);
    if(options.method==='GET') {
      assert.match(url,/market\/preview\?.*full=1&id=mine/);
      return Response.json({scopeId:skills.scopeId,entry});
    }
    writes.push(JSON.parse(options.body));
    return Response.json({ok:true});
  });
  const run=(path, confirm=true, id='mine')=>marketAction({path:`api/${path}?botId=second`,
    data:{id, url:'https://mock.invalid/file', sha256:'not-trusted'},skills, botId:'second',
    request:(path,opts)=>callPeerConsole('node2',path,opts),confirm:()=>confirm});
  assert.equal(await run('plugins/install',false),false);
  assert.equal(await run('skills/market/install',false),false);
  assert.equal(writes.length,0);
  await run('plugins/install');
  assert.deepEqual(writes.pop(), {id:'mine'});
  await run('skills/market/install');
  assert.deepEqual(writes.pop(),{id:'mine',scopeId:'scope2',revision:'r',expectedSha256:entry.sha256,confirm:true});
  await run('skills/market/uninstall');
  assert.deepEqual(writes.pop(),{id:'mine',scopeId:'scope2',revision:'r',confirm:true});
  for(const id of ['core','missing']) await assert.rejects(run('skills/market/uninstall',true,id));
  await assert.rejects(run('skills/market/install',true,'other'));
  skills.botId='other';
  await assert.rejects(run('skills/reload'));
  assert.equal(writes.length,0);
});
