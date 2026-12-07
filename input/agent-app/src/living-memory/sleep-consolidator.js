/**
 * [layer: core-bot] P2 精力系统驱动的睡眠期离线巩固 + A-MEM 双向链接演化 + 查后内化飞轮：
 * - 绑定 mood-engine 的睡眠压力 S / 休眠态触发（而非固定钟点），默认每日最多 1 次（次数与阈值可配）；
 * - 情景 → 语义抽象（关闭思考主模型）+ A-MEM 同域双向链接演化 + 软老化降权（绝不物理删除老记忆）；
 * - 消费 kb_usage_log 高频命中与 B 站科普摘要，沉淀带 source_ref 的可溯源/可撤回语义卡，并写入生活流。
 */
import { asText, clampInt, now, parseJson, uuid } from './util.js';
import { syncEdgesForMemory } from './memory-kg.js';
import { recordLifeEvent } from '../memory/life-stream.js';
import { runSleepBehaviorReview } from '../learning/self-learning.js';
const cleanText = (v, n) => asText(String(v ?? '').replace(/\s+/g, ' ').trim(), n);

function localDay(ts = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(ts));
}

export function ensureSleepTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_links (
      id TEXT PRIMARY KEY,
      scope_key TEXT NOT NULL,
      src_id TEXT NOT NULL,
      dst_id TEXT NOT NULL,
      link_type TEXT NOT NULL DEFAULT 'related',
      rationale TEXT NOT NULL DEFAULT '',
      weight REAL NOT NULL DEFAULT 1.0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mem_links_src ON memory_links(scope_key, src_id);
    CREATE INDEX IF NOT EXISTS idx_mem_links_dst ON memory_links(scope_key, dst_id);

    CREATE TABLE IF NOT EXISTS sleep_consolidations (
      id TEXT PRIMARY KEY,
      day_key TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'auto',
      status TEXT NOT NULL DEFAULT 'ok',
      summary TEXT NOT NULL DEFAULT '',
      stats_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sleep_cons_day ON sleep_consolidations(day_key, created_at DESC);
  `);
}

/** 建立同域 A-MEM 双向链接（src <-> dst，结构性禁止跨私聊/跨群建边）。 */
export function recordBidirectionalLink(db, {
  scopeKey,
  srcId,
  dstId,
  linkType = 'amem_related',
  rationale = '',
  weight = 1.0
} = {}) {
  if (!db || !scopeKey || !srcId || !dstId || srcId === dstId) return 0;
  ensureSleepTables(db);
  const scope = asText(scopeKey, 100);
  const a = asText(srcId, 100);
  const b = asText(dstId, 100);
  // 校验两端记忆确属同 scope，防止任何越界链接
  const mA = db.prepare('SELECT scope_key FROM memories WHERE id = ?').get(a);
  const mB = db.prepare('SELECT scope_key FROM memories WHERE id = ?').get(b);
  if (!mA || !mB || mA.scope_key !== scope || mB.scope_key !== scope) return 0;

  const exists = db.prepare('SELECT id FROM memory_links WHERE scope_key = ? AND src_id = ? AND dst_id = ? LIMIT 1');
  const ins = db.prepare(`
    INSERT INTO memory_links (id, scope_key, src_id, dst_id, link_type, rationale, weight, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const ts = now();
  const cleanRat = cleanText(rationale, 240);
  const w = Math.max(0.1, Math.min(5, Number(weight) || 1.0));
  let added = 0;
  if (!exists.get(scope, a, b)) {
    ins.run(uuid(), scope, a, b, cleanText(linkType, 40) || 'amem_related', cleanRat, w, ts);
    added += 1;
  }
  if (!exists.get(scope, b, a)) {
    ins.run(uuid(), scope, b, a, cleanText(linkType, 40) || 'amem_related', cleanRat, w, ts);
    added += 1;
  }
  return added;
}

export function getMemoryLinks(db, memoryId, { scopeKeys = [] } = {}) {
  if (!db || !memoryId) return [];
  ensureSleepTables(db);
  const scopes = [...new Set((Array.isArray(scopeKeys) ? scopeKeys : []).map((s) => asText(s, 100)).filter(Boolean))];
  if (!scopes.length) return [];
  const rows = db.prepare(`
    SELECT l.*, m.summary AS target_summary, m.type AS target_type, m.status AS target_status
    FROM memory_links l
    JOIN memories m ON m.id = l.dst_id
    WHERE l.src_id = ? AND l.scope_key IN (${scopes.map(() => '?').join(', ')})
      AND m.scope_key IN (${scopes.map(() => '?').join(', ')})
    ORDER BY l.weight DESC, l.created_at DESC LIMIT 20
  `).all(asText(memoryId, 100), ...scopes, ...scopes);
  return rows.map((r) => ({
    id: r.id,
    targetId: r.dst_id,
    linkType: r.link_type,
    rationale: r.rationale,
    weight: Number(r.weight) || 1,
    targetSummary: r.target_summary,
    targetType: r.target_type,
    targetStatus: r.target_status
  }));
}

/** 判定当前精力/睡眠压力是否到达离线睡眠巩固触发时机（含每日上限门控）。 */
export function shouldTriggerSleepConsolidation({
  db,
  moodState = null,
  cfg = {},
  nowMs = Date.now()
} = {}) {
  const memCog = cfg?.memoryCognition || {};
  if (memCog.sleepConsolidationEnabled === false) return { trigger: false, reason: 'disabled' };
  const maxPerDay = Math.max(1, Math.min(4, Number(memCog.sleepMaxPerDay) || 1));
  const stressThreshold = Math.max(0.2, Math.min(0.95, Number(memCog.sleepStressThreshold) || 0.65));
  const energyThreshold = Math.max(5, Math.min(80, Number(memCog.sleepEnergyThreshold) || 35));

  if (db) {
    ensureSleepTables(db);
    const day = localDay(nowMs);
    const cnt = Number(db.prepare("SELECT COUNT(*) AS n FROM sleep_consolidations WHERE day_key = ? AND mode = 'auto'").get(day)?.n || 0);
    if (cnt >= maxPerDay) return { trigger: false, reason: 'daily_cap_reached' };
  }

  const sleepStress = Number(moodState?.pad?.sleepStress ?? 0);
  const energy = Number(moodState?.energy ?? 100);
  const sleeping = moodState?.sleeping === true;
  if (sleeping || sleepStress >= stressThreshold || energy <= energyThreshold) {
    return {
      trigger: true,
      reason: sleeping ? 'sleeping_state' : (sleepStress >= stressThreshold ? 'sleep_stress_threshold' : 'low_energy_threshold')
    };
  }
  return { trigger: false, reason: 'energy_fresh' };
}

export function getSleepStatus(db) {
  if (!db) return { ok: true, runsToday: 0, totalLinks: 0, recent: [] };
  ensureSleepTables(db);
  const day = localDay();
  const runsToday = Number(db.prepare('SELECT COUNT(*) AS n FROM sleep_consolidations WHERE day_key = ?').get(day)?.n || 0);
  const totalLinks = Number(db.prepare('SELECT COUNT(*) AS n FROM memory_links').get()?.n || 0);
  const recent = db.prepare('SELECT * FROM sleep_consolidations ORDER BY created_at DESC LIMIT 6').all().map((r) => ({
    id: r.id,
    dayKey: r.day_key,
    mode: r.mode,
    status: r.status,
    summary: r.summary,
    stats: parseJson(r.stats_json, {}),
    createdAt: Number(r.created_at) || 0
  }));
  return { ok: true, runsToday, totalLinks, recent };
}

function parseJsonObjectSafe(raw) {
  const s = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(s); } catch {
    const a = s.indexOf('{');
    const b = s.lastIndexOf('}');
    if (a >= 0 && b > a) {
      try { return JSON.parse(s.slice(a, b + 1)); } catch { return {}; }
    }
    return {};
  }
}

/**
 * 执行一次完整的夜间/休眠期离线巩固：
 * 1. 按 scope_key 严格隔离处理各群/私聊近期 episode 抽象 & A-MEM 双向链接；
 * 2. 柔化降权长期零召回低显著旧琐事（绝不物理删除）；
 * 3. 处理查后内化候选（kb_usage_log 高频命中 + B 站科普摘要）沉淀为带 source_ref 的语义记忆卡；
 * 4. 持久化摘要并追加生活流事件。
 */
export async function runSleepConsolidation({
  store,
  service = null,
  dataDir = '',
  chatCompletionFn = null,
  kbInternalizeCandidates = [],
  biliInternalizeCandidates = [],
  manual = false,
  maxScopes = 6,
  nowMs = Date.now()
} = {}) {
  const db = store?.db;
  if (!db) throw new Error('长期记忆库尚未初始化');
  ensureSleepTables(db);

  const scopes = db.prepare(`
    SELECT scope_key, COUNT(*) AS n FROM memories
    WHERE status = 'active' GROUP BY scope_key ORDER BY MAX(updated_at) DESC LIMIT ?
  `).all(clampInt(maxScopes, 1, 20, 6)).map((r) => String(r.scope_key));

  const stats = {
    scopesProcessed: 0,
    abstractedCards: 0,
    linksCreated: 0,
    softAged: 0,
    kbInternalized: 0
  };

  for (const scopeKey of scopes) {
    stats.scopesProcessed += 1;
    const recent = db.prepare(`
      SELECT * FROM memories
      WHERE scope_key = ? AND status = 'active'
      ORDER BY updated_at DESC LIMIT 24
    `).all(scopeKey);

    // 1. 本地共现 + 语义同域快速建双向链接（即使无 LLM 也至少串联共同实体）
    for (let i = 0; i < recent.length; i += 1) {
      const eA = new Set(parseJson(recent[i].entities_json, []).map((x) => String(x || '').toLowerCase()).filter(Boolean));
      if (!eA.size) continue;
      for (let j = i + 1; j < recent.length; j += 1) {
        const eB = parseJson(recent[j].entities_json, []).map((x) => String(x || '').toLowerCase()).filter(Boolean);
        const shared = eB.filter((x) => eA.has(x));
        if (shared.length >= 1) {
          stats.linksCreated += recordBidirectionalLink(db, {
            scopeKey,
            srcId: recent[i].id,
            dstId: recent[j].id,
            linkType: 'shared_entity',
            rationale: `共同涉及：${shared.slice(0, 3).join('、')}`,
            weight: Math.min(2.0, 0.8 + shared.length * 0.4)
          });
        }
      }
    }

    // 2. 情景 -> 语义抽象 & A-MEM 双向演进（调用关闭思考主模型，低频每域最多 1 次）
    const episodes = recent.filter((r) => r.type === 'episode').slice(0, 12);
    if (episodes.length >= 3 && typeof chatCompletionFn === 'function') {
      try {
        const epText = episodes.map((e) => `- [${e.id}] ${cleanText(e.summary, 120)}`).join('\n');
        const res = await chatCompletionFn({
          messages: [{
            role: 'system',
            content:
              '你是睡眠期记忆巩固器。请把多条零散情景归纳成 1~2 条稳定的长期语义卡（fact/preference/profile/commitment），'
              + '并挑选存在因果或主题演化的旧记忆对建立双向链接。严格返回 JSON 对象：\n'
              + '{"abstracts":[{"type":"fact|preference|profile","summary":"","content":"","entities":[""],"relations":[{"source":"","predicate":"","target":""}],"importance":6}],"links":[{"src":"","dst":"","rationale":""}]}\n'
              + '只允许引用输入列表里给出的记忆 ID；严禁跨群编造或保存敏感隐私。'
          }, { role: 'user', content: `作用域=${scopeKey}\n近期情景：\n${epText}` }],
          temperature: 0.15,
          maxTokens: 1000,
          purpose: 'judge'
        });
        const parsed = parseJsonObjectSafe(res?.message?.content);
        for (const abs of (Array.isArray(parsed?.abstracts) ? parsed.abstracts.slice(0, 2) : [])) {
          const summary = cleanText(abs?.summary, 220);
          const content = cleanText(abs?.content || summary, 800);
          if (!summary) continue;
          const payload = {
            scopeKey,
            type: ['fact', 'preference', 'profile', 'commitment'].includes(abs?.type) ? abs.type : 'fact',
            summary,
            content,
            importance: Math.max(4, Math.min(9, Number(abs?.importance) || 6)),
            confidence: 0.8,
            entities: Array.isArray(abs?.entities) ? abs.entities.slice(0, 12) : [],
            relations: Array.isArray(abs?.relations) ? abs.relations.slice(0, 12) : [],
            source: { origin: 'sleep-consolidation', consolidatedAt: nowMs }
          };
          const saved = service ? await service.upsertMemory(payload) : store.upsertMemory(payload);
          syncEdgesForMemory(db, saved);
          stats.abstractedCards += 1;
          for (const ep of episodes.slice(0, 4)) {
            stats.linksCreated += recordBidirectionalLink(db, {
              scopeKey,
              srcId: saved.id,
              dstId: ep.id,
              linkType: 'consolidated_from',
              rationale: '睡眠期情景抽象来源',
              weight: 1.5
            });
          }
        }
        for (const lk of (Array.isArray(parsed?.links) ? parsed.links.slice(0, 6) : [])) {
          stats.linksCreated += recordBidirectionalLink(db, {
            scopeKey,
            srcId: lk?.src,
            dstId: lk?.dst,
            linkType: 'amem_evolved',
            rationale: cleanText(lk?.rationale, 160),
            weight: 1.3
          });
        }
      } catch { /* 模型单域总结失败不影响其他域或本地结构巩固 */ }
    }

    // 3. 温柔低激活降权（30 天零召回且显著性<0.35 的情景琐事降低 salience，绝不物理删库）
    const oldCutoff = nowMs - 30 * 86400_000;
    const aged = db.prepare(`
      UPDATE memories SET salience_score = MAX(0.12, ROUND(salience_score * 0.8, 3))
      WHERE scope_key = ? AND status = 'active' AND type = 'episode'
        AND recall_count = 0 AND updated_at < ? AND salience_score > 0.15 AND salience_score < 0.40
    `).run(scopeKey, oldCutoff);
    stats.softAged += Number(aged?.changes || 0);
  }

  // 4. 查后内化飞轮（kb_usage_log 高频命中 + B 站科普高质摘要）
  const internalizePool = [
    ...(Array.isArray(kbInternalizeCandidates) ? kbInternalizeCandidates : []),
    ...(Array.isArray(biliInternalizeCandidates) ? biliInternalizeCandidates : [])
  ].slice(0, 8);
  for (const cand of internalizePool) {
    const ref = cleanText(String(cand?.sourceRef || ''), 120);
    const scopeKey = /^(group|private):\d+$/.test(String(cand?.chatKey || '')) ? cand.chatKey : 'owner-global';
    const summary = cleanText(cand?.summary || cand?.title, 200);
    const content = cleanText(cand?.content || cand?.text || summary, 900);
    if (!ref || !summary) continue;
    // 防重复内化同一 source_ref
    const dup = db.prepare("SELECT id FROM memories WHERE status = 'active' AND source_json LIKE ? LIMIT 1").get(`%${ref}%`);
    if (dup) continue;
    try {
      const payload = {
        scopeKey,
        type: 'fact',
        summary,
        content,
        importance: 5,
        confidence: 0.85,
        tags: ['查后内化', cand?.libName || 'kb'].filter(Boolean),
        source: { origin: 'kb-internalize', ref, query: cleanText(cand?.query, 80), internalizedAt: nowMs }
      };
      const saved = service ? await service.upsertMemory(payload) : store.upsertMemory(payload);
      syncEdgesForMemory(db, saved);
      stats.kbInternalized += 1;
    } catch { /* ignore */ }
  }

  // 5. 自我学习每日睡眠复盘 & 48h 灰度批次自动评估（A/B 级安全闭环）
  let selfLearning = null;
  if (dataDir) {
    try {
      selfLearning = await runSleepBehaviorReview({
        dataDir,
        livingMemoryStore: store,
        livingMemoryService: service,
        chatCompletionFn,
        nowMs
      });
      stats.learningBatchesCreated = selfLearning?.createdBatches?.length || 0;
      stats.learningBatchesRolledBack = selfLearning?.canary?.rolledBack?.length || 0;
    } catch { /* 自我学习复盘异常不影响睡眠巩固主流程 */ }
  }

  const dayKey = localDay(nowMs);
  const summaryText = `梳理 ${stats.scopesProcessed} 个作用域：抽象 ${stats.abstractedCards} 张语义卡、建 ${stats.linksCreated} 条双向链接、内化 ${stats.kbInternalized} 条知识、柔化老化 ${stats.softAged} 条旧琐事`
    + (stats.learningBatchesCreated ? `、复盘新增 ${stats.learningBatchesCreated} 批改进` : '')
    + (stats.learningBatchesRolledBack ? `、自动回滚 ${stats.learningBatchesRolledBack} 批异常改进` : '');
  const recId = `sleep-${nowMs.toString(36)}`;
  db.prepare(`
    INSERT INTO sleep_consolidations (id, day_key, mode, status, summary, stats_json, created_at)
    VALUES (?, ?, ?, 'ok', ?, ?, ?)
  `).run(recId, dayKey, manual ? 'manual' : 'auto', summaryText, JSON.stringify(stats), nowMs);

  if (dataDir) {
    try {
      recordLifeEvent(dataDir, {
        kind: 'sleep_consolidate',
        source: 'sleep-consolidator',
        title: summaryText,
        summary: summaryText,
        tags: ['sleep', manual ? 'manual' : 'auto'],
        refId: recId,
        at: nowMs
      });
    } catch { /* ignore */ }
  }

  return { ok: true, id: recId, dayKey, mode: manual ? 'manual' : 'auto', summary: summaryText, stats, selfLearning };
}
