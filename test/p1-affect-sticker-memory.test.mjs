import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PAD_PLEASURE_FLOOR,
  derivePersonaPadBaseline,
  classifyPadQuadrant,
  advancePadState,
  applyPadImpulse,
  computePadModulation,
  readCurrentPad,
  updatePadState,
  recordSocialInteraction
} from '../input/agent-app/src/features/pad-affect.js';

import {
  STICKER_PAD_TAG_VERSION,
  normalizePadVector,
  extractStickerIntent,
  padAffinity,
  pickStickerByIntent,
  createStickerPadTagger
} from '../input/agent-app/src/onebot/sticker-pad-index.js';

import { buildStickerContext } from '../input/agent-app/src/onebot/stickers.js';

import {
  decayRateForMemory,
  appendSpacedAccess,
  computeActrActivation,
  evaluateSalienceGate,
  isHistoricalQuery
} from '../input/agent-app/src/living-memory/cognition.js';

import { LivingMemoryStore } from '../input/agent-app/src/living-memory/store.js';
import { LivingMemoryService } from '../input/agent-app/src/living-memory/service.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ================================================================
// 模块 1：PAD 3D 情感引擎 + 睡眠压力 S + 社交电量 B + 3 项硬调制
// ================================================================

test('PAD 基线从人设自动推导，并支持配置显式覆盖', () => {
  const lively = derivePersonaPadBaseline(
    { traits: '性格元气活泼、话痨爱玩梗、非常热情开朗' },
    {}
  );
  const calm = derivePersonaPadBaseline(
    { traits: '性格高冷沉稳、理性克制、话很少' },
    {}
  );
  assert.ok(lively.a > calm.a, '元气人设唤醒度基线应高于高冷人设');
  assert.ok(lively.p > calm.p, '元气人设愉悦度基线应高于高冷人设');

  const overridden = derivePersonaPadBaseline(
    { traits: '性格元气活泼' },
    { padBaselineOverride: { enabled: true, p: -0.1, a: 0.45, d: 0.3 } }
  );
  assert.equal(overridden.source, 'config_override');
  assert.equal(overridden.p, -0.1);
  assert.equal(overridden.a, 0.45);
  assert.equal(overridden.d, 0.3);
});

test('PAD 软底线 P >= -0.55 与负向 1.6x 加速回归保护', () => {
  const base = { p: 0.12, a: 0.0, d: 0.1, source: 'test' };
  const start = advancePadState({ baseline: base, updatedAt: 1_000_000 }, { now: 1_000_000, baseline: base });
  const hit = applyPadImpulse(start, { dp: -5.0, da: 0.6, dd: -0.3, volatility: 2.0 });
  assert.ok(hit.p >= PAD_PLEASURE_FLOOR, `P 不得低于软底线 ${PAD_PLEASURE_FLOOR}，实际 ${hit.p}`);

  // 同等幅度正/负脉冲经过 1 小时，负向应回归得更快
  const neg = applyPadImpulse(start, { dp: -0.4, volatility: 1.0 });
  const pos = applyPadImpulse(start, { dp: 0.4, volatility: 1.0 });
  const negAfter = advancePadState(neg, { now: 1_000_000 + 3600_000, baseline: base });
  const posAfter = advancePadState(pos, { now: 1_000_000 + 3600_000, baseline: base });
  assert.ok(Math.abs(negAfter.ep) < Math.abs(posAfter.ep), '负向快脉冲应以更快速率向基线回归');
});

