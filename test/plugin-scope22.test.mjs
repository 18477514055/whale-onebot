import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-scope22-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.QQ_AGENT_DATA_DIR = tmp;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
const { PluginRegistry } = await import('../input/agent-app/src/plugins/registry.js');
const { PluginHost } = await import('../input/agent-app/src/plugins/host.js');
const { registerPluginRoutes } = await import('../input/agent-app/src/console/routes/plugins.js');
const { listPendingApprovals, approvePendingApproval } = await import('../input/agent-app/src/plugins/grants.js');
const { diffManifests } = await import('../input/agent-app/src/plugins/manifest-diff.js');
const chat = { chatKey: 'group:12' };
const other = { chatKey: 'private:12' };

// 只写合成清单，没有插件入口文件；进程由内存桩替代。调度用捕获的真实 tick 确定性推进。
async function fixture(t, { id = 'bilibili', platform = 'qq', scope, platforms, lazy = false, start } = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'case-'));
  const root = path.join(dir, 'plugins');
  const manifest = {
    id, platforms, apiVersion: 2, version: '1.0.0', name: 'Fixture',
    capabilities: ['tools', 'approval', 'quota', 'send', ...(lazy ? [] : ['observe', 'schedule'])],
    quotas: { vote: 2 },
    schedule: lazy ? [] : [{ name: 'tick', everyMs: 60000 }],
    approvals: [{ action: 'vote', label: 'Vote' }],
    tools: [
      { name: 'login', description: 'Login', parameters: { type: 'object', properties: { channel: { type: 'string' } } } },
      { name: 'search', description: 'Search' },
      { name: 'vote', description: 'Vote', action: 'vote', actionTarget: 'target' }
    ]
  };
  fs.mkdirSync(path.join(root, id), { recursive: true });
  fs.writeFileSync(path.join(root, id, 'plugin.json'), JSON.stringify(manifest));
  const plugins = { enabled: true, enabledIds: [id], lazy, toolMounting: 'direct', switches: { [id]: { vote: true } },
    scopes: { other: { platforms: ['qq'] }, ...(scope === undefined ? {} : { [id]: scope }) } };
  const state = { account: '42', starts: 0, calls: [], schedules: 0, observed: 0, probes: 0, writes: 0 };
  const getConfig = () => ({ plugins });
  const r = new PluginRegistry({ root, dataDir: dir, platform, getAccountId: () => state.account, getConfig,
    probe: () => ({ ok: true }), hostFactory: (manifest, cfg, authorize) => ({
      id, manifest, authorize, state: 'idle', status() { return { state: this.state }; },
      async start() { state.starts++; await start?.(state); this.state = 'running'; return true; },
      async stop() { this.state = 'stopped'; }, observe() { state.observed++; return true; },
      async callTool(name, args, { context }) { state.calls.push({ name, args, context }); return { ok: true }; },
      async runSchedule() { state.schedules++; }, async probe() { state.probes++; return {}; }
    }) });
  t.after(() => r.stop());
  t.mock.method(globalThis, 'setInterval', fn => { state.tick = fn; return { unref() {} }; });
  await r.start();
  const routes = new Map();
  const noop = () => {};
  registerPluginRoutes({ add(method, url, fn) { routes.set(`${method} ${url}`, fn); } }, {
    pluginRegistry: r, json: (_, status, body) => ({ status, body }), readBody: async req => req.body,
    getConfig, updateConfig(patch) { state.writes++; plugins.scopes = patch.plugins.scopes.__replace__; },
    dataDir: dir, auditWrite: noop, log: noop, hostVersion: '1.0.0', loadIndex: noop,
    invalidateIndex: noop, mirrorConfig: noop, pluginLog: noop
  });
  const post = (name, body) => routes.get(`POST /api/plugins/${name}`)({ body: { id, ...body } }, {});
  return { r, plugins, state, dir, post, id };
}

