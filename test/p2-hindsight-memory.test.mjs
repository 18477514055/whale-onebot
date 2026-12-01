// 第三阶段（P2）全链路回归测试：
// 1. 跨平台账号/会话标识（QQ 向下兼容 + B站/抖音隔离）
// 2. 共用三层语义检索引擎（离线轻量 WZVEC001 向量包读写与推理 + 中文近义词扩展）
// 3. 6 维立体人物画像（分级省钱硬闸门 + 自动新替旧留痕 + 一键恢复）
// 4. 人物印象纯 SQLite 语义向量同步、近义词召回与巩固计数
// 5. LivingMemory 自动新替旧 + 实体图谱一跳扩散 + 巩固计数 + 一键恢复
// 6. 多文件导入知识库（立刻带事务+FTS5 建索引）与导入记忆库（后台队列消化）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeActorId, platformOfActor, normalizeChatKey, samePlatform, formatActorBadge } from '../input/agent-app/src/core/actor-id.js';
import {
  offlineModelPath, writeOfflineVectorPack, embedTexts, semanticEngineStatus, expandSemanticTerms
} from '../input/agent-app/src/core/semantic-engine.js';
import {
  shouldUpdatePersonProfile, upsertPersonProfile, getPersonProfile,
  listSupersededHistory, restoreSupersededHistory, formatProfileLines, closePersonProfileDb
} from '../input/agent-app/src/memory/person-profiles.js';
import {
  syncImpressionsAsync, searchPersonImpressions, impressionVectorStats, closeImpressionVectorDb
} from '../input/agent-app/src/memory/impression-vectors.js';
import { LivingMemoryService } from '../input/agent-app/src/living-memory/service.js';
import { importFilesToKnowledge, enqueueMemoryImport, listMemoryImportJobs } from '../input/agent-app/src/features/file-import.js';
import { recordEvent, closeIntimacyEventDb } from '../input/agent-app/src/features/intimacy-events.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-p2-test-'));
let passed = 0;

function check(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}

async function checkAsync(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}

