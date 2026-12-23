// MCP 路由：支持自有精选市场、远程 HTTP/SSE 与本机 Node MCP 一键连通测试与热重载。
import { randomUUID } from 'node:crypto';
import { getConfig, reloadConfig, updateConfig, PLATFORM_INSTANCE } from '../../core/config.js';
import { searchPresets, fetchMcpMarket } from '../../mcp/presets.js';
import { searchRegistry } from '../../mcp/registry.js';

// A shared definition never carries a credential, executable or an enable grant.
// Do not validate by connecting: selection is a local configuration operation.
function selectedTemplate(server) {
  const fields = ['id','transport','url','timeoutMs','maxCallsPerMinute','enabled','toolMounting'];
  if (!server || typeof server !== 'object' || Array.isArray(server) || Object.keys(server).some(k=>!fields.includes(k))) return null;
  const {id,transport,url,timeoutMs,maxCallsPerMinute} = server;
  const sensitive = /token|secret|passw(?:or)?d|authorization|bearer|credential|cookie|session|api[-_]?key|private[-_]?key|(?:^|[^a-z0-9])(?:sk-|ghp_|github_pat_|akia|eyJ)|[a-z0-9]{25,}|[0-9]{9,}/i;
  if (typeof id!=='string' || !/^[a-z][a-z0-9-]{0,47}$/.test(id) || sensitive.test(id) ||
      !['http','sse'].includes(transport) || server.enabled!==false || server.toolMounting!=='meta' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs<1000 || timeoutMs>120000 ||
      !Number.isSafeInteger(maxCallsPerMinute) || maxCallsPerMinute<1 || maxCallsPerMinute>120 ||
      typeof url!=='string' || url.length>512 || sensitive.test(url)) return null;
  const match=/^https:\/\/((?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63})(?::([1-9]\d{0,4}))?((?:\/(?:api|v[0-9]{1,2}|mcp|sse|http|streamable-http|stream|gateway|tools|rpc|events|server|remote)){0,6}\/?)$/i.exec(url);
  if (!match || match[1].length>253 || /\.(localhost|local|internal|lan|home|arpa|onion)$/i.test(match[1]) ||
      match[1].includes('-.') || Number(match[2])>65535 || !URL.canParse(url)) return null;
  return {id,transport,url,timeoutMs,maxCallsPerMinute,enabled:false,toolMounting:'meta'};
}

export function registerMcpRoutes(router, deps = {}) {
  const json = deps.json;
  const readBody = deps.readBody;
  const mcpManager = deps.mcpManager;
  const scope = {scopeId:randomUUID(),botId:process.env.QQ_AGENT_ROBOT_ID || process.env.WHALE_BOT_ID || 'default',managed:!!PLATFORM_INSTANCE};
  if (!router || !json || !mcpManager) throw new Error('registerMcpRoutes 需要 router/json/mcpManager');

  const readQuery = (url) => String(url?.searchParams?.get('q') || url?.searchParams?.get('query') || '').trim();
  const readLimit = (url, def = 20) => {
    const n = Number(url?.searchParams?.get('limit') || def);
    return Number.isFinite(n) && n > 0 ? Math.min(50, Math.floor(n)) : def;
  };

  router.add('GET', '/api/mcp/presets', async (_req, res, params, url) => {
    const query = readQuery(url);
    return json(res, 200, { ok: true, results: searchPresets(query) });
  });
  router.add('GET', '/api/mcp/market', async (_req, res, params, url) => {
    const query = readQuery(url);
    const force = url?.searchParams?.get('refresh') === '1';
    const data = await fetchMcpMarket(query, { force });
    return json(res, 200, { ok: true, ...data });
  });
  router.add('GET', '/api/mcp/registry', async (_req, res, params, url) => {
    const query = readQuery(url);
    const limit = readLimit(url, 20);
    try {
      const results = await searchRegistry(query, { limit });
      return json(res, 200, { ok: true, results });
    } catch (error) {
      return json(res, 502, { ok: false, error: String(error?.message ?? error) });
    }
  });
  router.add('GET', '/api/mcp', async (_req, res) =>
    json(res, 200, { ok: true, ...scope, enabled: getConfig().mcp?.enabled === true, status: mcpManager.status() })
  );
  router.add('POST','/api/mcp/select',async (req,res)=>{
    const fail=(status,error)=>json(res,status,{ok:false,error});
    if (scope.managed || !deps.isLoopbackRemote?.(req)) return fail(403,'请从本机机器人本体选用服务');
    const body=await readBody(req,16384).catch(()=>null);
    if (body?.confirm!==true || body.botId!==scope.botId || body.scopeId!==scope.scopeId)
      return fail(409,'请重新确认目标机器人及服务');
    const selected=selectedTemplate(body.server);
    if (!selected) return fail(400,'仅支持不含凭据且默认停用的 HTTPS 服务模板');
    // Synchronous read/append/write, using the existing external-edit guard.
    // Never take the existing list or the global switch from a client snapshot.
    const existing=getConfig().mcp?.servers;
    if (!Array.isArray(existing) || existing.length>=256) return fail(409,'服务列表不可用或已满');
    if (existing.some(s=>String(s?.id||'').trim().toLowerCase()===selected.id))return fail(409,'已有同名服务，未覆盖');
    try {
      updateConfig({mcp:{servers:[...existing,selected]}});
    } catch (e) {
      return fail(e?.httpStatus===409 || e?.code==='CONFIG_CONFLICT'?409:500,'配置已变化或写入失败，请刷新核对');
    }
    return json(res,200,{ok:true,...scope,id:selected.id,enabled:false});
  });
  router.add('POST', '/api/mcp/test', async (req, res) => {
    const body = readBody ? await readBody(req).catch(() => ({})) : {};
    const server = body?.server && typeof body.server === 'object' ? body.server : body;
    try {
      const result = await mcpManager.testServer(server);
      return json(res, 200, result);
    } catch (error) {
      return json(res, 400, { ok: false, error: String(error?.message ?? error) });
    }
  });
  router.add('POST', '/api/mcp/reload', async (_req, res) => {
    try {
      // 重载前先从磁盘刷新配置缓存，避免手机端写盘后立刻热重载读到旧内存配置
      try { reloadConfig(); } catch { /* 容错：测试或内存态无盘配置时沿用现有内存 */ }
      const status = await mcpManager.reload();
      return json(res, 200, { ok: true, enabled: getConfig().mcp?.enabled === true, status });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });
}
