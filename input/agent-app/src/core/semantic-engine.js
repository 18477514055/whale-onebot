// [LOCAL-ONLY] 记忆库与知识库共用的「三层语义检索引擎」
//
// ★ 三层无缝降级（零崩溃、不强求环境变量、配一次两边同时生效）：
//   第 1 层（在线向量 API）：自动复用 ecnu.env / config.providers（知识库或模型页已配的向量模型）/ LIVING_MEMORY_EMBEDDING_*；
//   第 2 层（纯 JS 离线轻量中文向量包 · 路线 A）：从 data/models/semantic-zh/ 读取纯二进制量化静态词向量包
//            （格式 whale-zh-vec-v1，零原生 C++ 依赖、1~3ms 计算、不挑 Android ARM64 芯片）；
//   第 3 层（零下载垫底 · 高级语义增强）：中文近义词语义簇扩展 + 词法/FTS5 混合 + RRF 倒数排名融合。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, getConfig } from './config.js';

const DEFAULT_ECNU_ENV = path.join(os.homedir(), '.hindsight', 'profiles', 'ecnu.env');

// 离线轻量静态词向量包标准目录（App 一键下载落盘到此目录，改完即生效）
export function offlineModelDir(dataDir = DATA_DIR) {
  return path.join(String(dataDir || DATA_DIR || 'data'), 'models', 'semantic-zh');
}

export function offlineModelPath(dataDir = DATA_DIR) {
  return path.join(offlineModelDir(dataDir), 'zh-mini-vec.bin');
}

// ── 第 3 层垫底：中文高频日常聊天语义近义簇（用于零向量时的查询语义扩展）──
const SYNONYM_CLUSTERS = [
  ['猫', '猫咪', '喵星人', '毛孩子', '主子', '英短', '布偶', '橘猫', '小猫'],
  ['狗', '狗狗', '汪星人', '修勾', '毛孩子', '柯基', '柴犬', '金毛', '小狗'],
  ['累', '好累', '疲惫', '困', '想睡', '熬夜', '通宵', '加班', '打工', '社畜', '撑不住'],
  ['开心', '高兴', '快乐', '爽', '乐死', '笑死', '哈哈', '太好了', '棒'],
  ['难过', '伤心', '郁闷', '烦', '焦虑', '崩溃', '委屈', '不开心', '低落'],
  ['吃饭', '午饭', '晚饭', '早饭', '宵夜', '干饭', '外卖', '奶茶', '咖啡', '拿铁'],
  ['游戏', '开黑', '上分', '排位', '联机', '通关', '群星', '文明', '原神', '鸣潮', 'steam'],
  ['电脑', '显卡', 'cpu', '内存', '装机', '主机', '笔记本', '配置', '报错', 'bug', '代码', '写代码'],
  ['学习', '考试', '复习', '作业', '论文', '答辩', '考研', '上课', '挂科', 'ddl'],
  ['上班', '工作', '公司', '老板', '同事', '工资', '辞职', '跳槽', '面试', '实习'],
  ['生病', '感冒', '发烧', '咳嗽', '头疼', '医院', '吃药', '难受', '不舒服'],
  ['旅行', '旅游', '出差', '机票', '高铁', '酒店', '搬家', '租房', '买房'],
  ['喜欢', '最爱', '偏爱', '痴迷', '入坑', '种草', '安利'],
  ['讨厌', '雷点', '反感', '受不了', '剧透', '别提', '避雷'],
  ['约定', '约好', '记得', '提醒', '答应', '下次', '周末', '明天', '周五']
];

const _synMap = new Map();
for (const cluster of SYNONYM_CLUSTERS) {
  for (const w of cluster) {
    const low = w.toLowerCase();
    const set = _synMap.get(low) || new Set();
    for (const peer of cluster) {
      if (peer.toLowerCase() !== low) set.add(peer.toLowerCase());
    }
    _synMap.set(low, set);
  }
}

