import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  GroupDynamicsTracker,
  detectSeriousContext,
  isBurstSpam,
  isPerfunctoryBackchannel,
  computeChronemicsDelay,
  shouldAbortStaleSend,
  evaluateLiteToM,
  resolveReactionFaceId,
  pickLongToolPlaceholder
} from '../input/agent-app/src/core/group-dynamics.js';

import {
  chunkTextStructured,
  classifyQueryIntent,
  saveLibraries,
  buildIndex,
  ensureLibraryManifests,
  renderKnowledgeShelfPrompt,
  searchWithHyde,
  getLibraryStatus,
  indexPath
} from '../input/agent-app/src/features/knowledge-lib.js';

import { BackgroundKbUpgrader } from '../input/agent-app/src/features/knowledge-upgrade.js';

import {
  assembleWorkingMemory,
  compactRenderedMemoryBlocks,
  formatClarityTag
} from '../input/agent-app/src/memory/working-memory.js';

test('P0-1: 群聊对话粘性衰减、@别人清零与自适应连发防抖', () => {
  const tracker = new GroupDynamicsTracker({ stickyWindowMs: 120_000 });
  const t0 = 1_700_000_000_000;
  tracker.recordBotReply('group:1001', ['80001'], t0);

  // 20s 后同一用户继续发言且未 @ 别人 → 保持高粘性
  const s1 = tracker.evaluateStickiness('group:1001', [{ senderId: '80001', text: '那然后呢' }], { selfId: '99999', now: t0 + 20_000 });
  assert.equal(s1.sticky, true);
  assert.ok(s1.score > 0.6 && s1.score <= 0.95);

  // 超过 120s → 粘性失效
  const s2 = tracker.evaluateStickiness('group:1001', [{ senderId: '80001', text: '还在吗' }], { selfId: '99999', now: t0 + 130_000 });
  assert.equal(s2.sticky, false);

  // 重新激活后如果 @ 了其他群友 → 立刻清零粘性
  tracker.recordBotReply('group:1001', ['80001'], t0 + 200_000);
  const s3 = tracker.evaluateStickiness('group:1001', [{ senderId: '80001', text: '[CQ:at,qq=80002] 你来看下' }], { selfId: '99999', now: t0 + 210_000 });
  assert.equal(s3.sticky, false);
  assert.equal(s3.clearedByOtherMention, true);

  // 自适应连发防抖：极短起手句应延长等待
  const d1 = tracker.adaptiveDebounceMs([{ senderId: '80001', text: '我跟你说', ts: t0 }], { baseDelayMs: 1000, maxWaitMs: 12000, elapsedMs: 0 });
  assert.ok(d1 >= 4000, `expected extended debounce >= 4000, got ${d1}`);

  // 纯复读水群识别
  assert.equal(isBurstSpam([{ senderId: '1', text: '+1' }, { senderId: '2', text: '草哈哈哈' }]), true);
  assert.equal(isBurstSpam([{ senderId: '1', text: '今天下午三点去图书馆吗' }]), false);
});

test('P0-2: 严肃场景自动熔断、三段式对数正态延迟与发前过时中止', () => {
  assert.equal(detectSeriousContext([{ text: '帮我看下这个 TypeError 报错怎么修' }]).serious, true);
  assert.equal(detectSeriousContext([{ text: '哈哈哈哈笑死我了今天吃啥' }]).serious, false);

  const cfg = { enabled: true, replyDelay: { enabled: true, perCharMs: 120, capMs: 8000 } };
  const timing = computeChronemicsDelay({
    bubbleText: '好的我看看这个问题怎么处理',
    bubbleIndex: 0,
    inboundEntries: [{ text: '这是一段很长的消息'.repeat(20) + '[图片]' }],
    isPrivate: true,
    isDirect: true,
    humanizeCfg: cfg,
    random: () => 0.5
  });
  assert.ok(timing.preTypingMs > 500, '第 1 条气泡应包含注意力+阅读的 preTypingMs（此时尚未亮正在输入）');
  assert.ok(timing.typingMs > 300, '应包含真实打字耗时 typingMs');

  const timing2 = computeChronemicsDelay({
    bubbleText: '第二条气泡',
    bubbleIndex: 1,
    humanizeCfg: cfg,
    random: () => 0.5
  });
  assert.equal(timing2.preTypingMs, 0, '后续气泡不再重复计算注意力/阅读延迟');
  assert.ok(timing2.typingMs > 300);

  // 发前过时中止：群聊非直呼且打字期间涌入 4 条新消息 → 中止；私聊/直呼绝不中止
  const fakeStore = {
    recent: () => [
      { ts: 2000, self: false },
      { ts: 3000, self: false },
      { ts: 4000, self: false },
      { ts: 5000, self: false }
    ]
  };
  assert.equal(shouldAbortStaleSend(fakeStore, 'group:1', { sinceTs: 1000, isPrivate: false, isDirect: false }).abort, true);
  assert.equal(shouldAbortStaleSend(fakeStore, 'private:1', { sinceTs: 1000, isPrivate: true, isDirect: true }).abort, false);
  assert.equal(shouldAbortStaleSend(fakeStore, 'group:1', { sinceTs: 1000, isPrivate: false, isDirect: true }).abort, false);
});

