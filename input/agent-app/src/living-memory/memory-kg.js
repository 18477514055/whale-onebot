/**
 * [layer: core-bot] P2 纯 Node 内存稀疏图 + HippoRAG 个性化 PageRank（PPR）多跳联想 + 老记忆断点回填：
 * - memory_kg_edges（SQLite 实体关系三元组边表，按 scope_key 硬隔离，单节点度数上限 64）；
 * - 内存稀疏邻接表上运行 10–15 步幂迭代 PPR（1–3ms），实现两跳以上“人-物-事”联想召回；
 * - 断点续传后台任务：聊天高优让路、支持暂停/恢复，逐步用关闭思考主模型为既有 ~1850 条老记忆补齐三元组边。
 */
import { asText, clampInt, now, parseJson, uuid } from './util.js';
const cleanText = (v, n) => asText(String(v ?? '').replace(/\s+/g, ' ').trim(), n);

const MAX_DEGREE = 64;

export function ensureKgTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_kg_edges (
      id TEXT PRIMARY KEY,
      scope_key TEXT NOT NULL,
      memory_id TEXT NOT NULL,
      subj TEXT NOT NULL,
      rel TEXT NOT NULL,
      obj TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 1.0,
      valid_from INTEGER NOT NULL DEFAULT 0,
      valid_to INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_kg_scope_subj ON memory_kg_edges(scope_key, subj);
    CREATE INDEX IF NOT EXISTS idx_kg_scope_obj ON memory_kg_edges(scope_key, obj);
    CREATE INDEX IF NOT EXISTS idx_kg_memory_id ON memory_kg_edges(memory_id);

    CREATE TABLE IF NOT EXISTS memory_kg_progress (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      status TEXT NOT NULL DEFAULT 'idle',
      total INTEGER NOT NULL DEFAULT 0,
      done INTEGER NOT NULL DEFAULT 0,
      last_memory_id TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT ''
    );
    INSERT OR IGNORE INTO memory_kg_progress(id, status, total, done, last_memory_id, updated_at, error)
    VALUES (1, 'idle', 0, 0, '', 0, '');
  `);
}

function normNode(v) {
  return cleanText(String(v || '').replace(/^[#@《「『（(【\s]+|[》」』）)】\s.,!?，。！？]+$/g, ''), 64);
}

export function normalizeTriple(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const subj = normNode(raw.subj ?? raw.source ?? '');
  const rel = normNode(raw.rel ?? raw.predicate ?? '关联') || '关联';
  const obj = normNode(raw.obj ?? raw.target ?? '');
  if (!subj || !obj || subj.toLowerCase() === obj.toLowerCase()) return null;
  if (subj.length < 2 || obj.length < 2) return null;
  return { subj, rel, obj };
}

/**
 * 为单条记忆同步写入 memory_kg_edges（先清后写，严格遵守单实体度数 ≤ 64 与 scope_key 硬隔离）。
 */
export function syncEdgesForMemory(db, memory, { maxDegree = MAX_DEGREE } = {}) {
  if (!db || !memory?.id || !memory?.scopeKey) return 0;
  ensureKgTables(db);
  const scopeKey = asText(memory.scopeKey, 100);
  const memoryId = asText(memory.id, 100);
  db.prepare('DELETE FROM memory_kg_edges WHERE memory_id = ?').run(memoryId);
  if (memory.status && memory.status !== 'active' && memory.status !== 'superseded') return 0;

  const triples = [];
  const seenKey = new Set();
  for (const r of Array.isArray(memory.relations) ? memory.relations : []) {
    const t = normalizeTriple(r);
    if (!t) continue;
    const key = `${t.subj.toLowerCase()}|${t.rel}|${t.obj.toLowerCase()}`;
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    triples.push(t);
  }
  // 若无显式三元组但存在多个实体，补充轻量共现边以便图谱可达
  const ents = [...new Set((Array.isArray(memory.entities) ? memory.entities : []).map(normNode).filter((e) => e.length >= 2))].slice(0, 8);
  if (!triples.length && ents.length >= 2) {
    for (let i = 0; i < ents.length - 1 && triples.length < 10; i += 1) {
      for (let j = i + 1; j < ents.length && triples.length < 10; j += 1) {
        const t = normalizeTriple({ subj: ents[i], rel: '共现', obj: ents[j] });
        if (t) triples.push(t);
      }
    }
  }
  if (!triples.length) return 0;

  const degStmt = db.prepare('SELECT COUNT(*) AS n FROM memory_kg_edges WHERE scope_key = ? AND (subj = ? OR obj = ?)');
  const ins = db.prepare(`
    INSERT INTO memory_kg_edges (id, scope_key, memory_id, subj, rel, obj, weight, valid_from, valid_to, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const tNow = now();
  const vFrom = Number(memory.validFrom) || Number(memory.createdAt) || tNow;
  const vTo = Number(memory.validTo) || 0;
  const baseWeight = memory.status === 'superseded' || vTo > 0 ? 0.35 : 1.0;

  let written = 0;
  for (const tr of triples.slice(0, 24)) {
    const d1 = Number(degStmt.get(scopeKey, tr.subj, tr.subj)?.n || 0);
    const d2 = Number(degStmt.get(scopeKey, tr.obj, tr.obj)?.n || 0);
    if (d1 >= maxDegree || d2 >= maxDegree) continue;
    ins.run(uuid(), scopeKey, memoryId, tr.subj, tr.rel, tr.obj, baseWeight, vFrom, vTo, tNow);
    written += 1;
  }
  return written;
}

/**
 * 仅在允许的 scopeKeys 内构建内存稀疏无向带权邻接表（结构上杜绝私聊/跨群扩散泄漏）。
 */
export function buildSparseAdjacency(db, scopeKeys = [], { maxEdges = 2500, includeHistorical = false } = {}) {
  ensureKgTables(db);
  const scopes = [...new Set((Array.isArray(scopeKeys) ? scopeKeys : []).map((s) => asText(s, 100)).filter(Boolean))];
  if (!scopes.length) return { adjacency: new Map(), nodeLabels: new Map(), edgeCount: 0 };

  const histFilter = includeHistorical ? '' : ' AND valid_to = 0';
  const rows = db.prepare(`
    SELECT memory_id, subj, rel, obj, weight, valid_to
    FROM memory_kg_edges
    WHERE scope_key IN (${scopes.map(() => '?').join(', ')})${histFilter}
    ORDER BY created_at DESC LIMIT ?
  `).all(...scopes, clampInt(maxEdges, 50, 8000, 2500));

  const adjacency = new Map();
  const nodeLabels = new Map();
  const addEdge = (from, to, weight, memoryId, rel) => {
    const kFrom = from.toLowerCase();
    const kTo = to.toLowerCase();
    nodeLabels.set(kFrom, from);
    nodeLabels.set(kTo, to);
    if (!adjacency.has(kFrom)) adjacency.set(kFrom, []);
    const list = adjacency.get(kFrom);
    if (list.length < MAX_DEGREE) {
      list.push({ to: kTo, weight: Number(weight) || 1.0, memoryId, rel });
    }
  };

  for (const r of rows) {
    const w = (Number(r.weight) || 1.0) * (Number(r.valid_to) > 0 ? 0.35 : 1.0);
    addEdge(r.subj, r.obj, w, r.memory_id, r.rel);
    addEdge(r.obj, r.subj, w, r.memory_id, r.rel);
  }
  return { adjacency, nodeLabels, edgeCount: rows.length };
}

/**
 * 纯 JS 稀疏图个性化 PageRank（10–15 步幂迭代）。
 */
export function personalizedPageRank({ adjacency, seedEntities = [], iterations = 12, alpha = 0.25 } = {}) {
  const memoryScores = new Map();
  if (!adjacency || !adjacency.size) return { nodeScores: new Map(), memoryScores };

  const p = new Map();
  let sumP = 0;
  for (const raw of Array.isArray(seedEntities) ? seedEntities : []) {
    const key = normNode(raw).toLowerCase();
    if (!key) continue;
    // 精确命中优先；否则容错子串匹配同域图节点
    if (adjacency.has(key)) {
      p.set(key, (p.get(key) || 0) + 1.0);
      sumP += 1.0;
    } else {
      for (const nodeKey of adjacency.keys()) {
        if (nodeKey.length >= 2 && (nodeKey.includes(key) || key.includes(nodeKey))) {
          p.set(nodeKey, (p.get(nodeKey) || 0) + 0.6);
          sumP += 0.6;
        }
      }
    }
  }
  if (!sumP) return { nodeScores: new Map(), memoryScores };
  for (const [k, v] of p.entries()) p.set(k, v / sumP);

  let rank = new Map(p);
  const steps = clampInt(iterations, 4, 25, 12);
  const damping = 1 - Math.max(0.05, Math.min(0.6, Number(alpha) || 0.25));

  for (let iter = 0; iter < steps; iter += 1) {
    const next = new Map();
    for (const [node, pk] of p.entries()) {
      next.set(node, (next.get(node) || 0) + (1 - damping) * pk);
    }
    for (const [node, rVal] of rank.entries()) {
      if (rVal <= 1e-6) continue;
      const neighbors = adjacency.get(node);
      if (!neighbors || !neighbors.length) continue;
      let totalW = 0;
      for (const nb of neighbors) totalW += nb.weight;
      if (totalW <= 0) continue;
      for (const nb of neighbors) {
        const push = damping * rVal * (nb.weight / totalW);
        next.set(nb.to, (next.get(nb.to) || 0) + push);
      }
    }
    rank = next;
  }

  for (const [node, neighbors] of adjacency.entries()) {
    const nodeRank = rank.get(node) || 0;
    if (nodeRank <= 1e-5) continue;
    for (const nb of neighbors) {
      const targetRank = rank.get(nb.to) || 0;
      const edgeScore = (nodeRank + targetRank) * 0.5 * nb.weight;
      const cur = memoryScores.get(nb.memoryId) || { score: 0, viaNodes: new Set() };
      cur.score += edgeScore;
      cur.viaNodes.add(node);
      cur.viaNodes.add(nb.to);
      memoryScores.set(nb.memoryId, cur);
    }
  }
  return { nodeScores: rank, memoryScores };
}

/**
 * 执行严格按 scopeKeys 隔离的 HippoRAG 多跳图谱扩散召回。
 */
export function multiHopRecall({
  db,
  scopeKeys = [],
  query = '',
  seedEntities = [],
  excludeIds = [],
  iterations = 12,
  limit = 12,
  includeHistorical = false
} = {}) {
  const { adjacency, nodeLabels } = buildSparseAdjacency(db, scopeKeys, { includeHistorical });
  if (!adjacency.size) return [];

  const seeds = [...new Set((Array.isArray(seedEntities) ? seedEntities : []).map(normNode).filter((s) => s.length >= 2))];
  const qLower = String(query || '').toLowerCase();
  if (qLower) {
    for (const [k, label] of nodeLabels.entries()) {
      if (k.length >= 2 && qLower.includes(k)) seeds.push(label);
    }
  }
  if (!seeds.length) return [];

  const { memoryScores } = personalizedPageRank({ adjacency, seedEntities: seeds, iterations });
  const skip = new Set((Array.isArray(excludeIds) ? excludeIds : []).map(String));
  const sorted = [...memoryScores.entries()]
    .filter(([id]) => !skip.has(id))
    .map(([memoryId, info]) => ({
      memoryId,
      graphScore: Math.min(1, info.score * 3.2),
      viaNodes: [...info.viaNodes].slice(0, 6)
    }))
    .sort((a, b) => b.graphScore - a.graphScore)
    .slice(0, clampInt(limit, 1, 30, 12));
  return sorted;
}

/** 查询图谱摘要（供控制台/App 展示节点与三元组边）。 */
export function graphSnapshot(db, { scopeKeys = [], memoryId = '', limit = 160 } = {}) {
  ensureKgTables(db);
  const scopes = [...new Set((Array.isArray(scopeKeys) ? scopeKeys : []).map((s) => asText(s, 100)).filter(Boolean))];
  if (!scopes.length) return { ok: true, nodes: [], edges: [] };
  const cap = clampInt(limit, 1, 500, 160);
  const whereMem = memoryId ? ' AND memory_id = ?' : '';
  const args = memoryId ? [...scopes, memoryId, cap] : [...scopes, cap];
  const rows = db.prepare(`
    SELECT * FROM memory_kg_edges
    WHERE scope_key IN (${scopes.map(() => '?').join(', ')})${whereMem}
    ORDER BY created_at DESC LIMIT ?
  `).all(...args);
  const nodeMap = new Map();
  for (const r of rows) {
    nodeMap.set(r.subj, (nodeMap.get(r.subj) || 0) + 1);
    nodeMap.set(r.obj, (nodeMap.get(r.obj) || 0) + 1);
  }
  return {
    ok: true,
    nodes: [...nodeMap.entries()].map(([id, degree]) => ({ id, degree })),
    edges: rows.map((r) => ({
      id: r.id,
      scopeKey: r.scope_key,
      memoryId: r.memory_id,
      subj: r.subj,
      rel: r.rel,
      obj: r.obj,
      validTo: Number(r.valid_to) || 0
    }))
  };
}

export function getKgBackfillStatus(db) {
  ensureKgTables(db);
  const row = db.prepare('SELECT * FROM memory_kg_progress WHERE id = 1').get() || {};
  const totalActive = Number(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE status = 'active'").get()?.n || 0);
  const edgeMemories = Number(db.prepare('SELECT COUNT(DISTINCT memory_id) AS n FROM memory_kg_edges').get()?.n || 0);
  return {
    status: String(row.status || 'idle'),
    total: Number(row.total) || totalActive,
    done: Math.max(Number(row.done) || 0, edgeMemories),
    totalActive,
    edgeMemories,
    edgeCount: Number(db.prepare('SELECT COUNT(*) AS n FROM memory_kg_edges').get()?.n || 0),
    lastMemoryId: String(row.last_memory_id || ''),
    updatedAt: Number(row.updated_at) || 0,
    error: String(row.error || '')
  };
}

export function setKgBackfillStatus(db, status = 'idle', extra = {}) {
  ensureKgTables(db);
  const valid = new Set(['idle', 'running', 'paused', 'done', 'error']);
  const next = valid.has(status) ? status : 'idle';
  const cur = db.prepare('SELECT * FROM memory_kg_progress WHERE id = 1').get() || {};
  db.prepare(`
    UPDATE memory_kg_progress
    SET status = ?, total = ?, done = ?, last_memory_id = ?, updated_at = ?, error = ?
    WHERE id = 1
  `).run(
    next,
    extra.total !== undefined ? Number(extra.total) : (Number(cur.total) || 0),
    extra.done !== undefined ? Number(extra.done) : (Number(cur.done) || 0),
    extra.lastMemoryId !== undefined ? String(extra.lastMemoryId) : String(cur.last_memory_id || ''),
    now(),
    extra.error !== undefined ? asText(extra.error, 400) : String(cur.error || '')
  );
  return getKgBackfillStatus(db);
}

function parseJsonArraySafe(raw) {
  const s = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const p = JSON.parse(s);
    return Array.isArray(p) ? p : [];
  } catch {
    const a = s.indexOf('[');
    const b = s.lastIndexOf(']');
    if (a >= 0 && b > a) {
      try { const p = JSON.parse(s.slice(a, b + 1)); return Array.isArray(p) ? p : []; } catch { return []; }
    }
    return [];
  }
}

/**
 * 断点续传后台任务：分批用关闭思考主模型（未配置模型时退回实体/标签规则）为既有 ~1850 条老记忆补建图谱三元组。
 * - 聊天高优让路（isBusyFn() === true 立即停手保留断点）；
 * - 若人工点击暂停（status === 'paused'）立即停止；
 * - 绝不删改已有记忆正文或历史数据。
 */
export async function runKgBackfillStep({
  store,
  chatCompletionFn = null,
  batchSize = 6,
  maxBatches = 3,
  isBusyFn = () => false
} = {}) {
  const db = store?.db;
  if (!db) return { processed: 0, reason: 'no-db' };
  ensureKgTables(db);
  const st = getKgBackfillStatus(db);
  if (st.status === 'paused') return { processed: 0, paused: true, status: st };
  if (isBusyFn()) return { processed: 0, busyYielded: true, status: st };

  const totalActive = st.totalActive;
  setKgBackfillStatus(db, 'running', { total: totalActive, error: '' });
  let processed = 0;

  try {
    for (let b = 0; b < maxBatches; b += 1) {
      if (isBusyFn()) break;
      if (getKgBackfillStatus(db).status === 'paused') break;
      const missing = db.prepare(`
        SELECT m.* FROM memories m
        WHERE m.status = 'active'
          AND NOT EXISTS (SELECT 1 FROM memory_kg_edges e WHERE e.memory_id = m.id)
        ORDER BY m.importance DESC, m.updated_at DESC
        LIMIT ?
      `).all(clampInt(batchSize, 1, 16, 6));
      if (!missing.length) {
        setKgBackfillStatus(db, 'done', { total: totalActive, done: totalActive });
        break;
      }

      const llmMap = new Map();
      if (typeof chatCompletionFn === 'function') {
        try {
          const itemsText = missing.map((m) => `ID=${m.id}｜${cleanText(m.summary, 140)}｜${cleanText(m.content, 220)}`).join('\n');
          const res = await chatCompletionFn({
            messages: [{
              role: 'system',
              content:
                '你是轻量知识图谱三元组抽取器。请为每条记忆提取 1~4 条核心实体关系三元组，格式为 JSON 数组：\n'
                + '[{"id":"<ID>","triples":[{"subj":"实体A","rel":"关系","obj":"实体B"}]}]\n'
                + '禁止臆造、只提取明确出现的实体和关系；无明确实体时返回 triples:[]。只输出 JSON 数组。'
            }, { role: 'user', content: itemsText }],
            temperature: 0.1,
            maxTokens: 900,
            purpose: 'judge'
          });
          for (const row of parseJsonArraySafe(res?.message?.content)) {
            if (row?.id && Array.isArray(row?.triples)) llmMap.set(String(row.id), row.triples);
          }
        } catch { /* 单批模型调用失败不中断，回落本地实体共现边 */ }
      }

      for (const row of missing) {
        const mem = {
          id: row.id,
          scopeKey: row.scope_key,
          status: row.status,
          validFrom: Number(row.valid_from) || Number(row.created_at) || 0,
          validTo: Number(row.valid_to) || 0,
          createdAt: Number(row.created_at) || 0,
          entities: parseJson(row.entities_json, []),
          relations: llmMap.get(row.id) || parseJson(row.relations_json, [])
        };
        if (!mem.relations.length && (!mem.entities || mem.entities.length < 2)) {
          // 为纯文本无实体老记忆提取关键词占位自环抑制标记，避免同一条记录无限重复进队列
          const tags = parseJson(row.tags_json, []);
          const fallbackEnts = [...new Set([...(mem.entities || []), ...tags])].map(normNode).filter((x) => x.length >= 2);
          if (fallbackEnts.length >= 2) {
            mem.entities = fallbackEnts;
          } else {
            const words = [...new Set(String(row.summary || '').match(/[\u4e00-\u9fa5]{2,6}|[A-Za-z0-9_-]{3,16}/g) || [])].slice(0, 4);
            if (words.length >= 2) mem.entities = words;
            else mem.relations = [{ subj: normNode(row.type || '记忆'), rel: '归档节点', obj: normNode(String(row.id).slice(0, 12)) }];
          }
        }
        syncEdgesForMemory(db, mem);
        processed += 1;
        setKgBackfillStatus(db, 'running', {
          total: totalActive,
          lastMemoryId: row.id,
          done: Number(db.prepare('SELECT COUNT(DISTINCT memory_id) AS n FROM memory_kg_edges').get()?.n || 0)
        });
      }
    }
    const after = getKgBackfillStatus(db);
    if (after.status === 'running' && after.done >= totalActive) {
      return { processed, status: setKgBackfillStatus(db, 'done', { total: totalActive, done: after.done }) };
    }
    if (after.status === 'running') {
      return { processed, status: setKgBackfillStatus(db, 'idle', { total: totalActive, done: after.done }) };
    }
    return { processed, status: after };
  } catch (error) {
    return {
      processed,
      error: String(error?.message || error),
      status: setKgBackfillStatus(db, 'error', { error: String(error?.message || error) })
    };
  }
}