/** 零依赖中文查询语义扩展：命中同义簇时补充最相关的近义词（用于 FTS5 / 词法检索垫底）。 */
export function expandSemanticTerms(query, { maxExtra = 8 } = {}) {
  const raw = String(query || '').toLowerCase();
  if (!raw) return [];
  const extras = new Set();
  for (const [term, peers] of _synMap.entries()) {
    if (raw.includes(term)) {
      for (const p of peers) {
        if (!raw.includes(p)) extras.add(p);
        if (extras.size >= maxExtra) return [...extras];
      }
    }
  }
  return [...extras];
}

// ── 第 1 层：统一在线向量配置解析（复用知识库 ecnu.env / config.providers / 环境变量）──

function readEnvFile(file) {
  const out = {};
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      out[m[1]] = v;
    }
  } catch { /* ignore */ }
  return out;
}

function providerFromConfig(providerId) {
  try {
    const cfg = getConfig() || {};
    const list = Array.isArray(cfg.providers) ? cfg.providers : [];
    const hit = list.find((p) => String(p?.id || '') === providerId);
    if (!hit) return null;
    const base = String(hit.baseURL || hit.baseUrl || '').trim();
    const key = String(cfg.providerKeys?.[providerId] || '').trim();
    if (!base || !key) return null;
    return { base: base.replace(/\/+$/, ''), key };
  } catch { return null; }
}

/**
 * 解析在线向量配置（优先级：livingMemory 环境变量 → 知识库 ecnu.env → config.providers 硅基/已配向量渠道）。
 * ★ 凭据只留在返回值内存里，绝不打印日志。
 */
export function resolveOnlineEmbeddingConfig(dataDir = DATA_DIR) {
  const envFileCandidates = [
    process.env.HINDSIGHT_ECNU_ENV,
    path.resolve(String(dataDir || DATA_DIR || 'data'), '..', 'home', '.hindsight', 'profiles', 'ecnu.env'),
    DEFAULT_ECNU_ENV
  ].filter(Boolean);
  let fileEnv = {};
  for (const f of envFileCandidates) {
    if (fs.existsSync(f)) { fileEnv = readEnvFile(f); break; }
  }
  const merged = { ...fileEnv, ...process.env };
  const pick = (...keys) => { for (const k of keys) if (merged[k]) return String(merged[k]).trim(); return ''; };

  let baseUrl = '';
  let apiKey = '';
  let model = '';

  // 最优先：模型库写入的 cfg.embedding 在线 API 配置（整组采用，不与环境变量/ecnu.env 混拼）
  const cfgObj = getConfig() || {};
  const cleanKey = (k) => { const s = String(k || '').trim(); return s === '******' ? '' : s; };
  if (cfgObj.embedding?.enabled && cfgObj.embedding?.mode !== 'local-onnx' && cfgObj.embedding?.baseUrl && cfgObj.embedding?.model) {
    baseUrl = String(cfgObj.embedding.baseUrl).trim();
    apiKey = cleanKey(cfgObj.embedding.apiKey);
    model = String(cfgObj.embedding.model).trim();
  } else {
    baseUrl = pick('LIVING_MEMORY_EMBEDDING_BASE_URL', 'HINDSIGHT_API_EMBEDDINGS_OPENAI_BASE_URL', 'ECNU_BASE_URL', 'ECNU_API_BASE');
    apiKey = cleanKey(pick('LIVING_MEMORY_EMBEDDING_API_KEY', 'HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY', 'ECNU_API_KEY', 'HINDSIGHT_API_LLM_API_KEY'));
    model = pick('LIVING_MEMORY_EMBEDDING_MODEL', 'HINDSIGHT_API_EMBEDDINGS_OPENAI_MODEL', 'ECNU_EMBEDDING_MODEL');
  }

  // 回落读取主配置 config.json 中已配好的模型渠道（例如 custom_siliconflow / openai）
  if (!apiKey || !baseUrl) {
    const cfg = cfgObj;
    const pid = String(cfg.memory?.embeddingProvider || process.env.QQ_MEMORY_EMBED_PROVIDER || 'custom_siliconflow').trim();
    const p = providerFromConfig(pid) || providerFromConfig('siliconflow');
    if (p) {
      baseUrl = baseUrl || p.base;
      apiKey = apiKey || cleanKey(p.key);
      model = model || String(cfg.memory?.embeddingModel || process.env.QQ_MEMORY_EMBED_MODEL || 'BAAI/bge-m3').trim();
    }
  }

  baseUrl = baseUrl.replace(/\/+$/, '');
  // 本地服务（如 Ollama 127.0.0.1:11434）允许免 API Key
  const isLocalEndpoint = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i.test(baseUrl);
  const enabled = Boolean(baseUrl && model && (apiKey || isLocalEndpoint));
  return {
    enabled,
    baseUrl,
    apiKey,
    model,
    timeoutMs: 12000,
    recallTimeoutMs: 1800,
    source: enabled ? (process.env.LIVING_MEMORY_EMBEDDING_BASE_URL ? 'env' : (fileEnv.HINDSIGHT_API_EMBEDDINGS_OPENAI_BASE_URL ? 'knowledge-env' : 'config-provider')) : 'none'
  };
}

