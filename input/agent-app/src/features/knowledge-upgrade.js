// [layer: core-bot] P0 知识库后台分批静默升级引擎（影子表构建 → 完整性核验 → 原子切换）。
//
// ★ Q15 数据安全铁律（严禁违背）：
//   「在确认新数据完整可用之前，绝不清理任何旧数据！」
//   - 全程写入独立影子表 `docs_stage`，绝不修改/删除现役 `docs` / `docs_fts` / `docs_vec`；
//   - 每处理完 1 份文档立即落盘断点（`kb_upgrade_state`），手机断电/重启/暂停后无缝续传；
//   - 缺失磁盘源文件时，自动按现役 `docs.source` 聚合还原并补齐结构前缀与章节摘要；
//   - 全部源文档处理完后，严格校验 `stagedChunks > 0` 且源覆盖率 ≥ 95% 且抽样可读，
//     验证 100% 通过后才在单事务内原子替换该库旧数据并刷新 FTS5/向量与元认知书架目录。

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createLogger } from '../core/logger.js';
import {
  loadLibraries,
  indexPath,
  chunkTextStructured,
  ensureCognitiveTables,
  refreshLibraryManifest,
  writeStatsSnapshotPublic,
  ftsTokenizeTextPublic,
  embedBatchPublic,
  resolveVecPathPublic,
  preloadVecPublic
} from './knowledge-lib.js';

const log = createLogger('kb-upgrade');

function sha256Of(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function walkLibraryFiles(dirs, exts, max = 20000) {
  const out = [];
  const extset = new Set((exts || ['.md', '.txt']).map((e) => String(e).toLowerCase()));
  for (const root of (dirs || [])) {
    const walk = (dir, depth) => {
      if (out.length >= max || depth > 8) return;
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (out.length >= max) break;
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { walk(full, depth + 1); continue; }
        if (!e.isFile()) continue;
        if (!extset.has(path.extname(e.name).toLowerCase())) continue;
        out.push({ full, root });
      }
    };
    walk(root, 0);
  }
  return out;
}

/** 为单份文档调用关闭思考主模型生成 ≤50 字章节语境摘要（失败静默降级为零成本结构前缀）。 */
async function generateChapterSummary(memoryChat, { libName, source, sampleText }) {
  if (typeof memoryChat !== 'function') return '';
  const excerpt = String(sampleText || '').replace(/\s+/g, ' ').trim().slice(0, 900);
  if (excerpt.length < 80) return '';
  try {
    const resp = await memoryChat([
      {
        role: 'system',
        content: '用一句不超过 45 字的中文精炼概括这份资料文档的主题、适用范围与核心专有名词。不要客套，不要标号，直接输出一句摘要。'
      },
      {
        role: 'user',
        content: `资料库：${libName}\n文档：${source}\n节选：${excerpt}`
      }
    ]);
    const raw = String(resp?.message?.content ?? resp?.content ?? (typeof resp === 'string' ? resp : '')).replace(/\s+/g, ' ').trim();
    return raw.slice(0, 60);
  } catch {
    return '';
  }
}

export class BackgroundKbUpgrader {
  constructor({ dataDir, memoryChat = null, isChatBusy = null } = {}) {
    this.dataDir = String(dataDir || '');
    this.memoryChat = memoryChat;
    this.isChatBusy = isChatBusy;
    this.running = false;
    this.paused = false;
    this.currentLib = '';
    this.lastError = '';
    this.startedAt = 0;
    this.updatedAt = 0;
    this._loopPromise = null;
  }

  setMemoryChat(fn) { this.memoryChat = fn; }
  setIsChatBusy(fn) { this.isChatBusy = fn; }

  /** 读取所有库的后台静默升级实时进度（供 KnowledgeScreen 展示进度条与暂停/继续按钮）。 */
  getStatus() {
    const p = indexPath(this.dataDir);
    const states = {};
    if (fs.existsSync(p)) {
      const db = new DatabaseSync(p, { readOnly: true });
      try {
        const has = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kb_upgrade_state'").get());
        if (has) {
          for (const r of db.prepare('SELECT * FROM kb_upgrade_state').all()) {
            states[String(r.lib_id)] = {
              libId: String(r.lib_id),
              status: String(r.status || 'idle'),
              totalSources: Number(r.total_sources) || 0,
              doneSources: Number(r.done_sources) || 0,
              upgradedChunks: Number(r.upgraded_chunks) || 0,
              lastSource: String(r.last_source || ''),
              error: String(r.error || ''),
              updatedAt: Number(r.updated_at) || 0
            };
          }
        }
      } catch { /* ignore */ }
      finally { try { db.close(); } catch {} }
    }
    return {
      running: this.running,
      paused: this.paused,
      currentLib: this.currentLib,
      lastError: this.lastError,
      startedAt: this.startedAt,
      updatedAt: this.updatedAt,
      libraries: states
    };
  }

