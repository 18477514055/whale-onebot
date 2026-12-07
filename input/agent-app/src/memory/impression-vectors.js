// [LOCAL-ONLY] 人物印象纯 SQLite 语义向量索引（取代只读不写的旧 memory-vec.js 孤岛）
//
// ★ 特性：
//   - 零原生插件依赖（不依赖 vec0.so，纯 Float32 BLOB 存于 data/impression-vectors.sqlite）；
//   - 复用 core/semantic-engine.js 三层引擎（在线向量 API → 离线几十 MB 轻量向量包 → 词法+同义词垫底）；
//   - 后台静默同步写入（fire-and-forget，绝不拖慢聊天），并支持手机端一键给老印象补齐向量；
//   - 记录 recall_count 与 last_recalled_at 支撑「越用越牢、久置沉底」巩固排序（只调排序，绝不自动删数据）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, getConfig } from '../core/config.js';
import { normalizeActorId } from '../core/actor-id.js';
import { embedTexts, cosineSim, expandSemanticTerms, semanticEngineStatus } from '../core/semantic-engine.js';
import { memoryVisibilityOf, impressionVisible } from '../core/memory-visibility.js';

const DB_NAME = 'impression-vectors.sqlite';
const _pool = new Map();

function dbPath(dataDir) {
  return path.join(String(dataDir || DATA_DIR || 'data'), DB_NAME);
}

function hashContent(actorId, content) {
  return crypto.createHash('sha1').update(`${actorId}\0${String(content || '').trim()}`).digest('hex');
}

function packFloat32(vec) {
  const buf = Buffer.allocUnsafe(vec.length * 4);
  for (let i = 0; i < vec.length; i += 1) buf.writeFloatLE(Number(vec[i]) || 0, i * 4);
  return buf;
}

function unpackFloat32(buf) {
  if (!buf) return null;
  const b = Buffer.from(buf);
  if (!b.length || b.length % 4 !== 0) return null;
  const arr = new Float32Array(b.length / 4);
  for (let i = 0; i < arr.length; i += 1) arr[i] = b.readFloatLE(i * 4);
  return arr;
}