// ── 第 2 层：纯 JS 零依赖轻量离线静态中文词向量包（格式：whale-zh-vec-v1）──
// 二进制格式（简单稳定、零外部依赖）：
//   [0..7]   Magic: "WZVEC001" (8B ASCII)
//   [8..11]  uint32 LE: dim (例如 128 或 256)
//   [12..15] uint32 LE: vocabCount
//   之后循环 vocabCount 次：
//     [uint16 LE tokenByteLen][UTF-8 token][float32 LE scale][int8[dim] quantized vector]
// 10 万中文词 × 128 维 int8 ≈ 13.5 MB，手机内存占用 < 30 MB，单句推理 1~2 ms！

const MAGIC = Buffer.from('WZVEC001', 'ascii');
let _offlineCache = { file: '', mtimeMs: 0, dim: 0, vocab: null };
const _localOnnxEmbedCache = new Map();

/** 尝试通过本地轻量 ONNX 模型计算文本向量（依赖可选 @huggingface/transformers，无则平滑降级）。 */
async function embedViaLocalOnnx(localPath, texts) {
  if (!localPath || !fs.existsSync(localPath)) return null;
  let extractor = _localOnnxEmbedCache.get(localPath);
  if (!extractor) {
    const mod = await import('@huggingface/transformers').catch(() => null);
    if (!mod?.pipeline) return null;
    extractor = await mod.pipeline('feature-extraction', localPath, { local_files_only: true, quantized: true });
    _localOnnxEmbedCache.set(localPath, extractor);
  }
  const vectors = [];
  for (const t of texts) {
    const out = await extractor(t, { pooling: 'mean', normalize: true });
    vectors.push(Array.from(out?.data || []));
  }
  return vectors.length === texts.length && vectors.every((v) => v.length > 0) ? vectors : null;
}

export function writeOfflineVectorPack(filePath, { dim, entries }) {
  const d = Math.max(8, Math.min(1024, Math.round(Number(dim) || 64)));
  const rows = Array.isArray(entries) ? entries : [];
  const chunks = [];
  const header = Buffer.alloc(16);
  MAGIC.copy(header, 0);
  header.writeUInt32LE(d, 8);
  header.writeUInt32LE(rows.length, 12);
  chunks.push(header);
  for (const [token, vec] of rows) {
    const tBuf = Buffer.from(String(token).toLowerCase(), 'utf8');
    if (!tBuf.length || tBuf.length > 120 || !Array.isArray(vec) || vec.length !== d) continue;
    let maxAbs = 0;
    for (let i = 0; i < d; i += 1) maxAbs = Math.max(maxAbs, Math.abs(Number(vec[i]) || 0));
    const scale = maxAbs > 0 ? (maxAbs / 127) : 1;
    const rec = Buffer.alloc(2 + tBuf.length + 4 + d);
    rec.writeUInt16LE(tBuf.length, 0);
    tBuf.copy(rec, 2);
    rec.writeFloatLE(scale, 2 + tBuf.length);
    const off = 2 + tBuf.length + 4;
    for (let i = 0; i < d; i += 1) {
      const q = Math.max(-127, Math.min(127, Math.round((Number(vec[i]) || 0) / scale)));
      rec.writeInt8(q, off + i);
    }
    chunks.push(rec);
  }
  const full = Buffer.concat(chunks);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, full);
  fs.renameSync(tmp, filePath);
  return {
    bytes: full.length,
    dim: d,
    vocabCount: rows.length,
    sha256: crypto.createHash('sha256').update(full).digest('hex')
  };
}