test('低社交电量回复概率按用户配置百分比乘算（默认 50%，支持自定义 0-100%）且严肃场景熔断硬调制', () => {
  const lowBatPad = {
    p: 0.05, a: -0.1, d: 0.0,
    socialBattery: 15, sleepPressure: 0.3,
    quadrant: classifyPadQuadrant({ p: 0.05, a: -0.1, d: 0, socialBattery: 15, sleepPressure: 0.3 })
  };
  assert.equal(lowBatPad.quadrant.id, 'social_low');

  const modDefault = computePadModulation(lowBatPad, { moodCfg: { lowBatteryReplyPercent: 50 } });
  assert.equal(modDefault.participationFactor, 0.5);
  assert.equal(modDefault.maxBubbles, 1);
  assert.ok(modDefault.delayScale > 1.1);
  assert.ok(modDefault.styleDirective.includes('省电') || modDefault.styleDirective.includes('精炼'));

  const mod20 = computePadModulation(lowBatPad, { moodCfg: { lowBatteryReplyPercent: 20 } });
  assert.equal(mod20.participationFactor, 0.2);

  const mod100 = computePadModulation(lowBatPad, { moodCfg: { lowBatteryReplyPercent: 100 } });
  assert.equal(mod100.participationFactor, 1.0);

  // 高兴高唤醒正向硬调制：气泡多、延迟快、温度小幅上浮
  const excitedPad = { p: 0.65, a: 0.45, d: 0.2, socialBattery: 85, sleepPressure: 0.2 };
  const modExcited = computePadModulation(excitedPad, {
    moodCfg: { hardModulateLength: true, hardModulateDelay: true, hardModulateTemp: true }
  });
  assert.equal(modExcited.maxBubbles, 3);
  assert.ok(modExcited.delayScale < 1.0);
  assert.ok(modExcited.tempDelta >= 0.08 && modExcited.tempDelta <= 0.12);

  // 严肃/排错场景熔断：温度归零、延迟不放慢、放宽字数与气泡
  const modSerious = computePadModulation(lowBatPad, {
    moodCfg: { lowBatteryReplyPercent: 10 },
    serious: true
  });
  assert.equal(modSerious.tempDelta, 0);
  assert.ok(modSerious.delayScale <= 1.0);
  assert.equal(modSerious.participationFactor, 1.0);
  assert.ok(modSerious.maxChars >= 200);
});

