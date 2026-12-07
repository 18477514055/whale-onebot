// [layer: core-bot] 自我学习安全闭环（信号采集 + 每日睡眠期复盘 + A/B 级灰度 + 48h 自动回滚 + 14 天冷却）
//
// ★ 三级变更分级（硬编码红线）：
//   - A 级：记忆卡（memories）、已核验经验（lessons）—— 可自动灰度写入并挂 learn_batch_id
//   - B 级：局部行为/梗/话术提醒（memories[rule]/memes）—— 可自动灰度写入并挂 learn_batch_id
//   - C 级：安全红线、白名单、API Key、人设核心身份 —— 严禁自动修改，直接拒绝！

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDatabase } from '../core/sqlite.js';
import { DATA_DIR } from '../core/config.js';
import { redactSecretValue } from '../core/redact.js';
import { removeLessonsByFilter, rememberLesson } from '../lessons/store.js';
import { removeMemesByFilter } from '../memes/store.js';

const SIGNAL_TYPES = new Set([
  'negative_feedback',
  'positive_feedback',
  'repeated_question',
  'tool_failure',
  'risk_alert'
]);

const MAX_SIGNALS = 5000;
const SIGNAL_RETENTION_MS = 30 * 86400_000;
const CANARY_WINDOW_MS = 48 * 3600_000;
const COOLDOWN_MS = 14 * 86400_000;
const _pool = new Map();

function dbFile(dataDir = DATA_DIR) {
  return path.join(String(dataDir || DATA_DIR || 'data'), 'self-learning.sqlite');
}