function loadOfflineVectorPack(dataDir = DATA_DIR) {
  const file = offlineModelPath(dataDir);
  if (!fs.existsSync(file)) return null;
  try {
    const st = fs.statSync(file);
    if (_offlineCache.file === file && _offlineCache.mtimeMs === st.mtimeMs && _offlineCache.vocab) {
      return _offlineCache;
    }
    const buf = fs.readFileSync(file);
    if (buf.length < 16 || !buf.subarray(0, 8).equals(MAGIC)) return null;
    const dim = buf.readUInt32LE(8);
    const count = buf.readUInt32LE(12);
    if (dim < 8 || dim > 1024 || count > 500000) return null;
    const vocab = new Map();
    let off = 16;
    for (let i = 0; i < count && off + 6 <= buf.length; i += 1) {
      const tLen = buf.readUInt16LE(off);
      off += 2;
      if (off + tLen + 4 + dim > buf.length) break;
      const tok = buf.subarray(off, off + tLen).toString('utf8');
      off += tLen;
      const scale = buf.readFloatLE(off);
      off += 4;
      const qVec = new Int8Array(buf.buffer, buf.byteOffset + off, dim);
      off += dim;
      vocab.set(tok, { scale, qVec });
    }
    _offlineCache = { file, mtimeMs: st.mtimeMs, dim, vocab };
    return _offlineCache;
  } catch {
    return null;
  }
}

function tokenizeForOffline(text) {
  const s = String(text || '').toLowerCase();
  const out = [];
  for (const w of s.match(/[a-z0-9_]{2,}/g) || []) out.push(w);
  for (const run of s.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) || []) {
    const chars = [...run];
    for (let i = 0; i < chars.length; i += 1) {
      out.push(chars[i]);
      if (i + 1 < chars.length) out.push(chars[i] + chars[i + 1]);
      if (i + 2 < chars.length) out.push(chars[i] + chars[i + 1] + chars[i + 2]);
    }
  }
  return out;
}

function embedOfflinePack(pack, texts) {
  const dim = pack.dim;
  const results = [];
  for (const text of texts) {
    const acc = new Float32Array(dim);
    const toks = tokenizeForOffline(text);
    let hits = 0;
    for (const tok of toks) {
      const rec = pack.vocab.get(tok);
      if (!rec) continue;
      // 词越长权重略高（2~3 字词压过单字噪声）
      const w = tok.length >= 2 ? 1.5 : 0.7;
      const s = rec.scale * w;
      const q = rec.qVec;
      for (let i = 0; i < dim; i += 1) acc[i] += q[i] * s;
      hits += 1;
    }
    let norm = 0;
    for (let i = 0; i < dim; i += 1) norm += acc[i] * acc[i];
    if (norm > 0) {
      const inv = 1 / Math.sqrt(norm);
      for (let i = 0; i < dim; i += 1) acc[i] *= inv;
    }
    results.push(hits > 0 ? Array.from(acc) : null);
  }
  return results;
}

// ── 统一对外接口：状态查询 + 三层自动降级向量计算 ──

/** 返回当前生效的语义检索引擎层级与通俗中文说明（供手机端与诊断接口直接展示）。 */
export function semanticEngineStatus(dataDir = DATA_DIR) {
  const cfgObj = getConfig() || {};
  const localOnnxEnabled = cfgObj.embedding?.enabled === true
    && cfgObj.embedding?.mode === 'local-onnx'
    && Boolean(String(cfgObj.embedding?.localPath || '').trim());
  const online = resolveOnlineEmbeddingConfig(dataDir);
  const offline = loadOfflineVectorPack(dataDir);
  const activeTier = localOnnxEnabled
    ? 'local-onnx'
    : (online.enabled ? 'online' : (offline ? 'offline-pack' : 'fts-synonym'));
  const activeLabel = activeTier === 'local-onnx'
    ? `本机轻量 ONNX 向量模型（${cfgObj.embedding?.model || path.basename(String(cfgObj.embedding?.localPath || ''))}）`
    : activeTier === 'online'
      ? `在线向量模型（${online.model}）`
      : activeTier === 'offline-pack'
        ? `离线轻量中文向量包（${offline.vocab.size} 词 / ${offline.dim} 维）`
        : '内置高级语义增强检索（FTS5 全文 + 中文近义词扩展 + 实体关联）';
  let offlineBytes = 0;
  try {
    const p = offlineModelPath(dataDir);
    if (fs.existsSync(p)) offlineBytes = fs.statSync(p).size;
  } catch { /* ignore */ }
  return {
    activeTier,
    activeLabel,
    online: {
      configured: online.enabled,
      model: online.model || '',
      source: online.source
    },
    offline: {
      installed: Boolean(offline),
      path: offlineModelPath(dataDir),
      bytes: offlineBytes,
      dim: offline?.dim || 0,
      vocabCount: offline?.vocab?.size || 0
    },
    fallback: {
      fts5: true,
      synonymClusters: SYNONYM_CLUSTERS.length,
      entityGraph: true
    }
  };
}

