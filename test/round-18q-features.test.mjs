import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

import {
  normalizeAdminConfig,
  isAdminAccount,
  isAnyPlatformAdmin,
  resolveErrorReceiver,
  formatAdminIdentitySummary
} from '../input/agent-app/src/core/admin-registry.js';
import { createCannedResponder } from '../input/agent-app/src/features/canned-replies.js';
import { livingMemoryScopeAllowed, WORK_SCOPE_KEY } from '../input/agent-app/src/living-memory/config.js';
import { LivingMemoryRuntime } from '../input/agent-app/src/living-memory/runtime.js';
import { canAccessWorkPartition } from '../input/agent-app/src/features/knowledge-lib.js';
import { injectAssistantMessages, captureWorkAssistantTurn } from '../input/agent-app/src/core/provider-bridge.js';
import { mapRegistryEntry } from '../input/agent-app/src/mcp/registry.js';
import { pickStickerByIntent } from '../input/agent-app/src/onebot/sticker-pad-index.js';
import { ModelLibraryStore } from '../linux/daemon/model-library.mjs';
import { LocalOpenAiGateway } from '../linux/daemon/openai-gateway.mjs';
import { parseTarGz } from '../input/agent-app/src/plugins/install.js';

test('Q10/Q11: 跨平台管理员账号库与报错私聊默认静默及跨平台分流', () => {
  // 默认状态：sendErrorsToAdmin=false 且 errorReceiver 为空 → 报错私聊完全静默
  const cfgSilent = {
    admin: {
      ownerUin: '100001',
      accounts: [
        { platform: 'qq', accountId: '100001', label: 'QQ主号', primary: true },
        { platform: 'bilibili', accountId: 'bili_9988', label: 'B站号', primary: true }
      ]
    }
  };
  const norm = normalizeAdminConfig(cfgSilent);
  assert.equal(norm.sendErrorsToAdmin, false);
  assert.equal(resolveErrorReceiver(cfgSilent, 'qq'), null);
  assert.equal(resolveErrorReceiver(cfgSilent, 'bilibili'), null);
  assert.equal(isAdminAccount(cfgSilent, 'qq', '100001'), true);
  assert.equal(isAdminAccount(cfgSilent, 'bilibili', 'bili_9988'), true);
  assert.equal(isAdminAccount(cfgSilent, 'qq', '999999'), false);
  assert.match(formatAdminIdentitySummary(cfgSilent), /QQ 100001/);
  assert.match(formatAdminIdentitySummary(cfgSilent), /B站 bili_9988/);

  // 关闭向管理员报错，但填了独立接收账号（跨平台汇总到 B站）
  const cfgCustomRec = {
    admin: {
      ownerUin: '100001',
      sendErrorsToAdmin: false,
      errorReceiver: { platform: 'bilibili', accountId: 'bili_err_box' }
    }
  };
  const rec = resolveErrorReceiver(cfgCustomRec, 'qq');
  assert.deepEqual(rec, { platform: 'bilibili', accountId: 'bili_err_box', source: 'errorReceiver' });

  // 打开 sendErrorsToAdmin=true → 优先回路由到对应平台主管理员
  const cfgOn = {
    admin: {
      ownerUin: '100001',
      accounts: [
        { platform: 'qq', accountId: '100001', primary: true },
        { platform: 'bilibili', accountId: 'bili_9988', primary: true }
      ],
      sendErrorsToAdmin: true
    }
  };
  assert.equal(resolveErrorReceiver(cfgOn, 'bilibili')?.accountId, 'bili_9988');
  assert.equal(resolveErrorReceiver(cfgOn, 'qq')?.accountId, '100001');
});

