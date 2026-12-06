import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  DEFAULT_CONFIG,
  migratePluginIndexUrl
} from '../input/agent-app/src/core/config-legacy.js';
import {
  friendProposalEnabled,
  triggeredFriendProposalEnabled,
  promptFriendProposalEnabled
} from '../input/agent-app/src/core/config.js';
import { DEFAULT_CONFIG as BILI_DEFAULT_CONFIG } from '../input/agent-app/src/features/bili-behavior/engine.mjs';
import { priceFeedTargets } from '../input/agent-app/src/pricing/price-feed.js';
import { McpHttpClient } from '../input/agent-app/src/mcp/client.js';
import { MCP_PRESETS, DEFAULT_MCP_MARKET_URL } from '../input/agent-app/src/mcp/presets.js';
import { classifyRouteScenario, buildAutoRoutePlan } from '../input/agent-app/src/llm/auto-router.js';
import { webSearch } from '../input/agent-app/src/llm/web-search.js';
import { enqueueMemoryImport, listMemoryImportJobs } from '../input/agent-app/src/features/file-import.js';

const ROOT = path.resolve(import.meta.dirname, '..');
let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}

await check('上游 Web 控制台与死孤岛已彻底删除', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'input/agent-app/ui')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'input/agent-app/src/console/ui-build.js')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'input/agent-app/src/features/poke-auto.js')), false);
  assert.equal(DEFAULT_CONFIG.ui, undefined);
});

await check('4 处上游 sakurawwwxh 地址已全部迁至 Whale OneBot 自有仓库与镜像', () => {
  assert.match(DEFAULT_CONFIG.autoUpdate.repository, /18477514055\/whale-onebot/);
  assert.match(DEFAULT_CONFIG.plugins.indexUrl, /18477514055\/whale-onebot\/main\/market\/plugins\/index\.json/);
  assert.match(DEFAULT_CONFIG.skills.indexUrl, /18477514055\/whale-onebot\/main\/market\/skills\/index\.json/);
  assert.match(DEFAULT_MCP_MARKET_URL, /18477514055\/whale-onebot\/main\/market\/mcp\/index\.json/);
  const priceUrls = priceFeedTargets('');
  assert.ok(priceUrls.length >= 2);
  assert.ok(priceUrls.every((u) => !u.includes('sakurawwwxh') && u.includes('18477514055/whale-onebot')));
  const migrated = migratePluginIndexUrl({ indexUrl: 'https://raw.githubusercontent.com/sakurawwwxh/qq-agent-plugins/main/plugins/index.json' });
  assert.equal(migrated.indexUrl, DEFAULT_CONFIG.plugins.indexUrl);
  const custom = migratePluginIndexUrl({ indexUrl: 'https://example.com/custom-plugins.json' });
  assert.equal(custom.indexUrl, 'https://example.com/custom-plugins.json');
});

await check('自有市场目录 JSON 与技能包 SHA-256 哈希完整一致', () => {
  const pluginsIdx = JSON.parse(fs.readFileSync(path.join(ROOT, 'market/plugins/index.json'), 'utf8'));
  assert.equal(pluginsIdx.version, 1);
  assert.ok(Array.isArray(pluginsIdx.plugins));

  const mcpIdx = JSON.parse(fs.readFileSync(path.join(ROOT, 'market/mcp/index.json'), 'utf8'));
  assert.ok(Array.isArray(mcpIdx.servers) && mcpIdx.servers.length >= 3);
  assert.ok(mcpIdx.servers.some((s) => s.transport === 'http'));
  assert.ok(MCP_PRESETS.some((p) => p.transport === 'http'));

  const skillsIdx = JSON.parse(fs.readFileSync(path.join(ROOT, 'market/skills/index.json'), 'utf8'));
  assert.ok(Array.isArray(skillsIdx.skills) && skillsIdx.skills.length >= 3);
  for (const sk of skillsIdx.skills) {
    for (const [name, meta] of Object.entries(sk.files)) {
      const fp = path.resolve(path.join(ROOT, 'market/skills'), meta.path);
      const buf = fs.readFileSync(fp);
      assert.equal(buf.length, meta.bytes, `${sk.id}/${name} bytes`);
      assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), meta.sha256, `${sk.id}/${name} sha256`);
    }
  }
  const prices = JSON.parse(fs.readFileSync(path.join(ROOT, 'market/prices.json'), 'utf8'));
  assert.ok(prices && typeof prices === 'object');
});

await check('退役主动好友开关不再被绕过 + B站行为引擎默认安全只读', () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.identityPilot.friendProposal.mode = 'triggered';
  assert.equal(friendProposalEnabled(cfg), false);
  assert.equal(triggeredFriendProposalEnabled(cfg), false);
  assert.equal(promptFriendProposalEnabled(cfg), false);

  assert.equal(BILI_DEFAULT_CONFIG['write.enabled'], false);
  assert.equal(BILI_DEFAULT_CONFIG['write.reviewBeforeSend'], true);
  assert.equal(BILI_DEFAULT_CONFIG['dm.enabled'], false);
});

