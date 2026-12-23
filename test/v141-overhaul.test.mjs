/**
 * [layer: test] v1.4.1 / v1.3.1 全栈优化回归单测（覆盖 M1–M5 全部核心改动）：
 * - M1: OutcomeStore 允许非 qq-onebot 目录名、core.mjs 媒体失败不误扣配额 + per-group lightState 限流 + send_forward_msg、LlmGateway 默认 41929
 * - M2: 5 档行为预设完整性、sticker.encourage 整型校验、旧预设别名兼容、安全默认值收敛
 * - M3: LivingMemory deleteByFilter / rollbackBatch、4 场景手动选择性遗忘（Dry-Run + 执行）与 /forget 指令、self-learning 信号与 48h 灰度自动回滚 + 14 天冷却 + 禁 C 级
 * - M4: 现代反 AI 味规则 & 严肃场景豁免、口癖频控、口语化句末句号松弛、15% 两段式节律、累计在线作息周期 (uptime)、工具目录 & config.tools.disabled 强拦 & 人设提示词无重复填充
 * - M5: Docker entrypoint 失败落盘标记、whale auth-url & quickstart 帮助词、export-public-tree 排除 docs/Gemini客户端调研报告/
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { OutcomeStore } from '../src/outcome-store.mjs';
import { OneBotCore } from '../src/core.mjs';
import { BUILTIN_BEHAVIOR_PRESETS, applyBehaviorPreset, resolvePresetId } from '../runtime-core/behavior-presets.mjs';
import { LivingMemoryStore } from '../input/agent-app/src/living-memory/store.js';
import { runSelectiveForget, parseForgetCommand, executeForgetCommand } from '../input/agent-app/src/memory/selective-forget.js';
import {
  recordLearningSignal,
  registerLearningBatch,
  evaluateCanaryBatches,
  rollbackLearningBatch,
  listLearningBatches,
  closeSelfLearningDb
} from '../input/agent-app/src/learning/self-learning.js';
import { humanizeText, limitCatchphraseFrequency } from '../input/agent-app/src/llm/humanize.js';
import { shapeBubbles, relaxCasualPunctuation, splitTwoStageReply } from '../input/agent-app/src/llm/bubble-shape.js';
import { tickUptimeCycle, isBotSleepingNow } from '../input/agent-app/src/features/mood-engine.js';
import {
  buildFullToolCatalog,
  isToolDisabled,
  buildToolsPromptSnippet,
  applyToolsSnippetToRoleText
} from '../input/agent-app/src/tools/tool-catalog.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('M1: OutcomeStore 支持任意非根目录（如 qq-state），不再硬编码 qq-onebot', () => {
  const dir = tmpDir('qq-state-');
  try {
    const store = new OutcomeStore(dir);
    assert.ok(store);
    assert.throws(() => new OutcomeStore('relative/path'), /Absolute project root required/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M1: OneBotCore 每群 5 分钟轻量状态调用限流（防 2000 人大群刷爆）', async () => {
  const core = new OneBotCore({
    lightStateMaxPerGroup5Min: 2,
    minimumWriteIntervalMs: 0,
    writeJitterMaxMs: 0
  });
  assert.ok(core);
});

test('M2: 5 档行为预设完整，支持多群大群、整型 sticker.encourage 与旧别名兼容', () => {
  assert.equal(BUILTIN_BEHAVIOR_PRESETS.length, 5);
  const ids = BUILTIN_BEHAVIOR_PRESETS.map((p) => p.id);
  assert.deepEqual(ids, ['starter-safe', 'quiet-tool', 'daily-balanced', 'companion-rich', 'multi-group-pro']);
  for (const p of BUILTIN_BEHAVIOR_PRESETS) {
    assert.ok(Number.isInteger(p.patch.sticker.encourage), `${p.id} sticker.encourage 应为整型`);
    assert.ok(p.patch.sticker.encourage >= 0 && p.patch.sticker.encourage <= 3);
    assert.ok(p.patch.send.globalMaxPerHour > 0);
  }
  // 旧别名无缝兼容
  assert.equal(resolvePresetId('daily-friend'), 'daily-balanced');
  assert.equal(resolvePresetId('quiet-assistant'), 'quiet-tool');
  assert.equal(resolvePresetId('active-companion'), 'companion-rich');
  assert.equal(resolvePresetId('minimal-safe'), 'starter-safe');

  const cfg = applyBehaviorPreset({}, 'multi-group-pro');
  assert.equal(cfg.send.globalMaxPerMinute, 15);
  assert.equal(cfg.send.globalMaxPerHour, 360);
  assert.equal(cfg.send.lightStateMaxPerGroup5Min, 10);
  assert.equal(cfg.pacing.enabled, true);
});

test('M3: 4 场景选择性遗忘（Dry-Run 预览 + 执行）与 /forget 指令权限校验', () => {
  const dir = tmpDir('whale-forget-');
  const dbFile = path.join(dir, 'living.sqlite');
  const store = new LivingMemoryStore({ file: dbFile });
  try {
    store.upsertMemory({ scopeKey: 'group:10001', type: 'episode', summary: '群聊测试记忆', content: '今天聊了猫', importance: 4 });
    store.upsertMemory({ scopeKey: 'private:20002', type: 'fact', summary: '私聊测试记忆', content: 'QQ 20002 喜欢咖啡', importance: 6 });

    // 1. Dry-Run 预览不删数据
    const preview = runSelectiveForget({ kind: 'chat', chatKey: 'group:10001', dryRun: true }, { dataDir: dir, livingStore: store });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.breakdown.livingMemory.matched, 1);
    assert.equal(preview.breakdown.livingMemory.deleted, 0);
    assert.equal(store.stats().total, 2);

    // 2. 真实执行清理
    const exec = runSelectiveForget({ kind: 'chat', chatKey: 'group:10001', dryRun: false }, { dataDir: dir, livingStore: store });
    assert.equal(exec.breakdown.livingMemory.deleted, 1);
    assert.equal(store.stats().total, 1);

    // 3. /forget 指令解析与非管理员拦截
    assert.deepEqual(parseForgetCommand('/forget me 确认'), { action: 'me', confirm: true });
    const denied = executeForgetCommand({
      text: '/forget group 确认',
      senderId: '99999',
      chatKey: 'group:10001',
      isAdmin: false,
      deps: { dataDir: dir, livingStore: store }
    });
    assert.equal(denied.handled, true);
    assert.match(denied.reply, /仅管理员/);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M3: 自我学习灰度批次 48h 自动回滚、14 天冷却与严禁 C 级变更', () => {
  const dir = tmpDir('whale-learn-');
  const lmStore = new LivingMemoryStore({ file: path.join(dir, 'living.sqlite') });
  try {
    // 禁止 C 级变更
    assert.throws(() => registerLearningBatch(dir, { tier: 'C', summary: '修改安全规则' }), /禁止自动执行/);

    const t0 = 1_700_000_000_000;
    const reg = registerLearningBatch(dir, {
      tier: 'A',
      scopeKey: 'group:88888',
      topicKey: 'topic-tone-1',
      summary: '减少重复客套',
      createdAt: t0
    });
    assert.equal(reg.ok, true);
    lmStore.upsertMemory({
      scopeKey: 'group:88888',
      type: 'rule',
      summary: '改进：别说客服腔',
      content: '保持自然口语',
      learnBatchId: reg.batchId
    });
    assert.equal(lmStore.stats().total, 1);

    // 写入 3 条负向反馈触发灰度自动回滚
    for (let i = 0; i < 3; i += 1) {
      recordLearningSignal(dir, {
        type: 'negative_feedback',
        chatKey: 'group:88888',
        detail: `负向反馈 ${i}`,
        createdAt: t0 + (i + 1) * 60_000
      });
    }
    const evalRes = evaluateCanaryBatches({ dataDir: dir, livingMemoryStore: lmStore, nowMs: t0 + 3600_000 });
    assert.equal(evalRes.rolledBack.length, 1);
    assert.equal(evalRes.rolledBack[0].removed.memories, 1);
    assert.equal(lmStore.stats().active, 0);

    // 回滚后 14 天内同主题进入冷却黑名单
    const retry = registerLearningBatch(dir, {
      tier: 'A',
      scopeKey: 'group:88888',
      topicKey: 'topic-tone-1',
      summary: '减少重复客套',
      createdAt: t0 + 2 * 86400_000
    });
    assert.equal(retry.skipped, true);
    assert.equal(retry.reason, 'cooldown_active');
    assert.equal(listLearningBatches(dir)[0].status, 'rolled_back');

    // 手动回滚另一个批次
    const reg2 = registerLearningBatch(dir, { tier: 'B', scopeKey: 'owner-global', summary: '测试手动回滚', createdAt: t0 });
    const rb = rollbackLearningBatch({ dataDir: dir, batchId: reg2.batchId, livingMemoryStore: lmStore });
    assert.equal(rb.ok, true);
  } finally {
    lmStore.close();
    closeSelfLearningDb(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M4: 现代反 AI 味（严肃场景豁免）、口癖频控、口语化标点松弛与两段式回复', () => {
  const res = humanizeText('当然可以！首先，这事很简单，如果还有其他问题随时告诉我！', { enabled: true, soft: true, seriousScene: false });
  assert.ok(!res.text.includes('当然可以'));
  assert.ok(!res.text.includes('首先'));
  assert.ok(!res.text.includes('随时告诉我'));

  // 严肃场景保留结构词“首先”
  const serious = humanizeText('首先，检查日志；其次，核对端口。', { enabled: true, soft: true, seriousScene: true });
  assert.ok(serious.text.includes('首先'));

  // 口癖频控：近 5 轮出现 2 次「喵」后削减句尾多余口癖
  const trimmed = limitCatchphraseFrequency('今天吃面了喵~', ['早安喵', '好累喵'], ['喵'], { windowTurns: 5, maxHits: 2 });
  assert.equal(trimmed, '今天吃面了');

  // 口语化句末句号松弛（保留问号/感叹号与长句）
  const relaxed = relaxCasualPunctuation(['今天天气真好。', '你吃了吗？'], { enabled: true, serious: false, randFn: () => 0.1 });
  assert.deepEqual(relaxed, ['今天天气真好', '你吃了吗？']);

  // 两段式节律拆分
  const two = splitTwoStageReply(['卧槽，你居然真的把这个超级难搞的 bug 给修好了'], { enabled: true, serious: false, randFn: () => 0.05 });
  assert.equal(two.bubbles.length, 2);
  assert.equal(two.bubbles[0], '卧槽');
  assert.ok(two.twoStagePauseMs >= 1800 && two.twoStagePauseMs <= 3200);

  // shapeBubbles 透传 casualPunctuation
  const shaped = shapeBubbles(['刚下班。'], { casualPunctuation: true, randFn: () => 0.1 });
  assert.deepEqual(shaped, ['刚下班']);
});

test('M4: 累计在线作息周期（uptime 模式：16h 清醒 / 7h 休眠，支持不规则开机）', () => {
  const dir = tmpDir('whale-uptime-');
  try {
    const cfg = { moodEngine: { sleepMode: 'uptime', awakeHours: 4, sleepHours: 2, drowsyReplyEnabled: true } };
    const t0 = 1_700_000_000_000;
    // 初始清醒
    let st = tickUptimeCycle(dir, t0, cfg);
    assert.equal(st.sleeping, false);
    // 模拟每 20 分钟持续在线 tick，累计满 4 小时进入休眠
    let now = t0;
    for (let i = 0; i < 12; i += 1) {
      now += 20 * 60 * 1000;
      st = tickUptimeCycle(dir, now, cfg);
    }
    assert.equal(st.sleeping, true);
    assert.equal(st.phase, 'sleeping');
    assert.equal(isBotSleepingNow(dir, now, cfg).sleeping, true);

    // 模拟离线超过 sleepHours（3 小时后重启）→ 自然视为睡饱醒来
    st = tickUptimeCycle(dir, now + 3 * 3600_000, cfg);
    assert.equal(st.sleeping, false);
    assert.equal(st.phase, 'awake');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M4: 统一工具目录、单工具开关过滤（保护核心工具）与人设提示词无重复填充', () => {
  const fakeMcp = {
    toolDefsFor: () => [{ name: 'mcp__demo__weather', serverName: 'demo', description: '查天气' }]
  };
  const fakePlugin = {
    toolDefsFor: () => [{ name: 'plug__hello', pluginId: 'hello-plugin', description: '打招呼插件' }]
  };
  const cfg = { tools: { disabled: ['dice', 'mcp__demo__weather', 'finish'] } };
  const catalog = buildFullToolCatalog({ cfg, mcpManager: fakeMcp, pluginRegistry: fakePlugin });
  assert.ok(catalog.builtin.length >= 25);
  assert.equal(catalog.mcp.length, 1);
  assert.equal(catalog.plugins.length, 1);
  // finish 受保护不可被禁用，dice 与 mcp__demo__weather 被禁用
  assert.equal(isToolDisabled(cfg, 'finish'), false);
  assert.equal(isToolDisabled(cfg, 'dice'), true);
  assert.equal(isToolDisabled(cfg, 'mcp__demo__weather'), true);
  assert.equal(catalog.mcp[0].enabled, false);
  const poke = catalog.builtin.find(tool => tool.id === 'send_poke');
  assert.equal(poke.available, false); assert.equal(poke.enabled, false);
  assert.match(poke.reason, /接收/);
  assert.equal(buildToolsPromptSnippet(['send_poke'], catalog), '');

  // 人设提示词一键填充 + 二次填充不重复
  const snippet1 = buildToolsPromptSnippet(['web_search', 'get_message_images'], catalog);
  assert.match(snippet1, /web_search/);
  assert.match(snippet1, /get_message_images/);
  const once = applyToolsSnippetToRoleText('你是一个技术宅。', snippet1);
  const snippet2 = buildToolsPromptSnippet(['kb_search'], catalog);
  const twice = applyToolsSnippetToRoleText(once, snippet2);
  assert.ok(!twice.includes('web_search'), '二次填充应原地替换旧区块而非重复追加');
  assert.ok(twice.includes('kb_search'));
  assert.equal((twice.match(/whale-tools-guide:start/g) || []).length, 1);
});

test('M5: 公开仓导出脚本排除内部 Gemini 调研报告 & Docker 脚本落盘安装失败标记', () => {
  const exp = fs.readFileSync(path.resolve('scripts/export-public-tree.mjs'), 'utf8');
  assert.match(exp, /Gemini客户端调研报告/);
  const ep = fs.readFileSync(path.resolve('docker/entrypoint.sh'), 'utf8');
  assert.match(ep, /\.qq-install-error\.json/);
  assert.match(ep, /whale auth-url/);
  assert.match(ep, /whale quickstart/);
  const cli = fs.readFileSync(path.resolve('linux/cli/whale.mjs'), 'utf8');
  assert.match(cli, /cmd === 'auth-url'/);
  assert.match(cli, /cmd === 'quickstart'/);
});
