// MCP 路由：支持自有精选市场、远程 HTTP/SSE 与本机 Node MCP 一键连通测试与热重载。
import { searchPresets, fetchMcpMarket } from '../../mcp/presets.js';
import { searchRegistry } from '../../mcp/registry.js';

export function registerMcpRoutes(router, deps = {}) {
  const json = deps.json;
  const readBody = deps.readBody;
  const mcpManager = deps.mcpManager;
  if (!router || !json || !mcpManager) throw new Error('registerMcpRoutes 需要 router/json/mcpManager');

  router.add('GET', '/api/mcp/presets', async (_req, res, params, url) => {
    const query = String(url?.searchParams?.get('query') || '').trim();
    return json(res, 200, { ok: true, results: searchPresets(query) });
  });
  router.add('GET', '/api/mcp/market', async (_req, res, params, url) => {
    const query = String(url?.searchParams?.get('query') || '').trim();
    const force = url?.searchParams?.get('refresh') === '1';
    const data = await fetchMcpMarket(query, { force });
    return json(res, 200, { ok: true, ...data });
  });
  router.add('GET', '/api/mcp/registry', async (_req, res, params, url) => {
    const query = String(url?.searchParams?.get('query') || '').trim();
    try {
      const results = await searchRegistry(query);
      return json(res, 200, { ok: true, results });
    } catch (error) {
      return json(res, 502, { ok: false, error: String(error?.message ?? error) });
    }
  });
  router.add('GET', '/api/mcp', async (_req, res) =>
    json(res, 200, { ok: true, status: mcpManager.status() })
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
      const status = await mcpManager.reload();
      return json(res, 200, { ok: true, status });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });
}
