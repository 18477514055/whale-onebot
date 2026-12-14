import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  migrateConfigToCoreNamespace,
  syncCorePatchMirror,
  rollbackConfigMigration,
  CORE_CONFIG_SCHEMA_VERSION
} from '../input/agent-app/src/core/config-migration.js';
import {
  ChannelTransportRegistry,
  isAppChatKey,
  isQqChatKey,
  isSupportedChatKey
} from '../input/agent-app/src/core/channel-transport.js';
import { buildAssistantSystemPrompt } from '../input/agent-app/src/core/provider-bridge.js';
import { BotSupervisor } from '../linux/daemon/bot-registry.mjs';

test('D-1: config.json 深度规范化自动迁移至顶层 core.*、双向镜像同步与完整备份回滚', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-mig-'));
  try {
    const cfgPath = path.join(dir, 'config.json');
    const legacyRaw = {
      runtime: { mode: 'observe', paused: false },
      incidentPilot: { enabled: true, ownerUin: '10001' },
      moodEngine: { sleepMode: 'uptime', awakeHours: 16, sleepHours: 7 },
      workPartition: { enabled: true, memoryWriteEnabled: true },
      network: { proxyEnabled: true, proxyUrl: 'http://127.0.0.1:7890' }
    };
    fs.writeFileSync(cfgPath, JSON.stringify(legacyRaw, null, 2), 'utf8');

    const { config, migrated, backupPath } = migrateConfigToCoreNamespace(structuredClone(legacyRaw), { configPath: cfgPath });
    assert.equal(migrated, true);
    assert.ok(backupPath && fs.existsSync(backupPath), '首次迁移必须自动生成备份文件');
    assert.equal(config.core.schemaVersion, CORE_CONFIG_SCHEMA_VERSION);
    assert.equal(config.core.runtime.mode, 'observe');
    assert.equal(config.core.runtime.autoStart, true);
    assert.equal(config.core.incidents.ownerUin, '10001');
    assert.equal(config.core.moodEngine.awakeHours, 16);
    assert.equal(config.core.workPartition.enabled, true);
    assert.equal(config.core.network.proxyUrl, 'http://127.0.0.1:7890');
    assert.equal(config.core.gateway.mode, 'work');
    assert.equal(config.onebot.enabled, true);

    // 双向镜像补丁：改 core.incidents 同步更新 incidentPilot；改 runtime 同步更新 core.runtime
    const p1 = syncCorePatchMirror({ core: { incidents: { enabled: false } } });
    assert.equal(p1.incidentPilot.enabled, false);
    const p2 = syncCorePatchMirror({ runtime: { mode: 'active' } });
    assert.equal(p2.core.runtime.mode, 'active');

    // 写入迁移后配置再执行回滚，验证原子恢复旧结构
    fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2), 'utf8');
    const rb = rollbackConfigMigration(cfgPath);
    assert.equal(rb.ok, true);
    const restored = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(restored.core, undefined);
    assert.equal(restored.runtime.mode, 'observe');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('D-2: 路线 A 虚拟本地渠道 ChannelTransportRegistry 放行 app:* 会话且零 OneBot 依赖', async () => {
  assert.equal(isAppChatKey('app:owner'), true);
  assert.equal(isAppChatKey('local:chat_1'), true);
  assert.equal(isAppChatKey('group:12345'), false);
  assert.equal(isQqChatKey('group:12345'), true);
  assert.equal(isSupportedChatKey('app:owner'), true);

  const reg = new ChannelTransportRegistry();
  const received = [];
  const off = reg.register('app', async (env) => {
    received.push(env);
    return { ok: true };
  });
  const res = await reg.deliver('app:owner', { text: '你好本体' });
  assert.equal(res.ok, true);
  assert.ok(String(res.message_id).startsWith('local-'));
  assert.equal(received.length, 1);
  assert.equal(received[0].text, '你好本体');
  off();
  assert.equal(reg.hasSink('app:owner'), false);
});

test('D-3: 本地模型网关 buildAssistantSystemPrompt 支持工作助手与伴侣双模式（注入实时心情与作息）', async () => {
  const baseCfg = { persona: { botName: '测试鲸', roleText: '热情友善' } };
  const fakeMood = { getMood: () => ({ label: '元气满满', energy: 88, sleeping: false }) };

  const workPrompt = await buildAssistantSystemPrompt({ config: baseCfg, moodEngine: fakeMood, gatewayMode: 'work' });
  assert.match(workPrompt, /个人工作助手/);
  assert.doesNotMatch(workPrompt, /当前实时心情与作息/);

  const compPrompt = await buildAssistantSystemPrompt({ config: baseCfg, moodEngine: fakeMood, gatewayMode: 'companion' });
  assert.match(compPrompt, /本体伴侣直连/);
  assert.match(compPrompt, /元气满满/);
  assert.match(compPrompt, /88%/);
});

test('D-4: BotSupervisor 支持创建 0 平台纯本体机器人（不再强塞 qq）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-zero-plat-'));
  try {
    const sup = new BotSupervisor({ homeDir: dir });
    const bot = sup.createBot({ name: '纯本体助手', platforms: [] });
    assert.deepEqual(bot.platforms, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('D-5: QQ 启动单实例清扫绝不误杀 --whale-standalone-agent，且 /api/core/onebot/reconnect 同步刷新活跃 OneBotClient 令牌', () => {
  const botSrc = fs.readFileSync(new URL('../android/container-bot.mjs', import.meta.url), 'utf8');
  const standaloneSkips = botSrc.match(/--whale-standalone-agent/g) || [];
  assert.ok(standaloneSkips.length >= 3, 'ensureSingleInstance / sweep / startAgent 三处均须豁免 --whale-standalone-agent');
  assert.match(botSrc, /!WITH_AGENT \|\| !cmd\.includes\('agent-app\/src\/server\.js'\)/);

  const appSrc = fs.readFileSync(new URL('../input/agent-app/src/console/app.js', import.meta.url), 'utf8');
  const idx = appSrc.indexOf("'/api/core/onebot/reconnect'");
  assert.ok(idx > 0);
  const block = appSrc.slice(idx, idx + 2400);
  assert.match(block, /onebot\.wsUrl\s*=/);
  assert.match(block, /onebot\.httpUrl\s*=/);
  assert.match(block, /onebot\.accessToken\s*=/);
  assert.match(block, /onebot\.httpToken\s*=/);
  assert.match(block, /onebot\.reconnect\(\)/);
});