/**
 * 计算一批文本的语义向量（自动按 第 1 层在线 API → 第 2 层离线轻量包 降级；均无时返回 null 交由第 3 层垫底）。
 * @returns {Promise<{tier:string, model:string, vectors:Array<number[]|null>}|null>}
 */
export async function embedTexts(texts, { dataDir = DATA_DIR, timeoutMs = 0, preferOffline = false } = {}) {
  const list = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t ?? '').trim());
  if (!list.length) return null;

  // 若显式要求离线优先（或用户配置了离线优先），先走第 2 层纯 JS 离线轻量中文向量包
  if (preferOffline) {
    const offline = loadOfflineVectorPack(dataDir);
    if (offline) {
      const vectors = embedOfflinePack(offline, list);
      if (vectors.some(Boolean)) {
        return { tier: 'offline-pack', model: `offline-zh-${offline.dim}d`, vectors };
      }
    }
  }

  // 若显式在模型库选择了本机轻量 ONNX 向量模型，优先尝试 ONNX 推理
  const cfgEmb = (getConfig() || {}).embedding || {};
  if (cfgEmb.enabled && cfgEmb.mode === 'local-onnx' && cfgEmb.localPath) {
    try {
      const vectors = await embedViaLocalOnnx(cfgEmb.localPath, list);
      if (vectors) return { tier: 'local-onnx', model: cfgEmb.model || 'local-onnx', vectors };
    } catch { /* 平滑降级到在线 API 或离线词向量包 */ }
  }

  // 第 1 层：在线向量 API
  const online = resolveOnlineEmbeddingConfig(dataDir);
  if (online.enabled) {
    const ms = timeoutMs > 0 ? timeoutMs : online.timeoutMs;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('embedding timeout')), ms);
    try {
      const resp = await fetch(`${online.baseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(online.apiKey ? { authorization: `Bearer ${online.apiKey}` } : {})
        },
        body: JSON.stringify({ model: online.model, input: list }),
        signal: ctrl.signal
      });
      if (resp.ok) {
        const payload = await resp.json();
        const ordered = Array.isArray(payload?.data)
          ? [...payload.data].sort((a, b) => Number(a.index) - Number(b.index))
          : [];
        const vectors = ordered.map((x) => Array.isArray(x?.embedding) ? x.embedding : null);
        if (vectors.length === list.length && vectors.every((v) => v && v.length > 0)) {
          return { tier: 'online', model: online.model, vectors };
        }
      }
    } catch { /* 在线失败自动降级到第 2 层离线包，绝不阻塞主流程 */ } finally {
      clearTimeout(timer);
    }
  }

  // 第 2 层：纯 JS 离线轻量中文向量包
  const offline = loadOfflineVectorPack(dataDir);
  if (offline) {
    const vectors = embedOfflinePack(offline, list);
    if (vectors.some(Boolean)) {
      return { tier: 'offline-pack', model: `offline-zh-${offline.dim}d`, vectors };
    }
  }

  // 第 3 层：返回 null，调用方无缝走 FTS5 + 中文近义词扩展 + 实体图谱垫底
  return null;
}

/** 标准余弦相似度（Float32Array / Array 通用）。 */
export function cosineSim(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i], y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (!na || !nb) return 0;
  return dot / Math.sqrt(na * nb);
}