test('P0-3: 关闭思考主模型 Lite-ToM 路由（私聊/直呼短路 + 群聊五档动作）', async () => {
  // 私聊与被 @ 绝不调用 Lite-ToM，零延迟直通 FULL_TURN
  let called = 0;
  const directRes = await evaluateLiteToM({
    chatFn: async () => { called += 1; return '{}'; },
    isPrivate: true,
    isDirect: true,
    triggerEntries: [{ senderId: '1', text: '在吗' }]
  });
  assert.equal(directRes.action, 'FULL_TURN');
  assert.equal(called, 0);

  // 群聊未 @ → 调用关闭思考主模型，正确解析 REACTION_ONLY / BACKCHANNEL / venting，且硬拦截“嗯/哦”敷衍词与尊重概率/冷却
  assert.equal(isPerfunctoryBackchannel('嗯'), true);
  assert.equal(isPerfunctoryBackchannel('哦'), true);
  assert.equal(isPerfunctoryBackchannel('行吧'), true);
  assert.equal(isPerfunctoryBackchannel('太离谱了'), false);

  const reactRes = await evaluateLiteToM({
    chatFn: async () => JSON.stringify({
      addressed_to: 'group_open',
      speaker_intent: 'joking',
      social_safety: 'safe',
      recommended_action: 'REACTION_ONLY',
      inferred_need: '发个笑哭就行',
      reaction_emoji: '😂'
    }),
    isPrivate: false,
    isDirect: false,
    reactionOnlyChance: 100,
    random: () => 0.1,
    triggerEntries: [{ senderId: '1', senderName: '小明', text: '刚才走路差点平地摔' }]
  });
  assert.equal(reactRes.action, 'REACTION_ONLY');
  assert.equal(resolveReactionFaceId(reactRes.reactionEmoji), '182');
  assert.ok(pickLongToolPlaceholder(() => 0.1).length >= 3);

  // 模型偷懒返回“嗯”或“哦” → 必须强制降级为 SILENT_ABSORB
  const blockedFiller = await evaluateLiteToM({
    chatFn: async () => JSON.stringify({
      addressed_to: 'group_open',
      speaker_intent: 'sharing_info',
      social_safety: 'safe',
      recommended_action: 'BACKCHANNEL',
      backchannel_text: '嗯'
    }),
    isPrivate: false,
    isDirect: false,
    backchannelChance: 100,
    random: () => 0.01,
    triggerEntries: [{ senderId: '1', senderName: '小明', text: '今天天气还行' }]
  });
  assert.equal(blockedFiller.action, 'SILENT_ABSORB');

  // 非敷衍短语在概率命中且冷却通过时放行一次，紧接着在冷却期内不再放行
  const tracker = new GroupDynamicsTracker();
  const bc1 = await evaluateLiteToM({
    chatFn: async () => JSON.stringify({
      addressed_to: 'group_open',
      speaker_intent: 'joking',
      social_safety: 'safe',
      recommended_action: 'BACKCHANNEL',
      backchannel_text: '太离谱了'
    }),
    chatKey: 'group:888',
    tracker,
    isPrivate: false,
    isDirect: false,
    backchannelChance: 25,
    backchannelCooldownSec: 180,
    random: () => 0.1,
    triggerEntries: [{ senderId: '1', senderName: '小明', text: '刚才走路差点平地摔' }]
  });
  assert.equal(bc1.action, 'BACKCHANNEL');
  assert.equal(bc1.backchannelText, '太离谱了');
  assert.equal(tracker.canBackchannel('group:888', 180_000), false, '微附和后应立刻进入 180s 冷却');
});