test('QQ bilibili cannot be widened by settings, manifest or a forged request on a different host', async t => {
  const { r, state, post, id } = await fixture(t, { platform: 'bilibili', platforms: ['bilibili'], scope: { platforms: ['bilibili'] } });
  assert.deepEqual(r.list().plugins[0].scope.platforms, []);
  assert.equal(r.hosts.size, 0);
  assert.equal((await r.reload(id)).ok, false);
  assert.equal((await r.probePlugin(id)).ok, false);
  assert.equal(r.observe(chat), 0);
  assert.deepEqual(r.toolDefsFor({ ...chat, platform: 'qq' }), []);
  for (const route of ['settings', 'toggle', 'write-switch', 'secrets/clear', 'call']) {
    assert.ok((await post(route, { enabled: true, platform: 'qq', tool: 'login', args: { action: 'start' } })).status >= 400);
  }
  assert.equal(state.starts + state.writes, 0);
});

test('core plugin, declared platforms, scope editing and invalid scope fail closed', async t => {
  const { r, state, post, plugins, id } = await fixture(t, { id: 'weather', platform: 'douyin' });
  assert.equal(r.list().plugins[0].scope.platforms, null);
  assert.equal(state.starts, 1);
  assert.equal((await post('scope', { scope: { platforms: ['qq'] } })).body.scope.hostAllowed, false);
  assert.equal(r.hosts.size, 0);
  assert.deepEqual(plugins.scopes.other, { platforms: ['qq'] });
  for (const scope of [null, { platform: 'qq' }, { accountIds: [42] }, { chatKeys: ['*'] }]) {
    assert.equal((await post('scope', { scope })).status, 400);
  }
  assert.equal(state.writes, 1);
  for (const scope of [null, [], { accounIds: ['42'] }, { chatKeys: [] }, { accountIds: [] }]) {
    plugins.scopes[id] = scope;
    assert.deepEqual((await r.reconfigure()).started, []);
  }
  assert.equal((await post('scope', { scope: {} })).body.scope.hostAllowed, true);
  assert.equal(state.starts, 2);
  assert.ok(diffManifests({ platforms: ['qq'] }, {}).areas.includes('platforms'));
});

