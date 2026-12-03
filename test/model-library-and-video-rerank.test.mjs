/**
 * [layer: shell-desktop][layer: shell-linux][layer: agent]
 * 多设备 6 大类模型库、本机探测、双向 P2P 同步、轻量向量/重排下载源、核心视频生成与重排引擎单测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  ModelLibraryStore,
  MODEL_CATEGORIES,
  classifyModelId,
  isLoopbackUrl,
  rewriteLoopbackHost,
  buildMirrorDownloadUrl
} from '../linux/daemon/model-library.mjs';
import { CredentialVault } from '../linux/daemon/vault.mjs';
import { WhaleLinuxDaemon } from '../linux/daemon/host-daemon.mjs';
import { P2pHostServer } from '../linux/p2p/host-server.mjs';
import { ControllerPool } from '../linux/p2p/controller-pool.mjs';
import { generateVideo, videoGenConfigured, resolveVideoGenAuth } from '../input/agent-app/src/llm/video-gen.js';
import { rerankDocuments, lexicalRerankScores } from '../input/agent-app/src/core/reranker.js';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const makeTmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test('ModelLibraryStore classifies all 6 categories, protects vault keys, and builds mirror URLs', () => {
  assert.equal(MODEL_CATEGORIES.length, 6);
  assert.equal(classifyModelId('deepseek-reasoner').category, 'llm');
  assert.ok(classifyModelId('deepseek-reasoner').tags.includes('reasoning'));
  assert.ok(classifyModelId('gpt-4o-mini').tags.includes('vision'));
  assert.equal(classifyModelId('whisper-1').category, 'audio');
  assert.equal(classifyModelId('whisper-1').subtype, 'asr');
  assert.equal(classifyModelId('FunAudioLLM/CosyVoice2-0.5B').category, 'audio');
  assert.equal(classifyModelId('FunAudioLLM/CosyVoice2-0.5B').subtype, 'tts');
  assert.equal(classifyModelId('Kwai-Kolors/Kolors').category, 'image');
  assert.equal(classifyModelId('wanx2.1-t2v-turbo').category, 'video');
  assert.equal(classifyModelId('BAAI/bge-m3').category, 'embedding');
  assert.equal(classifyModelId('BAAI/bge-reranker-v2-m3').category, 'rerank');

  assert.equal(isLoopbackUrl('http://127.0.0.1:8317/v1'), true);
  assert.equal(isLoopbackUrl('https://api.deepseek.com/v1'), false);
  assert.equal(rewriteLoopbackHost('http://127.0.0.1:8317/v1', '192.168.1.20'), 'http://192.168.1.20:8317/v1');

  const dir = makeTmp('whale-mlib-');
  const vault = new CredentialVault(path.join(dir, 'secrets'));
  const store = new ModelLibraryStore({ whaleHome: dir, vault });

  const ch = store.upsertChannel({
    id: 'sf-1',
    name: '硅基流动',
    kind: 'cloud',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: 'sk-secret-value-123',
    models: ['Qwen/Qwen2.5-72B-Instruct', 'BAAI/bge-m3', 'BAAI/bge-reranker-v2-m3', 'Kwai-Kolors/Kolors']
  });
  assert.equal(ch.hasKey, true);
  assert.equal(ch.apiKey, undefined); // 对外视图永不回显明文

  const diskJson = fs.readFileSync(path.join(dir, 'model-library.json'), 'utf8');
  assert.equal(diskJson.includes('sk-secret-value-123'), false);

  const catalog = store.getLocalCatalog();
  assert.ok(catalog.some((m) => m.category === 'embedding'));
  assert.ok(catalog.some((m) => m.category === 'rerank'));
  const urlHf = buildMirrorDownloadUrl(catalog[0].files[0], 'hf-mirror');
  const urlMs = buildMirrorDownloadUrl(catalog[0].files[0], 'modelscope');
  assert.match(urlHf, /^https:\/\/hf-mirror\.com\//);
  assert.match(urlMs, /^https:\/\/modelscope\.cn\/models\//);

  const patch = store.resolveSelectionPatch('video', { channelId: 'sf-1', modelId: 'wanx2.1-t2v-turbo' });
  assert.equal(patch.videoGen.enabled, true);
  assert.equal(patch.videoGen.apiKey, 'sk-secret-value-123');
});

test('Multi-device ModelLibrary bidirectional P2P sync & /api/bots/all E2E', async () => {
  const dirA = makeTmp('whale-sync-a-');
  const dirB = makeTmp('whale-sync-b-');

  const dA = new WhaleLinuxDaemon({ repoRoot: REPO_ROOT, host: '127.0.0.1', port: 0, whaleHome: dirA });
  const p2pA = new P2pHostServer({ daemon: dA, host: '127.0.0.1', port: 0, deviceName: 'Desktop-A' });
  await p2pA.start();
  const poolA = new ControllerPool({ stateDir: dA.supervisor.paths.stateDir, identity: p2pA.identity, deviceName: p2pA.deviceName });
  dA.attachP2P({ p2pHost: p2pA, controllerPool: poolA });

  const dB = new WhaleLinuxDaemon({ repoRoot: REPO_ROOT, host: '127.0.0.1', port: 0, whaleHome: dirB });
  const p2pB = new P2pHostServer({ daemon: dB, host: '127.0.0.1', port: 0, deviceName: 'Server-B' });
  await p2pB.start();
  dB.attachP2P({ p2pHost: p2pB });

  try {
    const addrA = await dA.start();
    const ticketB = p2pB.createPairingTicket();
    const paired = await poolA.pairAndConnect({ uri: ticketB.uri, endpointOverride: `127.0.0.1:${p2pB.listenPort}`, os: 'linux' });

    // 在本机 A 添加一个云端渠道与一个本地账号池（127.0.0.1:8317）
    await fetch(`${addrA.url}/api/model-library/channel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'cloud-ds', name: 'DeepSeek', kind: 'cloud', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-ds-999', models: ['deepseek-chat'] })
    });
    await fetch(`${addrA.url}/api/model-library/channel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'local-pool-1', name: 'CLIProxyAPI', kind: 'local-pool', baseUrl: 'http://127.0.0.1:8317/v1', apiKey: 'sk-pool-1', models: ['gemini-2.5-flash'] })
    });

    // 从本机 A 同步到远端 B，并把 127.0.0.1 改写为局域网 IP
    const syncRes = await (await fetch(`${addrA.url}/api/model-library/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fromPeerId: 'local', toPeerId: paired.peerId, mode: 'merge', includeKeys: true, loopbackReplacementHost: '100.64.0.9' })
    })).json();
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.added, 2);

    // 通过 A 远程查看 B 的模型库
    const remoteLib = await (await fetch(`${addrA.url}/api/model-library?peerId=${encodeURIComponent(paired.peerId)}`)).json();
    assert.equal(remoteLib.ok, true);
    assert.equal(remoteLib.library.channels.length, 2);
    const poolOnB = remoteLib.library.channels.find((c) => c.id === 'local-pool-1');
    assert.equal(poolOnB.baseUrl, 'http://100.64.0.9:8317/v1');
    assert.equal(poolOnB.hasKey, true);

    // 跨设备全部机器人聚合接口应同时返回 A 与 B 上的机器人
    const allBots = await (await fetch(`${addrA.url}/api/bots/all`)).json();
    assert.equal(allBots.ok, true);
    assert.ok(allBots.bots.some((b) => b.peerId === 'local'));
    assert.ok(allBots.bots.some((b) => b.peerId === paired.peerId));
  } finally {
    await poolA.closeAll();
    await p2pA.stop();
    await p2pB.stop();
    await dA.stop();
    await dB.stop();
  }
});

test('Agent video-gen async submit+poll and reranker API/fallback work properly', async () => {
  assert.equal(videoGenConfigured({ videoGen: { enabled: true, baseUrl: 'https://v.test/v1', model: 'veo-2' } }), true);
  assert.equal(resolveVideoGenAuth({ videoGen: { baseUrl: 'https://b.test/v1', apiKey: '' }, api: { baseUrl: 'https://a.test/v1', apiKey: 'sk-a' } }).ok, false);

  let pollCount = 0;
  const mockServer = http.createServer((req, res) => {
    if (req.url === '/v1/videos/generations' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'task-42', status: 'queued' }));
      return;
    }
    if (req.url === '/v1/videos/generations/task-42' && req.method === 'GET') {
      pollCount++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(pollCount >= 1 ? { id: 'task-42', status: 'succeeded', data: [{ url: 'https://cdn.test/out.mp4' }] } : { status: 'running' }));
      return;
    }
    if (req.url === '/v1/rerank' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [{ index: 1, relevance_score: 0.96 }, { index: 0, relevance_score: 0.12 }] }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${mockServer.address().port}/v1`;

  try {
    const vid = await generateVideo({
      cfg: { videoGen: { enabled: true, adapter: 'openai', baseUrl: base, apiKey: 'sk-vid', model: 'sora-mini', pollIntervalMs: 2000 } },
      prompt: '一只蓝鲸在星空云海里游过',
      durationSec: 5
    });
    assert.equal(vid.ok, true);
    assert.equal(vid.videoUrl, 'https://cdn.test/out.mp4');

    const rr = await rerankDocuments('群星飞升天赋推荐', [{ text: '今天午饭吃什么' }, { text: '群星飞升天赋优先级攻略' }], {
      cfg: { rerank: { enabled: true, mode: 'api', baseUrl: base, apiKey: 'sk-rr', model: 'bge-reranker-v2-m3' } }
    });
    assert.equal(rr.engine, 'api');
    assert.equal(rr.items[0].text, '群星飞升天赋优先级攻略');

    const lex = lexicalRerankScores('蓝鲸', ['无关内容', '蓝鲸机器人']);
    assert.ok(lex[1].score > lex[0].score);
  } finally {
    await new Promise((r) => mockServer.close(r));
  }
});
