// Whale OneBot 自有 MCP 目录与手机适配预设（脱离上游，优先远程 HTTP/SSE 与本机 Node 脚本）。
import { safeFetchRequest } from '../llm/safe-fetch.js';
import { fetchTextWithMirrors, DEFAULT_MIRROR_PREFIXES } from '../plugins/mirrors.js';

export const DEFAULT_MCP_MARKET_URL = 'https://raw.githubusercontent.com/18477514055/whale-onebot/main/market/mcp/index.json';

const httpPreset = (id, title, description, url, headers = {}, category = '通用') => ({
  id,
  title,
  name: id,
  description,
  category,
  transport: 'http',
  mobileFriendly: true,
  source: 'builtin',
  config: {
    id,
    enabled: true,
    transport: 'http',
    url,
    headers,
    timeoutMs: 20000,
    maxCallsPerMinute: 30,
    toolMounting: 'direct'
  }
});

const stdioPreset = (id, title, description, command, args, env = {}, category = '进阶') => ({
  id,
  title,
  name: id,
  description,
  category,
  transport: 'stdio',
  mobileFriendly: command === 'node',
  source: 'builtin',
  config: {
    id,
    enabled: false,
    transport: 'stdio',
    command,
    args,
    env,
    timeoutMs: 20000,
    maxCallsPerMinute: 30,
    toolMounting: 'direct'
  }
});

export const MCP_PRESETS = [
  httpPreset(
    'context7-remote',
    'Context7 开源文档（远程 HTTP）',
    '免本地安装，直接经 HTTPS 查询主流框架与开源库的最新文档和示例。',
    'https://mcp.context7.com/mcp',
    {},
    '知识'
  ),
  httpPreset(
    'remote-http-template',
    '自定义远程 MCP（HTTP / SSE）',
    '接入任意云端或局域网 Streamable-HTTP MCP 服务（支持 Bearer Token），手机端最稳定推荐。',
    'https://example.com/mcp',
    { Authorization: '' },
    '通用'
  ),
  stdioPreset(
    'local-node-script',
    '本机 Node 脚本 MCP（stdio）',
    '直接运行容器内 `/agent/data/mcp/server.mjs` 等自带脚本，无需 npx/uvx 联网装依赖。',
    'node',
    ['/agent/data/mcp/server.mjs'],
    {},
    '进阶'
  )
];

export function searchPresets(query = '') {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return MCP_PRESETS;
  return MCP_PRESETS.filter((item) =>
    [item.id, item.title, item.description, item.category, item.transport].some((value) => String(value).toLowerCase().includes(q)));
}

let marketCache = { at: 0, items: null };
const MARKET_TTL_MS = 15 * 60 * 1000;

/** 从 Whale OneBot 自有市场拉取 MCP 精选目录（自动走国内镜像池；离线时优雅退回内置预设）。 */
export async function fetchMcpMarket(query = '', { force = false } = {}) {
  let list = MCP_PRESETS;
  let source = 'builtin';
  if (!force && marketCache.items && Date.now() - marketCache.at < MARKET_TTL_MS) {
    list = marketCache.items;
    source = 'cache';
  } else {
    try {
      const res = await fetchTextWithMirrors({
        url: DEFAULT_MCP_MARKET_URL,
        prefixes: DEFAULT_MIRROR_PREFIXES,
        fetchImpl: (u) => safeFetchRequest(u, { maxBytes: 256 * 1024, timeoutMs: 8000 })
      });
      if (res.ok && res.text) {
        const parsed = JSON.parse(res.text);
        if (Array.isArray(parsed?.servers) && parsed.servers.length) {
          list = parsed.servers;
          marketCache = { at: Date.now(), items: list };
          source = 'market';
        }
      }
    } catch { /* fallback to builtin */ }
  }
  const q = String(query || '').trim().toLowerCase();
  const results = !q ? list : list.filter((item) =>
    [item.id, item.title, item.description, item.category, item.transport].some((value) => String(value || '').toLowerCase().includes(q)));
  return { source, results };
}