test('Q12/Q13: 固定回复零同步唤醒 + 默认真实正文落库 + onlyAdmin + 试跑', async () => {
  const sentBatches = [];
  const readIds = [];
  const cfg = {
    admin: { ownerUin: '100001', accounts: [{ platform: 'qq', accountId: '100001', primary: true }] },
    cannedReplies: {
      enabled: true,
      rules: [
        {
          id: 'r1',
          name: '群规',
          platform: 'qq',
          triggers: ['群规'],
          exactMatch: true,
          requireAt: true,
          replies: ['请文明发言，禁止刷屏。']
        },
        {
          id: 'r2',
          name: '内部口令',
          platform: 'qq',
          triggers: ['秘密'],
          onlyAdmin: true,
          allowPrivate: true,
          maskInMemory: true,
          replies: ['内部口令已确认']
        }
      ]
    }
  };
  const responder = createCannedResponder({
    getConfig: () => cfg,
    store: { markRead: (_ck, ids) => readIds.push(...ids) },
    sender: {
      sendTextBatch: async (chatKey, replies, opts) => {
        sentBatches.push({ chatKey, replies, opts });
      }
    },
    log: () => {}
  });

  // 未 @ 群聊不触发
  const miss = await responder.maybeRespond({
    chatKey: 'group:123', kind: 'group', senderId: '200002', text: '群规', mentionsSelf: false, dbId: 1
  });
  assert.equal(miss.handled, false);

  // @ 群聊精确命中 → 默认不传 archiveText（真实正文落消息库 & 返回 replies 落记忆库）
  const hit = await responder.maybeRespond({
    chatKey: 'group:123', kind: 'group', senderId: '200002', text: '@小鲸鱼 群规', mentionsSelf: true, dbId: 2, selfNames: ['小鲸鱼']
  });
  assert.equal(hit.handled, true);
  assert.equal(hit.sent, 1);
  assert.deepEqual(hit.replies, ['请文明发言，禁止刷屏。']);
  assert.equal(hit.maskInMemory, false);
  assert.equal(sentBatches[0].opts.archiveText, undefined);
  assert.deepEqual(readIds, [2]);

  // onlyAdmin 规则：非管理员不触发，管理员触发且 maskInMemory=true 时传 archiveText
  const nonAdm = await responder.maybeRespond({
    chatKey: 'private:200002', kind: 'private', senderId: '200002', text: '秘密', mentionsSelf: false, dbId: 3
  });
  assert.equal(nonAdm.handled, false);

  const adm = await responder.maybeRespond({
    chatKey: 'private:100001', kind: 'private', senderId: '100001', text: '秘密', mentionsSelf: false, dbId: 4
  });
  assert.equal(adm.handled, true);
  assert.equal(adm.maskInMemory, true);
  assert.match(String(sentBatches[1].opts.archiveText || ''), /已自动发出/);

  // 试跑接口
  const dry = responder.dryRunMatch({ chatKey: 'group:123', kind: 'group', text: '群规', mentionsSelf: true });
  assert.equal(dry.matched, true);
  assert.equal(dry.ruleId, 'r1');
});

