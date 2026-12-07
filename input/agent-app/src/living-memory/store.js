import fs from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../core/sqlite.js';
import { normalizeChatKey } from '../core/actor-id.js';
import {
  asText, clamp, clampInt, lexicalScore, now, parseJson, stableJson, uuid
} from './util.js';
import { appendSpacedAccess, computeActrActivation } from './cognition.js';
import { ensureKgTables, syncEdgesForMemory, graphSnapshot, getKgBackfillStatus, setKgBackfillStatus } from './memory-kg.js';
import { ensureSleepTables, getMemoryLinks, getSleepStatus } from './sleep-consolidator.js';

const MEMORY_TYPES = new Set(['episode', 'fact', 'profile', 'preference', 'commitment', 'project', 'rule']);
const MEMORY_STATUSES = new Set(['active', 'archived', 'superseded']);
const MAX_TURNS = 5000;
const MAX_TURN_PAYLOAD_CHARS = 16000;

function jsonArray(value, limit = 64, itemMax = 160) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => asText(item, itemMax)).filter(Boolean))].slice(0, limit);
}

function jsonObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function normalizeDuplicateText(value) {
  return String(value || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 400);
}

function cappedJson(value, max = MAX_TURN_PAYLOAD_CHARS) {
  const text = stableJson(value);
  return text.length <= max ? text : stableJson({ truncated: true, chars: text.length });
}

function rowToMemory(row) {
  if (!row) return null;
  return {
    id: row.id,
    scopeKey: row.scope_key,
    type: row.type,
    status: row.status,
    summary: row.summary,
    content: row.content,
    importance: Number(row.importance) || 0,
    confidence: Number(row.confidence) || 0,
    tags: parseJson(row.tags_json, []),
    source: parseJson(row.source_json, {}),
    entities: parseJson(row.entities_json, []),
    relations: parseJson(row.relations_json, []),
    vectorStatus: row.vector_status,
    vectorError: row.vector_error || '',
    embeddingModel: row.embedding_model || '',
    vectorDimensions: Number(row.vector_dimensions) || 0,
    recallCount: Number(row.recall_count) || 0,
    lastRecalledAt: Number(row.last_recalled_at) || 0,
    supersededBy: String(row.superseded_by || ''),
    // ★ P1 记忆认知动力学字段（ACT-R + 显著性 + 双时间轴）
    accessTimestamps: parseJson(row.access_timestamps_json, []),
    salienceScore: Number.isFinite(Number(row.salience_score)) ? Number(row.salience_score) : 0.5,
    affectValence: Number(row.affect_valence) || 0,
    affectArousal: Number(row.affect_arousal) || 0,
    validFrom: Number(row.valid_from) || Number(row.created_at) || 0,
    validTo: Number(row.valid_to) || 0,
    ingestedAt: Number(row.ingested_at) || Number(row.created_at) || 0,
    invalidatedAt: Number(row.invalidated_at) || 0,
    learnBatchId: String(row.learn_batch_id || ''),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    expiresAt: Number(row.expires_at) || 0,
    archivedAt: Number(row.archived_at) || 0
  };
}

function scopeList(values) {
  const list = [...new Set((Array.isArray(values) ? values : []).map((item) => {
    const s = asText(item, 100);
    if (s === 'owner-global') return s;
    return normalizeChatKey(s);
  }))].filter(Boolean);
  return list;
}

function searchText(memory) {
  return [memory.summary, memory.content, memory.tags.join(' '), memory.entities.join(' ')].join('\n');
}

function packVector(vector) {
  if (!Array.isArray(vector) || !vector.length) return null;
  const bytes = Buffer.allocUnsafe(vector.length * 4);
  for (let index = 0; index < vector.length; index += 1) bytes.writeFloatLE(Number(vector[index]) || 0, index * 4);
  return bytes;
}

function unpackVector(value) {
  if (!value) return null;
  const bytes = Buffer.from(value);
  if (!bytes.length || bytes.length % 4 !== 0) return null;
  const vector = new globalThis.Float32Array(bytes.length / 4);
  for (let index = 0; index < vector.length; index += 1) vector[index] = bytes.readFloatLE(index * 4);
  return vector;
}