try {
  check('跨平台 actor-id / chatKey 归一化与平台默认隔离', () => {
    assert.equal(normalizeActorId('100000002'), '100000002');
    assert.equal(normalizeActorId('qq:100000002'), '100000002');
    assert.equal(normalizeActorId('bili:123456'), 'bilibili:123456');
    assert.equal(normalizeActorId('dy:MS4wLjAB_abc'), 'douyin:MS4wLjAB_abc');
    assert.equal(platformOfActor('bilibili:123456'), 'bilibili');
    assert.equal(samePlatform('100000002', 'bilibili:123456'), false);
    assert.equal(normalizeChatKey('bilibili:dm:123456'), 'bilibili:dm:123456');
    assert.equal(normalizeChatKey('douyin:comment:999'), 'douyin:comment:999');
    assert.equal(formatActorBadge('bilibili:123456'), 'B站 · 123456');

    // 跨平台亲密度事件落库不报“不是有效 QQ 号”
    const evBili = recordEvent(tmpDir, { uin: 'bili:123456', chatKey: 'bilibili:dm:123456', kind: 'praise', note: 'B站夸奖' });
    assert.equal(evBili.ok, true, 'B站用户应能正常记入亲密度事件库');
  });

  await checkAsync('三层语义引擎：离线轻量 WZVEC001 包写入/推理 + 中文近义词扩展', async () => {
    const extras = expandSemanticTerms('我家毛孩子生病了');
    assert.ok(extras.includes('猫') || extras.includes('猫咪'), `近义词扩展应含猫，实际=${JSON.stringify(extras)}`);

    // 写入迷你离线轻量中文向量包并测试第 2 层纯 JS 毫秒推理
    const packPath = offlineModelPath(tmpDir);
    const meta = writeOfflineVectorPack(packPath, {
      dim: 16,
      entries: [
        ['猫咪', [1, 0.8, 0.2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
        ['毛孩子', [0.95, 0.85, 0.15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
        ['显卡', [0, 0, 0, 0, 1, 0.9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]]
      ]
    });
    assert.ok(meta.bytes > 16 && meta.sha256.length === 64);

    const status = semanticEngineStatus(tmpDir);
    assert.equal(status.offline.installed, true);
    assert.equal(status.offline.dim, 16);

    const res = await embedTexts(['我家毛孩子'], { dataDir: tmpDir, preferOffline: true });
    assert.ok(res && res.vectors[0] && res.vectors[0].length === 16, '离线向量包应直接产出 16 维向量');
  });

  check('6 维立体人物画像：省钱硬闸门 + 自动新替旧留痕 + 一键恢复', () => {
    // 路人（<15 句）拦截
    assert.equal(shouldUpdatePersonProfile(tmpDir, '100001', 10).allow, false);
    // 常客（>=15 句）放行
    assert.equal(shouldUpdatePersonProfile(tmpDir, '100001', 18).allow, true);

    const r1 = upsertPersonProfile(tmpDir, {
      actorId: '100001',
      displayName: '阿明',
      dimensions: {
        identity: '在深圳上班的后端工程师',
        boundaries: '喜欢直接说重点，讨厌被剧透'
      },
      msgCountAtUpdate: 18
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.supersededCount, 0);

    // 增量闸门：只新说了 2 句（18 -> 20）不重复烧 LLM
    assert.equal(shouldUpdatePersonProfile(tmpDir, '100001', 20).allow, false);
    // 新说了 6 句（18 -> 24）放行
    assert.equal(shouldUpdatePersonProfile(tmpDir, '100001', 24).allow, true);

    // 搬家到上海 ⇒ 自动新替旧留痕
    const r2 = upsertPersonProfile(tmpDir, {
      actorId: '100001',
      dimensions: { identity: '刚搬去上海工作的后端工程师' },
      msgCountAtUpdate: 24
    });
    assert.equal(r2.supersededCount, 1);
    const prof = getPersonProfile(tmpDir, '100001');
    assert.equal(prof.dimensions.identity, '刚搬去上海工作的后端工程师');
    assert.ok(formatProfileLines(prof).some((l) => l.includes('沟通偏好与雷点边界')));

    const hist = listSupersededHistory(tmpDir, { actorId: '100001' });
    assert.equal(hist.length, 1);
    assert.equal(hist[0].oldValue, '在深圳上班的后端工程师');

    // 一键恢复旧记录
    const restored = restoreSupersededHistory(tmpDir, hist[0].id);
    assert.equal(restored.ok, true);
    assert.equal(getPersonProfile(tmpDir, '100001').dimensions.identity, '在深圳上班的后端工程师');
  });

  await checkAsync('人物印象纯 SQLite 语义向量同步 + 离线语义联想 + 命中巩固计数', async () => {
    const s = await syncImpressionsAsync(tmpDir, [
      { actorId: '100001', content: '家里养了一只叫布丁的猫咪', origin: 'manual' },
      { actorId: '100001', content: '最近在看 4090 显卡装机', origin: 'model' }
    ], { preferOffline: true });
    assert.equal(s.ok, true);
    assert.equal(s.vectorized, 2);

    // 用“毛孩子”搜“猫咪”：靠离线向量+近义词应把猫咪排第一
    const hits = await searchPersonImpressions('100001', '毛孩子', { dataDir: tmpDir, limit: 2, preferOffline: true });
    assert.ok(hits.length >= 1);
    assert.ok(hits[0].content.includes('猫咪'), `期望命中猫咪，实际=${hits[0].content}`);

    // 第二次查询验证巩固计数 +1
    const hits2 = await searchPersonImpressions('100001', '毛孩子', { dataDir: tmpDir, limit: 2, preferOffline: true });
    assert.ok(hits2[0].recallCount >= 1, '命中后 recall_count 应自动 +1');

    const st = impressionVectorStats(tmpDir);
    assert.equal(st.ready, 2);
  });

  await checkAsync('LivingMemory：自动新替旧 + 实体图谱一跳扩散 + 巩固计数 + 一键恢复', async () => {
    const lmDb = path.join(tmpDir, 'lm.sqlite');
    const svc = new LivingMemoryService({ file: lmDb, embeddingConfig: { enabled: false } });
    try {
      const m1 = await svc.upsertMemory({
        scopeKey: 'group:10001',
        type: 'fact',
        summary: '阿明目前住在深圳南山区',
        content: '阿明说自己目前住在深圳南山区上班',
        entities: ['阿明', '深圳'],
        importance: 7
      });
      // 相关联的实体卡片（通过“阿明”图谱关联）
      await svc.upsertMemory({
        scopeKey: 'group:10001',
        type: 'commitment',
        summary: '周五晚上和阿明一起开黑群星',
        content: '大家约好周五晚上和阿明一起打群星联机',
        entities: ['阿明', '群星'],
        relations: [{ source: '阿明', predicate: '约好一起玩', target: '群星' }],
        importance: 8
      });
      // 状态变化：搬去上海 ⇒ 旧卡 m1 自动标 superseded
      const m2 = await svc.upsertMemory({
        scopeKey: 'group:10001',
        type: 'fact',
        summary: '阿明目前住在上海浦东区',
        content: '阿明说自己刚搬家，目前住在上海浦东区上班',
        entities: ['阿明', '上海'],
        importance: 8
      });
      assert.equal(svc.store.getMemory(m1.id).status, 'superseded', '旧居住地卡片应自动标为 superseded');
      assert.equal(svc.store.getMemory(m1.id).supersededBy, m2.id);

      // 查上海浦东 ⇒ 顺带通过“阿明”实体图谱扩散出“群星”约定卡，且命中后 recall_count > 0
      const rec = await svc.recall({ scopeKeys: ['group:10001'], query: '上海浦东', limit: 6, semantic: false });
      assert.ok(rec.entries.some((e) => e.id === m2.id));
      assert.ok(rec.entries.some((e) => e.summary.includes('群星')), '应通过实体图谱一跳扩散召回关联约定卡');
      assert.ok(svc.store.getMemory(m2.id).recallCount >= 1);

      // 手机端一键恢复旧卡
      const restored = svc.restoreSuperseded(m1.id);
      assert.equal(restored.status, 'active');
    } finally {
      svc.store.close();
    }
  });

  await checkAsync('多文件导入知识库（立刻 FTS5 建索引）与导入记忆库（后台队列）', async () => {
    const kbRes = await importFilesToKnowledge(tmpDir, {
      libName: '群规测试库',
      files: [
        { name: 'rules.md', content: '# 本群规定\n\n禁止深夜刷屏发广告，违者禁言一小时。' },
        { name: 'faq.txt', content: '群活动每周五晚上八点准时开始。' }
      ]
    });
    assert.equal(kbRes.ok, true);
    assert.equal(kbRes.filesWritten, 2);
    assert.equal(kbRes.indexResult.fts, true);
    assert.ok(kbRes.indexResult.chunks >= 2);

    const memRes = enqueueMemoryImport(tmpDir, {
      mode: 'profile',
      targetActorId: '100001',
      files: [{ name: 'profile.txt', content: '阿明是个夜猫子\n特别喜欢喝冰美式' }]
    });
    assert.equal(memRes.ok, true);
    await new Promise((r) => setTimeout(r, 80));
    const jobs = listMemoryImportJobs(tmpDir);
    assert.ok(jobs.length >= 1 && jobs[0].status === 'done', `后台导入任务应完成，实际=${JSON.stringify(jobs[0])}`);
  });

  console.log(`\nALL_P2_HINDSIGHT_TESTS_PASS (${passed}/${passed})`);
} finally {
  closePersonProfileDb();
  closeImpressionVectorDb();
  closeIntimacyEventDb();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
