import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { placeImage } from '../src/media/placement.mjs';
import { OneBotCore } from '../src/protocol/core.mjs';
import { LocalOpenAiGateway } from '../linux/daemon/openai-gateway.mjs';
import { sanitizeConfigSecrets } from '../input/agent-app/src/core/secret-keys.js';
import { McpHttpClient } from '../input/agent-app/src/mcp/client.js';
import { parseRawQqHealth } from '../linux/web-ui/src/utils/qqHealth.js';

test('Q13: placeImage allows verified reuse of identical existing MD5 file when allowExistingVerified=true', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-place-reuse-'));
  const root = fs.realpathSync(work);
  const destRoot = path.join(root, 'global');
  fs.mkdirSync(destRoot);
  const srcFile = path.join(root, 'staged.bin');
  const data = Buffer.from('sticker-bytes-v1238');
  fs.writeFileSync(srcFile, data);
  const sha256 = createHash('sha256').update(data).digest('hex');
  const md5 = createHash('md5').update(data).digest('hex');
  const store = { inspect: async () => ({ bytes: data.length, sha256, md5, fileName: 'a.jpg' }), assetPath: () => srcFile };
  let copyCalls = 0;
  const copy = (from, to) => { copyCalls++; fs.copyFileSync(from, to); };
  try {
    const first = await placeImage({ store, token: 't', root: destRoot, resolveDestination: () => 'same.jpg', copy, allowExistingVerified: true });
    assert.equal(first.md5, md5);
    assert.equal(copyCalls, 1);
    // 第二次同 MD5 发送：严格校验通过并直接复用，不再抛 Media destination already exists
    const second = await placeImage({ store, token: 't', root: destRoot, resolveDestination: () => 'same.jpg', copy, allowExistingVerified: true });
    assert.equal(second.sha256, sha256);
    assert.equal(copyCalls, 1);
    // 被篡改的已有文件仍然强拒
    fs.writeFileSync(path.join(destRoot, 'same.jpg'), Buffer.from('tampered-bytes-xxxx'));
    await assert.rejects(placeImage({ store, token: 't', root: destRoot, resolveDestination: () => 'same.jpg', copy, allowExistingVerified: true }), /differ|Invalid/);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('Q13/P4: OneBotCore never returns fake retcode=0 when media preparation throws before sendMsg', async () => {
  const profile = {
    actions: { send_private_msg: { mutates: true, latching: true } },
    validateParams: (_a, p) => p,
    acceptIdentity: (id) => id
  };
  const core = new OneBotCore({
    profile,
    bridge: {
      on: () => {},
      off: () => {},
      capabilities: () => ['send_private_msg'],
      verify: async () => ({ user_id: 10001, nickname: 'bot' }),
      call: async () => {
        // 模拟准备阶段抛出普通 Error（尚未调用 onBeforeSubmit）
        throw new Error('Media destination is outside its placement area');
      }
    },
    authorizationPolicy: 'native-session'
  });
  const res = await core.dispatch({
    action: 'send_private_msg',
    params: { user_id: 20002, message: [{ type: 'image', data: { file: 'base64://AAAA' } }] }
  });
  assert.notEqual(res.retcode, 0, '准备阶段失败绝不允许伪造 retcode=0 假成功');
  assert.equal(res.status, 'failed');
  assert.equal(res.data, null);
});

test('Q4/Q5/Q6: LocalOpenAiGateway v2 independent enable, followGlobal dedicated key, and strong key isolation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-gw-v2-'));
  // 模拟本机 agent-app OpenAI 端点
  const mockAgent = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const parsed = JSON.parse(raw || '{}');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, echoedModel: parsed.model, workPartition: parsed.whale_work_partition }));
    });
  });
  await new Promise((r) => mockAgent.listen(0, '127.0.0.1', r));
  const agentPort = mockAgent.address().port;

  const fakeSupervisor = {
    listBots: () => [{ id: 'bot-a', name: 'A机', agentPort, createdAt: 1700000000000 }],
    getBot: () => ({ id: 'bot-a', name: 'A机', agentPort }),
    _isRunning: () => true
  };

  const gw = new LocalOpenAiGateway({ stateDir: tmpDir, supervisor: fakeSupervisor });
  try {
    // 1) 全局关闭，但给 bot-a 关闭 followGlobal 且独立开启，并生成独立 Key（Q5）
    const st1 = await gw.configure({
      enabled: false,
      port: 0, // 先占位，下面用合法随机高端口
    }).catch(() => null);
    const pickPort = 43000 + Math.floor(Math.random() * 5000);
    const st = await gw.configure({
      enabled: false,
      port: pickPort,
      botAction: { botKey: 'local:bot-a', followGlobal: false, enabled: true, regenerateBotKey: true }
    });
    assert.equal(st.running, true, '独立开启的机器人不受全局关闭影响');
    assert.ok(st.generatedBotKey && st.generatedBotKey.startsWith('whale-bot-'));
    const botView = st.bots.find((b) => b.botKey === 'local:bot-a');
    assert.ok(botView.baseUrl.includes('/bots/local--bot-a/v1'));

    // 全局入口因全局关闭应返回 503
    const gRes = await fetch(`http://127.0.0.1:${pickPort}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'whale/bot-a' })
    });
    assert.equal(gRes.status, 503);

    // 专属入口不带 Key 应 401
    const unauthRes = await fetch(`${botView.baseUrl}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'anything' })
    });
    assert.equal(unauthRes.status, 401);

    // 专属入口带独立 Key 应 200 并成功转发到 mockAgent
    const okRes = await fetch(`${botView.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${st.generatedBotKey}` },
      body: JSON.stringify({ model: 'any-client-model', messages: [{ role: 'user', content: 'hi' }] })
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);

    // 2) 开启全局后，由于 bot-a 有独立 Key（强隔离），通过全局入口调 bot-a 必须 403
    await gw.configure({ enabled: true, apiKey: 'global-secret-123' });
    const isoRes = await fetch(`http://127.0.0.1:${pickPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer global-secret-123' },
      body: JSON.stringify({ model: 'whale/bot-a', messages: [] })
    });
    assert.equal(isoRes.status, 403);
  } finally {
    await gw.stop();
    await new Promise((r) => mockAgent.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Q8/Q9: secret-keys preserves mcp.servers[].headers mask and McpHttpClient handles standard SSE handshake', async () => {
  const sanitized = sanitizeConfigSecrets({
    mcp: {
      enabled: true,
      servers: [{ id: 's1', transport: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer sk-real-secret' } }]
    }
  });
  assert.equal(sanitized.mcp.servers[0].headers.Authorization, '******');

  // 模拟标准 MCP SSE 服务端（GET /sse 下发 event: endpoint，POST /messages 推送 event: message）
  let sseRes = null;
  const srv = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/sse') {
      sseRes = res;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('event: endpoint\ndata: /messages\n\n');
      return;
    }
    if (req.method === 'POST' && req.url === '/messages') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const msg = JSON.parse(body || '{}');
        res.writeHead(202);
        res.end();
        if (msg.id != null && sseRes) {
          const result = msg.method === 'initialize'
            ? { protocolVersion: '2024-11-05', serverInfo: { name: 'mock-sse' } }
            : { tools: [{ name: 'ping_tool', description: 'ok', inputSchema: { type: 'object' } }] };
          sseRes.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`);
        }
      });
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const client = new McpHttpClient({ id: 'mock-sse', url: `http://127.0.0.1:${port}/sse`, transport: 'sse', timeoutMs: 5000 });
  try {
    await client.start();
    assert.equal(client.ready, true);
    assert.equal(client.tools.length, 1);
    assert.equal(client.tools[0].name, 'ping_tool');
  } finally {
    client.stop();
    try { sseRes?.end(); } catch {}
    await new Promise((r) => srv.close(r));
  }
});

test('Q1/Q2: parseRawQqHealth aligns strictly with QqAuthState phases', () => {
  const init = parseRawQqHealth({ phase: 'initializing-session', uin: '123456' }, { containerRunning: true });
  assert.equal(init.online, false);
  assert.equal(init.shortBadge, '初始化中');

  const ok = parseRawQqHealth({ phase: 'agent-running', uin: '123456', msfStatus: 'online' }, { containerRunning: true });
  assert.equal(ok.online, true);
  assert.equal(ok.shortBadge, '在线 (123456)');
});