function getDb(dataDir = DATA_DIR) {
  const file = path.resolve(dbFile(dataDir));
  const cached = _pool.get(file);
  if (cached) {
    try { if (fs.existsSync(file)) return cached; } catch { /* ignore */ }
    try { cached.close(); } catch { /* ignore */ }
    _pool.delete(file);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = openDatabase(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;

    CREATE TABLE IF NOT EXISTS learning_signals (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      chat_key TEXT NOT NULL DEFAULT '',
      user_id TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lsig_time ON learning_signals(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_lsig_type_time ON learning_signals(type, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_lsig_chat ON learning_signals(chat_key, created_at DESC);

    CREATE TABLE IF NOT EXISTS learning_batches (
      batch_id TEXT PRIMARY KEY,
      tier TEXT NOT NULL DEFAULT 'A',
      scope_key TEXT NOT NULL DEFAULT '',
      topic_key TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      baseline_neg_rate REAL NOT NULL DEFAULT 0,
      items_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      canary_until INTEGER NOT NULL,
      rolled_back_at INTEGER NOT NULL DEFAULT 0,
      rollback_reason TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_lbatch_status ON learning_batches(status, created_at DESC);

    CREATE TABLE IF NOT EXISTS learning_cooldowns (
      topic_key TEXT PRIMARY KEY,
      reason TEXT NOT NULL DEFAULT '',
      until_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  _pool.set(file, db);
  return db;
}

export function closeSelfLearningDb(dataDir = '') {
  if (dataDir) {
    const file = path.resolve(dbFile(dataDir));
    const db = _pool.get(file);
    if (db) { try { db.close(); } catch { /* ignore */ } _pool.delete(file); }
    return;
  }
  for (const [k, db] of _pool.entries()) {
    try { db.close(); } catch { /* ignore */ }
    _pool.delete(k);
  }
}

function topicHash(scopeKey, topic) {
  return crypto.createHash('sha1')
    .update(`${String(scopeKey || '')}\0${String(topic || '').trim().toLowerCase()}`)
    .digest('hex')
    .slice(0, 16);
}

/** 写入一条自我学习反馈信号（30 天 / 5000 条自动上限裁剪）。 */
export function recordLearningSignal(dataDir = DATA_DIR, {
  type,
  chatKey = '',
  userId = '',
  detail = '',
  meta = {},
  createdAt = Date.now()
} = {}) {
  const t = String(type || '').trim();
  if (!SIGNAL_TYPES.has(t)) return null;
  const db = getDb(dataDir);
  const ts = Number(createdAt) || Date.now();
  const id = `sig_${ts.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const safeDetail = redactSecretValue(String(detail || '')).replace(/\s+/g, ' ').trim().slice(0, 400);
  const safeMeta = JSON.stringify(meta && typeof meta === 'object' ? meta : {}).slice(0, 1200);
  db.prepare(`
    INSERT INTO learning_signals (id, type, chat_key, user_id, detail, meta_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, t, String(chatKey || '').slice(0, 64), String(userId || '').slice(0, 40), safeDetail, safeMeta, ts);

  // 自动裁剪：保留 30 天内且最多 5000 条
  try {
    db.prepare('DELETE FROM learning_signals WHERE created_at < ?').run(ts - SIGNAL_RETENTION_MS);
    const total = Number(db.prepare('SELECT COUNT(*) AS n FROM learning_signals').get()?.n || 0);
    if (total > MAX_SIGNALS) {
      db.prepare(`
        DELETE FROM learning_signals WHERE id IN (
          SELECT id FROM learning_signals ORDER BY created_at ASC LIMIT ?
        )
      `).run(total - MAX_SIGNALS);
    }
  } catch { /* ignore */ }

  return { id, type: t, chatKey, createdAt: ts };
}

export function listLearningSignals(dataDir = DATA_DIR, { limit = 50, type = '', chatKey = '' } = {}) {
  const db = getDb(dataDir);
  const n = Math.max(1, Math.min(200, Number(limit) || 50));
  const clauses = [];
  const args = [];
  if (type && SIGNAL_TYPES.has(type)) { clauses.push('type = ?'); args.push(type); }
  if (chatKey) { clauses.push('chat_key = ?'); args.push(String(chatKey)); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`SELECT * FROM learning_signals ${where} ORDER BY created_at DESC LIMIT ?`).all(...args, n).map((r) => ({
    id: r.id,
    type: r.type,
    chatKey: r.chat_key,
    userId: r.user_id,
    detail: r.detail,
    meta: (() => { try { return JSON.parse(r.meta_json || '{}'); } catch { return {}; } })(),
    createdAt: Number(r.created_at) || 0
  }));
}

export function listLearningBatches(dataDir = DATA_DIR, { limit = 30 } = {}) {
  const db = getDb(dataDir);
  const n = Math.max(1, Math.min(100, Number(limit) || 30));
  return db.prepare('SELECT * FROM learning_batches ORDER BY created_at DESC LIMIT ?').all(n).map((r) => ({
    batchId: r.batch_id,
    tier: r.tier,
    scopeKey: r.scope_key,
    topicKey: r.topic_key,
    summary: r.summary,
    status: r.status,
    baselineNegRate: Number(r.baseline_neg_rate) || 0,
    itemsCount: Number(r.items_count) || 0,
    createdAt: Number(r.created_at) || 0,
    canaryUntil: Number(r.canary_until) || 0,
    rolledBackAt: Number(r.rolled_back_at) || 0,
    rollbackReason: r.rollback_reason || ''
  }));
}

function isInCooldown(db, topicKey, nowMs = Date.now()) {
  const row = db.prepare('SELECT until_at FROM learning_cooldowns WHERE topic_key = ?').get(topicKey);
  return Boolean(row && Number(row.until_at) > nowMs);
}

/** 计算指定时间窗内的负向反馈率（negative_feedback / (negative + positive + 1)）。 */
function computeNegativeStats(db, scopeKey, sinceMs, untilMs) {
  const scopeClause = scopeKey ? 'AND chat_key = ?' : '';
  const args = scopeKey ? [sinceMs, untilMs, scopeKey] : [sinceMs, untilMs];
  const rows = db.prepare(`
    SELECT type, COUNT(*) AS n FROM learning_signals
    WHERE created_at >= ? AND created_at <= ? ${scopeClause}
    GROUP BY type
  `).all(...args);
  let neg = 0;
  let pos = 0;
  let risk = 0;
  for (const r of rows) {
    if (r.type === 'negative_feedback') neg = Number(r.n) || 0;
    else if (r.type === 'positive_feedback') pos = Number(r.n) || 0;
    else if (r.type === 'risk_alert') risk = Number(r.n) || 0;
  }
  const rate = neg / Math.max(1, neg + pos + 2);
  return { neg, pos, risk, rate };
}

/** 登记一个新的灰度学习批次（用于测试或睡眠复盘）。 */
export function registerLearningBatch(dataDir = DATA_DIR, {
  batchId = '',
  tier = 'A',
  scopeKey = 'owner-global',
  topicKey = '',
  summary = '',
  itemsCount = 1,
  createdAt = Date.now()
} = {}) {
  const cleanTier = String(tier || 'A').toUpperCase();
  // 硬红线：禁止 C 级变更
  if (cleanTier !== 'A' && cleanTier !== 'B') {
    throw new Error(`禁止自动执行 ${cleanTier} 级自我学习变更（仅允许 A/B 级）`);
  }
  const db = getDb(dataDir);
  const ts = Number(createdAt) || Date.now();
  const tKey = topicKey || topicHash(scopeKey, summary);
  if (isInCooldown(db, tKey, ts)) {
    return { skipped: true, reason: 'cooldown_active', topicKey: tKey };
  }
  const id = batchId || `learn_${ts.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const baseline = computeNegativeStats(db, scopeKey === 'owner-global' ? '' : scopeKey, ts - 7 * 86400_000, ts);
  db.prepare(`
    INSERT INTO learning_batches (
      batch_id, tier, scope_key, topic_key, summary, status,
      baseline_neg_rate, items_count, created_at, canary_until
    ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
  `).run(
    id, cleanTier, String(scopeKey || ''), tKey,
    redactSecretValue(String(summary || '')).slice(0, 240),
    baseline.rate, Math.max(0, Number(itemsCount) || 0), ts, ts + CANARY_WINDOW_MS
  );
  return { ok: true, batchId: id, tier: cleanTier, topicKey: tKey, baselineNegRate: baseline.rate };
}

/** 一键或灰度自动回滚指定学习批次，级联清理 memories / lessons / memes 并写入 14 天冷却。 */
export function rollbackLearningBatch({
  dataDir = DATA_DIR,
  batchId,
  reason = 'manual_rollback',
  livingMemoryStore = null,
  nowMs = Date.now()
} = {}) {
  const id = String(batchId || '').trim();
  if (!id) throw new Error('batchId 不能为空');
  const db = getDb(dataDir);
  const row = db.prepare('SELECT * FROM learning_batches WHERE batch_id = ?').get(id);
  if (!row) return { ok: false, error: '未找到该学习批次' };
  if (row.status === 'rolled_back') return { ok: true, alreadyRolledBack: true, batchId: id };

  let memoriesRemoved = 0;
  if (livingMemoryStore && typeof livingMemoryStore.rollbackBatch === 'function') {
    const r = livingMemoryStore.rollbackBatch(id);
    memoriesRemoved = Number(r?.rolledBack ?? r?.deleted ?? 0);
  }
  const lessonsRemoved = Number(removeLessonsByFilter({ learnBatchId: id, dryRun: false })?.deleted || 0);
  const memesRemoved = Number(removeMemesByFilter({ learnBatchId: id, dryRun: false })?.deleted || 0);

  db.prepare(`
    UPDATE learning_batches SET status = 'rolled_back', rolled_back_at = ?, rollback_reason = ?
    WHERE batch_id = ?
  `).run(nowMs, String(reason || 'manual_rollback').slice(0, 120), id);

  if (row.topic_key) {
    db.prepare(`
      INSERT INTO learning_cooldowns (topic_key, reason, until_at, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(topic_key) DO UPDATE SET reason = excluded.reason, until_at = excluded.until_at, created_at = excluded.created_at
    `).run(row.topic_key, String(reason || 'rollback').slice(0, 120), nowMs + COOLDOWN_MS, nowMs);
  }

  return {
    ok: true,
    batchId: id,
    reason,
    removed: { memories: memoriesRemoved, lessons: lessonsRemoved, memes: memesRemoved },
    cooldownDays: 14
  };
}

/**
 * 评估全部处于 48h 灰度观察期的学习批次：
 * - 命中 risk_alert，或负向反馈率较基线上升 ≥50% 且至少出现 3 次负向反馈 → 自动回滚 + 14 天冷却；
 * - 超过 48h 灰度期且无异常 → 自动毕业（graduated）。
 */
export function evaluateCanaryBatches({ dataDir = DATA_DIR, livingMemoryStore = null, nowMs = Date.now() } = {}) {
  const db = getDb(dataDir);
  const active = db.prepare("SELECT * FROM learning_batches WHERE status = 'active'").all();
  const rolledBack = [];
  const graduated = [];

  for (const b of active) {
    const scope = b.scope_key && b.scope_key !== 'owner-global' ? b.scope_key : '';
    const stats = computeNegativeStats(db, scope, Number(b.created_at) || 0, nowMs);
    const baseline = Math.max(0.05, Number(b.baseline_neg_rate) || 0);
    const spike = stats.neg >= 3 && stats.rate >= baseline * 1.5;
    if (stats.risk > 0 || spike) {
      const reason = stats.risk > 0
        ? `canary_risk_alert(${stats.risk})`
        : `canary_negative_spike(neg=${stats.neg},rate=${stats.rate.toFixed(2)},base=${baseline.toFixed(2)})`;
      const res = rollbackLearningBatch({ dataDir, batchId: b.batch_id, reason, livingMemoryStore, nowMs });
      rolledBack.push(res);
      continue;
    }
    if (nowMs >= Number(b.canary_until || 0)) {
      db.prepare("UPDATE learning_batches SET status = 'graduated' WHERE batch_id = ?").run(b.batch_id);
      graduated.push(b.batch_id);
    }
  }

  return { ok: true, checked: active.length, rolledBack, graduated };
}

function parseProposalsJson(raw) {
  const s = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const p = JSON.parse(s);
    return Array.isArray(p) ? p : (Array.isArray(p?.proposals) ? p.proposals : []);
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
 * 睡眠期每日自我复盘（聚合近 24h 反馈信号，只生成 A/B 级安全改进卡并挂上 learn_batch_id 灰度发布）。
 */
export async function runSleepBehaviorReview({
  dataDir = DATA_DIR,
  livingMemoryStore = null,
  livingMemoryService = null,
  chatCompletionFn = null,
  nowMs = Date.now()
} = {}) {
  const canaryReport = evaluateCanaryBatches({ dataDir, livingMemoryStore, nowMs });
  try {
    const db = getDb(dataDir);
    const since = nowMs - 24 * 3600_000;
    const recentSignals = db.prepare(`
      SELECT * FROM learning_signals WHERE created_at >= ? ORDER BY created_at DESC LIMIT 60
    `).all(since);

    const actionable = recentSignals.filter((s) => s.type === 'negative_feedback' || s.type === 'tool_failure' || s.type === 'repeated_question');
    if (actionable.length < 2 || typeof chatCompletionFn !== 'function') {
      return { ok: true, canary: canaryReport, createdBatches: [], skippedReason: actionable.length < 2 ? 'insufficient_signals' : 'no_llm' };
    }

    const lines = actionable.slice(0, 24).map((s) => `- [${s.type}] (${s.chat_key || 'global'}) ${s.detail}`).join('\n');
    let proposals = [];
    try {
      const res = await chatCompletionFn({
        messages: [{
          role: 'system',
          content: [
            '你是机器人的睡眠期行为复盘助手。根据近 24 小时的反馈与失误信号，提炼最多 2 条可落地的 A 级（经验/规则记忆）或 B 级（局部话术改进）。',
            '严禁提出 C 级改动（安全规则、白名单、API 密钥、人设身份）。',
            '严格返回 JSON 数组：[{"tier":"A|B","scopeKey":"group:xxx或owner-global","topic":"短标题","wrong":"此前问题","right":"改进做法"}]；若信号零散不值得改，返回 []。'
          ].join('\n')
        }, { role: 'user', content: lines }],
        temperature: 0.15,
        maxTokens: 900,
        purpose: 'judge'
      });
      proposals = parseProposalsJson(res?.message?.content).slice(0, 2);
    } catch {
      return { ok: true, canary: canaryReport, createdBatches: [], skippedReason: 'llm_error' };
    }

    const createdBatches = [];
    for (const p of proposals) {
      const tier = String(p?.tier || 'A').toUpperCase();
      if (tier !== 'A' && tier !== 'B') continue; // 硬拒绝 C 级
      const topic = redactSecretValue(String(p?.topic || '')).trim().slice(0, 60);
      const wrong = redactSecretValue(String(p?.wrong || '')).trim().slice(0, 240);
      const right = redactSecretValue(String(p?.right || '')).trim().slice(0, 360);
      if (!topic || !right) continue;
      const scopeKey = /^(group|private):\d+$/.test(String(p?.scopeKey || '')) ? p.scopeKey : 'owner-global';
      const reg = registerLearningBatch(dataDir, {
        tier,
        scopeKey,
        topicKey: topicHash(scopeKey, topic),
        summary: `${topic}：${right}`.slice(0, 180),
        itemsCount: 1,
        createdAt: nowMs
      });
      if (reg.skipped) continue;

      // 写入带 learnBatchId 的记忆卡或经验教训
      let written = false;
      if (/^(group|private):\d+$/.test(scopeKey) && wrong) {
        try {
          rememberLesson({
            chatKey: scopeKey,
            topic,
            wrong,
            right,
            source: `sleep-review:${reg.batchId}`,
            verified: true,
            learnBatchId: reg.batchId
          });
          written = true;
        } catch { /* fallback to livingMemory */ }
      }
      if (livingMemoryService || livingMemoryStore) {
        try {
          const payload = {
            scopeKey,
            type: 'rule',
            summary: `自我复盘（${topic}）：${right}`.slice(0, 240),
            content: wrong ? `此前问题：${wrong}\n改进做法：${right}` : right,
            importance: 6,
            confidence: 0.78,
            tags: ['self-learning', `tier-${tier}`],
            source: { origin: 'self-learning', batchId: reg.batchId, tier },
            learnBatchId: reg.batchId
          };
          if (livingMemoryService) await livingMemoryService.upsertMemory(payload);
          else livingMemoryStore.upsertMemory(payload);
          written = true;
        } catch { /* ignore */ }
      }
      if (written) createdBatches.push(reg);
    }

    return { ok: true, canary: canaryReport, createdBatches };
  } finally {
    closeSelfLearningDb(dataDir);
  }
}