test('a platform declaration narrows a core plugin, and an invalid reload cannot keep the old host alive', async t => {
  const { r, state, id, dir } = await fixture(t, { id: 'news', platform: 'douyin', platforms: ['qq'] });
  assert.equal(state.starts, 0);
  const file = path.join(dir, 'plugins', id, 'plugin.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...manifest, platforms: ['douyin'] }));
  assert.equal((await r.reload(id)).running, true);
  const host = r.hosts.get(id);
  fs.writeFileSync(file, JSON.stringify({ ...manifest, platforms: 'qq' }));
  assert.equal((await r.reload(id)).ok, false);
  assert.equal(host.state, 'stopped');
  assert.equal(host.authorize(), false);
  assert.deepEqual(r.toolDefsFor(chat), []);
});

test('account, chat, schedule, capability sends and stale tools recheck the active host', async t => {
  const scope = { accountIds: ['42'], chatKeys: [chat.chatKey] };
  const { r, plugins, state, id } = await fixture(t, { scope });
  assert.equal(r.list().hostPlatform, 'qq');
  assert.equal(r.list().hostAccountId, '42');
  const host = r.hosts.get(id);
  const def = r.toolDefsFor(chat).find(d => d.name.endsWith('__search'));
  assert.ok(def);
  assert.deepEqual(r.toolDefsFor(), []);
  assert.deepEqual(r.toolDefsFor(other), []);
  assert.equal(r.observe(chat), 1);
  assert.equal(r.observe(other), 0);
  assert.equal(host.authorize('cap.send.text', chat), true);
  assert.equal(host.authorize('cap.send.file', other), false);
  assert.equal(host.authorize('cap.feed.publish'), false);
  state.tick(); assert.equal(state.schedules, 0);
  assert.ok((await def.execute(other, chat)).isError);
  assert.ok((await def.execute({ ...chat, selfId: '43' }, {})).isError);
  await def.execute(chat, {}); assert.equal(state.calls.length, 1);
  delete scope.chatKeys;
  state.tick(); assert.equal(state.schedules, 1);
  state.account = '43';
  assert.equal(r.observe({ ...chat, accountId: '42' }), 0);
  assert.equal(host.authorize('cap.config.get'), false);
  assert.equal((await r.probePlugin(id)).ok, false);
  await assert.rejects(r.callConsoleTool(id, 'login', { action: 'status' }), { code: 'E_SCOPE' });
  assert.deepEqual((await r.reconfigure()).started, []);
  state.account = ''; assert.deepEqual((await r.reconfigure()).started, []);
  assert.equal(r.list().hostAccountId, '');
  state.account = '42'; await r.reconfigure();
  assert.ok((await def.execute(chat, {})).isError);
  plugins.revoked = [id];
  assert.equal((await r.probePlugin(id)).ok, false);
  assert.equal(state.probes, 0);
});

test('console channel is reserved before lazy startup, direct and meta; console admits only login', async t => {
  const { r, plugins, state, id, post } = await fixture(t, { lazy: true });
  const direct = r.toolDefsFor(chat)[0];
  plugins.toolMounting = 'meta';
  const meta = r.toolDefsFor(chat)[0];
  for (const channel of ['console', ' Console ', ['console'], null]) {
    const args = { channel, action: 'logout' };
    assert.ok((await direct.execute(chat, args)).isError);
    assert.ok((await meta.execute(chat, { tool: direct.name, args })).isError);
  }
  await assert.rejects(r.callConsoleTool(id, 'search', { action: 'status' }));
  assert.equal((await post('call', { tool: 'login', args: { action: ['start'] } })).status, 400);
  assert.equal(state.starts, 0);
  assert.equal((await post('call', { tool: 'login', args: { action: 'status', senderIsOwner: true } })).status, 200);
  assert.deepEqual(state.calls[0].args, { action: 'status', channel: 'console' });
  assert.equal(state.calls[0].context.channel, 'console');
  await meta.execute(chat, { tool: direct.name, args: { action: 'status' } });
  assert.equal(state.calls[1].args.channel, 'chat');
  assert.equal(state.calls[1].context.channel, 'chat');
  plugins.enabled = false;
  await assert.rejects(r.callConsoleTool(id, 'login', { action: 'status' }));
});

test('real host checks the scope before spawn and on reverse capability calls', async () => {
  let calls = 0;
  const replies = [];
  const host = new PluginHost({ manifest: { id: 'fake', capabilities: ['config'] }, dataDir: tmp,
    authorize: () => false, spawnSyncImpl: () => { calls++; },
    capabilities: { methods: { 'cap.config.get': () => { calls++; } } } });
  assert.equal(await host.start(), false);
  host.child = { stdin: { writable: true, write: msg => replies.push(JSON.parse(msg)) } };
  host.decoder.push(Buffer.from('{"id":1,"method":"cap.config.get"}\n'));
  assert.equal(replies[0].error.code, 'E_SCOPE');
  assert.equal(calls, 0);
});

test('account changed during cold startup blocks dispatch', async t => {
  const { r, state } = await fixture(t, { lazy: true, start(s) { s.account = '43'; } });
  assert.ok((await r.toolDefsFor(chat)[0].execute(chat, {})).isError);
  assert.equal(state.starts, 1);
  assert.equal(state.calls.length, 0);
});

test('pending approval cannot move between chats or accounts, even when both are permitted', async t => {
  const { r, dir, plugins, state, post, id } = await fixture(t);
  const vote = () => r.toolDefsFor(chat).find(d => d.name.endsWith('__vote'));
  await vote().execute(chat, { target: 'unit' });
  const [pending] = listPendingApprovals(dir);
  assert.ok(r.pendingAllowed(pending));
  plugins.scopes[id] = { chatKeys: [other.chatKey] };
  assert.equal((await post('approval', { decision: 'approve', pendingId: pending.id })).status, 404);
  delete plugins.scopes[id];
  state.account = '43'; await r.reconfigure();
  assert.equal(r.pendingAllowed(pending), false);
  assert.equal((await r.retryApproved(pending)).ok, false);
  state.account = '42'; await r.reconfigure();
  approvePendingApproval(dir, pending.id);
  await vote().execute(other, { target: 'unit' });
  assert.equal(state.calls.length, 0);
  assert.equal((await r.retryApproved(pending)).ok, true);
  assert.equal(state.calls.length, 1);
});