await check('McpHttpClient 支持远程 Streamable HTTP JSON 与 SSE 响应', async () => {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw || '{}');
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-123' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }));
      } else if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
      } else if (msg.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping_tool', description: 'demo' }] } })}\n\n`);
      } else if (msg.method === 'tools/call') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'pong:' + msg.params.arguments.q }] } }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    const client = new McpHttpClient({ id: 'remote-demo', url: `http://127.0.0.1:${port}/mcp`, timeoutMs: 5000 });
    await client.start();
    assert.equal(client.ready, true);
    assert.equal(client.sessionId, 'sess-123');
    assert.equal(client.tools.length, 1);
    assert.equal(client.tools[0].name, 'ping_tool');
    const callRes = await client.callTool('ping_tool', { q: 'ok' });
    assert.equal(callRes.content[0].text, 'pong:ok');
    client.stop();
  } finally {
    server.close();
  }
});

await check('v1.2.16 自动路由场景判别与有序路由池从模型库解析', () => {
  assert.equal(classifyRouteScenario({ messages: [{ role: 'user', content: '早安' }], tools: [] }), 'fast');
  assert.equal(classifyRouteScenario({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,a' } }] }], tools: [] }), 'strong');
  assert.equal(classifyRouteScenario({ messages: [{ role: 'user', content: 'x'.repeat(7000) }], tools: [] }), 'strong');

  const cfg = {
    providers: [
      { id: 'p_fast', baseUrl: 'https://fast.example/v1' },
      { id: 'p_strong', baseUrl: 'https://strong.example/v1', sessionHeader: 'x-opencode-session' }
    ],
    providerKeys: { p_fast: 'k-fast', p_strong: 'k-strong' },
    api: {
      provider: 'p_fast',
      baseUrl: 'https://fast.example/v1',
      model: 'm-default',
      routing: {
        enabled: true,
        fast: { provider: 'p_fast', model: 'm-fast', thinking: 'off' },
        strong: { provider: 'p_strong', model: 'm-strong', thinking: 'high' },
        pool: [
          { provider: 'p_strong', model: 'm-strong', thinking: 'high' },
          { provider: 'p_fast', model: 'm-backup', thinking: 'low' }
        ]
      }
    }
  };
  const planStrong = buildAutoRoutePlan(cfg, { messages: [{ role: 'user', content: 'a'.repeat(6500) }], tools: [] });
  assert.equal(planStrong.scenario, 'strong');
  assert.equal(planStrong.candidates.length, 2);
  assert.equal(planStrong.candidates[0].model, 'm-strong');
  assert.equal(planStrong.candidates[0].sessionHeader, 'x-opencode-session');
  assert.equal(planStrong.candidates[1].model, 'm-backup');
});

await check('v1.3.0 默认完整生命周期、内置免密免费搜索并拒绝低质百度/必应爬虫源', async () => {
  assert.equal(DEFAULT_CONFIG.conversation.mode, 'lifecycle');
  assert.equal(DEFAULT_CONFIG.webSearch.enabled, true);
  assert.equal(DEFAULT_CONFIG.webSearch.provider, 'free');
  await assert.rejects(() => webSearch('测试查询', { webSearch: { enabled: true, provider: 'baidu' } }), /高质量搜索引擎/);
  await assert.rejects(() => webSearch('测试查询', { webSearch: { enabled: true, provider: 'bing' } }), /高质量搜索引擎/);
});

await check('v1.2.16 记忆库背景导入调用记忆整理模型提炼并写入向量库', async () => {
  const testDir = path.join(ROOT, '.tmp/test-mem-import');
  fs.rmSync(testDir, { recursive: true, force: true });
  const savedLiving = [];
  const savedStore = [];
  let chatCalled = 0;
  const fakeMemoryChat = async () => {
    chatCalled += 1;
    return JSON.stringify([
      { type: 'fact', content: '小鲸鱼喜欢研究容器和自动化架构', tags: ['偏好'] }
    ]);
  };
  const res = enqueueMemoryImport(testDir, {
    mode: 'background',
    chatKey: 'group:123456',
    files: [{ name: 'notes.csv', content: 'key,val\n爱好,容器架构' }],
    memoryChat: fakeMemoryChat,
    livingMemory: {
      service: {
        upsertMemory: async (card) => { savedLiving.push(card); }
      }
    },
    memoryStore: {
      append: (...args) => { savedStore.push(args); }
    }
  });
  assert.ok(res.ok && res.job && res.job.id);
  let latest = null;
  for (let i = 0; i < 40; i++) {
    const jobs = listMemoryImportJobs(testDir);
    latest = jobs.find((j) => j.id === res.job.id);
    if (latest && (latest.status === 'done' || latest.status === 'failed')) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(latest?.status, 'done');
  assert.equal(chatCalled, 1);
  assert.ok(savedLiving.length >= 1 || savedStore.length >= 1);
  fs.rmSync(testDir, { recursive: true, force: true });
});

console.log(`ALL ${passed} CORE DEWEB/MARKET/MCP TESTS PASSED`);
