// [LOCAL-ONLY] 6 维立体人物画像数据库（中量级 Hindsight Entity Mental Model）
//
// ★ 设计要点（严格按用户 P2-Q12 / Q13 / Q16 / Q18 对齐）：
//   1. 纯 SQLite 独立只追加库 `data/person-profiles.sqlite`（绝不破坏既有 people/*.json 或 messages.sqlite）；
//   2. 6 个清晰结构化维度（每个维度可独立演进，绝不揉成杂乱流水账）：
//      - identity   : 基本身份与背景（职业/学校/所在城市/角色定位等）
//      - style      : 性格与说话风格（幽默/直爽/慢热/爱吐槽等）
//      - interests  : 兴趣爱好与常聊话题（爱玩的游戏/关注领域/喜好）
//      - boundaries : 沟通偏好与雷点边界（互动习惯学习：喜欢简短还是详细、讨厌剧透等）
//      - shared     : 彼此关系与共同梗（互动习惯/专属梗/重要互动经历）
//      - recent     : 近期动态与约定（最近在忙的事/约好的事）
//   3. 自动新替旧 + 历史留痕：每次维度内容变化时，旧版本自动归档进 `profile_history`（status='superseded'），
//      聊天只用最新版本，手机端随时可翻看已过时记录并一键恢复！
//   4. 省钱硬闸门：路人（< 15 句）零 LLM 仅记元数据；常客（>= 15 句 且自上次整理后新增 >= 5 句）才触发增量更新。
//   5. 跨平台通用：使用 core/actor-id.js，QQ / B站 / 抖音各自按平台隔离存储。

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeActorId, platformOfActor } from '../core/actor-id.js';

export const PROFILE_DIMENSIONS = Object.freeze([
  { key: 'identity',   label: '基本身份与背景' },
  { key: 'style',      label: '性格与说话风格' },
  { key: 'interests',  label: '兴趣爱好与常聊话题' },
  { key: 'boundaries', label: '沟通偏好与雷点边界' },
  { key: 'shared',     label: '彼此关系与共同梗' },
  { key: 'recent',     label: '近期动态与约定' }
]);

const DIM_KEYS = new Set(PROFILE_DIMENSIONS.map((d) => d.key));
const DB_NAME = 'person-profiles.sqlite';
const _pool = new Map();

