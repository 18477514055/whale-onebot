// 固定路由必须在 /api/skills/:id 之前注册。机器人由运行进程决定，不接受客户端指定目录或授权主体。
import { digest, getSkillRegistry, skillBotId, skillScopeId, grantScopeId } from '../../skills/registry.js';
import { listMarketSkills, previewMarketSkill, installMarketSkill, uninstallMarketSkill, marketIndexUrl } from '../../skills/market.js';
import { previewExternal, installPackage, exportSkill, publishSkill, listPool } from '../../skills/exchange.js';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const revision = cfg => digest(JSON.stringify([cfg.enabled, cfg.enabledIds, cfg.perChat, cfg.toolGrants]));
const scope = { botId: skillBotId, scopeId: skillScopeId, managed: Boolean(process.env.QQ_AGENT_ROBOT_ID) };
const byChat = (perChat, id) => Object.fromEntries(Object.entries(perChat)
  .filter(([, ids]) => Array.isArray(ids) && ids.includes(id)).map(([chatKey]) => [chatKey, true]));

export function registerSkillRoutes(router, deps = {}) {
  const { json, readBody, getConfig, updateConfig, auditWrite, emit } = deps;
  if (!router || !json || !readBody || !getConfig || !updateConfig || !auditWrite || !emit) {
    throw new Error('registerSkillRoutes 需要 router/json/readBody/getConfig/updateConfig/auditWrite/emit');
  }
  const config = () => getConfig().skills || {};
  const fail = (res, e) => json(res, e.httpStatus || 400, { ok: false, error: e.code || e instanceof SyntaxError ? '技能文件或配置处理失败，请检查格式及目录权限' : e.message });
  const post = (path, handler) => router.add('POST', '/api/skills/' + path, async (req, res) => {
    try {
      const body = await readBody(req, 768 * 1024);
      if (!record(body) || body.scopeId !== skillScopeId) throw Error('机器人实例不匹配，请刷新技能中心');
      if (body.revision !== undefined && body.revision !== revision(config())) throw Error('配置已变化，请刷新后重试');
      return json(res, 200, await handler(body, req));
    } catch (e) { return fail(res, e); }
  });
  // 更新/重装也不能继承旧版本或残留 id 的启用状态；显式空覆盖须保留。
  function resetAccess(id) {
    const cfg = config();
    const toolGrants = { ...cfg.toolGrants };
    delete toolGrants[id];
    const without = ids => ids.filter(v => v !== id);
    const perChat = Object.fromEntries(Object.entries(cfg.perChat || {}).map(([k, ids]) => [k, without(ids)]));
    updateConfig({ skills: { enabledIds: without(cfg.enabledIds || []), perChat: { __replace__: perChat }, toolGrants: { __replace__: toolGrants } } });
  }
  function changed(req, phase, result) {
    const id = result.skill?.id || result.id;
    auditWrite('skills.' + phase, `skill:${id}`, { req, version: result.skill?.version || '', updated: result.updated === true });
    emit('skills-update', { phase: phase.replace('.', '-'), id });
    return result;
  }

  router.add('GET', '/api/skills', async (req, res) => {
    const registry = getSkillRegistry();
    const cfg = config();
    const skills = registry.list();
    const known = new Set(skills.filter(s => !s.quarantined).map(s => s.id));
    const ids = [...new Set(cfg.enabledIds || [])];
    const enabledIds = ids.filter(id => known.has(id));
    const perChat = cfg.perChat || {};
    return json(res, 200, {
      ok: true, ...scope, revision: revision(cfg), enabled: cfg.enabled === true,
      enabledIds, staleEnabledIds: ids.filter(id => !known.has(id)), perChat,
      skills: skills.map(skill => ({ ...skill, enabled: enabledIds.includes(skill.id), perChat: byChat(perChat, skill.id) })),
      errors: registry.errors
    });
  });
  router.add('GET', '/api/skills/market', async (req, res, params, url) => {
    try {
      const result = await listMarketSkills({ force: url.searchParams.get('refresh') === '1' });
      return json(res, 200, { ...result, ...scope, indexUrl: marketIndexUrl() });
    } catch {
      return json(res, 502, { ok: false, error: '技能索引读取失败，请检查地址或网络', indexUrl: marketIndexUrl() });
    }
  });
  const marketPreviews = new Map();
  router.add('GET', '/api/skills/market/preview', async (req, res, params, url) => {
    const id = String(url.searchParams.get('id') || '').trim();
    if (!id) return json(res, 400, { ok: false, error: '缺少技能 id' });
    try {
      const preview = await previewMarketSkill(id, { full: url.searchParams.get('full') === '1' });
      if (marketPreviews.size >= 200) marketPreviews.delete(marketPreviews.keys().next().value);
      marketPreviews.set(id, { sha256: preview.entry.sha256, url: preview.url, previous: getSkillRegistry().get(id)?.sha256, expires: Date.now() + 300000 });
      return json(res, 200, { ...preview, ...scope });
    }
    catch (e) { return fail(res, e); }
  });
  post('market/install', async (body, req) => {
    const saved = marketPreviews.get(body.id);
    if (!saved || saved.expires < Date.now() || saved.sha256 !== body.expectedSha256 || saved.url !== marketIndexUrl()
      || saved.previous !== getSkillRegistry().get(body.id)?.sha256) throw Error('请先预览并确认当前技能及来源');
    const result = await installMarketSkill({ id: body.id, expectedSha256: body.expectedSha256, confirm: body.confirm, resetAccess });
    marketPreviews.delete(body.id);
    return changed(req, 'market.install', result);
  });
  post('market/uninstall', async (body, req) => changed(req, 'market.uninstall', await uninstallMarketSkill({
    id: body.id, confirm: body.confirm, resetAccess
  })));

  // 只缓存已经检查且规范化的正文，不保留附件、请求或登录态；安装不再访问网络，杜绝预览后换包。
  const previews = new Map();
  post('import/preview', async body => {
    const preview = await previewExternal(body);
    const current = getSkillRegistry().get(preview.manifest.id);
    if (current?.source === 'builtin') throw Error('不能覆盖内置技能');
    if (previews.size >= 16) previews.delete(previews.keys().next().value);
    previews.set(preview.sha256, { preview, previous: current?.sha256, expires: Date.now() + 300000 });
    return { ...preview, ...scope, updated: Boolean(current) };
  });
  post('import/install', (body, req) => {
    if (body.confirm !== true) throw Error('请先确认预览内容');
    const saved = previews.get(body.expectedSha256);
    previews.delete(body.expectedSha256);
    if (!saved || saved.expires < Date.now()) throw Error('预览过期或摘要不匹配，请重新预览');
    const id = saved.preview.manifest.id;
    if (body.createOnly === true && (saved.previous || getSkillRegistry().get(id))) throw Error('已有同名技能，未覆盖');
    if (body.id !== undefined && body.id !== id) throw Error('技能编号与预览不一致');
    if (getSkillRegistry().get(id)?.sha256 !== saved.previous) throw Error('本地技能已变化，请重新预览');
    return changed(req, 'import.install', installPackage(saved.preview, resetAccess));
  });
  router.add('GET', '/api/skills/export', async (req, res, params, url) => {
    try { return json(res, 200, { ...exportSkill(url.searchParams.get('id')), ...scope }); }
    catch (e) { return fail(res, e); }
  });
  router.add('GET', '/api/skills/pool', async (req, res) => {
    try { return json(res, 200, { ...listPool(), ...scope }); } catch (e) { return fail(res, e); }
  });
  post('pool/publish', (body, req) => changed(req, 'pool.publish', { ...publishSkill(body), id: body.id }));
  post('grants', (body, req) => {
    const skill = getSkillRegistry().get(body.id);
    if (!skill || skill.source !== 'user' || skill.quarantined || body.confirm !== true || body.expectedSha256 !== skill.sha256) throw Error('请确认当前版本；内置或隔离技能不接受授权');
    if (!Array.isArray(body.tools) || body.tools.some(t => t === 'plugin_call' || !skill.requestedTools.includes(t))) throw Error('只允许逐项选择技能声明的具体工具');
    const tools = [...new Set(body.tools)];
    const toolGrants = { ...config().toolGrants, [skill.id]: { scopeId: grantScopeId, sha256: skill.sha256, tools } };
    updateConfig({ skills: { toolGrants: { __replace__: toolGrants } } });
    return changed(req, 'grants', { ok: true, id: skill.id, tools });
  });
  router.add('GET', '/api/skills/:id', async (req, res, params) => {
    const registry = getSkillRegistry();
    const skill = registry.list().find(s => s.id === params.id);
    if (!skill) return json(res, 404, { ok: false, error: '技能不存在' });
    const cfg = config();
    return json(res, 200, { ok: true, ...scope, skill: { ...skill, instructions: registry.get(skill.id).instructions,
      enabled: !skill.quarantined && (cfg.enabledIds || []).includes(skill.id), perChat: byChat(cfg.perChat || {}, skill.id) } });
  });
  post('reload', (body, req) => {
    const registry = getSkillRegistry();
    const skills = registry.reload();
    auditWrite('skills.reload', 'skills', { req, skills: skills.length, errors: registry.errors.length });
    return { ok: true, skills, errors: registry.errors };
  });
  post('state', (body, req) => {
    const cfg = config();
    const known = new Set(getSkillRegistry().list().filter(skill => !skill.quarantined).map(skill => skill.id));
    function ids(list) {
      if (!Array.isArray(list) || list.some(id => typeof id !== 'string')) throw Error('技能名单必须是字符串数组');
      return [...new Set(list.map(id => id.trim()).filter(id => known.has(id)))];
    }
    const patch = {};
    if ('enabled' in body) {
      if (typeof body.enabled !== 'boolean') throw Error('enabled 必须是布尔值');
      patch.enabled = body.enabled;
    }
    if ('enabledIds' in body) patch.enabledIds = ids(body.enabledIds);
    if ('perChat' in body) {
      if (!record(body.perChat)) throw Error('会话覆盖必须是对象');
      const perChat = {};
      for (const [key, list] of Object.entries(body.perChat)) {
        if (!/^(group|private):\d+$/.test(key)) throw Error('会话键格式应为 group:群号 或 private:账号');
        perChat[key] = ids(list);
      }
      patch.perChat = { __replace__: perChat };
    }
    if (!Object.keys(patch).length) throw Error('缺少技能设置');
    const enabled = patch.enabled ?? cfg.enabled, enabledIds = patch.enabledIds ?? cfg.enabledIds ?? [];
    const perChat = patch.perChat?.__replace__ ?? cfg.perChat ?? {};
    updateConfig({ skills: patch });
    auditWrite('skills.state', 'skills', { req, enabled, count: enabledIds.length, perChat: Object.keys(perChat).length });
    emit('skills-update', { enabled, enabledIds, perChat });
    return { ok: true, enabled, enabledIds, perChat };
  });
}