  pause() {
    this.paused = true;
    this.updatedAt = Date.now();
    return this.getStatus();
  }

  resume(opts = {}) {
    this.paused = false;
    if (!this.running) return this.start(opts);
    this.updatedAt = Date.now();
    return this.getStatus();
  }

  start({ libId = '', chapterSummary = true } = {}) {
    this.paused = false;
    if (this.running) return this.getStatus();
    this.running = true;
    this.lastError = '';
    this.startedAt = Date.now();
    this.updatedAt = Date.now();
    this._loopPromise = this.#runAll({ libId, chapterSummary })
      .catch((err) => {
        this.lastError = String(err?.message ?? err);
        log.warn('[kb-upgrade] 后台静默升级异常终止（旧数据 100% 完好）:', this.lastError);
      })
      .finally(() => {
        this.running = false;
        this.currentLib = '';
        this.updatedAt = Date.now();
      });
    return this.getStatus();
  }

  async waitForIdle() {
    if (this._loopPromise) {
      try { await this._loopPromise; } catch {}
    }
  }

  async #runAll({ libId = '', chapterSummary = true } = {}) {
    const libs = loadLibraries(this.dataDir);
    const targets = libId
      ? (libs[libId] ? [libs[libId]] : [])
      : Object.values(libs).filter((x) => x.enabled !== false);
    if (!targets.length) return;

