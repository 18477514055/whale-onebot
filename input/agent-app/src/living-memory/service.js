import { Embedder, readLivingMemoryEmbeddingConfig } from './embedding.js';
import { LivingMemoryStore } from './store.js';
import { asText, clampInt, now, redactionReason } from './util.js';
import { embedTexts, expandSemanticTerms, semanticEngineStatus } from '../core/semantic-engine.js';
import { redactSecretValue } from '../core/redact.js';
import { computeActrActivation, isHistoricalQuery, formatYearMonth } from './cognition.js';
import { multiHopRecall } from './memory-kg.js';
import { getMemoryLinks } from './sleep-consolidator.js';
import { getConfig } from '../core/config.js';

function embeddingText(memory) {
  return [memory.summary, memory.content, memory.tags.join(' '), memory.entities.join(' ')].filter(Boolean).join('\n');
}

function recencyScore(memory) {
  const days = Math.max(0, (now() - memory.updatedAt) / 86400000);
  return Math.max(0, 1 - days / 365);
}

function cosineSimilarity(left, right) {
  if (!left || !right || left.length !== right.length || !left.length) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = Number(left[index]) || 0;
    const b = Number(right[index]) || 0;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (!leftNorm || !rightNorm) return 0;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

function boundedDeadlineMs(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.max(200, Math.min(15000, Math.round(parsed)));
}

export class LivingMemoryService {
  constructor({ file, embeddingConfig = null, store = null, embedder = null, log = console, turnRetentionDays = 7 } = {}) {
    this.embeddingConfig = embeddingConfig || readLivingMemoryEmbeddingConfig();
    this.store = store || new LivingMemoryStore({ file, turnRetentionDays });
    this.embedder = embedder || new Embedder(this.embeddingConfig);
    this.log = log;
  }

  health() {
    const shared = semanticEngineStatus();
    const embedReady = this.embedder.ready();
    const sharedReady = shared.activeTier !== 'fts-synonym';
    const configured = embedReady || sharedReady;
    const model = embedReady
      ? (this.embeddingConfig.model || '')
      : (shared.online?.configured ? shared.online.model : (shared.activeTier === 'local-onnx' ? (getConfig()?.embedding?.model || 'local-onnx') : (shared.offline?.installed ? `offline-zh-${shared.offline.dim}d` : '')));
    return {
      ok: true,
      storage: { kind: 'sqlite', ok: true, vecLoaded: Boolean(this.store.vecLoaded) },
      embedding: {
        configured,
        model,
        dimensions: this.embeddingConfig.dimensions || shared.offline?.dim || 0,
        tier: embedReady ? 'dedicated' : shared.activeTier,
        label: embedReady ? `独立向量模型（${this.embeddingConfig.model}）` : shared.activeLabel
      },
      stats: this.store.stats()
    };
  }

  async upsertMemory(raw) {
    // 服务层自己始终做敏感信息检查 + 值形态脱敏；allowSensitive 只用于内部迁移，不能从控制台传进来。
    const sanitized = raw && typeof raw === 'object' ? {
      ...raw,
      summary: raw.summary != null ? redactSecretValue(raw.summary) : raw.summary,
      content: raw.content != null ? redactSecretValue(raw.content) : raw.content
    } : raw;
    const redactionText = [
      sanitized?.summary || '', sanitized?.content || '',
      ...(Array.isArray(sanitized?.tags) ? sanitized.tags : []),
      ...(Array.isArray(sanitized?.entities) ? sanitized.entities : [])
    ].join('\n');
    const rejected = redactionReason(redactionText);
    if (rejected) throw new Error(`拒绝保存：${rejected}`);
    const duplicate = sanitized?.id ? null : this.store.findDuplicate({
      scopeKey: sanitized?.scopeKey,
      type: sanitized?.type,
      summary: sanitized?.summary,
      content: sanitized?.content
    });
    const memory = this.store.upsertMemory(sanitized, { id: sanitized?.id || duplicate?.id || '' });

    // 自动新替旧（P2-Q3）：同 scope+type 存在状态变更旧卡时，自动将旧卡标为 superseded 留痕不删
    if (memory.status === 'active' && !raw?.skipSupersede) {
      try {
        const oldCards = this.store.findSupersededCandidates({
          scopeKey: memory.scopeKey,
          type: memory.type,
          entities: memory.entities,
          summary: memory.summary,
          content: memory.content,
          excludeId: memory.id
        });
        for (const old of oldCards) {
          this.store.markSuperseded(old.id, memory.id);
        }
      } catch { /* 新替旧异常不影响新卡落库 */ }
    }

    if (memory.status !== 'active') {
      return this.store.setVectorState(memory.id, { status: 'stale', model: this.embeddingConfig.model });
    }

    // 优先使用显式 embedder，否则自动复用共用三层语义引擎（在线复用知识库/模型页 → 离线轻量向量包）
    try {
      let vector = null;
      let modelName = this.embeddingConfig.model || '';
      if (this.embedder.ready()) {
        [vector] = await this.embedder.embed(embeddingText(memory));
      } else {
        const shared = await embedTexts([embeddingText(memory)], { timeoutMs: 8000 });
        if (shared?.vectors?.[0]) {
          vector = shared.vectors[0];
          modelName = shared.model;
        }
      }
      if (!vector) {
        if (memory.vectorStatus === 'ready' && memory.vectorDimensions > 0) return memory;
        return this.store.setVectorState(memory.id, { status: 'none' });
      }
      return this.store.setVectorState(memory.id, {
        status: 'ready',
        model: modelName,
        vector
      });
    } catch (error) {
      if (memory.vectorStatus === 'ready' && memory.vectorDimensions > 0) {
        this.log.warn?.('[living-memory] 重新向量化失败，继续沿用旧向量：', error?.message || error);
        return this.store.markVectorError(memory.id, `重新向量化失败：${error?.message || error}`);
      }
      this.log.warn?.('[living-memory] 向量化失败，已保留关键词可检索记忆：', error?.message || error);
      return this.store.setVectorState(memory.id, {
        status: 'error',
        error: String(error?.message || error),
        model: this.embeddingConfig.model
      });
    }
  }

  async recall({ scopeKeys, query, limit = 6, deadlineMs = 0, semantic = true } = {}) {
    const maxItems = clampInt(limit, 1, 20, 6);
    const memCog = getConfig()?.memoryCognition || {};
    const biTemporalOn = memCog.biTemporalEnabled !== false;
    const actrOn = memCog.actrEnabled !== false;
    const historicalAsk = biTemporalOn && isHistoricalQuery(query);
    // 路 1：词法 + 中文近义词扩展召回（追问“以前/去年”时同步纳入双时间轴已变更的历史记录）
    const synExtras = expandSemanticTerms(query, { maxExtra: 6 });
    const expandedQuery = synExtras.length ? `${query} ${synExtras.join(' ')}` : query;
    const lexical = this.store.lexicalCandidates({ scopeKeys, query: expandedQuery, limit: 800, includeHistorical: historicalAsk });
    const ranked = new Map();
    for (const item of lexical) {
      ranked.set(item.memory.id, { memory: item.memory, lexical: item.score, semantic: 0, graph: 0 });
    }

    // 路 2：语义向量召回（优先独立 embedder，否则自动走共用三层语义引擎；索引层优先 sqlite-vec vec0，否则纯 JS 扫描）
    let vectorError = '';
    let semanticUsed = false;
    let vectorBackend = 'none';
    const deadline = boundedDeadlineMs(deadlineMs);
    const startedAt = now();
    const remainingMs = () => deadline ? Math.max(0, deadline - (now() - startedAt)) : 0;

    if (semantic) {
      try {
        const embeddingTimeoutMs = deadline
          ? Math.min(this.embeddingConfig.recallTimeoutMs, remainingMs())
          : this.embeddingConfig.recallTimeoutMs;
        if (embeddingTimeoutMs >= 200) {
          let queryVector = null;
          let vecModel = this.embeddingConfig.model || '';
          if (this.embedder.ready()) {
            [queryVector] = await this.embedder.embed(asText(query, 4000), { timeoutMs: embeddingTimeoutMs });
          } else {
            const shared = await embedTexts([asText(query, 4000)], { timeoutMs: embeddingTimeoutMs });
            if (shared?.vectors?.[0]) {
              queryVector = shared.vectors[0];
              vecModel = shared.model;
            }
          }
          if (queryVector && vecModel) {
            let best = null;
            // 双轨加速：优先使用 sqlite-vec vec0 ANN 索引，不可用或无命中时平滑回退纯 JS Float32 扫描
            if (typeof this.store.searchVectorIndex === 'function' && this.store.vecLoaded) {
              const vecHits = this.store.searchVectorIndex({
                scopeKeys,
                vector: queryVector,
                model: vecModel,
                limit: 32
              });
              if (Array.isArray(vecHits) && vecHits.length) {
                best = vecHits.filter((item) => item.score > 0);
                if (best.length) vectorBackend = 'sqlite-vec';
              }
            }
            if (!best || !best.length) {
              const candidates = this.store.vectorCandidates({
                scopeKeys,
                model: vecModel,
                dimensions: queryVector.length,
                limit: this.embeddingConfig.vectorScanLimit
              });
              if (candidates.length) {
                best = candidates
                  .map((item) => ({ id: item.id, score: cosineSimilarity(queryVector, item.vector) }))
                  .filter((item) => item.score > 0)
                  .sort((a, b) => b.score - a.score)
                  .slice(0, 32);
                if (best.length) vectorBackend = 'js-scan';
              }
            }
            if (best && best.length) {
              semanticUsed = true;
              const memories = this.store.getMemories(best.map((item) => item.id));
              const byId = new Map(memories.map((memory) => [memory.id, memory]));
              for (const match of best) {
                const memory = byId.get(match.id);
                if (!memory) continue;
                const prior = ranked.get(memory.id) || { memory, lexical: 0, semantic: 0, graph: 0 };
                prior.semantic = Math.max(prior.semantic, match.score);
                ranked.set(memory.id, prior);
              }
            }
          }
        }
      } catch (error) {
        vectorError = String(error?.message || error);
      }
    }

    // 路 3：HippoRAG 纯内存稀疏图多跳 PPR 扩散 + A-MEM 双向链接扩展（严格限于当前 scopeKeys）
    const seedEntities = new Set();
    const seedIds = [...ranked.values()].slice(0, 6).map((it) => it.memory.id);
    for (const it of [...ranked.values()].slice(0, 8)) {
      for (const e of it.memory.entities || []) seedEntities.add(e);
    }
    const kgOn = memCog.kgEnabled !== false;
    if (kgOn) {
      try {
        const pprHits = multiHopRecall({
          db: this.store.db,
          scopeKeys,
          query,
          seedEntities: [...seedEntities].slice(0, 16),
          excludeIds: [...ranked.keys()],
          iterations: Number(memCog.pprIterations) || 12,
          limit: 12,
          includeHistorical: historicalAsk
        });
        if (pprHits.length) {
          const byId = new Map(this.store.getMemories(pprHits.map((h) => h.memoryId)).map((m) => [m.id, m]));
          for (const h of pprHits) {
            const mem = byId.get(h.memoryId);
            if (!mem) continue;
            if (!historicalAsk && mem.status === 'superseded') continue;
            const prior = ranked.get(mem.id) || { memory: mem, lexical: 0, semantic: 0, graph: 0 };
            prior.graph = Math.max(prior.graph, h.graphScore);
            ranked.set(mem.id, prior);
          }
        } else if (seedEntities.size) {
          const graphHits = this.store.entityGraphCandidates({
            scopeKeys,
            seedEntities: [...seedEntities].slice(0, 12),
            excludeIds: [...ranked.keys()],
            limit: 12
          });
          for (const gh of graphHits) {
            ranked.set(gh.memory.id, { memory: gh.memory, lexical: 0, semantic: 0, graph: gh.graphScore });
          }
        }
        // A-MEM 双向链接 1 跳顺手扩散（同域高权重链接卡补位进候选）
        for (const sid of seedIds.slice(0, 3)) {
          for (const lk of getMemoryLinks(this.store.db, sid, { scopeKeys })) {
            if (ranked.has(lk.targetId) || (!historicalAsk && lk.targetStatus === 'superseded')) continue;
            const targetMem = this.store.getMemory(lk.targetId);
            if (!targetMem || targetMem.status === 'archived') continue;
            ranked.set(targetMem.id, {
              memory: targetMem,
              lexical: 0,
              semantic: 0,
              graph: Math.min(0.85, 0.35 * (Number(lk.weight) || 1))
            });
          }
        }
      } catch { /* 图谱扩散失败不影响主结果 */ }
    }

    // 路 4：综合打分（语义 + 词法 + 图谱 + 重要度 + ACT-R 幂律激活，只调排序不自动删）
    const curNow = now();
    const entries = [...ranked.values()].map((item) => {
      const lexicalNormal = Math.min(1, item.lexical / 18);
      const actr = computeActrActivation(item.memory, curNow);
      const recallBoost = Math.min(1, Math.log1p(Number(item.memory.recallCount) || 0) / Math.log(20));
      const days = Math.max(0, (curNow - (Number(item.memory.updatedAt) || curNow)) / 86400000);
      const decay = Math.pow(0.5, days / 120);
      const temporalBoost = actrOn ? (actr.activation * 0.10) : (recallBoost * 0.06 + decay * 0.04);
      // 非追问历史时，旧版 superseded 事实稍微降权以免盖过现行事实
      const historicalPenalty = item.memory.status === 'superseded' && !historicalAsk ? 0.25 : 0;
      const score = (semanticUsed ? (item.semantic * 0.48 + lexicalNormal * 0.20) : (lexicalNormal * 0.56))
        + item.graph * 0.14
        + (Number(item.memory.importance) || 0) / 10 * 0.08
        + temporalBoost
        - historicalPenalty;
      const validRange = item.memory.validTo > 0
        ? `${formatYearMonth(item.memory.validFrom)}~${formatYearMonth(item.memory.validTo)}（历史已变更）`
        : (item.memory.validFrom > 0 ? `${formatYearMonth(item.memory.validFrom)}起有效` : '');
      return {
        ...item.memory,
        actr,
        validRange,
        retrieval: {
          score: Math.round(score * 1000) / 1000,
          semantic: Math.round(item.semantic * 1000) / 1000,
          lexical: item.lexical,
          graph: Math.round(item.graph * 1000) / 1000,
          recallCount: Number(item.memory.recallCount) || 0,
          actrActivation: actr.activation,
          clarity: actr.clarity,
          recency: Math.round(decay * 1000) / 1000
        }
      };
    }).sort((a, b) => b.retrieval.score - a.retrieval.score || b.updatedAt - a.updatedAt).slice(0, maxItems);

    // 命中巩固：回写 recall_count + 1
    try { this.store.noteRecalled(entries.map((e) => e.id)); } catch { /* ignore */ }

    const mode = !semantic
      ? 'lexical'
      : !semanticUsed
        ? (vectorError ? 'hybrid-degraded' : 'lexical-synonym-graph')
        : (vectorBackend === 'sqlite-vec' ? 'hybrid-4way-vec0' : 'hybrid-4way');
    return { entries, vectorError, mode, vectorBackend };
  }

  listSuperseded({ scopeKeys = null, limit = 50 } = {}) {
    const n = clampInt(limit, 1, 200, 50);
    const rows = scopeKeys && scopeKeys.length
      ? this.store.listMemories({ scopeKeys, status: 'superseded', limit: n })
      : this.store.db.prepare("SELECT * FROM memories WHERE status = 'superseded' ORDER BY updated_at DESC LIMIT ?").all(n);
    return Array.isArray(rows) ? rows : (rows?.entries || []);
  }

  restoreSuperseded(id) {
    return this.store.restoreSuperseded(id);
  }

  /**
   * Rebuild local vectors without changing a memory card's semantic timestamp.
   * It is used by the external-service migration and is deliberately opt-in:
   * normal startup never turns an Embedding provider into an unbounded job.
   */
  async reindexVectors({ limit = 100000, batchSize = 8, timeoutMs = 0, force = false, fn = null } = {}) {
    const dedicatedReady = this.embedder.ready();
    const sharedStatus = semanticEngineStatus();
    const sharedReady = !dedicatedReady && sharedStatus.activeTier !== 'fts-synonym';
    const configured = dedicatedReady || sharedReady;
    const activeModel = dedicatedReady
      ? this.embeddingConfig.model
      : (sharedStatus.online?.configured
        ? sharedStatus.online.model
        : (sharedStatus.activeTier === 'local-onnx'
          ? (getConfig()?.embedding?.model || 'local-onnx')
          : (sharedStatus.offline?.installed ? `offline-zh-${sharedStatus.offline.dim}d` : '')));
    const report = { configured, model: activeModel, candidates: 0, attempted: 0, ready: 0, failed: 0 };
    if (!configured || !activeModel) return { ...report, reason: 'Embedding 未配置（请在模型库配置向量模型或下载离线中文向量包）' };
    const items = this.store.vectorWork({ model: activeModel, limit, force });
    report.candidates = items.length;
    const size = clampInt(batchSize, 1, 64, 8);
    const effectiveTimeoutMs = clampInt(timeoutMs, 0, 120000, 0);
    const notify = () => {
      if (typeof fn === 'function') fn({ ...report });
    };
    const embedBatch = async (texts) => {
      if (dedicatedReady) return this.embedder.embed(texts, { timeoutMs: effectiveTimeoutMs });
      const res = await embedTexts(texts, { timeoutMs: effectiveTimeoutMs });
      if (!res?.vectors) throw new Error('共用语义引擎未返回向量');
      return res.vectors;
    };
    const saveReady = (memory, vector) => {
      if (!vector || !vector.length) {
        saveError(memory, new Error('空向量'));
        return;
      }
      this.store.setVectorState(memory.id, {
        status: 'ready', model: activeModel, vector, preserveUpdatedAt: true
      });
      report.ready += 1;
    };
    const saveError = (memory, error) => {
      this.store.setVectorState(memory.id, {
        status: 'error', error: String(error?.message || error), model: activeModel, preserveUpdatedAt: true
      });
      report.failed += 1;
    };

    for (let offset = 0; offset < items.length; offset += size) {
      const batch = items.slice(offset, offset + size);
      report.attempted += batch.length;
      const text = batch.map((memory) => embeddingText(memory));
      try {
        const vectors = await embedBatch(text);
        if (vectors.length !== batch.length) throw new Error('Embedding 返回数量不匹配');
        batch.forEach((memory, index) => saveReady(memory, vectors[index]));
      } catch (batchError) {
        // A malformed single card must not make the rest of an import permanently unvectorizable.
        this.log.warn?.('[living-memory] 批量向量回填失败，改为逐条尝试：', batchError?.message || batchError);
        for (const memory of batch) {
          try {
            const [vector] = await embedBatch([embeddingText(memory)]);
            saveReady(memory, vector);
          } catch (error) {
            saveError(memory, error);
          }
        }
      }
      notify();
    }
    return report;
  }

  archiveMemory(id) {
    return this.store.archiveMemory(id);
  }

  unarchiveMemory(id) {
    return this.store.unarchiveMemory(id);
  }

  removeMemory(id) {
    return this.store.removeMemory(id);
  }

  recordTurn(raw) {
    return this.store.recordTurn(raw);
  }

  prune() {
    return this.store.pruneExpired();
  }

  close() {
    this.store.close();
  }
}