test('PAD 状态 SQLite 读写与互动耗电持久化', () => {
  const dir = makeTempDir('p1-pad-');
  try {
    const t0 = 1_760_000_000_000;
    const init = readCurrentPad(dir, { now: t0 });
    assert.equal(typeof init.p, 'number');
    const afterImpulse = updatePadState(dir, { dp: 0.3, da: 0.25, dBattery: -12, now: t0 + 1000 });
    assert.ok(afterImpulse.p > init.p);
    assert.ok(afterImpulse.socialBattery < init.socialBattery);

    const afterSend = recordSocialInteraction(dir, { chars: 120, isPrivate: false, now: t0 + 2000 });
    assert.ok(afterSend.socialBattery < afterImpulse.socialBattery, '群聊发言后社交电量应小幅下降');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ================================================================
// 模块 2：表情包 PAD 情感-向量检索引擎 + 后台精标器
// ================================================================

test('表情包本地 5ms 选图：语义×PAD 匹配、30m 强抑制、2h 衰减与低于阈值宁缺毋滥', () => {
  const now = 1_760_000_000_000;
  const entries = [
    {
      id: 'st_happy_1',
      desc: '开心大笑 欢呼庆祝',
      tags: ['开心', '大笑', '庆祝'],
      sceneTags: ['开心', '玩梗', '庆祝'],
      padVector: { p: 0.85, a: 0.75, d: 0.3 },
      lastUsedAt: 0
    },
    {
      id: 'st_happy_2',
      desc: '开心点赞 鼓掌叫好',
      tags: ['开心', '鼓掌', '赞'],
      sceneTags: ['开心', '夸赞', '庆祝'],
      padVector: { p: 0.78, a: 0.65, d: 0.25 },
      lastUsedAt: 0
    },
    {
      id: 'st_sad',
      desc: '委屈抱抱 流泪难过',
      tags: ['委屈', '难过', '哭'],
      sceneTags: ['委屈', '安慰'],
      padVector: { p: -0.65, a: -0.25, d: -0.4 },
      lastUsedAt: 0
    }
  ];

  // 提取 [sticker: intent]
  assert.equal(extractStickerIntent('[sticker: 开心大笑庆祝]'), '开心大笑庆祝');
  assert.equal(extractStickerIntent('普通意图'), '普通意图');

  // 30m 内刚用过的 st_happy_1 应被强抑制，优先选中 st_happy_2
  const recentEntries = entries.map((e) => (e.id === 'st_happy_1' ? { ...e, lastUsedAt: now - 5 * 60_000 } : e));
  const picked = pickStickerByIntent(recentEntries, '开心庆祝', {
    currentPad: { p: 0.75, a: 0.65, d: 0.2 },
    now,
    minScore: 0.35,
    repeatBlockMs: 30 * 60_000,
    repeatDecayMs: 120 * 60_000,
    random: () => 0.01 // 取最高权重的 Top-1
  });
  assert.equal(picked?.entry?.id, 'st_happy_2', '30 分钟内刚用过的同义表情应被强降权防复读');

  // 完全不匹配且低于阈值时返回 entry=null（宁缺毋滥）
  const miss = pickStickerByIntent(entries, '量子力学微分方程推导', {
    currentPad: { p: -0.5, a: -0.8, d: -0.8 },
    now,
    minScore: 0.65
  });
  assert.equal(miss.entry, null, '低于 minScore 时应放弃发送表情');

  // PAD 亲和度同向高于反向
  assert.ok(
    padAffinity({ p: 0.8, a: 0.7, d: 0.2 }, { p: 0.75, a: 0.6, d: 0.1 })
      > padAffinity({ p: 0.8, a: 0.7, d: 0.2 }, { p: -0.7, a: -0.6, d: -0.5 })
  );
  assert.deepEqual(normalizePadVector({ p: 2, a: -2, d: 0.5 }), { p: 1, a: -1, d: 0.5 });
});

test('表情包后台主模型（关闭思考）PAD 精标器断点批处理与精简提示词切换', async () => {
  const saved = [];
  let entries = [
    { id: 's1', desc: '猫咪歪头疑惑', tags: ['疑惑'], usage: '不懂时用', url: 'https://example.com/1.png' },
    { id: 's2', desc: '小狗开心转圈', tags: ['开心'], usage: '高兴时用', url: 'https://example.com/2.png' }
  ];
  let llmCalls = 0;
  const tagger = createStickerPadTagger({
    loadEntries: () => entries,
    saveEntries: (next) => {
      entries = next;
      saved.push(Date.now());
    },
    isBusyFn: () => false,
    chatFn: async () => {
      llmCalls += 1;
      return JSON.stringify([
        { id: 's1', description: '猫咪歪头疑惑', pad: [0.05, 0.25, -0.1], scene_tags: ['疑惑', '追问'] },
        { id: 's2', description: '小狗开心转圈', pad: [0.85, 0.75, 0.2], scene_tags: ['开心', '撒娇'] }
      ]);
    },
    batchSize: 6
  });

  const batchRes = await tagger.tagOneBatch();
  assert.equal(batchRes.done, false);
  assert.equal(batchRes.taggedCount, 2);
  assert.equal(llmCalls, 1);
  assert.equal(entries[0].padTagVersion, STICKER_PAD_TAG_VERSION);
  assert.equal(entries[1].padVector.p, 0.85);
  assert.ok(saved.length >= 1);

  const ctx = buildStickerContext(entries, 10, { vision: true });
  assert.ok(ctx.includes('[sticker:'), '标定过半后提示词应切换为精简 [sticker: 意图] 协议');
});

// ================================================================
// 模块 3：记忆认知动力学（ACT-R + 惊奇度门控 + 双时间轴演化）
// ================================================================

test('ACT-R 幂律激活：核心记忆永不衰减、1 小时间隔巩固去重、自然排序不删记忆', () => {
  const now = 1_760_000_000_000;
  assert.equal(decayRateForMemory({ type: 'rule' }), 0);
  assert.equal(decayRateForMemory({ type: 'episode', source: { origin: 'manual-console' } }), 0);
  assert.ok(decayRateForMemory({ type: 'episode' }) > decayRateForMemory({ type: 'fact' }));

  // 1 小时内重复命中去重，不刷爆激活度
  const s1 = appendSpacedAccess([now - 10 * 60_000], now);
  assert.equal(s1.length, 1, '1 小时内重复命中不得重复累计访问时间戳');
  const s2 = appendSpacedAccess([now - 2 * 3600_000], now);
  assert.equal(s2.length, 2, '间隔超过 1 小时的命中应计入巩固');

  const recentMem = {
    type: 'episode',
    importance: 7,
    createdAt: now - 3600_000,
    updatedAt: now - 3600_000,
    accessTimestamps: [now - 1800_000, now - 7200_000],
    affectArousal: 0.5
  };
  const oldMem = {
    type: 'episode',
    importance: 5,
    createdAt: now - 120 * 86400_000,
    updatedAt: now - 120 * 86400_000,
    accessTimestamps: [now - 120 * 86400_000]
  };
  const aRecent = computeActrActivation(recentMem, now);
  const aOld = computeActrActivation(oldMem, now);
  assert.ok(aRecent.activation > aOld.activation, '近期且多次巩固的记忆激活度应更高');
  assert.equal(aRecent.clarity, 'clear');
});

test('预测编码惊奇度门控：私聊/承诺/纠错必过，群聊低信息量寒暄过滤', () => {
  const trivial = evaluateSalienceGate({
    text: '哈哈哈 确实 笑死',
    isPrivate: false
  });
  assert.equal(trivial.pass, false, '群聊纯水群寒暄应被惊奇度门控拦截');

  const commitment = evaluateSalienceGate({
    text: '以后别叫我小明了，记住我下周去上海出差',
    isPrivate: false
  });
  assert.equal(commitment.pass, true);
  assert.equal(commitment.reason, 'explicit_signal');

  const priv = evaluateSalienceGate({
    text: '晚安',
    isPrivate: true
  });
  assert.equal(priv.pass, true);
  assert.equal(priv.reason, 'private_direct');
});

test('双时间轴演化：新替旧写入 valid_to/invalidated_at、历史查询可回溯、一键恢复不删数据', async () => {
  const dir = makeTempDir('p1-lm-');
  const store = new LivingMemoryStore({ file: path.join(dir, 'living-memory.sqlite') });
  try {
    const oldMem = store.upsertMemory({
      id: 'mem_old_city',
      scopeKey: 'group:10001',
      type: 'fact',
      summary: '阿明目前住在深圳南山',
      content: '阿明说自己住在深圳南山区，每天坐地铁上班',
      entities: ['阿明', '深圳'],
      importance: 0.75
    });
    const newMem = store.upsertMemory({
      id: 'mem_new_city',
      scopeKey: 'group:10001',
      type: 'fact',
      summary: '阿明已经搬家去上海浦东了',
      content: '阿明今年换工作搬家去上海浦东住了',
      entities: ['阿明', '上海'],
      importance: 0.8
    });

    const sup = store.markSuperseded(oldMem.id, newMem.id);
    assert.equal(sup.status, 'superseded');
    assert.ok(sup.validTo > 0 && sup.invalidatedAt > 0, '被替代记忆应写入 validTo 与 invalidatedAt');

    // 默认列表不含已过时，开启 includeHistorical 才包含
    const activeOnly = store.listMemories({ scopeKeys: ['group:10001'] });
    assert.equal(activeOnly.entries.length, 1);
    assert.equal(activeOnly.entries[0].id, newMem.id);
    assert.ok(activeOnly.entries[0].actr && typeof activeOnly.entries[0].actr.activation === 'number');

    const withHist = store.listMemories({ scopeKeys: ['group:10001'], includeHistorical: true });
    assert.equal(withHist.entries.length, 2);

    // 历史查询识别 + Service 召回回溯已过时记忆
    assert.equal(isHistoricalQuery('阿明以前住在哪里？'), true);
    assert.equal(isHistoricalQuery('阿明现在住在哪里？'), false);

    const svc = new LivingMemoryService({ store, config: { recallLimit: 6 } });
    const recallNow = await svc.recall({ scopeKeys: ['group:10001'], query: '阿明住在哪里' });
    assert.ok(recallNow.entries.some((e) => (e.memory?.id || e.id) === newMem.id));
    assert.ok(!recallNow.entries.some((e) => (e.memory?.id || e.id) === oldMem.id), '常态查询不召回已过时旧事实');

    const recallPast = await svc.recall({ scopeKeys: ['group:10001'], query: '阿明以前住在哪里' });
    assert.ok(recallPast.entries.some((e) => (e.memory?.id || e.id) === oldMem.id), '历史回溯查询应自动捞回 superseded 旧事实');

    // 一键恢复（通过 unarchiveMemory / restoreSuperseded）
    const restored = store.unarchiveMemory(oldMem.id);
    assert.equal(restored.status, 'active');
    assert.equal(restored.validTo, 0);
    assert.equal(restored.invalidatedAt, 0);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