export class LivingMemoryStore {
  constructor({ file, turnRetentionDays = 7 } = {}) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.file = file;
    this.turnRetentionDays = Math.max(1, Math.min(365, Math.round(Number(turnRetentionDays) || 7)));
    // 统一走 src/core/sqlite.js：开启 allowExtension 以便自动检测并启用 sqlite-vec（vec0）加速，
    // 缺失 vec0 原生扩展时静默回退纯 JS Float32 扫描 + 词法召回，确保全平台零崩溃。
    this.db = openDatabase(file, { allowExtension: true });
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.vecLoaded = false;
    this.vecDim = 0;
    this.#tryLoadVecExtension();
    this.#migrate();
  }

  #tryLoadVecExtension() {
    const ext = process.platform === 'win32' ? 'vec0.dll' : 'vec0.so';
    const dataDir = path.dirname(path.dirname(this.file));
    const candidates = [
      process.env.WHALE_SQLITE_VEC_PATH || '',
      path.join(dataDir, 'native', ext),
      path.join(path.dirname(this.file), 'native', ext),
      path.join(process.cwd(), 'data', 'native', ext),
      path.join('/agent/data/native', ext)
    ].filter(Boolean);
    for (const candidate of candidates) {
      try {
        if (!fs.existsSync(candidate)) continue;
        this.db.loadExtension(candidate);
        this.vecLoaded = true;
        return;
      } catch { /* 平台不兼容或扩展损坏时安全降级纯 JS 扫描 */ }
    }
  }

  #ensureVecTable(dim) {
    if (!this.vecLoaded || !Number.isInteger(dim) || dim < 8 || dim > 4096) return false;
    if (this.vecDim === dim) return true;
    try {
      const existing = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='memories_vec'").get();
      if (existing?.sql && !String(existing.sql).includes(`float[${dim}]`)) {
        this.db.exec('DROP TABLE IF EXISTS memories_vec');
      }
      this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS memories_vec USING vec0(memory_id TEXT PRIMARY KEY, embedding float[${dim}])`);
      this.vecDim = dim;
      return true;
    } catch {
      this.vecLoaded = false;
      return false;
    }
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT NOT NULL,
        content TEXT NOT NULL,
        importance REAL NOT NULL,
        confidence REAL NOT NULL,
        tags_json TEXT NOT NULL,
        source_json TEXT NOT NULL,
        entities_json TEXT NOT NULL,
        relations_json TEXT NOT NULL,
        search_text TEXT NOT NULL,
        vector_status TEXT NOT NULL DEFAULT 'pending',
        vector_error TEXT NOT NULL DEFAULT '',
        embedding_model TEXT NOT NULL DEFAULT '',
        vector_blob BLOB,
        vector_dimensions INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL DEFAULT 0,
        archived_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_memories_scope_status_updated
        ON memories(scope_key, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memories_scope_type
        ON memories(scope_key, type);
      CREATE INDEX IF NOT EXISTS idx_memories_expires
        ON memories(expires_at);
      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        session_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_turns_scope_created ON turns(scope_key, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_turns_created ON turns(created_at);
      -- 迁移脚本会导入旧外置服务留下的 operations；运行时暂不读写这张表。
      CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        error TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_operations_status_created ON operations(status, created_at ASC);
    `);
    const columns = new Set(this.db.prepare('PRAGMA table_info(memories)').all().map((row) => String(row.name || '')));
    if (!columns.has('vector_blob')) this.db.exec('ALTER TABLE memories ADD COLUMN vector_blob BLOB');
    if (!columns.has('vector_dimensions')) this.db.exec('ALTER TABLE memories ADD COLUMN vector_dimensions INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('recall_count')) this.db.exec('ALTER TABLE memories ADD COLUMN recall_count INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('last_recalled_at')) this.db.exec('ALTER TABLE memories ADD COLUMN last_recalled_at INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('superseded_by')) this.db.exec("ALTER TABLE memories ADD COLUMN superseded_by TEXT NOT NULL DEFAULT ''");
    // ★ P1 增量列（零破坏现有 660 条老记忆）
    if (!columns.has('access_timestamps_json')) this.db.exec("ALTER TABLE memories ADD COLUMN access_timestamps_json TEXT NOT NULL DEFAULT '[]'");
    if (!columns.has('salience_score')) this.db.exec('ALTER TABLE memories ADD COLUMN salience_score REAL NOT NULL DEFAULT 0.5');
    if (!columns.has('affect_valence')) this.db.exec('ALTER TABLE memories ADD COLUMN affect_valence REAL NOT NULL DEFAULT 0');
    if (!columns.has('affect_arousal')) this.db.exec('ALTER TABLE memories ADD COLUMN affect_arousal REAL NOT NULL DEFAULT 0');
    if (!columns.has('valid_from')) this.db.exec('ALTER TABLE memories ADD COLUMN valid_from INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('valid_to')) this.db.exec('ALTER TABLE memories ADD COLUMN valid_to INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('ingested_at')) this.db.exec('ALTER TABLE memories ADD COLUMN ingested_at INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('invalidated_at')) this.db.exec('ALTER TABLE memories ADD COLUMN invalidated_at INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('learn_batch_id')) this.db.exec("ALTER TABLE memories ADD COLUMN learn_batch_id TEXT NOT NULL DEFAULT ''");
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_memories_batch ON memories(learn_batch_id)');
    ensureKgTables(this.db);
    ensureSleepTables(this.db);
  }

  close() {
    this.db.close();
  }

  upsertMemory(raw, { id = '' } = {}) {
    const time = now();
    const memory = {
      id: asText(id || raw?.id, 100) || uuid(),
      scopeKey: asText(raw?.scopeKey, 80),
      type: MEMORY_TYPES.has(raw?.type) ? raw.type : 'episode',
      status: MEMORY_STATUSES.has(raw?.status) ? raw.status : 'active',
      summary: asText(raw?.summary, 800),
      content: asText(raw?.content || raw?.summary, 6000),
      importance: clamp(raw?.importance, 0, 10, 3),
      confidence: clamp(raw?.confidence, 0, 1, 0.7),
      tags: jsonArray(raw?.tags, 16, 64),
      source: jsonObject(raw?.source),
      entities: jsonArray(raw?.entities, 32, 80),
      relations: Array.isArray(raw?.relations) ? raw.relations.slice(0, 64) : [],
      expiresAt: Math.max(0, Number(raw?.expiresAt) || 0),
      embeddingModel: asText(raw?.embeddingModel, 200),
      learnBatchId: asText(raw?.learnBatchId || raw?.learn_batch_id, 64)
    };
    if (!scopeList([memory.scopeKey]).length) throw new Error('scopeKey 必须是 group:<QQ号>、private:<QQ号> 或 owner-global');
    if (!memory.summary || !memory.content) throw new Error('记忆摘要与正文不能为空');
    const previous = this.getMemory(memory.id);
    const previousVector = previous?.vectorStatus === 'ready' ? this.getVectorRow(memory.id) : null;
    const createdAt = previous?.createdAt || time;
    const archivedAt = memory.status === 'archived' ? (previous?.archivedAt || time) : 0;
    const data = {
      ...memory,
      // 编辑已有记忆时先保留旧向量：Embedding 失败也不会把它降级成只能关键词检索。
      vectorStatus: previousVector ? 'ready' : 'pending',
      vectorError: previousVector ? '正在重新向量化，暂时沿用旧向量' : '',
      vectorBlob: previousVector?.blob ?? null,
      vectorDimensions: previousVector?.dimensions ?? 0,
      accessTimestamps: previous?.accessTimestamps?.length ? previous.accessTimestamps : [createdAt],
      salienceScore: clamp(raw?.salienceScore ?? previous?.salienceScore ?? (memory.importance / 10), 0, 1, 0.5),
      affectValence: clamp(raw?.affectValence ?? previous?.affectValence ?? 0, -1, 1, 0),
      affectArousal: clamp(raw?.affectArousal ?? previous?.affectArousal ?? 0, -1, 1, 0),
      validFrom: Math.max(0, Number(raw?.validFrom) || Number(previous?.validFrom) || createdAt),
      validTo: Math.max(0, Number(raw?.validTo) || Number(previous?.validTo) || 0),
      ingestedAt: Math.max(0, Number(previous?.ingestedAt) || createdAt),
      invalidatedAt: Math.max(0, Number(raw?.invalidatedAt) || Number(previous?.invalidatedAt) || 0),
      createdAt,
      updatedAt: time,
      archivedAt,
      searchText: searchText(memory)
    };
    this.db.prepare(`
      INSERT INTO memories (
        id, scope_key, type, status, summary, content, importance, confidence,
        tags_json, source_json, entities_json, relations_json, search_text,
        vector_status, vector_error, embedding_model, vector_blob, vector_dimensions,
        access_timestamps_json, salience_score, affect_valence, affect_arousal,
        valid_from, valid_to, ingested_at, invalidated_at,
        created_at, updated_at, expires_at, archived_at, learn_batch_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        scope_key=excluded.scope_key, type=excluded.type, status=excluded.status,
        summary=excluded.summary, content=excluded.content, importance=excluded.importance,
        confidence=excluded.confidence, tags_json=excluded.tags_json, source_json=excluded.source_json,
        entities_json=excluded.entities_json, relations_json=excluded.relations_json, search_text=excluded.search_text,
        vector_status=excluded.vector_status, vector_error=excluded.vector_error,
        embedding_model=excluded.embedding_model, vector_blob=excluded.vector_blob,
        vector_dimensions=excluded.vector_dimensions,
        access_timestamps_json=excluded.access_timestamps_json, salience_score=excluded.salience_score,
        affect_valence=excluded.affect_valence, affect_arousal=excluded.affect_arousal,
        valid_from=excluded.valid_from, valid_to=excluded.valid_to,
        ingested_at=excluded.ingested_at, invalidated_at=excluded.invalidated_at,
        updated_at=excluded.updated_at, expires_at=excluded.expires_at, archived_at=excluded.archived_at,
        learn_batch_id=CASE WHEN excluded.learn_batch_id != '' THEN excluded.learn_batch_id ELSE memories.learn_batch_id END
    `).run(
      data.id, data.scopeKey, data.type, data.status, data.summary, data.content,
      data.importance, data.confidence, stableJson(data.tags), stableJson(data.source),
      stableJson(data.entities), stableJson(data.relations), data.searchText,
      data.vectorStatus, data.vectorError, data.embeddingModel, data.vectorBlob, data.vectorDimensions,
      stableJson(data.accessTimestamps), data.salienceScore, data.affectValence, data.affectArousal,
      data.validFrom, data.validTo, data.ingestedAt, data.invalidatedAt,
      data.createdAt, data.updatedAt, data.expiresAt, data.archivedAt, data.learnBatchId
    );
    const saved = this.getMemory(data.id);
    try { syncEdgesForMemory(this.db, saved); } catch { /* 图谱同步失败不影响主存储 */ }
    return saved;
  }

  getMemory(id) {
    return rowToMemory(this.db.prepare('SELECT * FROM memories WHERE id = ?').get(asText(id, 100)));
  }

  getVectorRow(id) {
    const row = this.db.prepare('SELECT vector_blob AS blob, vector_dimensions AS dimensions FROM memories WHERE id = ?')
      .get(asText(id, 100));
    return row ? { blob: row.blob ?? null, dimensions: Number(row.dimensions) || 0 } : null;
  }

  /** 同一 scope + 类型下，摘要或正文归一化后完全相同的卡片视为重复。 */
  findDuplicate({ scopeKey, type = '', summary = '', content = '' } = {}) {
    const targetSummary = normalizeDuplicateText(summary);
    const targetContent = normalizeDuplicateText(content);
    if (!targetSummary && !targetContent) return null;
    const rows = this.db.prepare(`
      SELECT * FROM memories
      WHERE scope_key = ? AND status = 'active' AND type = ?
      ORDER BY updated_at DESC LIMIT 200
    `).all(asText(scopeKey, 80), MEMORY_TYPES.has(type) ? type : 'episode');
    for (const row of rows) {
      const memory = rowToMemory(row);
      if (targetSummary && normalizeDuplicateText(memory.summary) === targetSummary) return memory;
      if (targetContent && normalizeDuplicateText(memory.content) === targetContent) return memory;
    }
    return null;
  }

  /**
   * 找可被“新替旧”的活跃旧卡（针对状态类：profile / preference / fact / commitment / project / rule）。
   * 判据：同一 scope + 同一类型，且共享实体或高主题重叠，但具体陈述已经变化。
   */
  findSupersededCandidates({ scopeKey, type = '', entities = [], summary = '', content = '', excludeId = '' } = {}) {
    if (!['profile', 'preference', 'fact', 'commitment', 'project', 'rule'].includes(type)) return [];
    const targetNorm = normalizeDuplicateText(`${summary} ${content}`);
    const entSet = new Set((Array.isArray(entities) ? entities : []).map((e) => String(e || '').trim().toLowerCase()).filter((e) => e.length >= 2));
    const rows = this.db.prepare(`
      SELECT * FROM memories
      WHERE scope_key = ? AND status = 'active' AND type = ? AND id != ?
      ORDER BY updated_at DESC LIMIT 120
    `).all(asText(scopeKey, 100), type, asText(excludeId, 100));
    const out = [];
    for (const row of rows) {
      const mem = rowToMemory(row);
      const oldNorm = normalizeDuplicateText(`${mem.summary} ${mem.content}`);
      if (!oldNorm || oldNorm === targetNorm) continue;
      // 共享明确实体 + 除去共有实体名外仍有足够谓词/状态词重合（或同属居住/职业/偏好同一语义槽），防止同一长实体名触发误替旧
      const sharedEnts = (mem.entities || []).filter((e) => entSet.has(String(e || '').trim().toLowerCase()));
      const stripEnts = (txt) => {
        let s = String(txt || '');
        for (const e of sharedEnts) if (e) s = s.split(e).join(' ');
        return s;
      };
      const oldClean = stripEnts(`${mem.summary}\n${mem.content}`);
      const newClean = stripEnts(summary || content);
      const lex = lexicalScore(newClean, oldClean);
      const sameSlot = sharedEnts.length > 0 && [
        /(?:住在|居住|搬家|搬去|常驻|所在城市|老家|定居)/,
        /(?:工作|上班|公司|职业|岗位|任职|就职|学校|就读|专业)/,
        /(?:最喜欢|偏爱|最爱吃|忌口|过敏|雷点|讨厌)/
      ].some((re) => re.test(oldClean) && re.test(newClean));
      if ((sharedEnts.length > 0 && (lex >= 4 || sameSlot)) || lex >= 10) {
        out.push(mem);
        if (out.length >= 3) break;
      }
    }
    return out;
  }

  /** 将旧卡标记为 superseded（留痕不删，写入双时间轴 valid_to / invalidated_at，手机端可随时恢复）。 */
  markSuperseded(oldId, newId) {
    const t = now();
    this.db.prepare(`
      UPDATE memories SET status = 'superseded', superseded_by = ?, valid_to = ?, invalidated_at = ?, updated_at = ?
      WHERE id = ? AND status = 'active'
    `).run(asText(newId, 100), t, t, t, asText(oldId, 100));
    return this.getMemory(oldId);
  }

  /** 手机端一键恢复某条已过时记忆卡（同步清除 valid_to / invalidated_at）。 */
  restoreSuperseded(id) {
    this.db.prepare(`
      UPDATE memories SET status = 'active', superseded_by = '', valid_to = 0, invalidated_at = 0, updated_at = ?
      WHERE id = ? AND status = 'superseded'
    `).run(now(), asText(id, 100));
    return this.getMemory(id);
  }

  /** 命中巩固计数（ACT-R 1 小时最小间隔巩固，纯本地零 LLM）。 */
  noteRecalled(ids = []) {
    const list = [...new Set((Array.isArray(ids) ? ids : []).map((x) => asText(x, 100)).filter(Boolean))];
    if (!list.length) return;
    const t = now();
    const readStmt = this.db.prepare('SELECT access_timestamps_json FROM memories WHERE id = ?');
    const stmt = this.db.prepare('UPDATE memories SET recall_count = recall_count + 1, last_recalled_at = ?, access_timestamps_json = ? WHERE id = ?');
    for (const id of list) {
      try {
        const row = readStmt.get(id);
        const existing = parseJson(row?.access_timestamps_json, []);
        const nextStamps = appendSpacedAccess(existing, t);
        stmt.run(t, stableJson(nextStamps), id);
      } catch { /* ignore */ }
    }
  }

  /** 实体关系图谱一跳扩散召回（中量级 Hindsight 第 3 路召回）。 */
  entityGraphCandidates({ scopeKeys, seedEntities = [], excludeIds = [], limit = 12 } = {}) {
    const scopes = scopeList(scopeKeys);
    const seeds = new Set((Array.isArray(seedEntities) ? seedEntities : [])
      .map((x) => String(x || '').trim().toLowerCase()).filter((x) => x.length >= 2));
    if (!scopes.length || !seeds.size) return [];
    const skip = new Set((Array.isArray(excludeIds) ? excludeIds : []).map(String));
    const rows = this.db.prepare(`
      SELECT * FROM memories
      WHERE scope_key IN (${scopes.map(() => '?').join(', ')}) AND status = 'active'
      ORDER BY importance DESC, recall_count DESC, updated_at DESC LIMIT 300
    `).all(...scopes);
    const hits = [];
    for (const row of rows) {
      const mem = rowToMemory(row);
      if (skip.has(mem.id)) continue;
      let links = 0;
      for (const e of mem.entities || []) {
        if (seeds.has(String(e || '').trim().toLowerCase())) links += 1;
      }
      for (const rel of mem.relations || []) {
        if (seeds.has(String(rel?.source || '').trim().toLowerCase())
          || seeds.has(String(rel?.target || '').trim().toLowerCase())) {
          links += 1;
        }
      }
      if (links > 0) hits.push({ memory: mem, graphScore: Math.min(1, links / 3) });
    }
    hits.sort((a, b) => b.graphScore - a.graphScore || b.memory.importance - a.memory.importance);
    return hits.slice(0, clampInt(limit, 1, 30, 12));
  }

  markVectorError(id, error = '') {
    this.db.prepare('UPDATE memories SET vector_error = ? WHERE id = ?')
      .run(asText(error, 600), asText(id, 100));
    return this.getMemory(id);
  }

  getMemories(ids) {
    const list = [...new Set((Array.isArray(ids) ? ids : []).map((id) => asText(id, 100)).filter(Boolean))];
    if (!list.length) return [];
    return this.db.prepare(`SELECT * FROM memories WHERE id IN (${list.map(() => '?').join(', ')})`)
      .all(...list).map(rowToMemory);
  }

  listMemories({ scopeKeys, status = '', type = '', query = '', includeHistorical = false, limit = 50, offset = 0 } = {}) {
    const scopes = scopeList(scopeKeys);
    if (!scopes.length) return { total: 0, entries: [] };
    const parts = [`scope_key IN (${scopes.map(() => '?').join(', ')})`];
    const values = [...scopes];
    if (MEMORY_STATUSES.has(status)) {
      parts.push('status = ?');
      values.push(status);
    } else if (!includeHistorical) {
      parts.push("status != 'superseded'");
    }
    if (MEMORY_TYPES.has(type)) { parts.push('type = ?'); values.push(type); }
    const cleanQuery = asText(query, 300);
    if (cleanQuery) {
      parts.push('(summary LIKE ? OR content LIKE ? OR tags_json LIKE ? OR entities_json LIKE ?)');
      const like = `%${cleanQuery}%`;
      values.push(like, like, like, like);
    }
    const where = parts.join(' AND ');
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS count FROM memories WHERE ${where}`).get(...values)?.count) || 0;
    const safeLimit = clampInt(limit, 1, 200, 50);
    const safeOffset = clampInt(offset, 0, 10_000_000, 0);
    const rows = this.db.prepare(`SELECT * FROM memories WHERE ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
      .all(...values, safeLimit, safeOffset);
    const t = now();
    return {
      total,
      entries: rows.map((row) => {
        const mem = rowToMemory(row);
        const actr = computeActrActivation(mem, t);
        return { ...mem, actr };
      })
    };
  }

  lexicalCandidates({ scopeKeys, query, limit = 800, includeHistorical = false }) {
    const scopes = scopeList(scopeKeys);
    if (!scopes.length) return [];
    const time = now();
    const statusClause = includeHistorical ? "status IN ('active', 'superseded')" : "status = 'active'";
    const rows = this.db.prepare(`
      SELECT * FROM memories
      WHERE scope_key IN (${scopes.map(() => '?').join(', ')})
        AND ${statusClause}
        AND (expires_at = 0 OR expires_at > ?)
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(...scopes, time, clampInt(limit, 1, 2000, 800)).map(rowToMemory);
    return rows.map((memory) => ({ memory, score: lexicalScore(query, `${memory.summary}\n${memory.content}\n${memory.tags.join(' ')}\n${memory.entities.join(' ')}`) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score);
  }

  hasReadyVectors({ scopeKeys, model = '' } = {}) {
    const scopes = scopeList(scopeKeys);
    if (!scopes.length) return false;
    const values = [...scopes, now()];
    const modelClause = asText(model, 200) ? ' AND embedding_model = ?' : '';
    if (modelClause) values.push(asText(model, 200));
    const row = this.db.prepare(`
      SELECT 1 AS present FROM memories
      WHERE scope_key IN (${scopes.map(() => '?').join(', ')})
        AND status = 'active'
        AND vector_status = 'ready'
        AND vector_blob IS NOT NULL
        AND (expires_at = 0 OR expires_at > ?)
        ${modelClause}
      LIMIT 1
    `).get(...values);
    return Boolean(row?.present);
  }

  vectorCandidates({ scopeKeys, model = '', dimensions = 0, limit = 5000 } = {}) {
    const scopes = scopeList(scopeKeys);
    const embeddingModel = asText(model, 200);
    const vectorDimensions = clampInt(dimensions, 1, 8192, 0);
    if (!scopes.length || !embeddingModel || !vectorDimensions) return [];
    const rows = this.db.prepare(`
      SELECT id, vector_blob FROM memories
      WHERE scope_key IN (${scopes.map(() => '?').join(', ')})
        AND status = 'active'
        AND vector_status = 'ready'
        AND embedding_model = ?
        AND vector_dimensions = ?
        AND vector_blob IS NOT NULL
        AND (expires_at = 0 OR expires_at > ?)
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(...scopes, embeddingModel, vectorDimensions, now(), clampInt(limit, 1, 20000, 5000));
    return rows.map((row) => ({ id: String(row.id || ''), vector: unpackVector(row.vector_blob) }))
      .filter((item) => item.id && item.vector?.length === vectorDimensions);
  }

  vectorWork({ model = '', limit = 100000, force = false } = {}) {
    const embeddingModel = asText(model, 200);
    if (!embeddingModel) return [];
    const values = [];
    const staleClause = force
      ? ''
      : ` AND (
        vector_status != 'ready'
        OR embedding_model != ?
        OR vector_blob IS NULL
        OR vector_dimensions <= 0
      )`;
    if (!force) values.push(embeddingModel);
    const rows = this.db.prepare(`
      SELECT * FROM memories
      WHERE status = 'active'
      ${staleClause}
      ORDER BY updated_at ASC, id ASC
      LIMIT ?
    `).all(...values, clampInt(limit, 1, 100000, 100000));
    return rows.map(rowToMemory);
  }

  /** 双轨向量召回：已加载 sqlite-vec 时走 vec0 ANN 索引，未加载或失败时返回 null 由上层回退纯 JS 扫描。 */
  searchVectorIndex({ scopeKeys, vector, model = '', dimensions = 0, limit = 32 } = {}) {
    if (!this.vecLoaded || !Array.isArray(vector) || !vector.length) return null;
    const scopes = scopeList(scopeKeys);
    const dim = clampInt(dimensions || vector.length, 8, 4096, 0);
    if (!scopes.length || !dim || !this.#ensureVecTable(dim)) return null;
    try {
      const packed = packVector(vector);
      if (!packed) return null;
      const topK = clampInt(limit * 3, 16, 200, 96);
      const knn = this.db.prepare('SELECT memory_id, distance FROM memories_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance ASC').all(packed, topK);
      if (!knn.length) return [];
      const ids = knn.map((r) => String(r.memory_id || '')).filter(Boolean);
      const distById = new Map(knn.map((r) => [String(r.memory_id || ''), Number(r.distance) || 0]));
      const rows = this.db.prepare(`
        SELECT id FROM memories
        WHERE id IN (${ids.map(() => '?').join(', ')})
          AND scope_key IN (${scopes.map(() => '?').join(', ')})
          AND status = 'active'
          AND (expires_at = 0 OR expires_at > ?)
          ${model ? 'AND embedding_model = ?' : ''}
      `).all(...ids, ...scopes, now(), ...(model ? [asText(model, 200)] : []));
      return rows
        .map((r) => {
          const id = String(r.id || '');
          const dist = distById.get(id) ?? 1;
          // L2/cosine 距离映射为 (0, 1] 相似度分
          const score = 1 / (1 + Math.max(0, dist));
          return { id, score };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, clampInt(limit, 1, 64, 32));
    } catch {
      return null;
    }
  }

  /** 按条件批量删除或预演（供 4 场景手动选择性遗忘与自我学习批次回滚使用）。 */
  deleteByFilter({ scopeKey = '', actorId = '', sinceMs = 0, untilMs = 0, learnBatchId = '', statusFilter = '', salienceBelow = null, dryRun = true } = {}) {
    const conds = [];
    const vals = [];
    if (scopeKey) { conds.push('scope_key = ?'); vals.push(normalizeChatKey(scopeKey)); }
    if (actorId) {
      const aid = String(actorId).trim();
      conds.push('(scope_key = ? OR entities_json LIKE ? OR source_json LIKE ? OR summary LIKE ? OR content LIKE ?)');
      vals.push(`private:${aid}`, `%${aid}%`, `%${aid}%`, `%${aid}%`, `%${aid}%`);
    }
    if (Number(sinceMs) > 0) { conds.push('created_at >= ?'); vals.push(Number(sinceMs)); }
    if (Number(untilMs) > 0) { conds.push('created_at <= ?'); vals.push(Number(untilMs)); }
    if (learnBatchId) { conds.push('learn_batch_id = ?'); vals.push(String(learnBatchId).trim()); }
    if (statusFilter) { conds.push('status = ?'); vals.push(String(statusFilter).trim()); }
    if (salienceBelow !== null && Number.isFinite(Number(salienceBelow))) {
      conds.push("type != 'rule' AND salience_score < ?");
      vals.push(Number(salienceBelow));
    }
    if (!conds.length) return { matched: 0, deleted: 0, sampleIds: [] };
    const where = conds.join(' AND ');
    const rows = this.db.prepare(`SELECT id, summary FROM memories WHERE ${where}`).all(...vals);
    const ids = rows.map((r) => String(r.id || '')).filter(Boolean);
    if (dryRun || !ids.length) {
      return { matched: ids.length, deleted: 0, sampleIds: ids.slice(0, 10), samples: rows.slice(0, 5).map((r) => r.summary) };
    }
    const ph = ids.map(() => '?').join(', ');
    this.db.prepare(`DELETE FROM memories WHERE id IN (${ph})`).run(...ids);
    try { this.db.prepare(`DELETE FROM memory_links WHERE source_id IN (${ph}) OR target_id IN (${ph})`).run(...ids, ...ids); } catch {}
    try { this.db.prepare(`DELETE FROM kg_edges WHERE memory_id IN (${ph})`).run(...ids); } catch {}
    if (this.vecLoaded && this.vecDim > 0) {
      try { this.db.prepare(`DELETE FROM memories_vec WHERE memory_id IN (${ph})`).run(...ids); } catch {}
    }
    try { this.db.exec('PRAGMA incremental_vacuum'); } catch {}
    return { matched: ids.length, deleted: ids.length, sampleIds: ids.slice(0, 10) };
  }

  /** 将指定自我学习批次的记忆标记回滚（不再参与检索）。 */
  rollbackBatch(batchId) {
    const bid = String(batchId || '').trim();
    if (!bid) return { rolledBack: 0 };
    const rows = this.db.prepare('SELECT id FROM memories WHERE learn_batch_id = ?').all(bid);
    if (!rows.length) return { rolledBack: 0 };
    const res = this.db.prepare("UPDATE memories SET status = 'archived', updated_at = ? WHERE learn_batch_id = ?").run(now(), bid);
    return { rolledBack: Number(res?.changes || rows.length) };
  }

  setVectorState(id, { status, error = '', model = '', vector = null, preserveUpdatedAt = false } = {}) {
    const nextStatus = ['pending', 'ready', 'stale', 'error', 'none'].includes(status) ? status : 'error';
    const packed = nextStatus === 'ready' ? packVector(vector) : null;
    const dimensions = packed ? Math.floor(packed.length / 4) : 0;
    const storedStatus = packed ? nextStatus : (nextStatus === 'ready' ? 'error' : nextStatus);
    const vectorError = packed ? '' : (nextStatus === 'ready' ? '向量数据无效' : asText(error, 600));
    const updatedClause = preserveUpdatedAt ? '' : ', updated_at = ?';
    const values = [storedStatus, vectorError, asText(model, 200), packed, dimensions];
    if (!preserveUpdatedAt) values.push(now());
    values.push(asText(id, 100));
    this.db.prepare(`UPDATE memories
      SET vector_status = ?, vector_error = ?, embedding_model = ?, vector_blob = ?, vector_dimensions = ?${updatedClause}
      WHERE id = ?`)
      .run(...values);
    if (packed && dimensions > 0 && this.vecLoaded && this.#ensureVecTable(dimensions)) {
      try {
        this.db.prepare('DELETE FROM memories_vec WHERE memory_id = ?').run(asText(id, 100));
        this.db.prepare('INSERT INTO memories_vec(memory_id, embedding) VALUES (?, ?)').run(asText(id, 100), packed);
      } catch { /* 向量虚表写入失败不影响主表 BLOB */ }
    }
    return this.getMemory(id);
  }

  removeMemory(id) {
    const memory = this.getMemory(id);
    if (!memory) return null;
    this.db.prepare('DELETE FROM memories WHERE id = ?').run(memory.id);
    // 来源回合是这条记忆的原始聊天文本；记忆删了就不该继续留在库里。
    const turnIds = Array.isArray(memory.source?.turnIds) ? memory.source.turnIds : [];
    const valid = turnIds.map((item) => asText(item, 100)).filter(Boolean);
    if (valid.length) {
      this.db.prepare(`DELETE FROM turns WHERE id IN (${valid.map(() => '?').join(', ')})`).run(...valid);
    }
    return memory;
  }

  archiveMemory(id) {
    const memory = this.getMemory(id);
    if (!memory) return null;
    this.db.prepare("UPDATE memories SET status = 'archived', archived_at = ?, updated_at = ? WHERE id = ?")
      .run(now(), now(), memory.id);
    return this.getMemory(memory.id);
  }

  unarchiveMemory(id) {
    const memory = this.getMemory(id);
    if (!memory) return null;
    this.db.prepare("UPDATE memories SET status = 'active', archived_at = 0, superseded_by = '', valid_to = 0, invalidated_at = 0, updated_at = ? WHERE id = ?")
      .run(now(), memory.id);
    return this.getMemory(memory.id);
  }

  recordTurn(raw) {
    const scopeKey = asText(raw?.scopeKey, 80);
    if (!scopeList([scopeKey]).length) throw new Error('turn 的 scopeKey 无效');
    const row = {
      id: uuid(),
      scopeKey,
      sessionId: asText(raw?.sessionId, 120),
      payload: jsonObject(raw?.payload),
      createdAt: now()
    };
    this.db.prepare('INSERT INTO turns (id, scope_key, session_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(row.id, row.scopeKey, row.sessionId, cappedJson(row.payload), row.createdAt);
    return { ...row };
  }

  pruneExpired() {
    const time = now();
    const rows = this.db.prepare("SELECT id FROM memories WHERE expires_at > 0 AND expires_at <= ? AND status = 'active'").all(time);
    this.db.prepare("UPDATE memories SET status = 'archived', archived_at = ?, updated_at = ? WHERE expires_at > 0 AND expires_at <= ? AND status = 'active'")
      .run(time, time, time);
    const cutoff = time - this.turnRetentionDays * 86400000;
    let turnsRemoved = Number(this.db.prepare('DELETE FROM turns WHERE created_at < ?').run(cutoff).changes) || 0;
    const totalTurns = Number(this.db.prepare('SELECT COUNT(*) AS count FROM turns').get()?.count) || 0;
    if (totalTurns > MAX_TURNS) {
      turnsRemoved += Number(this.db.prepare(`
        DELETE FROM turns WHERE id IN (
          SELECT id FROM turns ORDER BY created_at ASC LIMIT ?
        )
      `).run(totalTurns - MAX_TURNS).changes) || 0;
    }
    return { archived: rows.map((row) => row.id), turnsRemoved };
  }

  graph({ scopeKeys, memoryId = '', limit = 160 } = {}) {
    const scopes = scopeList(scopeKeys);
    if (!scopes.length) return { nodes: [], edges: [] };
    const filters = [`scope_key IN (${scopes.map(() => '?').join(', ')})`, "status = 'active'"];
    const values = [...scopes];
    if (memoryId) { filters.push('id = ?'); values.push(asText(memoryId, 100)); }
    const rows = this.db.prepare(`SELECT * FROM memories WHERE ${filters.join(' AND ')} ORDER BY importance DESC, updated_at DESC LIMIT ?`)
      .all(...values, clampInt(limit, 1, 500, 160)).map(rowToMemory);
    const nodes = new Map();
    const edges = [];
    for (const memory of rows) {
      nodes.set(`memory:${memory.id}`, { id: `memory:${memory.id}`, type: 'memory', label: memory.summary.slice(0, 90), memoryId: memory.id, importance: memory.importance });
      for (const entity of memory.entities) {
        const entityId = `entity:${entity}`;
        if (!nodes.has(entityId)) nodes.set(entityId, { id: entityId, type: 'entity', label: entity });
        edges.push({ id: `${memory.id}:entity:${entity}`, source: `memory:${memory.id}`, target: entityId, type: 'mentions' });
      }
      for (const relation of memory.relations) {
        const source = asText(relation?.source, 80);
        const target = asText(relation?.target, 80);
        if (!source || !target) continue;
        const sourceId = `entity:${source}`;
        const targetId = `entity:${target}`;
        if (!nodes.has(sourceId)) nodes.set(sourceId, { id: sourceId, type: 'entity', label: source });
        if (!nodes.has(targetId)) nodes.set(targetId, { id: targetId, type: 'entity', label: target });
        edges.push({ id: `${memory.id}:relation:${source}:${target}`, source: sourceId, target: targetId, type: asText(relation?.predicate, 48) || 'related' });
      }
    }
    const kg = graphSnapshot(this.db, { scopeKeys: scopes, memoryId, limit });
    return {
      nodes: [...nodes.values()],
      edges,
      kgEdges: kg.edges || [],
      kgNodes: kg.nodes || []
    };
  }

  getLinks(memoryId, { scopeKeys = [] } = {}) {
    return getMemoryLinks(this.db, memoryId, { scopeKeys });
  }

  kgStatus() {
    return getKgBackfillStatus(this.db);
  }

  kgControl(status = 'idle') {
    return setKgBackfillStatus(this.db, status);
  }

  sleepStatus() {
    return getSleepStatus(this.db);
  }

  stats() {
    const total = Number(this.db.prepare('SELECT COUNT(*) AS count FROM memories').get()?.count) || 0;
    const active = Number(this.db.prepare("SELECT COUNT(*) AS count FROM memories WHERE status = 'active'").get()?.count) || 0;
    const vectorReady = Number(this.db.prepare("SELECT COUNT(*) AS count FROM memories WHERE vector_status = 'ready'").get()?.count) || 0;
    const turns = Number(this.db.prepare('SELECT COUNT(*) AS count FROM turns').get()?.count) || 0;
    const scopes = this.db.prepare('SELECT scope_key AS scopeKey, COUNT(*) AS count FROM memories GROUP BY scope_key ORDER BY count DESC LIMIT 100')
      .all().map((row) => ({ scopeKey: row.scopeKey, count: Number(row.count) || 0 }));
    return { total, active, vectorReady, turns, scopes, scopeCount: scopes.length, turnRetentionDays: this.turnRetentionDays };
  }
}
