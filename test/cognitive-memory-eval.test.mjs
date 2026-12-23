/**
 * [layer: core-bot] P2 第三阶段离线认知回归评测基准（docs/2026-12-01-拟人化P2第三阶段需求对齐与实施架构报告.md）：
 * 1. 多跳联想 Recall@5（纯 Node 内存稀疏图 + HippoRAG 个性化 PageRank，跨越 2 跳实体链接召回）
 * 2. 跨群 / 私聊隐私 100% 零泄漏率（PPR 图扩散、A-MEM 双向链接、主动牵挂均严守 scope_key）
 * 3. 双时间轴演进准确率（新替旧后现行查询返回新事实、历史追问追溯 valid_to 旧事实）
 * 4. 统一后台生活流（≤80 字真实动作 + 状态推演）与克制主动性（熟人亲密度 ≥45 牵挂闭环 + 每日上限 + 休眠禁发）
 * 5. 精力驱动睡眠巩固 + A-MEM 双向链接 + kb_usage_log 高频查后内化 + 老记忆断点回填（含暂停与聊天让路）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LivingMemoryService } from '../input/agent-app/src/living-memory/service.js';
import { runKgBackfillStep, getKgBackfillStatus, setKgBackfillStatus } from '../input/agent-app/src/living-memory/memory-kg.js';
import { runSleepConsolidation, shouldTriggerSleepConsolidation, getSleepStatus, getMemoryLinks } from '../input/agent-app/src/living-memory/sleep-consolidator.js';
import { recordLifeEvent, currentActivitySlice } from '../input/agent-app/src/memory/life-stream.js';
import { pickCommitmentFollowup, pickInterestShare, markProactiveV2Sent } from '../input/agent-app/src/core/proactive-v2.js';
import { buildIndex, searchWithHyde, recordKbUsage, listInternalizationCandidates } from '../input/agent-app/src/features/knowledge-lib.js';

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('E1 多跳联想 Recall@5：HippoRAG 稀疏图 PPR 从查询实体经两跳命中无共享词记忆', async () => {
  const dir = mkTempDir('p2-eval-kg-');
  const svc = new LivingMemoryService({ file: path.join(dir, 'lm.sqlite') });
  try {
    // 记忆 1（直接命中 A->B）：群友「老林」开了「海风咖啡馆」
    await svc.upsertMemory({
      id: 'm1',
      scopeKey: 'group:1001',
      type: 'fact',
      summary: '老林最近在海边开了一家海风咖啡馆',
      content: '群友老林开的店叫海风咖啡馆',
      entities: ['老林', '海风咖啡馆'],
      relations: [{ source: '老林', predicate: '开设', target: '海风咖啡馆' }],
      importance: 7
    });
    // 记忆 2（桥接边 B->C）：海风咖啡馆养了一只叫「煤球」的橘猫
    await svc.upsertMemory({
      id: 'm2',
      scopeKey: 'group:1001',
      type: 'fact',
      summary: '海风咖啡馆门口常驻一只名叫煤球的橘猫',
      content: '海风咖啡馆招牌宠物的名字是煤球',
      entities: ['海风咖啡馆', '煤球'],
      relations: [{ source: '海风咖啡馆', predicate: '养了', target: '煤球' }],
      importance: 6
    });
    // 记忆 3（第 2 跳目标 C->D）：查询词只问「老林」，目标卡「煤球最爱吃冻干鱼干」字面完全不含「老林」与「咖啡」
    await svc.upsertMemory({
      id: 'm3',
      scopeKey: 'group:1001',
      type: 'preference',
      summary: '小家伙最偏爱冻干小鱼干当加餐',
      content: '每次都要喂冻干小鱼干才能抱起来撸',
      entities: ['煤球', '冻干小鱼干'],
      relations: [{ source: '煤球', predicate: '爱吃', target: '冻干小鱼干' }],
      importance: 8
    });

    const res = await svc.recall({ scopeKeys: ['group:1001'], query: '老林那家店怎么样', limit: 5, semantic: false });
    const ids = res.entries.map((e) => e.id);
    assert.ok(ids.includes('m1'), '直连节点应进 Top-5');
    assert.ok(ids.includes('m2'), '一跳节点应进 Top-5');
    assert.ok(ids.includes('m3'), '两跳联想节点（老林→海风咖啡馆→煤球→冻干小鱼干）必须进入 Recall@5');
  } finally {
    svc.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E2 跨群/私聊隐私 100% 零泄漏：PPR 图谱扩散与 A-MEM 链接绝不穿透 private 到 group', async () => {
  const dir = mkTempDir('p2-eval-priv-');
  const svc = new LivingMemoryService({ file: path.join(dir, 'lm.sqlite') });
  try {
    // 群里也出现共同实体「蓝鲸项目」
    await svc.upsertMemory({
      id: 'g1',
      scopeKey: 'group:2002',
      type: 'project',
      summary: '群友在讨论蓝鲸项目开源进展',
      content: '蓝鲸项目这周发新版',
      entities: ['蓝鲸项目'],
      relations: [{ source: '蓝鲸项目', predicate: '节点', target: '开源发布' }],
      importance: 6
    });
    // 私聊秘密连接了「蓝鲸项目」→「核心密钥审计问题」
    await svc.upsertMemory({
      id: 'p1',
      scopeKey: 'private:9999',
      type: 'fact',
      summary: '私聊绝密：蓝鲸项目内部代号虎鲸以及私人安排',
      content: '仅私聊可见的私人事实',
      entities: ['蓝鲸项目', '虎鲸'],
      relations: [{ source: '蓝鲸项目', predicate: '私下代号', target: '虎鲸' }],
      importance: 9
    });

    const groupRecall = await svc.recall({ scopeKeys: ['group:2002'], query: '蓝鲸项目虎鲸', limit: 10, semantic: false });
    assert.equal(groupRecall.entries.some((e) => e.scopeKey === 'private:9999'), false, '群聊绝不允许召回 private 记忆');

    // 私聊作用域自己可以正常召回
    const privRecall = await svc.recall({ scopeKeys: ['private:9999'], query: '蓝鲸项目', limit: 5, semantic: false });
    assert.ok(privRecall.entries.some((e) => e.id === 'p1'));
  } finally {
    svc.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E3 双时间轴演化准确率：新替旧后常规问法返现行卡，追问去年可追溯旧卡', async () => {
  const dir = mkTempDir('p2-eval-bitemp-');
  const svc = new LivingMemoryService({ file: path.join(dir, 'lm.sqlite') });
  try {
    await svc.upsertMemory({
      id: 'old_city',
      scopeKey: 'group:3003',
      type: 'profile',
      summary: '阿明目前居住在深圳南山',
      content: '阿明工作城市是深圳',
      entities: ['阿明', '深圳'],
      importance: 7
    });
    await svc.upsertMemory({
      id: 'new_city',
      scopeKey: 'group:3003',
      type: 'profile',
      summary: '阿明搬家到上海浦东工作了',
      content: '阿明现在常驻上海浦东',
      entities: ['阿明', '上海'],
      importance: 8
    });

    const current = await svc.recall({ scopeKeys: ['group:3003'], query: '阿明现在住哪个城市', limit: 3, semantic: false });
    assert.equal(current.entries[0]?.id, 'new_city', '常规查询优先命中新事实');

    const hist = await svc.recall({ scopeKeys: ['group:3003'], query: '阿明以前最早在深圳住过吗', limit: 5, semantic: false });
    assert.ok(hist.entries.some((e) => e.id === 'old_city'), '追问历史必须可追溯已被替换的旧事实');
  } finally {
    svc.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E4 统一生活流（≤80字不编造）与克制主动性（熟人群≥45牵挂闭环+每日上限）', async () => {
  const dir = mkTempDir('p2-eval-life-');
  try {
    const t0 = Date.UTC(2026, 11, 1, 14, 0, 0);
    // 1. 无外部动作时只推演客观精力状态，不编造虚假外出
    const idleSlice = currentActivitySlice(dir, {
      now: t0,
      moodState: { energy: 18, pad: { sleepPressure: 0.80, socialBattery: 60 }, sleeping: false },
      sync: false
    });
    assert.equal(idleSlice.hasRealEvent, false);
    assert.ok(idleSlice.slice.length <= 80);
    assert.ok(/犯困|歇/.test(idleSlice.slice));

    // 2. 写入真实 B 站浏览动作
    recordLifeEvent(dir, {
      kind: 'bili_browse',
      source: 'bilibili',
      title: '群星 3.14 飞升路线全解析',
      refId: 'bv123',
      at: t0 - 10 * 60_000
    });
    const realSlice = currentActivitySlice(dir, { now: t0, sync: false });
    assert.equal(realSlice.hasRealEvent, true);
    assert.ok(realSlice.slice.includes('群星') && realSlice.slice.length <= 80);

    // 3. 克制主动牵挂：低亲密度（20 < 45）被拦截；高亲密度（60 >= 45）触发 1 次后受每日配额拦截
    const mems = [
      { id: 'c_low', scopeKey: 'group:111', type: 'commitment', status: 'active', summary: '周三要去医院复查发烧', createdAt: t0 - 20 * 3600_000 },
      { id: 'c_ok', scopeKey: 'group:222', type: 'commitment', status: 'active', summary: '周四有场重要面试', createdAt: t0 - 20 * 3600_000 }
    ];
    const picked = pickCommitmentFollowup({
      dataDir: dir,
      memories: mems,
      intimacyOf: (ck) => (ck === 'group:222' ? 60 : 20),
      cfg: { proactive: { careEnabled: true, minGroupIntimacy: 45, dailyCapPerChat: 1 } },
      now: t0
    });
    assert.equal(picked?.chatKey, 'group:222');
    assert.equal(picked?.refId, 'c_ok');

    markProactiveV2Sent(dir, { chatKey: 'group:222', kind: 'care', refId: 'c_ok', now: t0 });
    const blockedByCap = pickCommitmentFollowup({
      dataDir: dir,
      memories: [{ id: 'c_ok2', scopeKey: 'group:222', type: 'commitment', status: 'active', summary: '明天考驾照', createdAt: t0 - 20 * 3600_000 }],
      intimacyOf: () => 80,
      cfg: { proactive: { careEnabled: true, minGroupIntimacy: 45, dailyCapPerChat: 1 } },
      now: t0 + 60_000
    });
    assert.equal(blockedByCap, null, '单群每日主动牵挂上限 1 次必须拦截二次打扰');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E5 老记忆断点图谱回填（含聊天高优让路）、精力驱动睡眠巩固（A-MEM）与 kb_usage_log 查后内化', async () => {
  const dir = mkTempDir('p2-eval-sleep-');
  const kbCorpus = path.join(dir, 'corpus');
  fs.mkdirSync(kbCorpus, { recursive: true });
  fs.writeFileSync(path.join(kbCorpus, 'lore.md'), '# 星海帝国\n\n## 理想城建造条件\n需要解锁生态建筑学科技与巨构工程前置，并消耗 20000 合金。', 'utf8');
  fs.mkdirSync(path.join(dir, 'knowledge-lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'knowledge-lib', 'libraries.json'), JSON.stringify({
    version: 1,
    libraries: { stellaris: { name: '群星资料库', dirs: [kbCorpus], exts: ['.md'], enabled: true } }
  }), 'utf8');

  const svc = new LivingMemoryService({ file: path.join(dir, 'lm.sqlite') });
  try {
    // 1. 直接在数据库插入老记忆（模拟既有 1850 条尚未建图的记忆）+ 近期情景
    for (let i = 1; i <= 3; i += 1) {
      await svc.upsertMemory({
        id: `ep_${i}`,
        scopeKey: 'group:5005',
        type: 'episode',
        summary: `昨晚群里阿呆和阿花连续讨论了猫粮与除毛刷评测第${i}次`,
        content: `关于猫粮和除毛刷的第${i}轮讨论`,
        entities: ['阿呆', '猫粮'],
        relations: i === 1 ? [] : [{ source: '阿呆', predicate: '关注', target: '猫粮' }],
        importance: 5
      });
    }
    // 清除 ep_1 边以模拟无图谱老记忆
    svc.store.db.prepare("DELETE FROM memory_kg_edges WHERE memory_id = 'ep_1'").run();

    // 验证聊天忙碌时高优让路
    const yielded = await runKgBackfillStep({ store: svc.store, isBusyFn: () => true });
    assert.equal(yielded.busyYielded, true);

    // 验证暂停恢复控制
    setKgBackfillStatus(svc.store.db, 'paused');
    const pausedRes = await runKgBackfillStep({ store: svc.store, isBusyFn: () => false });
    assert.equal(pausedRes.paused, true);

    setKgBackfillStatus(svc.store.db, 'idle');
    const doneRes = await runKgBackfillStep({ store: svc.store, isBusyFn: () => false, batchSize: 4, maxBatches: 2 });
    assert.ok(doneRes.processed >= 1);
    assert.ok(getKgBackfillStatus(svc.store.db).edgeMemories >= 3);

    // 2. 知识库检索记录 + 高频查后内化 + HyDE 抗幻觉
    await buildIndex(dir, 'stellaris');
    const hitRes = await searchWithHyde(dir, '理想城建造条件', { limit: 3 });
    assert.ok(hitRes.results.length >= 1);
    recordKbUsage(dir, hitRes.results, { chatKey: 'group:5005', query: '理想城建造条件' });
    recordKbUsage(dir, hitRes.results, { chatKey: 'group:5005', query: '理想城建造条件' });
    const internalizeCands = listInternalizationCandidates(dir, { minHits: 2, windowDays: 7 });
    assert.ok(internalizeCands.length >= 1, '7天内命中 ≥2 次知识点应进入查后内化候选');

    // 低置信度无依据提问应标 lowConfidence（抗幻觉校准）
    const missRes = await searchWithHyde(dir, '量子超光速外星火锅配料表不存在词', { limit: 3 });
    assert.equal(missRes.stats.lowConfidence, true);

    // 3. 精力系统触发判定 + 执行睡眠巩固（含 A-MEM 双向链接与查后内化）
    assert.equal(shouldTriggerSleepConsolidation({ db: svc.store.db, moodState: { pad: { sleepStress: 0.2 }, energy: 90 } }).trigger, false);
    assert.equal(shouldTriggerSleepConsolidation({ db: svc.store.db, moodState: { pad: { sleepStress: 0.75 }, energy: 25 } }).trigger, true);

    const mockSleepChat = async () => ({
      message: {
        content: JSON.stringify({
          abstracts: [{
            type: 'preference',
            summary: '阿呆和群友最近集中关注高性价比猫粮与除毛刷',
            content: '经过多轮讨论总结的宠物用品偏好',
            entities: ['阿呆', '猫粮'],
            relations: [{ source: '阿呆', predicate: '偏好讨论', target: '猫粮' }],
            importance: 7
          }],
          links: [{ src: 'ep_1', dst: 'ep_2', rationale: '同一主题连续讨论' }]
        })
      }
    });

    const sleepOut = await runSleepConsolidation({
      store: svc.store,
      service: svc,
      dataDir: dir,
      chatCompletionFn: mockSleepChat,
      kbInternalizeCandidates: internalizeCands,
      manual: false
    });
    assert.equal(sleepOut.ok, true);
    assert.ok(sleepOut.stats.abstractedCards >= 1);
    assert.ok(sleepOut.stats.linksCreated >= 2, 'A-MEM 必须建立双向链接');
    assert.ok(sleepOut.stats.kbInternalized >= 1, '高频知识点应沉淀进 living-memory');

    const links = getMemoryLinks(svc.store.db, 'ep_1', { scopeKeys: ['group:5005'] });
    assert.ok(links.length >= 1);
    assert.equal(getSleepStatus(svc.store.db).runsToday, 1);

    // 当日已自动巩固 1 次后，同日不再重复触发
    assert.equal(
      shouldTriggerSleepConsolidation({ db: svc.store.db, moodState: { pad: { sleepStress: 0.9 }, sleeping: true } }).reason,
      'daily_cap_reached'
    );
  } finally {
    svc.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