function getDb(dataDir = DATA_DIR) {
  const file = dbPath(dataDir);
  const key = path.resolve(file);
  const cached = _pool.get(key);
  if (cached) {
    try { if (fs.existsSync(key)) return cached; } catch { /* ignore */ }
    try { cached.close(); } catch { /* ignore */ }
    _pool.delete(key);
  }
  fs.mkdirSync(path.dirname(key), { recursive: true });
  const db = new DatabaseSync(key);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS impression_vecs (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      content TEXT NOT NULL,
      source_chats_json TEXT NOT NULL DEFAULT '[]',
      origin TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      dim INTEGER NOT NULL DEFAULT 0,
      vector_blob BLOB,
      recall_count INTEGER NOT NULL DEFAULT 0,
      last_recalled_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_iv_actor ON impression_vecs(actor_id);
    CREATE INDEX IF NOT EXISTS idx_iv_model ON impression_vecs(model);
  `);
  _pool.set(key, db);
  return db;
}

export function closeImpressionVectorDb(dataDir = '') {
  if (dataDir) {
    const key = path.resolve(dbPath(dataDir));
    const db = _pool.get(key);
    if (db) { try { db.close(); } catch { /* ignore */ } _pool.delete(key); }
    return;
  }
  for (const [k, db] of _pool.entries()) {
    try { db.close(); } catch { /* ignore */ }
    _pool.delete(k);
  }
}

/** 后台静默同步写入单条或一批印象的语义向量（失败静默降级，绝不抛错）。 */
export async function syncImpressionsAsync(dataDir, items = [], { preferOffline = false } = {}) {
  const cleanItems = (Array.isArray(items) ? items : [])
    .map((x) => ({
      actorId: normalizeActorId(x?.actorId || x?.userId || x?.uin),
      content: String(x?.content || '').trim().slice(0, 500),
      sourceChatKeys: Array.isArray(x?.sourceChatKeys) ? x.sourceChatKeys : [],
      origin: String(x?.origin || '')
    }))
    .filter((x) => x.actorId && x.content);
  if (!cleanItems.length) return { ok: true, synced: 0, vectorized: 0 };

  const db = getDb(dataDir);
  const now = Date.now();
  let embedded = null;
  try {
    embedded = await embedTexts(cleanItems.map((x) => x.content), { dataDir, timeoutMs: 8000, preferOffline });
  } catch { embedded = null; }

  const upsert = db.prepare(`
    INSERT INTO impression_vecs (id, actor_id, content, source_chats_json, origin, model, dim, vector_blob, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      source_chats_json = excluded.source_chats_json,
      origin = CASE WHEN excluded.origin != '' THEN excluded.origin ELSE impression_vecs.origin END,
      model = CASE WHEN excluded.dim > 0 THEN excluded.model ELSE impression_vecs.model END,
      dim = CASE WHEN excluded.dim > 0 THEN excluded.dim ELSE impression_vecs.dim END,
      vector_blob = CASE WHEN excluded.dim > 0 THEN excluded.vector_blob ELSE impression_vecs.vector_blob END,
      updated_at = excluded.updated_at
  `);

  let vectorized = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 0; i < cleanItems.length; i += 1) {
      const it = cleanItems[i];
      const vec = embedded?.vectors?.[i] || null;
      const blob = vec ? packFloat32(vec) : null;
      if (blob) vectorized += 1;
      upsert.run(
        hashContent(it.actorId, it.content),
        it.actorId,
        it.content,
        JSON.stringify(it.sourceChatKeys),
        it.origin,
        blob ? embedded.model : '',
        vec ? vec.length : 0,
        blob,
        now
      );
    }
    db.exec('COMMIT');
  } catch {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
  }
  return { ok: true, synced: cleanItems.length, vectorized, tier: embedded?.tier || 'fts-synonym' };
}

/**
 * 检索某个人的相关印象（自动三层融合：向量语义 + 近义词扩展词法 + 巩固度/手写优先排序）。
 */
export async function searchPersonImpressions(actorIdRaw, query, {
  dataDir = DATA_DIR,
  chatKey = '',
  limit = 4,
  preferOffline = false,
  now = Date.now()
} = {}) {
  const actorId = normalizeActorId(actorIdRaw);
  const q = String(query || '').trim();
  if (!actorId || !q) return [];
  const db = getDb(dataDir);
  const rows = db.prepare('SELECT * FROM impression_vecs WHERE actor_id = ?').all(actorId);
  if (!rows.length) return [];

  const vis = memoryVisibilityOf(getConfig());
  const visible = rows.filter((r) => {
    let sources = [];
    try { sources = JSON.parse(String(r.source_chats_json || '[]')); } catch { sources = []; }
    if (!chatKey || !sources.length) return true;
    return impressionVisible({ sourceChatKeys: sources }, chatKey, vis);
  });
  if (!visible.length) return [];

  // 尝试用三层引擎算 query 向量
  let qVec = null;
  let qModel = '';
  try {
    const emb = await embedTexts([q], { dataDir, timeoutMs: 1800, preferOffline });
    if (emb?.vectors?.[0]) { qVec = emb.vectors[0]; qModel = emb.model; }
  } catch { /* 降级走第 3 层 */ }

  // 第 3 层：词法 + 中文近义词扩展
  const qLow = q.toLowerCase();
  const synTerms = expandSemanticTerms(qLow, { maxExtra: 10 });
  const terms = [
    ...(qLow.match(/[a-z0-9_]{2,}/g) || []),
    ...synTerms
  ];
  const han = qLow.replace(/[^\u4e00-\u9fff]/g, '');
  for (let i = 0; i + 2 <= han.length; i += 1) terms.push(han.slice(i, i + 2));
  const uniqTerms = [...new Set(terms)].slice(0, 32);

  const scored = [];
  for (const r of visible) {
    let sem = 0;
    if (qVec && r.vector_blob && Number(r.dim) === qVec.length && (!qModel || r.model === qModel)) {
      const rv = unpackFloat32(r.vector_blob);
      if (rv) sem = Math.max(0, cosineSim(qVec, rv));
    }
    const cLow = String(r.content || '').toLowerCase();
    let lexHits = 0;
    for (const t of uniqTerms) if (cLow.includes(t)) lexHits += 1;
    const lex = uniqTerms.length ? Math.min(1, lexHits / Math.min(4, uniqTerms.length)) : 0;

    // 越用越牢 + 手写置顶 + 时间柔和衰减（只调排序，绝不自动删数据）
    const recallBoost = Math.min(1, Math.log1p(Number(r.recall_count) || 0) / Math.log(20));
    const days = Math.max(0, (now - (Number(r.updated_at) || now)) / 86400000);
    const recency = Math.pow(0.5, days / 120);
    const manualBoost = r.origin === 'manual' ? 0.12 : 0;

    const total = (qVec ? (sem * 0.58 + lex * 0.22) : (lex * 0.72))
      + recallBoost * 0.12
      + recency * 0.08
      + manualBoost;

    if (sem > 0.18 || lex > 0) {
      scored.push({
        id: String(r.id),
        actorId,
        content: String(r.content),
        origin: String(r.origin || ''),
        recallCount: Number(r.recall_count) || 0,
        score: Math.round(total * 1000) / 1000,
        semantic: Math.round(sem * 1000) / 1000,
        lexical: Math.round(lex * 1000) / 1000
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const picked = scored.slice(0, Math.max(1, Number(limit) || 4));

  // 命中巩固：回写 recall_count + 1
  if (picked.length) {
    try {
      const upd = db.prepare('UPDATE impression_vecs SET recall_count = recall_count + 1, last_recalled_at = ? WHERE id = ?');
      for (const p of picked) upd.run(now, p.id);
    } catch { /* ignore */ }
  }
  return picked;
}

/** 统计当前向量覆盖率，供手机端「记忆 → 语义向量状态」展示。 */
export function impressionVectorStats(dataDir = DATA_DIR) {
  const engine = semanticEngineStatus(dataDir);
  try {
    const db = getDb(dataDir);
    const total = Number(db.prepare('SELECT COUNT(*) AS n FROM impression_vecs').get()?.n) || 0;
    const ready = Number(db.prepare('SELECT COUNT(*) AS n FROM impression_vecs WHERE dim > 0 AND vector_blob IS NOT NULL').get()?.n) || 0;
    return { ok: true, total, ready, engine };
  } catch {
    return { ok: true, total: 0, ready: 0, engine };
  }
}

/** 一键把现有全部人物印象同步并补齐语义向量（供手机端按钮调用）。 */
export async function backfillAllImpressionVectors(memoryStore, { dataDir = DATA_DIR, batchSize = 16 } = {}) {
  const allItems = [];
  const people = memoryStore?.people?.all?.() || [];
  for (const m of people) {
    const actorId = normalizeActorId(m.userId);
    if (!actorId) continue;
    for (const imp of m.impressions || []) {
      const content = String(imp?.content || '').trim();
      if (!content) continue;
      allItems.push({
        actorId,
        content,
        sourceChatKeys: imp.sourceChatKeys || m.sourceChatKeys || [],
        origin: imp.origin || ''
      });
    }
  }
  let synced = 0;
  let vectorized = 0;
  let tier = 'fts-synonym';
  for (let i = 0; i < allItems.length; i += batchSize) {
    const r = await syncImpressionsAsync(dataDir, allItems.slice(i, i + batchSize));
    synced += r.synced || 0;
    vectorized += r.vectorized || 0;
    if (r.tier) tier = r.tier;
  }
  return { ok: true, totalPeople: people.length, synced, vectorized, tier, stats: impressionVectorStats(dataDir) };
}

/** 按人或会话预演/删除人物印象语义向量（供选择性遗忘引擎调用）。 */
export function deleteImpressionVectorsByFilter({ dataDir = DATA_DIR, actorId = '', onlyAuto = false, chatKey = '', dryRun = true } = {}) {
  const aid = actorId ? normalizeActorId(actorId) : '';
  const ck = String(chatKey || '').trim();
  if (!aid && !ck) return { matched: 0, deleted: 0 };
  try {
    if (!fs.existsSync(dbPath(dataDir))) return { matched: 0, deleted: 0 };
    const db = getDb(dataDir);
    const clauses = [];
    const args = [];
    if (aid) {
      clauses.push('actor_id = ?');
      args.push(aid);
    }
    if (onlyAuto) {
      clauses.push("origin != 'manual'");
    }
    if (ck) {
      clauses.push('source_chats_json LIKE ?');
      args.push(`%"${ck}"%`);
    }
    const where = clauses.join(' AND ');
    const matched = Number(db.prepare(`SELECT COUNT(*) AS n FROM impression_vecs WHERE ${where}`).get(...args)?.n || 0);
    if (dryRun || !matched) return { matched, deleted: 0 };
    const res = db.prepare(`DELETE FROM impression_vecs WHERE ${where}`).run(...args);
    return { matched, deleted: Number(res?.changes || 0) };
  } catch {
    return { matched: 0, deleted: 0 };
  }
}