    for (const lib of targets) {
      if (this.paused) break;
      this.currentLib = lib.id;
      this.updatedAt = Date.now();
      await this.upgradeLibraryShadow(lib, { chapterSummary });
    }
  }

  /**
   * 单库影子表升级（可单测调用）：
   * 1. 收集源文档（优先磁盘原文件，缺失时按现役 docs.source 聚合）；
   * 2. 逐源结构化切片 + 零成本前缀 + 可选章节摘要，写入 docs_stage 并逐条持久化断点；
   * 3. 校验新数据完整可读后，在单个 BEGIN IMMEDIATE 事务内原子切换旧表并刷新 FTS5/向量/书架目录。
   */
  async upgradeLibraryShadow(lib, { chapterSummary = true, yieldMs = 120 } = {}) {
    const p = indexPath(this.dataDir);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const vecMod = await preloadVecPublic();
    const db = new DatabaseSync(p, { allowExtension: true });
    let hasVec = false;
    try {
      db.exec('PRAGMA journal_mode=WAL');
      db.exec('PRAGMA busy_timeout=5000');
      ensureCognitiveTables(db);
      try { db.loadExtension(resolveVecPathPublic(vecMod, this.dataDir)); hasVec = true; } catch { hasVec = false; }

      // 枚举数据源：优先扫描磁盘原始文件；若磁盘无文件但现役 docs 有预建数据，则从 docs 按 source 聚合原地升级
      const diskFiles = walkLibraryFiles(lib.dirs, lib.exts);
      const sources = [];
      if (diskFiles.length > 0) {
        for (const { full, root } of diskFiles) {
          const rel = (root ? path.relative(root, full) : path.basename(full)).split(path.sep).join('/');
          sources.push({ mode: 'disk', source: rel, fullPath: full });
        }
      } else {
        const existingSources = db.prepare('SELECT DISTINCT source FROM docs WHERE lib=? ORDER BY source').all(lib.id);
        for (const row of existingSources) {
          sources.push({ mode: 'db', source: String(row.source || '') });
        }
      }

      if (!sources.length) {
        db.prepare(`
          INSERT OR REPLACE INTO kb_upgrade_state(lib_id, status, total_sources, done_sources, upgraded_chunks, last_source, error, updated_at)
          VALUES(?, 'skipped_empty', 0, 0, 0, '', '', ?)
        `).run(lib.id, Date.now());
        return { libId: lib.id, status: 'skipped_empty', chunks: 0 };
      }

      // 读取已完成断点（实现断电/暂停后零重复续传）
      const doneSet = new Set(
        db.prepare('SELECT DISTINCT source FROM docs_stage WHERE lib=?').all(lib.id).map((r) => String(r.source || ''))
      );
      let stagedChunks = Number(db.prepare('SELECT COUNT(*) AS n FROM docs_stage WHERE lib=?').get(lib.id)?.n) || 0;
      const upsertState = db.prepare(`
        INSERT OR REPLACE INTO kb_upgrade_state(lib_id, status, total_sources, done_sources, upgraded_chunks, last_source, error, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insStage = db.prepare(`
        INSERT OR REPLACE INTO docs_stage(lib, source, chunk_no, heading_path, text, sha256)
        VALUES(?, ?, ?, ?, ?, ?)
      `);
      const delStageSource = db.prepare('DELETE FROM docs_stage WHERE lib=? AND source=?');

      upsertState.run(lib.id, 'running', sources.length, doneSet.size, stagedChunks, '', '', Date.now());

      for (const item of sources) {
        if (this.paused) {
          upsertState.run(lib.id, 'paused', sources.length, doneSet.size, stagedChunks, item.source, '', Date.now());
          return { libId: lib.id, status: 'paused', doneSources: doneSet.size, totalSources: sources.length, chunks: stagedChunks };
        }
        if (doneSet.has(item.source)) continue;

        // 聊天活跃时自动礼让，避免抢占 CPU/模型
        if (typeof this.isChatBusy === 'function' && this.isChatBusy()) {
          await new Promise((r) => setTimeout(r, 800));
        } else if (yieldMs > 0) {
          await new Promise((r) => setTimeout(r, yieldMs));
        }

        let rawText = '';
        if (item.mode === 'disk') {
          try { rawText = fs.readFileSync(item.fullPath, 'utf8'); } catch { continue; }
        } else {
          const oldChunks = db.prepare('SELECT text FROM docs WHERE lib=? AND source=? ORDER BY chunk_no ASC').all(lib.id, item.source);
          rawText = oldChunks.map((r) => String(r.text || '')).join('\n\n');
        }
        if (!rawText.trim()) continue;

        const fileHash = sha256Of(rawText);
        const chapterSum = chapterSummary
          ? await generateChapterSummary(this.memoryChat, { libName: lib.name || lib.id, source: item.source, sampleText: rawText })
          : '';
        const structured = chunkTextStructured(rawText, {
          size: 900,
          overlap: 120,
          libName: lib.name || lib.id,
          source: item.source,
          chapterSummary: chapterSum
        });
        if (!structured.length) continue;

        db.exec('BEGIN IMMEDIATE');
        try {
          delStageSource.run(lib.id, item.source);
          for (let i = 0; i < structured.length; i += 1) {
            insStage.run(lib.id, item.source, i, structured[i].headingPath || '', structured[i].text, fileHash);
          }
          doneSet.add(item.source);
          stagedChunks = Number(db.prepare('SELECT COUNT(*) AS n FROM docs_stage WHERE lib=?').get(lib.id)?.n) || 0;
          upsertState.run(lib.id, 'running', sources.length, doneSet.size, stagedChunks, item.source, '', Date.now());
          db.exec('COMMIT');
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        }
        this.updatedAt = Date.now();
      }

      // ★ 切换前严格完整性校验（确认新数据完整可用前，绝不清理旧数据！）
      const stagedCount = Number(db.prepare('SELECT COUNT(*) AS n FROM docs_stage WHERE lib=?').get(lib.id)?.n) || 0;
      const stagedSourceCount = Number(db.prepare('SELECT COUNT(DISTINCT source) AS n FROM docs_stage WHERE lib=?').get(lib.id)?.n) || 0;
      const oldSourceCount = Number(db.prepare('SELECT COUNT(DISTINCT source) AS n FROM docs WHERE lib=?').get(lib.id)?.n) || 0;
      const sampleRow = db.prepare('SELECT text FROM docs_stage WHERE lib=? LIMIT 1').get(lib.id);
      const minRequiredSources = oldSourceCount > 0 ? Math.max(1, Math.floor(oldSourceCount * 0.95)) : 1;

      if (stagedCount <= 0 || stagedSourceCount < minRequiredSources || !String(sampleRow?.text || '').trim()) {
        const msg = `校验未通过（stagedChunks=${stagedCount}, stagedSources=${stagedSourceCount}/${oldSourceCount}），已保留全部旧数据未清理`;
        upsertState.run(lib.id, 'verify_failed', sources.length, doneSet.size, stagedCount, '', msg, Date.now());
        log.warn(`[kb-upgrade] ${lib.id} ${msg}`);
        return { libId: lib.id, status: 'verify_failed', error: msg };
      }

      // 预计算新向量（如有可用在线向量服务，分批在切换事务外完成，不长时间锁库）
      const stagedRows = db.prepare('SELECT id, source, chunk_no, heading_path, text, sha256 FROM docs_stage WHERE lib=? ORDER BY source, chunk_no').all(lib.id);
      const vectors = new Array(stagedRows.length).fill(null);
      if (hasVec) {
        const BATCH = 32;
        for (let i = 0; i < stagedRows.length; i += BATCH) {
          if (this.paused) {
            upsertState.run(lib.id, 'paused', sources.length, doneSet.size, stagedCount, 'embedding_paused', '', Date.now());
            return { libId: lib.id, status: 'paused', doneSources: doneSet.size, totalSources: sources.length, chunks: stagedCount };
          }
          const slice = stagedRows.slice(i, i + BATCH);
          try {
            const embs = await embedBatchPublic(slice.map((r) => r.text));
            if (Array.isArray(embs)) {
              for (let j = 0; j < slice.length; j += 1) vectors[i + j] = embs[j] || null;
            }
          } catch {
            // 向量失败不阻塞切换，FTS5 全文与结构前缀仍完整可用
            break;
          }
        }
      }

      // ★ 单事务原子切换（Verify-Then-Swap）：先删旧、写新、刷 FTS5/向量/kb_files/书架，任一错回滚保旧库
      db.exec('BEGIN IMMEDIATE');
      try {
        const oldIds = db.prepare('SELECT id FROM docs WHERE lib=?').all(lib.id).map((r) => Number(r.id)).filter(Boolean);
        const hasFts = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='docs_fts'").get());
        if (oldIds.length) {
          if (hasVec) {
            const delVec = db.prepare('DELETE FROM docs_vec WHERE rowid=?');
            for (const id of oldIds) { try { delVec.run(BigInt(id)); } catch {} }
          }
          if (hasFts) {
            const delFts = db.prepare('DELETE FROM docs_fts WHERE rowid=?');
            for (const id of oldIds) { try { delFts.run(id); } catch {} }
          }
        }
        db.prepare('DELETE FROM docs WHERE lib=?').run(lib.id);

        const insDoc = db.prepare('INSERT INTO docs(lib, source, chunk_no, text) VALUES(?, ?, ?, ?)');
        const insFts = hasFts ? db.prepare('INSERT INTO docs_fts(rowid, lib, tokens) VALUES(?, ?, ?)') : null;
        const insVec = hasVec ? db.prepare('INSERT INTO docs_vec(rowid, embedding) VALUES(?, ?)') : null;
        const perSourceCount = new Map();
        const perSourceHash = new Map();

        for (let i = 0; i < stagedRows.length; i += 1) {
          const r = stagedRows[i];
          const res = insDoc.run(lib.id, r.source, Number(r.chunk_no) || 0, r.text);
          const rowid = Number(res.lastInsertRowid);
          if (insFts && rowid) {
            try { insFts.run(rowid, lib.id, ftsTokenizeTextPublic(`${r.source} ${r.text}`)); } catch {}
          }
          if (insVec && rowid && vectors[i]) {
            try { insVec.run(BigInt(rowid), new Uint8Array(vectors[i].buffer)); } catch {}
          }
          perSourceCount.set(r.source, (perSourceCount.get(r.source) || 0) + 1);
          perSourceHash.set(r.source, String(r.sha256 || ''));
        }

        const insFile = db.prepare(`
          INSERT OR REPLACE INTO kb_files(lib_id, rel_path, sha256, mtime_ms, chunk_count, embed_model_sig, indexed_at)
          VALUES(?, ?, ?, ?, ?, ?, ?)
        `);
        const now = Date.now();
        for (const [src, cnt] of perSourceCount.entries()) {
          insFile.run(lib.id, src, perSourceHash.get(src) || '', now, cnt, hasVec ? 'vec1024' : 'fts', now);
        }
        // 新库确认提交成功，清理该库影子表并标记完成
        db.prepare('DELETE FROM docs_stage WHERE lib=?').run(lib.id);
        refreshLibraryManifest(db, lib.id, lib.name || lib.id);
        upsertState.run(lib.id, 'completed', sources.length, sources.length, stagedRows.length, '', '', now);
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        upsertState.run(lib.id, 'failed', sources.length, doneSet.size, stagedCount, '', String(err?.message ?? err), Date.now());
        throw err;
      }

      try { writeStatsSnapshotPublic(this.dataDir, db); } catch {}
      log.info(`[kb-upgrade] ✓ 资料库「${lib.id}」影子表校验通过并完成原子切换（${stagedRows.length} 段）`);
      return { libId: lib.id, status: 'completed', chunks: stagedRows.length, sources: sources.length };
    } finally {
      try { db.close(); } catch {}
    }
  }
}

let _singleton = null;
export function getBackgroundKbUpgrader(opts = {}) {
  if (!_singleton) {
    _singleton = new BackgroundKbUpgrader(opts);
  } else {
    if (opts.dataDir && !_singleton.dataDir) _singleton.dataDir = String(opts.dataDir);
    if (opts.memoryChat) _singleton.setMemoryChat(opts.memoryChat);
    if (opts.isChatBusy) _singleton.setIsChatBusy(opts.isChatBusy);
  }
  return _singleton;
}
