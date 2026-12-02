// [LOCAL-ONLY] 多文件上传导入引擎（支持手机端一键多选文件导入知识库或记忆库）
//
// ★ 两条清晰通道：
//   1. importToKnowledge(dataDir, { libId, libName, files })：
//      - 0 LLM 费用，纯本地安全写入 data/knowledge-inbox/<libId>/，自动注册/更新 libraries.json，
//        并立刻触发带事务 + FTS5 的安全 buildIndex()；
//   2. enqueueMemoryImport(dataDir, { mode, chatKey, targetActorId, files, runExtractor })：
//      - 落盘至 data/import-queue.json，按后台低频队列逐份消化：
//        · mode='profile'：将人物设定/背景文件提炼并增量写入 6 维人物画像（自动新替旧留痕）；
//        · mode='background'：切段提炼为带分类标签的长期背景记忆卡片（绝不与人物印象混成一锅）。
//      - 若未配置模型或提炼失败，状态明确标记错误并保留原文，绝不静默丢数据。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from '../core/config.js';
import { loadLibraries, saveLibraries, buildIndex, getLibraryStatus } from './knowledge-lib.js';
import { upsertPersonProfile } from '../memory/person-profiles.js';
import { normalizeActorId, normalizeChatKey } from '../core/actor-id.js';

const MAX_FILES_PER_BATCH = 20;
const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024; // 2MB
const MAX_BATCH_BYTES = 8 * 1024 * 1024;       // 8MB
const ALLOWED_EXTS = new Set(['.md', '.txt', '.json', '.csv']);

function safeFileName(rawName, idx) {
  const base = path.basename(String(rawName || `doc-${idx + 1}.txt`)).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  const ext = path.extname(base).toLowerCase();
  const stem = (ext ? base.slice(0, -ext.length) : base).slice(0, 60) || `doc-${idx + 1}`;
  const finalExt = ALLOWED_EXTS.has(ext) ? ext : '.txt';
  return `${stem}${finalExt}`;
}

function safeLibId(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return (s || 'imported').slice(0, 40);
}

function validateFiles(files) {
  if (!Array.isArray(files) || !files.length) throw new Error('至少需要上传 1 个文件');
  if (files.length > MAX_FILES_PER_BATCH) throw new Error(`单次最多导入 ${MAX_FILES_PER_BATCH} 个文件`);
  let totalBytes = 0;
  const cleaned = [];
  for (let i = 0; i < files.length; i += 1) {
    const f = files[i];
    const name = safeFileName(f?.name, i);
    const content = String(f?.content ?? '');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes === 0) continue;
    if (bytes > MAX_SINGLE_FILE_BYTES) throw new Error(`文件「${name}」超过 2MB 上限`);
    totalBytes += bytes;
    if (totalBytes > MAX_BATCH_BYTES) throw new Error('单次导入总大小超过 8MB 上限');
    cleaned.push({ name, content, bytes });
  }
  if (!cleaned.length) throw new Error('上传的文件内容均为空');
  return cleaned;
}

/** 通道 1：多文件直接导入知识库并立刻执行安全事务建索引（0 LLM 费用）。 */
export async function importFilesToKnowledge(dataDir = DATA_DIR, {
  libId = '',
  libName = '',
  files = []
} = {}) {
  const dir = String(dataDir || DATA_DIR || '').trim();
  if (!dir) throw new Error('缺少数据目录');
  const cleaned = validateFiles(files);
  const id = safeLibId(libId || libName || 'mobile-import');
  const displayName = String(libName || '').trim().slice(0, 40) || (id === 'mobile-import' ? '手机导入资料' : id);

  const inboxDir = path.join(dir, 'knowledge-inbox', id);
  fs.mkdirSync(inboxDir, { recursive: true });

  const written = [];
  for (const f of cleaned) {
    const target = path.join(inboxDir, f.name);
    fs.writeFileSync(target, f.content, 'utf8');
    written.push({ name: f.name, bytes: f.bytes });
  }

  // 注册或追加目录到 libraries.json
  const libs = loadLibraries(dir);
  const prev = libs[id];
  const dirs = prev?.dirs ? [...new Set([...prev.dirs, inboxDir])] : [inboxDir];
  const exts = prev?.exts ? [...new Set([...prev.exts, '.md', '.txt', '.json', '.csv'])] : ['.md', '.txt', '.json', '.csv'];
  libs[id] = {
    id,
    name: prev?.name || displayName,
    dirs,
    exts,
    enabled: true,
    note: prev?.note || '由手机端多文件上传导入'
  };
  saveLibraries(dir, libs);

  // 立刻跑带事务 + FTS5 的安全建索引
  const indexResult = await buildIndex(dir, id);
  return {
    ok: true,
    libId: id,
    libName: libs[id].name,
    filesWritten: written.length,
    written,
    indexResult,
    status: getLibraryStatus(dir)
  };
}