test('Q16: 隔离工作分区严格单向可见性（群聊绝对不可见，管理员私聊与工作网关可见，默认关锁写入）', () => {
  const cfgOff = {
    admin: { ownerUin: '100001', accounts: [{ platform: 'qq', accountId: '100001', primary: true }, { platform: 'bilibili', accountId: 'bili_adm', primary: true }] },
    livingMemory: { enabled: true, allowPrivate: true, allowGlobal: true },
    workPartition: { enabled: false, memoryWriteEnabled: false }
  };
  assert.equal(livingMemoryScopeAllowed(cfgOff.livingMemory, WORK_SCOPE_KEY, cfgOff), false);
  assert.equal(canAccessWorkPartition(cfgOff, { isWorkGateway: true }), false);
  assert.equal(canAccessWorkPartition(cfgOff, { chatKey: 'private:100001' }), false);

  const capturedOff = captureWorkAssistantTurn({
    config: cfgOff,
    livingMemory: { captureTurn: () => { throw new Error('should not write when OFF'); } },
    userText: '写方案',
    assistantText: '好的'
  });
  assert.equal(capturedOff, false);

  const cfgOn = {
    ...cfgOff,
    workPartition: { enabled: true, memoryWriteEnabled: true, kbWriteEnabled: true }
  };
  assert.equal(livingMemoryScopeAllowed(cfgOn.livingMemory, WORK_SCOPE_KEY, cfgOn), true);
  assert.equal(canAccessWorkPartition(cfgOn, { isWorkGateway: true }), true);
  assert.equal(canAccessWorkPartition(cfgOn, { chatKey: 'group:99999' }), false);
  assert.equal(canAccessWorkPartition(cfgOn, { chatKey: 'private:200002' }), false);
  assert.equal(canAccessWorkPartition(cfgOn, { chatKey: 'private:100001' }), true);
  assert.equal(canAccessWorkPartition(cfgOn, { chatKey: 'private:bili_adm', platform: 'bilibili' }), true);

  const rt = new LivingMemoryRuntime({ getConfig: () => cfgOn, dataDir: os.tmpdir() });
  assert.equal(rt.scopesFor('group:99999').includes(WORK_SCOPE_KEY), false);
  assert.equal(rt.scopesFor('private:200002').includes(WORK_SCOPE_KEY), false);
  assert.equal(rt.scopesFor('private:100001').includes(WORK_SCOPE_KEY), true);
  assert.equal(rt.scopesFor('private:bili_adm', { platform: 'bilibili' }).includes(WORK_SCOPE_KEY), true);
  assert.equal(rt.scopesFor(WORK_SCOPE_KEY).includes(WORK_SCOPE_KEY), true);

  // provider-bridge 仅向 work 作用域写入并跳过纯 JSON 噪音
  const turns = [];
  assert.equal(captureWorkAssistantTurn({
    config: cfgOn,
    livingMemory: { captureTurn: (t) => turns.push(t) },
    userText: '{"tool":"read_file"}',
    assistantText: '{"ok":true}'
  }), false);
  assert.equal(captureWorkAssistantTurn({
    config: cfgOn,
    livingMemory: { captureTurn: (t) => turns.push(t) },
    userText: '帮我整理周报',
    assistantText: '这是本周工作进展整理。'
  }), true);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].chatKey, WORK_SCOPE_KEY);

  // system prompt 合并保留外部 Agent 的系统指令
  const merged = injectAssistantMessages(
    [{ role: 'system', content: 'Follow DSH tool protocol.' }, { role: 'user', content: 'hi' }],
    'ROBOT_PERSONA_AND_MEMORY'
  );
  assert.equal(merged.length, 2);
  assert.match(merged[0].content, /ROBOT_PERSONA_AND_MEMORY/);
  assert.match(merged[0].content, /Follow DSH tool protocol/);
});

test('Q14/Q15: 桌面本地 OpenAI 模型网关鉴权、模型列表与真实 SSE 流式+tool_calls 透传', async () => {
  // 模拟一个本机机器人核心的 /api/openai/v1/chat/completions
  const mockAgent = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ index: 0, delta: { role: 'assistant', content: '你好，' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'chatcmpl-2', choices: [{ message: { role: 'assistant', content: 'ok', tool_calls: body.tools ? [{ id: 'tc1' }] : undefined } }] }));
      }
    });
  });
  await new Promise((r) => mockAgent.listen(0, '127.0.0.1', r));
  const agentPort = mockAgent.address().port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-gw-'));
  const gw = new LocalOpenAiGateway({
    stateDir: tmpDir,
    supervisor: {
      registry: {
        list: () => [{ id: 'bot-alpha', name: '小鲸鱼', agentPort, createdAt: Date.now() }],
        getActive: () => ({ id: 'bot-alpha', name: '小鲸鱼', agentPort })
      },
      isRunning: () => true
    }
  });
  try {
    const st = await gw.configure({ enabled: true, port: 48919, apiKey: 'test-secret-key' });
    assert.equal(st.running, true);
    const base = st.baseUrl;

    // 无 key 应 401
    const unauth = await fetch(`${base}/models`);
    assert.equal(unauth.status, 401);

    // 正确 key 返回 whale/bot-alpha
    const modelsRes = await fetch(`${base}/models`, { headers: { authorization: 'Bearer test-secret-key' } });
    assert.equal(modelsRes.status, 200);
    const modelsJson = await modelsRes.json();
    assert.equal(modelsJson.data[0].id, 'whale/bot-alpha');

    // 流式 + tools 透传
    const streamRes = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-secret-key', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'whale/bot-alpha',
        stream: true,
        tools: [{ type: 'function', function: { name: 'read_file', parameters: {} } }],
        messages: [{ role: 'user', content: 'hello' }]
      })
    });
    assert.equal(streamRes.status, 200);
    const sseText = await streamRes.text();
    assert.match(sseText, /你好，/);
    assert.match(sseText, /read_file/);
    assert.match(sseText, /\[DONE\]/);
  } finally {
    await gw.stop();
    await new Promise((r) => mockAgent.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Q3: 表情包情绪同义词簇扩展匹配（降低漏发率）', () => {
  const index = [
    { file: 'laugh.gif', desc: '大笑滚地 哈哈笑死绷不住了', tags: ['搞笑'], padVector: { p: 0.8, a: 0.6, d: 0.1 } },
    { file: 'cry.png', desc: '委屈流泪 哭了呜呜好难过', tags: ['悲伤'], padVector: { p: -0.7, a: -0.2, d: -0.5 } }
  ];
  const res = pickStickerByIntent(index, '太抽象了笑麻了');
  assert.ok(res?.entry, '同义词簇应命中搞笑类表情');
  assert.equal(res.entry.file, 'laugh.gif');
});