test('P0-4: 知识库结构切片、零成本前缀、sha256 增量索引、元认知书架与 HyDE 复查', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-p0-kb-'));
  try {
    const corpusDir = path.join(tmpDir, 'corpus', 'guide');
    fs.mkdirSync(corpusDir, { recursive: true });
    const md = [
      '# 群星 3.14 设定',
      '## 飞升路线',
      '### 虚拟飞升',
      '虚拟飞升适合少球精铺流派，每多一个殖民地会降低全帝国虚拟岗位产出。',
      '',
      '| 殖民地数 | 产出修正 |',
      '| --- | --- |',
      '| 5 球 | +50% |',
      '| 7 球 | 0% |',
      '',
      '```txt',
      'virtual_pop_bonus = max(-0.75, 1.75 - 0.25 * colonies)',
      '```'
    ].join('\n');
    fs.writeFileSync(path.join(corpusDir, 'ascension.md'), md, 'utf8');
    saveLibraries(tmpDir, {
      stellaris: { id: 'stellaris', name: '群星百科', dirs: [corpusDir], exts: ['.md', '.txt'], enabled: true, note: '' }
    });

    const structured = chunkTextStructured(md, { size: 900, libName: '群星百科', source: 'ascension.md' });
    assert.ok(structured.length >= 1);
    assert.ok(structured[0].text.includes('[群星百科 > ascension.md > 群星 3.14 设定 / 飞升路线 / 虚拟飞升]'));
    assert.ok(structured.some((c) => c.text.includes('| 5 球 | +50% |') && c.text.includes('| 7 球 | 0% |')), '表格不应被腰斩');
    assert.ok(structured.some((c) => c.text.includes('virtual_pop_bonus')), '代码块应完整保留');

    // 首次建库 + 二次 sha256 增量跳过
    const b1 = await buildIndex(tmpDir, 'stellaris');
    assert.ok(b1.chunks >= 1);
    const b2 = await buildIndex(tmpDir, 'stellaris');
    assert.equal(b2.incremental, true);
    assert.equal(b2.filesSkipped, 1);

    // 元认知书架目录
    const manifests = ensureLibraryManifests(tmpDir);
    assert.equal(manifests.length, 1);
    const shelf = renderKnowledgeShelfPrompt(tmpDir);
    assert.ok(shelf.includes('群星百科') && shelf.includes('stellaris'));

    // 自适应查询路由分类
    assert.equal(classifyQueryIntent('虚拟飞升 产出修正').kind, 'exact_term');
    assert.equal(classifyQueryIntent('那个少球精铺每次多殖民地还会扣产出的路线叫啥来着').kind, 'colloquial');

    // 低置信度自动触发 1 次关闭思考主模型 HyDE 改写复查
    let hydeCalls = 0;
    const hydeOut = await searchWithHyde(tmpDir, '那个殖民地多了会扣buff的路线叫啥来着', {
      hydeChat: async () => { hydeCalls += 1; return '虚拟飞升 殖民地 产出修正'; },
      lowConfidenceThreshold: 0.9
    });
    assert.equal(hydeCalls, 1);
    assert.equal(hydeOut.stats.hydeUsed, true);
    assert.ok(hydeOut.results.length >= 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-5: 老库影子表后台静默升级铁律（暂停/断点不删旧数据，校验通过后原子切换，缺失源文件原地升级）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-p0-upg-'));
  try {
    // 构造一个“仅有 index.sqlite、磁盘源文件已不存在”的老预建库
    saveLibraries(tmpDir, {
      legacy: { id: 'legacy', name: '旧版预建库', dirs: [path.join(tmpDir, 'missing-dir')], exts: ['.md'], enabled: true, note: '' }
    });
    const p = indexPath(tmpDir);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const db = new DatabaseSync(p);
    db.exec(`
      CREATE TABLE docs(id INTEGER PRIMARY KEY AUTOINCREMENT, lib TEXT NOT NULL, source TEXT NOT NULL, chunk_no INTEGER NOT NULL, text TEXT NOT NULL, UNIQUE(lib, source, chunk_no));
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE VIRTUAL TABLE docs_fts USING fts5(lib UNINDEXED, tokens, tokenize='unicode61');
    `);
    db.prepare('INSERT INTO docs(lib, source, chunk_no, text) VALUES(?,?,?,?)').run(
      'legacy', 'doc1.md', 0,
      '# 标题一\n这是第一份旧资料的正文内容，包含重要数值 42 与完整的背景设定说明，用来验证缺失源文件时的原地聚合、章节摘要生成与影子表安全校验切换机制是否完全按预期工作。'
    );
    db.prepare('INSERT INTO docs(lib, source, chunk_no, text) VALUES(?,?,?,?)').run(
      'legacy', 'doc2.md', 0,
      '# 标题二\n这是第二份旧资料的正文内容，包含关键机制说明、例外条款以及长篇背景描述，用来测试影子表断点续传与全量源覆盖率核验。'
    );
    db.close();

    let sumCalls = 0;
    const upgrader = new BackgroundKbUpgrader({
      dataDir: tmpDir,
      memoryChat: async () => { sumCalls += 1; return '该文档说明了旧资料的核心设定与数值机制'; }
    });
    const res = await upgrader.upgradeLibraryShadow(
      { id: 'legacy', name: '旧版预建库', dirs: [path.join(tmpDir, 'missing-dir')], exts: ['.md'] },
      { chapterSummary: true, yieldMs: 0 }
    );
    assert.equal(res.status, 'completed');
    assert.equal(res.sources, 2);
    assert.ok(sumCalls >= 1);

    const db2 = new DatabaseSync(p, { readOnly: true });
    const rows = db2.prepare('SELECT source, text FROM docs WHERE lib=? ORDER BY source').all('legacy');
    const stageLeft = db2.prepare('SELECT COUNT(*) AS n FROM docs_stage WHERE lib=?').get('legacy').n;
    db2.close();
    assert.equal(rows.length, 2);
    assert.equal(stageLeft, 0, '原子切换后应清理该库影子表');
    assert.ok(rows[0].text.includes('[旧版预建库 > doc1.md > 标题一]'), '缺失源文件时应原地补齐结构前缀');
    assert.ok(rows[0].text.includes('主题：'), '应写入章节摘要前缀');

    const st = getLibraryStatus(tmpDir);
    assert.equal(st.upgradeStates.legacy.status, 'completed');
    assert.ok(st.manifests.legacy.summaryText.length > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-6: 统一工作记忆硬 Token 预算、清晰度标注与群聊私聊隐私 100% 硬拦截', () => {
  const now = 1_700_000_000_000;
  assert.equal(formatClarityTag({ importance: 0.9, ageDays: 90 }), '[清晰记得]');
  assert.ok(formatClarityTag({ importance: 0.4, ageDays: 90 }).includes('隐约记得'));

  const wm = assembleWorkingMemory({
    chatKey: 'group:12345',
    maxTokens: 120,
    hidePrivateInGroup: true,
    now,
    candidates: [
      { category: 'impression', text: '私聊里告诉过你的绝对秘密：他准备跳槽', scopeKey: 'private:888', score: 0.99, importance: 0.95, updatedAt: now },
      { category: 'impression', text: '群里大家都知道他爱玩群星', scopeKey: 'group:12345', score: 0.85, importance: 0.8, updatedAt: now - 2 * 86_400_000 },
      { category: 'episode', text: '三个月前大家讨论过一次老版本配装', scopeKey: 'group:12345', score: 0.65, importance: 0.4, updatedAt: now - 95 * 86_400_000 },
      { category: 'episode', text: '这是一条很长会被预算截掉的冗余历史细节'.repeat(20), scopeKey: 'group:12345', score: 0.2, importance: 0.2, updatedAt: now - 120 * 86_400_000 }
    ]
  });
  assert.equal(wm.blockedPrivateCount, 1, '群聊必须 100% 硬拦截 private: 来源记忆');
  assert.equal(wm.text.includes('跳槽'), false);
  assert.ok(wm.text.includes('[清晰记得][来源: 本群]'));
  assert.ok(wm.usedTokens <= 120, `expected usedTokens <= 120, got ${wm.usedTokens}`);

  const compact = compactRenderedMemoryBlocks({
    chatKey: 'group:12345',
    maxTokens: 200,
    blocks: [
      { category: 'impression', text: '【记忆】\n- 小明喜欢猫\n- 小红正在学写代码', scopeKey: 'group:12345' },
      { category: 'living', text: '[来源: 私聊] 绝不可泄漏的私聊内容', scopeKey: 'private:999' }
    ]
  });
  assert.equal(compact.blockedPrivateCount, 1);
  assert.equal(compact.text.includes('绝不可泄漏'), false);
  assert.ok(compact.text.includes('小明喜欢猫'));
});
