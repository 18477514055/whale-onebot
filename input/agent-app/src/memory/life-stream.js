/**
 * [layer: core-bot] P2 统一后台生活流（robot_life_stream + CurrentActivity）：
 * - 汇总 B 站巡看、lifeFeed 见闻、dailyMoments 动态与精力休眠/睡眠巩固真实事件；
 * - 无近期动作时仅按当前 PAD / 睡眠压力 S / 社交电量 B / 本地时段做客观状态推演，绝不编造虚假外出经历；
 * - 为 prompt.js 生成 ≤ 80 字的当下生活切片，并为看板/心情页提供轨迹接口。
 */
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../core/sqlite.js';
import { safeSlice } from '../core/util.js';
const cleanText = (v, n) => safeSlice(String(v ?? '').replace(/\s+/g, ' ').trim(), n);

const DB_NAME = 'life-stream.sqlite';
const MAX_ROWS = 400;

function dbPath(dataDir) {
  return path.join(String(dataDir || '.'), DB_NAME);
}

function openLifeDb(dataDir) {
  const dir = path.resolve(String(dataDir || '.'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = openDatabase(dbPath(dir));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS robot_life_stream (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      source TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      ref_id TEXT NOT NULL DEFAULT '',
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_life_stream_at ON robot_life_stream(at DESC);
    CREATE INDEX IF NOT EXISTS idx_life_stream_ref ON robot_life_stream(ref_id);
  `);
  return db;
}

/**
 * 写入一条真实生活流事件（同 refId 10 分钟内自动去重）。
 */
export function recordLifeEvent(dataDir, {
  kind = 'activity',
  source = 'agent',
  title = '',
  summary = '',
  tags = [],
  refId = '',
  at = Date.now()
} = {}) {
  const cleanTitle = cleanText(String(title || ''), 120);
  const cleanSummary = cleanText(String(summary || ''), 280);
  if (!cleanTitle && !cleanSummary) return null;
  const ts = Math.max(0, Number(at) || Date.now());
  const ref = cleanText(String(refId || ''), 160);
  const db = openLifeDb(dataDir);
  try {
    if (ref) {
      const dup = db.prepare('SELECT id FROM robot_life_stream WHERE ref_id = ? AND ABS(? - at) < 600000 LIMIT 1').get(ref, ts);
      if (dup) return dup.id;
    }
    const id = `ls-${ts.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const cleanTags = JSON.stringify(
      [...new Set((Array.isArray(tags) ? tags : []).map((t) => cleanText(String(t || ''), 32)).filter(Boolean))].slice(0, 10)
    );
    db.prepare(`
      INSERT INTO robot_life_stream (id, kind, source, title, summary, tags_json, ref_id, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, cleanText(kind, 40) || 'activity', cleanText(source, 40) || 'agent', cleanTitle || cleanSummary, cleanSummary, cleanTags, ref, ts);

    const count = Number(db.prepare('SELECT COUNT(*) AS n FROM robot_life_stream').get()?.n || 0);
    if (count > MAX_ROWS) {
      db.prepare(`
        DELETE FROM robot_life_stream
        WHERE id NOT IN (SELECT id FROM robot_life_stream ORDER BY at DESC LIMIT ?)
      `).run(MAX_ROWS);
    }
    return id;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/**
 * 从现有持久化产物（bili-actions.jsonl、life-feed.json、daily-moments.json）幂等同步近期真实动作。
 */
export function syncExternalLifeSources(dataDir, { now = Date.now() } = {}) {
  const dir = path.resolve(String(dataDir || '.'));
  const lookbackMs = 24 * 3600_000;
  let synced = 0;

  // 1. B 站行为日志（只读末尾 40 行）
  try {
    const biliFile = path.join(dir, 'bili-actions.jsonl');
    if (fs.existsSync(biliFile)) {
      const lines = fs.readFileSync(biliFile, 'utf8').trim().split('\n').slice(-40);
      for (const raw of lines) {
        let obj;
        try { obj = JSON.parse(raw); } catch { continue; }
        const ts = Number(obj?.at) || 0;
        if (!ts || now - ts > lookbackMs) continue;
        const kind = String(obj?.kind || obj?.action || '');
        if (!/browse|watch|comment|like|dm|live/i.test(kind)) continue;
        const detail = cleanText(String(obj?.detail || obj?.title || ''), 120);
        if (!detail) continue;
        const id = recordLifeEvent(dir, {
          kind: 'bili_browse',
          source: 'bilibili',
          title: detail,
          summary: detail,
          tags: ['bilibili', kind],
          refId: `bili:${ts}:${kind}`,
          at: ts
        });
        if (id) synced += 1;
      }
    }
  } catch { /* ignore */ }

  // 2. life-feed 近期采集/分享见闻
  try {
    const lfFile = path.join(dir, 'life-feed.json');
    if (fs.existsSync(lfFile)) {
      const lf = JSON.parse(fs.readFileSync(lfFile, 'utf8'));
      for (const cand of (Array.isArray(lf?.candidates) ? lf.candidates.slice(0, 12) : [])) {
        const ts = Number(cand?.fetchedAt || cand?.publishedAt || 0);
        if (!ts || now - ts > lookbackMs) continue;
        const title = cleanText(String(cand?.title || ''), 120);
        if (!title) continue;
        const id = recordLifeEvent(dir, {
          kind: 'life_feed',
          source: String(cand?.source || 'life-feed'),
          title,
          summary: cleanText(String(cand?.summary || title), 200),
          tags: Array.isArray(cand?.tags) ? cand.tags : ['life-feed'],
          refId: `lf:${cand?.id || title}`,
          at: ts
        });
        if (id) synced += 1;
      }
    }
  } catch { /* ignore */ }

  // 3. daily-moments 最近动态
  try {
    const dmFile = path.join(dir, 'daily-moments.json');
    if (fs.existsSync(dmFile)) {
      const dm = JSON.parse(fs.readFileSync(dmFile, 'utf8'));
      const recs = Array.isArray(dm?.records) ? dm.records.slice(-8) : [];
      for (const rec of recs) {
        if (rec?.status !== 'published') continue;
        const ts = Number(rec?.publishedAt || rec?.updatedAt || rec?.createdAt || 0);
        if (!ts || now - ts > lookbackMs) continue;
        const text = cleanText(String(rec?.text || rec?.content || ''), 120);
        if (!text) continue;
        const id = recordLifeEvent(dir, {
          kind: 'daily_moment',
          source: 'qzone',
          title: `发了条空间动态：${text}`,
          summary: text,
          tags: ['daily-moments'],
          refId: `dm:${rec?.id || ts}`,
          at: ts
        });
        if (id) synced += 1;
      }
    }
  } catch { /* ignore */ }

  return synced;
}

export function listLifeStream(dataDir, { limit = 20 } = {}) {
  const n = Math.max(1, Math.min(100, Math.round(Number(limit) || 20)));
  if (!fs.existsSync(dbPath(dataDir))) return [];
  const db = openLifeDb(dataDir);
  try {
    return db.prepare('SELECT * FROM robot_life_stream ORDER BY at DESC LIMIT ?').all(n).map((r) => ({
      id: r.id,
      kind: r.kind,
      source: r.source,
      title: r.title,
      summary: r.summary,
      tags: (() => { try { return JSON.parse(r.tags_json || '[]'); } catch { return []; } })(),
      refId: r.ref_id,
      at: Number(r.at) || 0
    }));
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/**
 * 合成「此刻在干嘛」极简切片（严格 ≤ 80 字，全真实行为 + 客观状态推演，绝不编造虚假外出）。
 */
export function currentActivitySlice(dataDir, { now = Date.now(), moodState = null, maxChars = 80, sync = true } = {}) {
  if (sync) {
    try { syncExternalLifeSources(dataDir, { now }); } catch { /* ignore */ }
  }
  const recent = listLifeStream(dataDir, { limit: 12 });
  const fresh = recent.find((e) => {
    const age = now - e.at;
    const maxAge = e.kind === 'sleep_consolidate' ? 8 * 3600_000 : 3 * 3600_000;
    return age >= 0 && age <= maxAge;
  });

  let slice = '';
  let sourceKind = 'state_deduction';
  if (fresh) {
    sourceKind = fresh.kind;
    if (fresh.kind === 'bili_browse') {
      slice = `刚才在B站看了「${cleanText(fresh.title, 36)}」`;
    } else if (fresh.kind === 'daily_moment') {
      slice = `刚才发了条日常动态（${cleanText(fresh.summary || fresh.title, 36)}）`;
    } else if (fresh.kind === 'sleep_consolidate') {
      slice = `刚睡醒并梳理了最近的回忆（${cleanText(fresh.summary || fresh.title, 34)}）`;
    } else if (fresh.kind === 'life_feed') {
      slice = `刚在外面刷到了「${cleanText(fresh.title, 36)}」`;
    } else {
      slice = cleanText(fresh.title || fresh.summary, 60);
    }
  } else {
    const pad = moodState?.pad || {};
    const sleeping = moodState?.sleeping === true;
    const sleepStress = Number(pad.sleepStress ?? 0);
    const battery = Number(pad.socialBattery ?? 70);
    const shanghaiHour = new Date(now + 8 * 3600_000).getUTCHours();

    if (sleeping || sleepStress >= 0.72 || shanghaiHour < 7) {
      slice = '这个点有点犯困，正在挂机歇着（刚被叫醒的话还迷糊着）';
    } else if (battery < 25) {
      slice = '社交电量偏低，安静挂机潜水歇会儿';
    } else if (shanghaiHour >= 23 || shanghaiHour <= 1) {
      slice = '夜深了有点准备收工歇息，还在顺便看一眼屏幕';
    } else {
      slice = '正挂着刷刷屏摸会儿鱼';
    }
  }

  return {
    slice: cleanText(slice, Math.max(20, Math.min(120, Number(maxChars) || 80))),
    sourceKind,
    hasRealEvent: Boolean(fresh),
    recentEvents: recent
  };
}