test('Q8: 模型库预置开源免费 STT/TTS 本地与零下载目录（不预下载权重）', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-ml-'));
  try {
    const store = new ModelLibraryStore({ whaleHome: tmpDir });
    const catalog = store.getLocalCatalog();
    const ids = new Set(catalog.map((x) => x.id));
    assert.ok(ids.has('whisper-cpp-tiny'));
    assert.ok(ids.has('sherpa-onnx-sensevoice-small-int8'));
    assert.ok(ids.has('edge-tts-free'));
    assert.ok(ids.has('kokoro-onnx-v1-int8'));
    // 验证没有任何语音权重被预下载到目录
    assert.equal(catalog.filter((x) => x.category === 'audio' && x.downloaded).length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Q17/Q18: 5 款脱敏插件包 sha256 与 tar 完整校验 + 官方 MCP Registry 接受远程 HTTP/SSE', () => {
  const idx = JSON.parse(fs.readFileSync(path.resolve('market/plugins/index.json'), 'utf8'));
  assert.equal(idx.plugins.length, 5);
  assert.equal(idx.plugins.some((p) => p.id === 'jm-album'), false);
  for (const p of idx.plugins) {
    assert.match(p.url, /^https:\/\/github\.com\/18477514055\/whale-onebot\/releases\/download\/.+\.tar\.gz$/);
    assert.match(p.sha256, /^[0-9a-f]{64}$/);
    const file = path.resolve('dist/market-plugins', `${p.id}-${p.version}.tar.gz`);
    if (fs.existsSync(file)) {
      const buf = fs.readFileSync(file);
      assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), p.sha256);
      const entries = parseTarGz(buf);
      assert.ok(entries.some((e) => e.name === 'plugin.json'));
    }
  }

  const mcpIdx = JSON.parse(fs.readFileSync(path.resolve('market/mcp/index.json'), 'utf8'));
  assert.ok(mcpIdx.servers.length >= 12);

  // 官方 MCP Registry 远程 HTTP/SSE 映射应为 unsupported=false & mobileFriendly=true
  const mappedRemote = mapRegistryEntry({
    name: 'io.example/context7',
    title: 'Context7',
    description: 'Docs',
    version: '1.0.0',
    remotes: [{ type: 'streamable-http', url: 'https://mcp.context7.com/mcp' }]
  });
  assert.equal(mappedRemote.unsupported, false);
  assert.equal(mappedRemote.transport, 'http');
  assert.equal(mappedRemote.mobileFriendly, true);
  assert.equal(mappedRemote.config.url, 'https://mcp.context7.com/mcp');
});
