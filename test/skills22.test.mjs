import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

// 全部配置、技能、缓存及跨进程资源池均在一次性沙箱；外部下载仅用假响应或本机临时端口。
const root = path.resolve(import.meta.dirname, '..');
// 工作区若在同步盘，后台上传器会为夹具建立硬链接，恰好被生产的链接防护拦截。
const dir = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), 'whale-skill-api-'));
for (const key of ['QQ_AGENT_ROBOT_ID', 'QQ_AGENT_BOT_CONFIG', 'QQ_AGENT_BINDING_ID', 'WHALE_AGENT_PLATFORM', 'QQ_AGENT_DURABLE_DIR']) delete process.env[key];
Object.assign(process.env, { QQ_AGENT_DATA_DIR: path.join(dir, 'a'), WHALE_SKILL_POOL_DIR: path.join(dir, 'pool'), WHALE_BOT_ID: 'a' });
const { getConfig, updateConfig } = await import('../input/agent-app/src/core/config.js');
const { getSkillRegistry, digest, skillUserDir, skillBlocksTool, SkillRegistry } = await import('../input/agent-app/src/skills/registry.js');
const { previewExternal, installPackage } = await import('../input/agent-app/src/skills/exchange.js');
const { createRouter } = await import('../input/agent-app/src/console/router.js');
const { registerSkillRoutes } = await import('../input/agent-app/src/console/routes/skills.js');
// 在写入夹具前启动第二个进程，验证跨实例读取新发布的纯文本与独立授权。
const other = spawn(process.execPath, ['--input-type=module', '-e', `
  import {previewExternal,installPackage} from './input/agent-app/src/skills/exchange.js';
  import {getSkillRegistry,skillScopeId} from './input/agent-app/src/skills/registry.js';
  process.once('message', async poolId => {
    const p = await previewExternal({poolId});
    const {skill} = installPackage(p,()=>{});
    process.send([skillScopeId,skill.allowedTools,getSkillRegistry().isEnabled('private:8',skill.id)]);
  });
  process.send('ready');
`], { cwd: root, stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env: { ...process.env, QQ_AGENT_DATA_DIR: path.join(dir, 'b'), WHALE_BOT_ID: 'b' } });
const exited = once(other, 'exit');
assert.equal((await Promise.race([once(other, 'message'), exited]))[0], 'ready');
const json = (res, code, value) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
const router = createRouter({ authorize: req => req.headers['x-test'] === 'fixture', json });
registerSkillRoutes(router, { json, getConfig, updateConfig, emit() {}, auditWrite() {}, readBody: async req => {
  const parts = []; for await (const chunk of req) parts.push(chunk); return JSON.parse(Buffer.concat(parts));
} });
const server = http.createServer((req, res) => router.handle(req, res).catch(e => json(res, 500, { error: e.message })));
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}/api/skills`;
let scopeId;
async function call(route, body, code = 200) {
  const result = await fetch(api + route, { headers: { 'x-test': 'fixture' }, ...body && { method: 'POST', body: JSON.stringify({ scopeId, ...body }) } });
  const value = await result.json();
  assert.equal(result.status, code, `${route}: ${value.error}`);
  return value;
}
scopeId = (await call('')).scopeId;
after(async () => {
  await new Promise(resolve => server.close(resolve));
  if (other.exitCode === null) other.kill();
  await exited;
  fs.rmSync(dir, { recursive: true, force: true });
});
const markdown = '---\nname: news-check\ndescription: 核对消息\nallowed-tools: web_search web_fetch\n---\n只做来源交叉核对';
const install = preview => call('/import/install', { confirm: true, expectedSha256: preview.sha256 });

test('真实路由要求登录、实例匹配；只改总开关保留名单和空覆盖；过期快照拒绝', async () => {
  assert.equal((await fetch(api)).status, 401);
  const orig = await call('');
  assert.equal(orig.botId, 'a');
  assert.equal(orig.skills.find(s => s.id === 'chat-summary').source, 'builtin');
  await call('/state', { scopeId: 'wrong', enabled: true }, 400);
  await call('/state', { enabled: true, enabledIds: ['chat-summary'], perChat: { 'group:42': [], 'private:7': ['video-digest'] } });
  await call('/state', { enabled: false });
  await call('/state', { enabled: true, revision: orig.revision }, 400);
  await call('/state', { enabledIds: null }, 400);
  assert.deepEqual((await call('')).perChat, { 'group:42': [], 'private:7': ['video-digest'] });
  assert.deepEqual((await call('')).enabledIds, ['chat-summary']);
  await call('/state', { enabled: true });
  assert.equal(getSkillRegistry().isEnabled('group:42', 'chat-summary'), false);
  assert.equal(getSkillRegistry().isEnabled('private:7', 'video-digest'), true);
  await call('/market/uninstall', { id: 'chat-summary', confirm: true }, 400);
  await call('/import/preview', { markdown, id: 'chat-summary' }, 400);
});

test('单文件预览与一次性摘要确认，按机器人单独启用和工具授权；更新回滚', async () => {
  const preview = await call('/import/preview', { markdown });
  const id = 'news-check';
  assert.equal(preview.manifest.id, id);
  assert.equal(fs.existsSync(path.join(skillUserDir(), id)), false);
  await call('/import/install', { expectedSha256: preview.sha256 }, 400);
  await call('/import/install', { confirm: true, expectedSha256: 'wrong' }, 400);
  const { skill } = await install(preview);
  await call('/import/install', { confirm: true, expectedSha256: preview.sha256 }, 400);
  assert.deepEqual(skill.allowedTools, []);
  assert.deepEqual(skill.requestedTools, ['web_search', 'web_fetch']);
  assert.equal(getSkillRegistry().isEnabled('private:8', id), false);
  await call('/state', { enabledIds: [id, 'chat-summary'] });
  assert.match(getSkillRegistry().render(id, 'private:8'), /只做来源交叉核对/);
  assert.equal(getSkillRegistry().render(id, 'group:42'), '');
  const grant = { id, confirm: true, expectedSha256: skill.sha256, tools: ['web_search'] };
  await call('/grants', { ...grant, tools: ['plugin_call'] }, 400);
  await call('/grants', { ...grant, expectedSha256: 'old' }, 400);
  await call('/grants', grant);
  const selected = getSkillRegistry().enabledForChat('private:8').find(s => s.id === id);
  assert.deepEqual(selected.allowedTools, ['web_search']);
  assert.ok(skillBlocksTool({ allowedTools: new Set(selected.allowedTools) }, 'web_fetch'));
  const next = await previewExternal({ markdown: markdown + '\n新版本' });
  assert.throws(() => installPackage(next, () => { throw Error('simulated config conflict'); }), /conflict/);
  assert.equal(getSkillRegistry().get(id).sha256, skill.sha256);
  assert.deepEqual(getSkillRegistry().get(id).allowedTools, ['web_search']);
});

test('导出和设备池只共享规范文本，第二个机器人安装不继承状态或凭据', async () => {
  const id = 'news-check';
  const out = await call('/export?id=' + id);
  assert.deepEqual(Object.keys(out.files), ['skill.json', 'SKILL.md']);
  assert.equal((await call('/pool')).skills.length, 0);
  await call('/pool/publish', { id, expectedSha256: out.sha256 }, 400);
  const { poolId } = await call('/pool/publish', { id, expectedSha256: out.sha256, confirm: true });
  assert.equal((await call('/pool')).skills[0].poolId, poolId);
  const text = fs.readFileSync(path.join(dir, 'pool', poolId + '.json'), 'utf8');
  assert.doesNotMatch(text, /toolGrants|enabledIds|perChat|scopeId|providerKeys/);
  const answer = once(other, 'message');
  other.send(poolId);
  const [[otherScope, tools, enabled]] = await Promise.race([answer, exited]);
  assert.notEqual(otherScope, scopeId); assert.deepEqual(tools, []); assert.equal(enabled, false);
  await call('/state', { scopeId: otherScope, enabled: false }, 400);
  const p = await call('/import/preview', { files: out.files });
  await install(p);
  assert.equal(getSkillRegistry().isEnabled('private:8', id), false);
  assert.deepEqual(getSkillRegistry().get(id).allowedTools, []);
  await call('/market/uninstall', { id }, 400);
  await call('/market/uninstall', { id, confirm: true });
  assert.equal(getSkillRegistry().get(id), null);
  assert.equal((await exited)[0], 0);
});

test('双文件包只保留清单和正文；脚本不落盘、不可授权或启用，重扫仍隔离', async () => {
  const id = 'unsafe-example';
  const files = { 'skill.json': JSON.stringify({ id, name: '隔离测试', allowedTools: ['web_search'] }), 'SKILL.md': '# 示例', 'scripts/run.js': 'not executable' };
  const p = await call('/import/preview', { files });
  assert.equal(p.quarantined, true);
  const { skill } = await install(p);
  assert.deepEqual(fs.readdirSync(path.join(skillUserDir(), id)).sort(), ['SKILL.md', 'skill.json']);
  await call('/reload', {});
  await call('/state', { enabledIds: [id], perChat: { 'group:42': [id] } });
  assert.equal(getSkillRegistry().isEnabled('group:42', id), false);
  await call('/grants', { id, confirm: true, tools: ['web_search'], expectedSha256: skill.sha256 }, 400);
  await call('/export?id=' + id, null, 400);
});

test('拒绝上级、绝对路径、敏感字段、大小超限、链接文件与非公开 URL', async () => {
  for (const extra of ['../bad.js', 'D:/tmp/tool.md', 'dir\\bad', '.env', 'config.json', 'NUL.md']) {
    await call('/import/preview', { files: { 'SKILL.md': markdown, [extra]: 'test' } }, 400);
  }
  for (const value of ['token: redacted-example', '字'.repeat(24000), 'text\0nul']) await call('/import/preview', { markdown: value }, 400);
  for (const indexUrl of ['http://example.org', 'https://127.0.0.1/', 'https://localhost/', 'https://user@host.org/a', 'https://x.org/a?token=test', 'https://host.org:444/a']) {
    await call('/import/preview', { indexUrl, id: 'demo' }, 400);
  }
  const local = path.join(dir, 'single');
  fs.mkdirSync(path.join(local, 'plain-markdown'), { recursive: true });
  const doc = path.join(local, 'plain-markdown', 'SKILL.md');
  fs.writeFileSync(doc, '# 展示名\n示例');
  const registry = new SkillRegistry({ builtinDir: path.join(dir, 'empty'), userDir: local });
  assert.equal(registry.get('plain-markdown').name, '展示名');
  fs.linkSync(doc, path.join(dir, 'extra-link'));
  registry.reload(); assert.equal(registry.get('plain-markdown'), null);
});

test('GitHub 文件与目录、HTTPS 同源索引（模拟响应），校验哈希与跨源拒绝', async () => {
  for (const url of ['https://github.com/example/skills/blob/main/foo/SKILL.md', 'https://github.com/example/skills/tree/main/foo']) {
    const p = await previewExternal({ url }, async endpoint => {
      assert.equal(endpoint.href, 'https://raw.githubusercontent.com/example/skills/main/foo/SKILL.md'); return markdown;
    });
    assert.equal(p.manifest.id, 'news-check');
  }
  const input = { id: 'news-check', indexUrl: 'https://example.org/index.json' };
  const meta = { path: './SKILL.md', sha256: digest(markdown) };
  const fetcher = async url => url.pathname === '/index.json' ? JSON.stringify({ skills: [{ id: input.id, files: { 'SKILL.md': meta } }] }) : markdown;
  assert.equal((await previewExternal(input, fetcher)).manifest.id, input.id);
  meta.sha256 = digest('different'); await assert.rejects(previewExternal(input, fetcher), /摘要/);
  meta.path = 'https://other.org/file'; await assert.rejects(previewExternal(input, fetcher), /同源/);
});

test('仅由管理员显式开启的回环市场端到端：预览、核验、安装、卸载', async () => {
  const id = 'local-market';
  const docs = { 'skill.json': JSON.stringify({ id, name: '测试市场' }), 'SKILL.md': '# 原文' };
  const files = Object.fromEntries(Object.entries(docs).map(([name, value]) => [name, { path: './' + name, sha256: digest(value), bytes: Buffer.byteLength(value) }]));
  const mirror = http.createServer((req, res) => res.end(req.url === '/index.json' ? JSON.stringify({ skills: [{ id, files }] }) : docs[req.url.slice(1)]));
  mirror.listen(0, '127.0.0.1'); await once(mirror, 'listening');
  try {
    updateConfig({ skills: { allowPrivateIndex: true, indexUrl: `http://127.0.0.1:${mirror.address().port}/index.json` } });
    const entry = (await call('/market')).skills.find(s => s.id === id);
    await call('/market/install', { id, expectedSha256: entry.sha256, confirm: true }, 400);
    const p = await call('/market/preview?full=1&id=' + id);
    assert.equal(p.instructions, docs['SKILL.md']);
    await call('/market/install', { id, confirm: true }, 400);
    await call('/market/install', { id, expectedSha256: p.entry.sha256 }, 400);
    const body = { id, expectedSha256: p.entry.sha256, confirm: true };
    docs['SKILL.md'] = 'changed'; await call('/market/install', body, 400);
    docs['SKILL.md'] = '# 原文'; assert.equal((await call('/market/install', body)).skill.id, id);
    assert.equal(getSkillRegistry().isEnabled('private:7', id), false);
    await call('/market/uninstall', { id, confirm: true });
  } finally { mirror.close(); }
});

test('安卓原生契约：仅匹配实例，按字段保存，确认摘要，系统文件与隔离授权入口', () => {
  const src = fs.readFileSync(path.join(root, 'android/app/src/com/whaleonebot/ui/NativeManageScreen.java'), 'utf8');
  for (const value of ['matchesSkillBot', 'body.put("scopeId", scope)', 'body.put("revision"', '"builtin".equals(sk.get("source"))',
    'fields("enabled", on)', 'fields("enabledIds", next)', 'fields("perChat", next)', '"expectedSha256", hash, "confirm", true',
    '"/api/skills/market/uninstall", fields("id", id, "confirm", true)', 'ACTION_OPEN_DOCUMENT', 'ACTION_CREATE_DOCUMENT',
    '/api/skills/market/preview?full=1', '/api/skills/import/preview', '/api/skills/import/install', '/api/skills/grants',
    '/api/skills/pool/publish', '待隔离授权']) assert.ok(src.includes(value), value);
});
