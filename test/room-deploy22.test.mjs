import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'room-deploy-')));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
for (const key of ['QQ_AGENT_ROBOT_ID', 'QQ_AGENT_BOT_CONFIG', 'QQ_AGENT_BINDING_ID', 'WHALE_AGENT_PLATFORM', 'QQ_AGENT_DURABLE_DIR']) delete process.env[key];
Object.assign(process.env, { QQ_AGENT_DATA_DIR: dir, WHALE_BOT_ID: 'room-test' });
const { DEFAULT_CONFIG, CONFIG_FILE, getConfig, setRuntimeConfig } = await import('../input/agent-app/src/core/config.js');
assert.equal(CONFIG_FILE, path.join(dir, 'config.json'));
const { skillUserDir, getSkillRegistry, resetSkillRegistryForTests } = await import('../input/agent-app/src/skills/registry.js');
const { deploySkill, rollbackSkill } = await import('../input/agent-app/src/rooms/deploy.js');
const root = skillUserDir();
assert.equal(root, path.join(dir, 'skills'));
const task = () => ({ id: randomUUID(), title: '写一个总结技能', permission: 'limited', summary: 'SKILL.md 草稿 · 未应用',
  artifact: '---\nname: 会议总结\ndescription: 整理发言\n---\n# 总结\n先列要点，再列分歧。' });
function config(overrides = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.skills = { ...cfg.skills, enabled: true, enabledIds: ['chat-summary'], perChat: { 'group:1': [] }, toolGrants: {}, ...overrides };
  setRuntimeConfig(cfg);
}

test('real install stays disabled across registry restart and rolls back without changing config', () => {
  config();
  const before = structuredClone(getConfig().skills);
  const job = task();
  const { id } = deploySkill(job);
  const target = path.join(root, id);
  assert.deepEqual(fs.readdirSync(target).sort(), ['SKILL.md', 'skill.json']);
  assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), job.artifact);
  resetSkillRegistryForTests();
  const registry = getSkillRegistry();
  assert.equal(registry.get(id).name, '会议总结');
  assert.deepEqual(registry.get(id).requestedTools, []);
  assert.deepEqual(registry.get(id).allowedTools, []);
  assert.equal(registry.isEnabled('private:1', id), false);
  assert.equal(registry.isEnabled('group:1', id), false);
  assert.throws(() => deploySkill({ ...job, artifact: '其他内容' }));
  assert.throws(() => rollbackSkill({ ...job, title: '另一个技能' }));
  assert.deepEqual(rollbackSkill({ ...job, summary: '已部署' }), { id });
  assert.equal(registry.get(id), null);
  assert.equal(fs.existsSync(target), false);
  assert.throws(() => rollbackSkill(job));
  assert.deepEqual(getConfig().skills, before);
  assert.equal(fs.existsSync(CONFIG_FILE), false);
});

test('reject non-skill, script, tool, dependency, credential and path inputs before writing', () => {
  config();
  const job = task();
  const files = () => fs.existsSync(root) ? fs.readdirSync(root) : [];
  const initial = files();
  for (const patch of [{ id: '../escape' }, { permission: 'read' }, { title: '写插件' }, { summary: '分析建议' },
    { title: '写技能 token=fixture' }]) assert.throws(() => deploySkill({ ...job, ...patch }));
  for (const artifact of ['', 'x'.repeat(12001), '---\nid: chat-summary\n---\n覆盖', '---\nallowed-tools: web_search\n---\n检查',
    '---\nscripts: run\n---\n正文', '---\ndependencies: [x]\n---\n正文', '{"allowedTools":["web_search"]}',
    '```js\nthrow Error()\n```', '<script>test()</script>', 'process.exit(7)', '#!/bin/sh', 'api_key=fixture', '密码：fixture',
    'Authorization: Bearer fixture', '令牌为fixture', 'api key: fixture', 'print(1)', 'a\0b']) assert.throws(() => deploySkill({ ...job, artifact }));
  assert.deepEqual(files(), initial);
});