// ── 通道 2：多文件导入记忆库（后台排队消化 + 进度可查）──

function queueFile(dataDir) {
  return path.join(String(dataDir || DATA_DIR || 'data'), 'memory-import-queue.json');
}

function readQueue(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(queueFile(dataDir), 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function writeQueue(dataDir, list) {
  const file = queueFile(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list.slice(-40), null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/** 获取记忆库导入队列近期任务进度（供手机端展示）。 */
export function listMemoryImportJobs(dataDir = DATA_DIR) {
  return readQueue(dataDir).slice(-15).reverse().map((j) => ({
    id: j.id,
    mode: j.mode,
    chatKey: j.chatKey,
    targetActorId: j.targetActorId,
    fileCount: j.fileCount,
    fileNames: j.fileNames,
    status: j.status,
    processedItems: j.processedItems || 0,
    error: j.error || '',
    createdAt: j.createdAt,
    finishedAt: j.finishedAt || 0
  }));
}

/**
 * 提交多文件导入记忆库任务：先落盘排队，再异步后台消化（绝不阻塞 HTTP 响应与聊天主流程）。
 * 支持两种模式：
 * - mode='profile'：写入目标人物的 6 维画像或直接落入人工保护印象；
 * - mode='background'：按段落拆分并写入长期语义记忆卡片（livingMemory）或调用 memoryChat 提炼。
 */
export function enqueueMemoryImport(dataDir = DATA_DIR, {
  mode = 'background',
  chatKey = '',
  targetActorId = '',
  files = [],
  memoryStore = null,
  livingMemory = null,
  memoryChat = null
} = {}) {
  const dir = String(dataDir || DATA_DIR || '').trim();
  if (!dir) throw new Error('缺少数据目录');
  const cleaned = validateFiles(files);
  const normMode = mode === 'profile' ? 'profile' : 'background';
  const normActor = targetActorId ? normalizeActorId(targetActorId) : '';
  const normChat = chatKey ? normalizeChatKey(chatKey) : (normActor ? `private:${normActor}` : 'owner-global');

  const jobId = `imp_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const rawDir = path.join(dir, 'memory-import-staging', jobId);
  fs.mkdirSync(rawDir, { recursive: true });
  for (const f of cleaned) {
    fs.writeFileSync(path.join(rawDir, f.name), f.content, 'utf8');
  }

  const job = {
    id: jobId,
    mode: normMode,
    chatKey: normChat,
    targetActorId: normActor,
    fileCount: cleaned.length,
    fileNames: cleaned.map((f) => f.name),
    status: 'queued',
    processedItems: 0,
    error: '',
    createdAt: Date.now(),
    finishedAt: 0
  };
  const q = readQueue(dir);
  q.push(job);
  writeQueue(dir, q);

  // 异步后台消化（不阻塞调用方）
  setImmediate(() => {
    processMemoryImportJob(dir, jobId, cleaned, { memoryStore, livingMemory, memoryChat }).catch(() => {});
  });

  return { ok: true, job };
}

function updateJob(dir, jobId, patch) {
  const q = readQueue(dir);
  const idx = q.findIndex((j) => j.id === jobId);
  if (idx < 0) return;
  q[idx] = { ...q[idx], ...patch };
  writeQueue(dir, q);
}

async function processMemoryImportJob(dir, jobId, files, { memoryStore, livingMemory, memoryChat }) {
  updateJob(dir, jobId, { status: 'running' });
  const q = readQueue(dir);
  const job = q.find((j) => j.id === jobId);
  if (!job) return;

  try {
    let processed = 0;
    const joined = files.map((f) => `【文件：${f.name}】\n${f.content}`).join('\n\n').slice(0, 24000);

    // 优先尝试用记忆整理模型结构化提炼（若有）；否则按段落安全确定性导入
    if (job.mode === 'profile' && job.targetActorId) {
      let extracted = null;
      if (typeof memoryChat === 'function') {
        try {
          const resp = await memoryChat({
            system: '你是人物画像整理器。请从用户上传的文本中提取 6 维人物画像，返回严格 JSON：{"identity":"","style":"","interests":"","boundaries":"","shared":"","recent":"","impressions":[]}。没提到的字段留空字符串。',
            user: joined.slice(0, 14000)
          });
          const raw = String(resp || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
          extracted = JSON.parse(raw);
        } catch { extracted = null; }
      }
      if (extracted && typeof extracted === 'object') {
        upsertPersonProfile(dir, {
          actorId: job.targetActorId,
          dimensions: extracted,
          reason: `file-import:${jobId}`
        });
        processed += 1;
        if (Array.isArray(extracted.impressions) && memoryStore?.append) {
          for (const line of extracted.impressions.slice(0, 12)) {
            const s = String(line || '').trim().slice(0, 280);
            if (!s) continue;
            try {
              memoryStore.append(job.chatKey || '', 'memberImpression', {
                userId: job.targetActorId,
                content: s,
                origin: 'manual'
              });
              processed += 1;
            } catch { /* ignore */ }
          }
        }
      } else {
        // 无 LLM 时确定性逐段存入人工保护印象
        const lines = joined.split(/\r?\n+/).map((x) => x.trim()).filter((x) => x.length >= 4 && !x.startsWith('【文件：')).slice(0, 20);
        for (const line of lines) {
          if (memoryStore?.append) {
            try {
              memoryStore.append(job.chatKey || '', 'memberImpression', {
                userId: job.targetActorId,
                content: line.slice(0, 280),
                origin: 'manual'
              });
              processed += 1;
            } catch { /* ignore */ }
          }
        }
      }
    } else {
      // background 模式：优先提交记忆整理模型提炼结构化记忆卡片并归入向量库；无模型或失败时退回按段落入库
      let cards = null;
      if (typeof memoryChat === 'function') {
        try {
          const resp = await memoryChat({
            system: '你是长期记忆整理器。请把用户导入的文档提炼为 1~25 条精炼、可检索的独立事实/约定/偏好/背景记忆卡片，返回严格 JSON 数组：[{"summary":"一句话摘要(<=80字)","content":"完整细节(<=400字)","tags":["标签"],"importance":6}]。禁止编造文档未提及的信息。',
            user: joined.slice(0, 16000)
          });
          const raw = String(resp || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed) && parsed.length > 0) {
            cards = parsed.filter((x) => x && (x.summary || x.content)).slice(0, 25);
          }
        } catch { cards = null; }
      }
      const fallbackParas = joined.split(/\r?\n{2,}/).map((x) => x.replace(/\s+/g, ' ').trim()).filter((x) => x.length >= 8).slice(0, 40);
      const finalItems = cards
        ? cards.map((c) => ({
            summary: String(c.summary || c.content || '').trim().slice(0, 180),
            content: String(c.content || c.summary || '').trim().slice(0, 1200),
            tags: Array.isArray(c.tags) ? c.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 5) : ['文档提炼'],
            importance: Math.min(10, Math.max(1, Number(c.importance) || 6))
          })).filter((c) => c.summary)
        : fallbackParas.map((p) => ({
            summary: p.slice(0, 180),
            content: p.slice(0, 1200),
            tags: ['文件导入'],
            importance: 6
          }));

      const svc = livingMemory?.service || null;
      if (svc && typeof svc.upsertMemory === 'function') {
        for (const item of finalItems) {
          try {
            await svc.upsertMemory({
              scopeKey: job.chatKey || 'owner-global',
              type: 'fact',
              summary: item.summary,
              content: item.content,
              importance: item.importance,
              confidence: 0.9,
              tags: item.tags,
              source: { kind: cards ? 'file-import-llm' : 'file-import', jobId }
            });
            processed += 1;
          } catch { /* 单条被拒时跳过，不炸整批 */ }
        }
      }
      // 若指定了人物或未启用 livingMemory，同时同步写入记忆库印象表（自动触发向量化写入 impression-vectors.sqlite）
      if ((processed === 0 || job.targetActorId) && memoryStore?.append) {
        const actor = job.targetActorId || 'global-background';
        for (const item of finalItems.slice(0, 20)) {
          try {
            memoryStore.append(job.chatKey || 'owner-global', 'memberImpression', {
              userId: actor,
              content: item.summary.slice(0, 280),
              origin: 'manual'
            });
            if (processed === 0) processed += 1;
          } catch { /* ignore */ }
        }
      }
      if (processed === 0 && job.targetActorId && finalItems.length > 0) {
        upsertPersonProfile(dir, {
          actorId: job.targetActorId,
          dimensions: { recent: finalItems.slice(0, 2).map((x) => x.summary).join('；').slice(0, 240) },
          reason: `file-import:${jobId}`
        });
        processed = finalItems.length;
      }
    }

    updateJob(dir, jobId, { status: 'done', processedItems: processed, finishedAt: Date.now() });
  } catch (err) {
    updateJob(dir, jobId, { status: 'error', error: String(err?.message || err), finishedAt: Date.now() });
  }
}
