// knowledge-hub.mjs —— 三个库的**同层只读入口**（D287：行为归运行端，库也归运行端）。
//
// 为什么要有它：B 站侧本来只有 `bili-library/*.jsonl` 一个库，QQ 侧另有
// 「知识库」（`data/knowledge-lib/index.sqlite` 的 docs 表）与「记忆库」
// （`data/living-memory/living-memory.sqlite` 的 memories 表）。用户要的是
// **底层一体、来源分开**：同一个检索入口，命中项各自标来源，谁也不改写谁。
//
// 三个库都是只读打开：QQ 侧的正主（agent 进程）正在写它们，这里只读不写，
// 任何一个库缺失/损坏/被占用都只是「这一路没有结果」，绝不影响整轮行为。
import fs from 'node:fs';
import path from 'node:path';

const SNIPPET = 160;

function listify(v) {
  return Array.isArray(v) ? v : [];
}

function snippet(text, query, width = SNIPPET) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= width) return s;
  const lower = s.toLowerCase();
  const at = query ? lower.indexOf(query.toLowerCase()) : -1;
  const start = at > width / 3 ? Math.max(0, at - Math.floor(width / 3)) : 0;
  return (start > 0 ? '…' : '') + s.slice(start, start + width) + '…';
}

/** 只读打开一个 sqlite；打不开就返回 null（不抛）。 */
function openReadOnly(file) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    // 延迟引入：没有 node:sqlite 的运行环境也不该在模块加载期炸开。
    const { DatabaseSync } = process.getBuiltinModule
      ? process.getBuiltinModule('node:sqlite')
      : { DatabaseSync: null };
    if (!DatabaseSync) return null;
    return new DatabaseSync(file, { readOnly: true, allowExtension: false });
  } catch {
    return null;
  }
}

function closeQuietly(db) {
  if (!db) return;
  try { db.close(); } catch { /* 只读句柄关不掉不影响结果 */ }
}

function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * @param {{dataDir?:string, logger?:{warn?:Function}}} [options]
 */
export function createKnowledgeHub({ dataDir, logger } = {}) {
  const root = String(dataDir || '.');
  const biliDir = path.join(root, 'bili-library');
  const knowledgeFile = path.join(root, 'knowledge-lib', 'index.sqlite');
  const memoryFile = path.join(root, 'living-memory', 'living-memory.sqlite');
  const warn = (message) => {
    try { logger?.warn?.(message); } catch { /* 日志失败不影响检索 */ }
  };

  /** 各库现在能不能读（App/看板用它解释「为什么这里没东西」）。 */
  function availability() {
    const dbK = openReadOnly(knowledgeFile);
    let knowledge = false;
    try { knowledge = Boolean(dbK?.prepare('SELECT 1 FROM docs LIMIT 1')); } catch { knowledge = false; }
    if (dbK) { try { dbK.prepare('SELECT count(*) FROM docs').get(); knowledge = true; } catch { knowledge = false; } }
    closeQuietly(dbK);
    const dbM = openReadOnly(memoryFile);
    let memory = false;
    if (dbM) { try { dbM.prepare('SELECT count(*) FROM memories').get(); memory = true; } catch { memory = false; } }
    closeQuietly(dbM);
    return {
      bili: fs.existsSync(biliDir),
      knowledge,
      memory,
    };
  }

  function searchBili(query, limit) {
    const q = String(query || '').trim().toLowerCase();
    const hits = [];
    for (const v of readJsonl(path.join(biliDir, 'videos.jsonl'))) {
      const hay = `${v.bvid ?? ''} ${v.title ?? ''} ${v.author ?? ''} ${v.desc ?? ''}`.toLowerCase();
      if (!hay.includes(q)) continue;
      hits.push({
        source: 'bili',
        title: String(v.title ?? '').slice(0, 60),
        text: snippet(`${v.title ?? ''}｜${v.author ?? ''}｜${v.desc ?? ''}`, q),
        ref: String(v.bvid ?? ''),
        at: Number(v.lastSeenAt ?? v.firstSeenAt ?? v.at) || 0,
      });
    }
    for (const [file, label] of [['comments','评论'],['replies','回复'],['digest','摘要']]) {
      for (const c of readJsonl(path.join(biliDir, file + '.jsonl'))) {
        const text = String(c.text ?? c.summary ?? '').trim();
        if (!text || !`${c.bvid ?? ''} ${c.title ?? ''} ${text}`.toLowerCase().includes(q)) continue;
        hits.push({
          source: 'bili', title: `${label} · ${String(c.title || c.bvid || '')}`,
          text: snippet(text, q), ref: String(c.rpid || c.bvid || ''),
          at: Number(c.storedAt ?? c.condensedAt ?? c.at) || 0,
        });
      }
    }
    return hits.sort((a, b) => b.at - a.at).slice(0, limit);
  }

  function searchKnowledge(query, limit) {
    const q = String(query || '').toLowerCase();
    if (!q) return [];
    const db = openReadOnly(knowledgeFile);
    if (!db) return [];
    try {
      const rows = db.prepare('SELECT lib, source, text FROM docs WHERE lower(text) LIKE ? LIMIT ?')
        .all(`%${q}%`, limit);
      return rows.map((row) => ({
        source: 'knowledge',
        title: `${String(row.lib ?? '')} · ${path.basename(String(row.source ?? ''))}`.slice(0, 60),
        text: snippet(row.text, q),
        ref: String(row.source ?? ''),
        at: 0,
      }));
    } catch (error) {
      warn(`知识库检索跳过：${error?.message ?? error}`);
      return [];
    } finally {
      closeQuietly(db);
    }
  }

  function searchMemory(query, limit) {
    const q = String(query || '').toLowerCase();
    if (!q) return [];
    const db = openReadOnly(memoryFile);
    if (!db) return [];
    try {
      const rows = db.prepare(`SELECT summary, content, scope_key, importance FROM memories
        WHERE lower(search_text) LIKE ? ORDER BY importance DESC LIMIT ?`).all(`%${q}%`, limit);
      return rows.map((row) => ({
        source: 'memory',
        title: String(row.summary ?? '').slice(0, 60),
        text: snippet(row.content || row.summary, q),
        ref: String(row.scope_key ?? ''),
        at: 0,
      }));
    } catch (error) {
      warn(`记忆库检索跳过：${error?.message ?? error}`);
      return [];
    } finally {
      closeQuietly(db);
    }
  }

  /**
   * 一次查三个库，结果按来源标注合并。
   * @param {string} query
   * @param {{limit?:number, sources?:string[], perSource?:number}} [options]
   */
  function search(query, { limit = 6, sources, perSource = 3 } = {}) {
    const want = new Set(listify(sources).length ? sources : ['bili', 'knowledge', 'memory']);
    const out = [];
    // 仅显式请求 B 站来源时允许空查询取最近记录；不混入私信与待审草稿。
    if (want.has('bili') && (String(query ?? '').trim() || want.size === 1)) out.push(...searchBili(query, perSource));
    if (want.has('knowledge')) out.push(...searchKnowledge(query, perSource));
    if (want.has('memory')) out.push(...searchMemory(query, perSource));
    return out.slice(0, Math.max(1, Number(limit) || 6));
  }

  return { search, availability, paths: { biliDir, knowledgeFile, memoryFile } };
}