test('stale global/chat enable and grants cannot be inherited; later enable prevents rollback', () => {
  const job = { ...task(), permission: 'full', artifact: '# 提炼\n列出三点。' };
  config();
  const { id } = deploySkill(job);
  config({ enabledIds: [id] });
  assert.throws(() => rollbackSkill(job));
  assert.equal(getSkillRegistry().isEnabled('private:1', id), true);
  config();
  rollbackSkill(job);
  for (const opts of [{ enabledIds: [id] }, { perChat: { 'private:1': [' ' + id] } }, { toolGrants: { [id]: {} } }]) {
    config(opts);
    assert.throws(() => deploySkill(job));
    assert.equal(fs.existsSync(path.join(root, id)), false);
  }
  config();
});

test('no overwrite even for unregistered directories or a conflicting manifest in another directory', () => {
  config();
  const job = task();
  const { id } = deploySkill(job);
  const target = path.join(root, id);
  const moved = path.join(root, randomUUID());
  fs.renameSync(target, moved);
  assert.throws(() => deploySkill(job));
  assert.throws(() => rollbackSkill(job));
  fs.renameSync(moved, target);
  rollbackSkill(job);
  fs.mkdirSync(target);
  assert.throws(() => deploySkill(job));
  assert.deepEqual(fs.readdirSync(target), []);
  fs.rmdirSync(target);
});

test('edited bytes, extra files, hardlinks and redirected directories are preserved on rollback', () => {
  config();
  const job = task();
  const { id } = deploySkill(job);
  const target = path.join(root, id);
  for (const name of ['skill.json', 'SKILL.md']) {
    const file = path.join(target, name);
    const orig = fs.readFileSync(file, 'utf8');
    fs.appendFileSync(file, '\n');
    assert.throws(() => rollbackSkill(job));
    assert.equal(fs.readFileSync(file, 'utf8'), orig + '\n');
    fs.writeFileSync(file, orig);
  }
  const extra = path.join(target, 'notes.md');
  fs.writeFileSync(extra, 'keep');
  assert.throws(() => rollbackSkill(job));
  assert.equal(fs.readFileSync(extra, 'utf8'), 'keep');
  fs.unlinkSync(extra);
  const link = path.join(dir, 'outside.md');
  fs.linkSync(path.join(target, 'SKILL.md'), link);
  assert.throws(() => rollbackSkill(job));
  fs.unlinkSync(link);
  const moved = path.join(dir, 'outside');
  fs.renameSync(target, moved);
  fs.symlinkSync(moved, target, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => rollbackSkill(job));
  assert.equal(fs.readFileSync(path.join(moved, 'SKILL.md'), 'utf8'), job.artifact);
  fs.unlinkSync(target);
  fs.renameSync(moved, target);
  rollbackSkill(job);
});

test('registry failure after placement or detachment restores prior state', t => {
  config();
  const job = task();
  const id = 'room-' + job.id;
  const target = path.join(root, id);
  const registry = getSkillRegistry();
  function failReloadWhen(present) {
    const reload = registry.reload.bind(registry);
    return t.mock.method(registry, 'reload', () => {
      const list = reload();
      if (fs.existsSync(target) === present) throw Error('simulated reload failure');
      return list;
    }).mock;
  }
  const installing = failReloadWhen(true);
  assert.throws(() => deploySkill(job), /simulated reload failure/);
  installing.restore();
  assert.equal(fs.existsSync(target), false);
  assert.equal(registry.get(id), null);
  deploySkill(job);
  const reverting = failReloadWhen(false);
  assert.throws(() => rollbackSkill(job), /simulated reload failure/);
  reverting.restore();
  assert.equal(registry.get(id).instructions, job.artifact);
  assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), job.artifact);
  rollbackSkill(job);
});
