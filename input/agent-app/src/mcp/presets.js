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
    '知识文档'
  ),
  httpPreset(
    'deepwiki-remote',
    'DeepWiki GitHub 仓库问答（远程 HTTP）',
    '免密钥直连读取任意公开 GitHub 仓库的架构文档与代码问答，手机端即装即用。',
    'https://mcp.deepwiki.com/mcp',
    {},
    '知识文档'
  ),
  httpPreset(
    'tavily-remote',
    'Tavily 联网深搜（远程 HTTP）',
    '面向 AI Agent 优化的高精度联网搜索与网页正文提取（需填写 Tavily API Key）。',
    'https://mcp.tavily.com/mcp/?tavilyApiKey=',
    {},
    '联网搜索'
  ),
  httpPreset(
    'exa-remote',
    'Exa 语义搜索（远程 HTTP）',
    '面向技术论文、博客与代码的语义检索（需填写 Exa API Key）。',
    'https://mcp.exa.ai/mcp',
    { 'x-api-key': '' },
    '联网搜索'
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
  ),
  stdioPreset(
    'fetch',
    'Fetch 网页抓取（桌面推荐）',
    '抓取指定网页并转换为干净 Markdown，适合桌面端补充阅读长文。',
    'npx',
    ['-y', 'mcp-fetch-server'],
    {},
    '联网抓取'
  ),
  stdioPreset(
    'playwright',
    'Playwright 浏览器自动化（桌面推荐）',
    '驱动浏览器打开动态渲染页面、截图、填表与交互（仅推荐桌面端启用）。',
    'npx',
    ['-y', '@playwright/mcp@latest'],
    {},
    '浏览器自动化'
  ),
  stdioPreset(
    'github',
    'GitHub 仓库与 Issue 管理（桌面推荐）',
    '查询仓库代码、搜索 Issue/PR、查看提交记录（需配置 GITHUB_PERSONAL_ACCESS_TOKEN）。',
    'npx',
    ['-y', '@modelcontextprotocol/server-github'],
    { GITHUB_PERSONAL_ACCESS_TOKEN: '' },
    '开发工具'
  ),
  stdioPreset(
    'filesystem',
    'Filesystem 本地文件读写（桌面推荐）',
    '在指定安全白名单目录内读写本地文件（桌面端推荐）。',
    'npx',
    ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    {},
    '效率工具'
  ),
  stdioPreset(
    'memory',
    'Memory 知识图谱记忆（桌面推荐）',
    '基于本地实体关系图谱持久化记录跨任务知识点。',
    'npx',
    ['-y', '@modelcontextprotocol/server-memory'],
    {},
    '知识记忆'
  ),
  stdioPreset(
    'sequential-thinking',
    'Sequential Thinking 分步深度推理（桌面推荐）',
    '提供结构化多步思考与回溯工具，适合复杂排错与方案设计。',
    'npx',
    ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    {},
    '推理规划'
  ),
  stdioPreset(
    'brave-search',
    'Brave Search 网页与新闻搜索（桌面推荐）',
    '接入 Brave Search API 检索实时多语言网页与新闻（需配置 BRAVE_API_KEY）。',
    'npx',
    ['-y', '@modelcontextprotocol/server-brave-search'],
    { BRAVE_API_KEY: '' },
    '联网搜索'
  ),
  stdioPreset(
    'time',
    'Time 时区与时间换算（桌面推荐）',
    '精准获取全球任意 IANA 时区当前时间并进行跨时区换算。',
    'npx',
    ['-y', '@modelcontextprotocol/server-time'],
    {},
    '效率工具'
  ),
  stdioPreset(
    'sqlite',
    'SQLite 本地数据库查询（桌面推荐）',
    '查询本地 SQLite 数据库表结构与 SQL 统计（桌面端推荐）。',
    'npx',
    ['-y', 'mcp-server-sqlite-npx', './data.sqlite'],
    {},
    '数据查询'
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
