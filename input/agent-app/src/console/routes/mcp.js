// MCP 路由：支持自有精选市场、远程 HTTP/SSE 与本机 Node MCP 一键连通测试与热重载。
import { getConfig, reloadConfig } from '../../core/config.js';
import { searchPresets, fetchMcpMarket } from '../../mcp/presets.js';
import { searchRegistry } from '../../mcp/registry.js';

export function registerMcpRoutes(router, deps = {}) {
  const json = deps.json;
  const readBody = deps.readBody;
  const mcpManager = deps.mcpManager;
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
    json(res, 200, { ok: true, enabled: getConfig().mcp?.enabled === true, status: mcpManager.status() })
  );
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