function clean(v, max = 260) {
  return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function profileDbPath(dataDir) {
  return path.join(String(dataDir || ''), DB_NAME);
}

function getDb(dataDir) {
  const file = profileDbPath(dataDir);
  if (!file || !String(dataDir || '').trim()) return null;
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
    CREATE TABLE IF NOT EXISTS person_profiles (
      actor_id TEXT PRIMARY KEY,
      platform TEXT NOT NULL DEFAULT 'qq',
      display_name TEXT NOT NULL DEFAULT '',
      identity TEXT NOT NULL DEFAULT '',
      style TEXT NOT NULL DEFAULT '',
      interests TEXT NOT NULL DEFAULT '',
      boundaries TEXT NOT NULL DEFAULT '',
      shared TEXT NOT NULL DEFAULT '',
      recent TEXT NOT NULL DEFAULT '',
      msg_count_at_update INTEGER NOT NULL DEFAULT 0,
      recall_count INTEGER NOT NULL DEFAULT 0,
      last_recalled_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS profile_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id TEXT NOT NULL,
      dimension TEXT NOT NULL,
      old_value TEXT NOT NULL,
      new_value TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'superseded',
      reason TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ph_actor ON profile_history(actor_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ph_status ON profile_history(status, created_at DESC);
  `);
  _pool.set(key, db);
  return db;
}

export function closePersonProfileDb(dataDir = '') {
  if (dataDir) {
    const key = path.resolve(profileDbPath(dataDir));
    const db = _pool.get(key);
    if (db) { try { db.close(); } catch { /* ignore */ } _pool.delete(key); }
    return;
  }
  for (const [k, db] of _pool.entries()) {
    try { db.close(); } catch { /* ignore */ }
    _pool.delete(k);
  }
}

/** 读取某个人的 6 维立体画像（无记录返回 null）。 */
export function getPersonProfile(dataDir, rawActorId) {
  const actorId = normalizeActorId(rawActorId);
  if (!actorId) return null;
  const db = getDb(dataDir);
  if (!db) return null;
  try {
    const r = db.prepare('SELECT * FROM person_profiles WHERE actor_id = ?').get(actorId);
    if (!r) return null;
    return {
      actorId: String(r.actor_id),
      platform: String(r.platform || platformOfActor(actorId)),
      displayName: String(r.display_name || ''),
      dimensions: {
        identity: String(r.identity || ''),
        style: String(r.style || ''),
        interests: String(r.interests || ''),
        boundaries: String(r.boundaries || ''),
        shared: String(r.shared || ''),
        recent: String(r.recent || '')
      },
      msgCountAtUpdate: Number(r.msg_count_at_update) || 0,
      recallCount: Number(r.recall_count) || 0,
      lastRecalledAt: Number(r.last_recalled_at) || 0,
      updatedAt: Number(r.updated_at) || 0,
      createdAt: Number(r.created_at) || 0
    };
  } catch {
    return null;
  }
}

/**
 * 省钱硬闸门（P2-Q12 & Q16）：判断该人是否值得触发一次后台 LLM 整理/画像增量更新。
 * 规则：累计发言 >= minTotalMsgs（默认 15）且自上次更新后新增发言 >= minDeltaMsgs（默认 5）。
 */
export function shouldUpdatePersonProfile(dataDir, rawActorId, totalMsgCount, {
  minTotalMsgs = 15,
  minDeltaMsgs = 5,
  force = false
} = {}) {
  const total = Math.max(0, Number(totalMsgCount) || 0);
  if (force) return { allow: total > 0, reason: 'force' };
  if (total < minTotalMsgs) return { allow: false, reason: 'below-total-threshold' };
  const prev = getPersonProfile(dataDir, rawActorId);
  const prevCount = prev ? prev.msgCountAtUpdate : 0;
  const delta = total - prevCount;
  if (prev && delta < minDeltaMsgs) return { allow: false, reason: 'below-delta-threshold', delta };
  return { allow: true, reason: prev ? 'incremental' : 'initial', delta };
}

/**
 * 增量写入/更新 6 维立体人物画像，自动将变更的维度旧值归档为 `superseded`（新替旧留痕）。
 */
export function upsertPersonProfile(dataDir, {
  actorId: rawId,
  displayName = '',
  dimensions = {},
  msgCountAtUpdate = 0,
  reason = 'auto-consolidate',
  allowClear = false,
  now = Date.now()
} = {}) {
  const actorId = normalizeActorId(rawId);
  if (!actorId) return { ok: false, error: '无效的用户标识' };
  const db = getDb(dataDir);
  if (!db) return { ok: false, error: '人物画像库不可用' };

  const prev = getPersonProfile(dataDir, actorId);
  const nextDims = {
    identity: prev?.dimensions.identity || '',
    style: prev?.dimensions.style || '',
    interests: prev?.dimensions.interests || '',
    boundaries: prev?.dimensions.boundaries || '',
    shared: prev?.dimensions.shared || '',
    recent: prev?.dimensions.recent || ''
  };

  const superseded = [];
  for (const [k, rawVal] of Object.entries(dimensions || {})) {
    if (!DIM_KEYS.has(k)) continue;
    const val = clean(rawVal, 260);
    if (!val && !allowClear) continue;
    const oldVal = nextDims[k];
    if (oldVal && oldVal !== val) {
      superseded.push({ dimension: k, oldValue: oldVal, newValue: val });
    }
    nextDims[k] = val;
  }

  const finalName = clean(displayName, 60) || prev?.displayName || '';
  const finalMsgCount = Math.max(Number(prev?.msgCountAtUpdate) || 0, Number(msgCountAtUpdate) || 0);
  const createdAt = prev?.createdAt || now;

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      INSERT INTO person_profiles
        (actor_id, platform, display_name, identity, style, interests, boundaries, shared, recent,
         msg_count_at_update, updated_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(actor_id) DO UPDATE SET
        display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE person_profiles.display_name END,
        identity = excluded.identity,
        style = excluded.style,
        interests = excluded.interests,
        boundaries = excluded.boundaries,
        shared = excluded.shared,
        recent = excluded.recent,
        msg_count_at_update = MAX(person_profiles.msg_count_at_update, excluded.msg_count_at_update),
        updated_at = excluded.updated_at
    `).run(
      actorId,
      platformOfActor(actorId),
      finalName,
      nextDims.identity,
      nextDims.style,
      nextDims.interests,
      nextDims.boundaries,
      nextDims.shared,
      nextDims.recent,
      finalMsgCount,
      now,
      createdAt
    );

    const insHist = db.prepare(`
      INSERT INTO profile_history (actor_id, dimension, old_value, new_value, status, reason, created_at)
      VALUES (?, ?, ?, ?, 'superseded', ?, ?)
    `);
    for (const s of superseded) {
      insHist.run(actorId, s.dimension, s.oldValue, s.newValue, clean(reason, 80), now);
    }
    db.exec('COMMIT');
    return { ok: true, actorId, supersededCount: superseded.length, profile: getPersonProfile(dataDir, actorId) };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    return { ok: false, error: String(err?.message || err) };
  }
}

/** 命中巩固计数（聊天引用到某人画像时顺手 +1，纯本地零 LLM）。 */
export function noteProfileRecalled(dataDir, rawActorId, now = Date.now()) {
  const actorId = normalizeActorId(rawActorId);
  if (!actorId) return;
  try {
    const db = getDb(dataDir);
    db?.prepare('UPDATE person_profiles SET recall_count = recall_count + 1, last_recalled_at = ? WHERE actor_id = ?')
      .run(now, actorId);
  } catch { /* ignore */ }
}

/** 列出已过时/被替换的画像旧记录（供手机端查看与一键恢复）。 */
export function listSupersededHistory(dataDir, { actorId = '', limit = 50 } = {}) {
  const db = getDb(dataDir);
  if (!db) return [];
  try {
    const n = Math.max(1, Math.min(200, Number(limit) || 50));
    const norm = actorId ? normalizeActorId(actorId) : '';
    const rows = norm
      ? db.prepare("SELECT * FROM profile_history WHERE actor_id = ? AND status = 'superseded' ORDER BY created_at DESC LIMIT ?").all(norm, n)
      : db.prepare("SELECT * FROM profile_history WHERE status = 'superseded' ORDER BY created_at DESC LIMIT ?").all(n);
    const dimLabel = Object.fromEntries(PROFILE_DIMENSIONS.map((d) => [d.key, d.label]));
    return rows.map((r) => ({
      id: Number(r.id),
      source: 'profile',
      actorId: String(r.actor_id),
      dimension: String(r.dimension),
      dimensionLabel: dimLabel[String(r.dimension)] || String(r.dimension),
      oldValue: String(r.old_value || ''),
      newValue: String(r.new_value || ''),
      reason: String(r.reason || ''),
      createdAt: Number(r.created_at) || 0
    }));
  } catch {
    return [];
  }
}

/** 一键恢复某条被替换的旧画像维度（把 old_value 还原回去，并将当前值记为已恢复）。 */
export function restoreSupersededHistory(dataDir, historyId, now = Date.now()) {
  const id = Number(historyId);
  if (!Number.isFinite(id) || id <= 0) return { ok: false, error: '无效的历史记录编号' };
  const db = getDb(dataDir);
  if (!db) return { ok: false, error: '人物画像库不可用' };
  try {
    const row = db.prepare('SELECT * FROM profile_history WHERE id = ?').get(id);
    if (!row) return { ok: false, error: '找不到该历史记录' };
    const dim = String(row.dimension || '');
    if (!DIM_KEYS.has(dim)) return { ok: false, error: '不支持的维度' };
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE person_profiles SET ${dim} = ?, updated_at = ? WHERE actor_id = ?`)
        .run(String(row.old_value || ''), now, String(row.actor_id));
      db.prepare("UPDATE profile_history SET status = 'restored' WHERE id = ?").run(id);
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
    return { ok: true, actorId: String(row.actor_id), dimension: dim, restoredValue: String(row.old_value || '') };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

/** 把 6 维立体画像渲染成紧凑高粒度文本行（供人物卡使用，空维度跳过）。 */
export function formatProfileLines(profile) {
  if (!profile?.dimensions) return [];
  const lines = [];
  for (const d of PROFILE_DIMENSIONS) {
    const v = String(profile.dimensions[d.key] || '').trim();
    if (v) lines.push(`- ${d.label}：${v}`);
  }
  return lines;
}
