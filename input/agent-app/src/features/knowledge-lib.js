// [LOCAL-ONLY] ============================================================
// ★ 这是**我们自己写的**，作者原仓库从来没有过。
//   · 升级作者版本时会被覆盖/删除，**必须从备份或私有仓库重新拷贝**。
//   · 完整清单见 D:\QQ-Agent\_manual\补丁与自有文件清单.md
//   · 重新核对：cd D:\QQ-Agent; node _make-manifest.mjs
// [LOCAL-ONLY] ============================================================
// knowledge-lib.js —— **多库**知识库检索（向量 + 关键词混合），按需调用、默认零注入。
//
// ═══════════════════════════════════════════════════════════════════════
// ★★★ 为什么要自己写一套，而不是用作者的 knowledge/store.js
//
//   作者那套（`src/knowledge/store.js`）是**故意做轻**的，它的硬限制写死在文件头：
//     · 只读单一目录 `data/knowledge`
//     · 只认 .md/.txt
//     · MAX_FILES=500 / MAX_FILE_BYTES=2MB / **MAX_TOTAL_BYTES=16MB** / MAX_CHUNKS=5000
//     · 纯关键词 + 中文二元组，**没有向量**
//   用户的原话需求：「我不可能徒手写知识库给他吧，很多知识库量都很庞大」+
//   「他还在一个群星相关的群 / 同学群 / 小说群」—— **三个领域、体量以 MB 计**。
//   ⇒ 16MB / 500 文件 / 单目录 这套装不下，而且纯关键词在"概念相近但用词不同"时召回很差
//     （问"飞升天赋怎么选"，语料里写的是"飞升/优势"就匹配不上）。
//
// ★ 所以这里做的是**并存**，不是替换：
//   作者的 knowledge_search 保持原样（它适合几十份小文档，简单可控）；
//   我们这套管"大语料 + 多领域"，两者可以同时开。
//
// ★ 已验证的技术事实（2026-10-28 实测，别当假设）：
//   · `node:sqlite` 默认**禁止**加载扩展，必须 `new DatabaseSync(path, { allowExtension: true })`
//   · `sqlite-vec` v0.1.9 在这个 Node 24 里能加载，`vec_version() = v0.1.9`
//   · ★ vec0 虚表的 rowid **只吃 BigInt**（传 number 会报
//     "Only integers are allows for primary key values"）—— 这个坑踩过，别改回 number
//   · ECNU embedding：`ecnu-embedding-small`，1024 维，**batch 上限 32**（64 会 HTTP 400），
//     约 28ms/条、一次 32 条约 900ms
//
// ★★ 设计上必须守住的一条（用户明确要求）：
//   **平时绝不进入上下文**，只有模型主动调工具时才检索。
//   ⇒ 本模块**不导出任何"生成提示词片段"的函数**，也绝不被 prompt.js 引用。
//     它只被 local-tools.js 的工具调用。这是结构性的保证，不是靠提示词叮嘱。
// ═══════════════════════════════════════════════════════════════════════

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { primaryLibraryHits } from '../memory/legacy-companion-read.js';
import { robotDurable, safeDurableFile } from '../memory/robot-durable.js';
import { expandSemanticTerms, semanticEngineStatus } from '../core/semantic-engine.js';
import { rerankDocuments } from '../core/reranker.js';
import { isAnyPlatformAdmin } from '../core/admin-registry.js';

/**
 * 严格单向隔离权限判断（Q16）：
 * - 桌面工作助手网关（isWorkGateway === true）：允许读取工作分区（需 workPartition.enabled === true）；
 * - 跨平台管理员私聊（private:<id> 且该账号在管理员账号库中）：特例允许读取工作分区；
 * - 群聊与非管理员私聊：一律禁止读取工作分区。
 */
export function canAccessWorkPartition(config = {}, { isWorkGateway = false, chatKey = '', senderId = '', platform = '' } = {}) {
  if (config?.workPartition?.enabled !== true) return false;
  if (isWorkGateway === true) return true;
  const ck = String(chatKey || '');
  if (!ck.startsWith('private:')) return false;
  const peer = String(senderId || ck.slice('private:'.length)).trim();
  if (!peer) return false;
  return isAnyPlatformAdmin(config, peer, platform);
}

const catalogRevision = Symbol('catalogRevision');
function managedCorpus(store, source) {
  const root = path.join(store.dir,'corpus');
  const resolved = path.resolve(source);
  const rel = path.relative(root,resolved);
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..'+path.sep) || path.relative(fs.realpathSync(resolved),resolved)) {
    throw Error('Managed library sources must be non-redirected directories inside the durable corpus directory');
  }
  return resolved;
}

const DIM = 1024;
const EMBED_BATCH = 32;          // ★ 实测上限，64 会 400
const EMBED_TIMEOUT_MS = 30000;
const DEFAULT_LIMIT = 6;

// ── embedding 凭据（复用 hindsight 那份 profile，不新建一份密钥）──────────
function readEnvFile(file) {
  const out = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      out[m[1]] = v;
    }
  } catch { /* 没有就算了 */ }
  return out;
}

/**
 * 从 config.json 的 providers / providerKeys 里取 provider 的 baseURL 与 key。
 * ★ 2026-11-01 新增：手机上不存在 ~/.hindsight/profiles/ecnu.env，
 *   且 ECNU 端点在手机上 TLS 握手不通（TCP 通、握手 15s 超时；PC 侧 401/307ms 正常）。
 * ★ 安全：key 只在本函数作用域内传递，不打印、不回显。
 */
function providerFromConfig(providerId) {
  try {
    // ★ 顺序很重要：QQ_AGENT_DATA_DIR 是运行时的权威数据目录。
    //   实测踩到过：<cwd>/data/config.json 也存在，但那是**旧的小文件**（36 KB），
    //   真正的配置在 QQ_AGENT_DATA_DIR 指向的目录里（61 KB）。读错了会拿不到 providerKeys。
    const candidates = [
      process.env.QQ_AGENT_CONFIG,
      process.env.QQ_AGENT_DATA_DIR ? path.join(process.env.QQ_AGENT_DATA_DIR, 'config.json') : null,
      path.resolve(process.cwd(), 'data', 'config.json'),
    ].filter(Boolean);
    let cfg = null;
    for (const c of candidates) {
      try { cfg = JSON.parse(fs.readFileSync(c, 'utf8').replace(/^\uFEFF/, '')); break; } catch { /* 下一个 */ }
    }
    if (!cfg) return null;
    const list = Array.isArray(cfg.providers) ? cfg.providers : [];
    const hit = list.find((p) => String(p?.id || '') === providerId);
    if (!hit) return null;
    const base = String(hit.baseURL || hit.baseUrl || '').trim();
    const key = String(cfg.providerKeys?.[providerId] || '').trim();
    if (!base || !key) return null;
    return { base: base.replace(/\/+$/, ''), key };
  } catch { return null; }
}

function ecnuConfig() {
  const file = process.env.QQ_AGENT_KNOWLEDGE_ENV
    || path.join(os.homedir(), '.hindsight', 'profiles', 'ecnu.env');
  const env = { ...readEnvFile(file), ...process.env };
  const pick = (...keys) => { for (const k of keys) if (env[k]) return env[k]; return ''; };

  let base = pick('HINDSIGHT_API_EMBEDDINGS_OPENAI_BASE_URL', 'ECNU_BASE_URL', 'ECNU_API_BASE');
  let key = pick('HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY', 'ECNU_API_KEY', 'HINDSIGHT_API_LLM_API_KEY');
  let model = pick('HINDSIGHT_API_EMBEDDINGS_OPENAI_MODEL', 'ECNU_EMBEDDING_MODEL');

  // env 缺 key 时回落到 config.json 的 provider（手机走这条）
  // ★ BAAI/bge-m3 与 ECNU 的 ecnu-embedding-small 实测**是同一个模型**
  //   （同文本 cos=0.999945）⇒ 55,519 条旧向量与新向量同空间，**不需要重建**。
  if (!key) {
    const pid = String(process.env.QQ_MEMORY_EMBED_PROVIDER || 'custom_siliconflow');
    const p = providerFromConfig(pid);
    if (p) {
      base = base || p.base;
      key = p.key;
      model = model || String(process.env.QQ_MEMORY_EMBED_MODEL || 'BAAI/bge-m3');
    }
  }

  return {
    base: (base || 'https://chat.ecnu.edu.cn/open/api/v1').replace(/\/+$/, ''),
    key,
    model: model || 'ecnu-embedding-small',
  };
}

/**
 * bge-m3 这一族**不支持 Matryoshka**（不能指定输出维度）。
 * ★ 2026-11-01 实测：带 `dimensions` 会报 `20015`，去掉就正常。
 * ⇒ 保守策略：默认不发，仅对已知支持 Matryoshka 的家族才带。
 */
function supportsDimensions(model) {
  const m = String(model || '').toLowerCase();
  return /qwen3-embedding|text-embedding-3|embedding-3-|voyage/.test(m);
}

// ── 配置文件：data/knowledge-lib/libraries.json ───────────────────────────
// 结构：{ version, libraries: { <id>: { name, dirs:[], exts:[], enabled, note } } }
export function configPath(dataDir) {
  return robotDurable()?.file ?? path.join(dataDir, 'knowledge-lib', 'libraries.json');
}
export function indexPath(dataDir) {
  const store = robotDurable();
  return store ? safeDurableFile(path.join(store.dir,'library-index.sqlite')) : path.join(dataDir, 'knowledge-lib', 'index.sqlite');
}

export function loadLibraries(dataDir) {
  const p = configPath(dataDir);
  let raw = null;
  const store = robotDurable();
  let revision = 0;
  if (store) {
    const row = store.db.prepare('SELECT revision,value FROM library_catalog WHERE id=1').get();
    revision = row.revision; raw = {libraries:JSON.parse(row.value)};
  } else try { raw = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { /* 没有就空 */ }
  const libs = raw?.libraries && typeof raw.libraries === 'object' ? raw.libraries : {};
  const out = {};
  for (const [id, lib] of Object.entries(libs)) {
    if (!lib || typeof lib !== 'object') continue;
    out[id] = {
      id,
      name: String(lib.name || id),
      dirs: (Array.isArray(lib.dirs) ? lib.dirs : []).map(String).filter(Boolean),
      exts: (Array.isArray(lib.exts) && lib.exts.length ? lib.exts : ['.md', '.txt']).map((x) => String(x).toLowerCase()),
      enabled: lib.enabled !== false,
      partition: lib.partition === 'work' ? 'work' : 'general',
      note: String(lib.note || '')
    };
  }
  if (store) out[catalogRevision] = revision; // survives object spread, omitted from JSON
  return out;
}

export function saveLibraries(dataDir, libraries) {
  const p = configPath(dataDir);
  const store = robotDurable();
  if (store) {
    for (const lib of Object.values(libraries)) for (const dir of lib.dirs || []) managedCorpus(store,dir);
    const result = store.db.prepare('UPDATE library_catalog SET revision=revision+1,value=? WHERE id=1 AND revision=?')
      .run(JSON.stringify(libraries), libraries[catalogRevision] ?? 0);
    if (!result.changes) throw Error('Library catalog changed; reload before saving');
    libraries[catalogRevision] = (libraries[catalogRevision] ?? 0) + 1;
    return p;
  }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ version: 1, libraries }, null, 2), 'utf8');
  return p;
}

// ── embedding ─────────────────────────────────────────────────────────────
async function embedBatch(texts) {
  const cfg = ecnuConfig();
  if (!cfg.key || !texts.length) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), EMBED_TIMEOUT_MS);
  try {
    const body = { model: cfg.model, input: texts, encoding_format: 'float' };
    if (supportsDimensions(cfg.model)) body.dimensions = DIM;
    const res = await fetch(`${cfg.base}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.key}` },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    if (!res.ok) throw new Error(`embedding HTTP ${res.status}`);
    const json = await res.json();
    const list = Array.isArray(json?.data) ? json.data : [];
    if (list.length !== texts.length) throw new Error(`embedding 条数不符 ${list.length}/${texts.length}`);
    return list.map((x) => (Array.isArray(x?.embedding) ? Float32Array.from(x.embedding.map(Number)) : null));
  } finally { clearTimeout(timer); }
}

/** 探测 embedding 服务是否活着（只发 1 条，最省）。 */
export async function probeEmbedding() {
  const cfg = ecnuConfig();
  if (!cfg.key) return { ok: false, error: '没有 embedding 密钥（读不到 ecnu.env）' };
  const t0 = Date.now();
  try {
    const out = await embedBatch(['ping']);
    return { ok: Boolean(out?.[0]), dim: out?.[0]?.length || 0, ms: Date.now() - t0, model: cfg.model, base: cfg.base };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

// ── 索引库 ────────────────────────────────────────────────────────────────
// sqlite-vec 是可选依赖：装不上就退化成纯关键词（检索仍可用，只是召回差一些）。
// ★ 缓存模块本身（不是"加载结果"）：第一次 import 后就不再重复 import。
let _vecMod = null;
let _vecLoaded = false;
async function preloadVec() {
  if (_vecLoaded) return _vecMod;
  _vecLoaded = true;
  try { _vecMod = await import('sqlite-vec'); } catch { _vecMod = null; }
  return _vecMod;
}

/**
 * 解析 sqlite-vec 扩展路径（与 src/memory/memory-vec.js 的 resolveVecPath 同一策略）。
 *
 * ★ 2026-11-01 新增：npm 包的 `supportedPlatforms` **没有 android**，
 *   而 Termux 的 `process.platform` 是 `"android"` ⇒ `getLoadablePath()` 必抛
 *   `Unsupported platform for sqlite-vec, on a android-arm64 machine`。
 *   ⇒ 本文件的语义检索（`docs_vec`，55,519 条向量）**从部署起一直没生效过**，
 *     被 try/catch 静默降级成纯关键词。
 *
 * ★ 解法：官方发了 android-aarch64 预编译（release v0.1.9），把 `vec0.so` 放到
 *   `<DATA_DIR>/native/vec0.so` 即可（实测 loadExtension 成功、vec_version=v0.1.9）。
 *   ★ **不放 node_modules** —— push-app 会整个覆盖，且 PC 上只有 Windows 的 vec0.dll。
 */
function resolveVecPath(vecMod, dataDir) {
  const envPath = String(process.env.QQ_SQLITE_VEC_PATH || '').trim();
  if (envPath && fs.existsSync(envPath)) return envPath;
  const dir = String(dataDir || process.env.QQ_AGENT_DATA_DIR || 'data');
  const local = path.join(dir, 'native', process.platform === 'win32' ? 'vec0.dll' : 'vec0.so');
  if (fs.existsSync(local)) return local;
  if (!vecMod) throw new Error('sqlite-vec 未安装');
  const fn = vecMod.getLoadablePath || vecMod.default?.getLoadablePath;
  if (typeof fn !== 'function') throw new Error('sqlite-vec: getLoadablePath not found');
  return fn();
}

// ── 分块 ──────────────────────────────────────────────────────────────────
export function chunkText(text, size = 900, overlap = 120) {
  const s = Math.max(200, Math.min(4000, Number(size) || 900));
  const ov = Math.max(0, Math.min(Math.floor(s / 2), Number(overlap) || 0));
  const normalized = String(text || '').replace(/\r\n/g, '\n');
  const paras = normalized.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);

  // ★★ 2026-10-28 修（实测发现）：词典式语料（群星本地化导出那种"一句一行、每行很短"）
  //   如果直接按段落打包到 900 字，一个 chunk 里会混进十几条互不相关的内容 ⇒
  //   检索命中后模型看到一大片噪音，"巨型结构"那条里塞满了采矿站/研究站的提示语。
  //   ⇒ 先看这段语料是不是"短行密集"：若平均行长 < 60 且行数很多，就**按行累积**成小块
  //     （目标块长约 size/3），让相邻几句仍然在一起，但不至于把整个文件混成一块。
  const lines = normalized.split('\n').map((l) => l.trim()).filter(Boolean);
  const avgLen = lines.length ? lines.reduce((a, l) => a + l.length, 0) / lines.length : 0;
  const lineDense = lines.length > 40 && avgLen < 60;

  if (lineDense) {
    const target = Math.max(150, Math.floor(s / 3));
    const out = [];
    let cur = '';
    for (const line of lines) {
      if (!cur) { cur = line; continue; }
      if (cur.length + line.length + 1 <= target) { cur += '\n' + line; continue; }
      if (cur.trim()) out.push(cur.trim());
      // 保留一点重叠：把上一块的末尾带进下一块，避免一句话被切断后两边都搜不到
      const tail = cur.slice(-Math.min(ov, cur.length));
      cur = tail && !line.startsWith(tail) ? tail + '\n' + line : line;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  const out = [];
  let cur = '';
  for (const para of paras) {
    if (!cur) cur = para;
    else if (cur.length + para.length + 2 <= s) cur += `\n\n${para}`;
    else { if (cur.trim()) out.push(cur.trim()); cur = para; }
    while (cur.length > s) {
      const head = cur.slice(0, s).trim();
      if (head) out.push(head);
      cur = cur.slice(s - ov);
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * [layer: core-bot] P0 文档结构树感知切片 + 零成本上下文前缀（Anthropic Contextual Retrieval 端侧零费版）：
 * - 识别 Markdown 标题层级（# / ## / ### / ####），维护完整标题路径；
 * - 整块保护围栏代码块（```）与 Markdown 表格，绝不腰斩条目；
 * - 保留原有短行密集型词典语料（群星/文明 6 本地化导出）的小块切分优势；
 * - 自动为每块前置 `[库名 > 文件名 > 标题路径]`（及可选章节摘要），大幅降低指代丢失。
 */
export function chunkTextStructured(text, {
  size = 900,
  overlap = 120,
  libName = '',
  source = '',
  chapterSummary = ''
} = {}) {
  const s = Math.max(200, Math.min(4000, Number(size) || 900));
  const normalized = String(text || '').replace(/\r\n/g, '\n');
  if (!normalized.trim()) return [];

  const cleanLib = String(libName || '').trim();
  const cleanSrc = String(source || '').trim();
  const cleanSum = String(chapterSummary || '').replace(/\s+/g, ' ').trim().slice(0, 80);

  const makePrefix = (headingPath) => {
    const segs = [cleanLib, cleanSrc, headingPath].filter(Boolean);
    const head = segs.length ? `[${segs.join(' > ')}]` : '';
    if (cleanSum) return head ? `${head}（主题：${cleanSum}）\n` : `（主题：${cleanSum}）\n`;
    return head ? `${head}\n` : '';
  };

  // 短行密集型语料（如群星/文明6词典导出）：沿用原有短行聚合，并补齐统一结构前缀
  const rawLines = normalized.split('\n').map((l) => l.trim()).filter(Boolean);
  const avgLen = rawLines.length ? rawLines.reduce((a, l) => a + l.length, 0) / rawLines.length : 0;
  const hasMdHeadings = /^#{1,4}\s+\S/m.test(normalized);
  if (rawLines.length > 40 && avgLen < 60 && !hasMdHeadings) {
    const pieces = chunkText(normalized, s, overlap);
    const prefix = makePrefix('');
    return pieces.map((body, idx) => ({
      text: body.startsWith('[') && prefix && body.startsWith(prefix.trim()) ? body : `${prefix}${body}`,
      headingPath: '',
      parentIndex: idx
    }));
  }

  // 解析 Markdown 块级原子（标题 / 围栏代码块 / 表格 / 普通段落）
  const lines = normalized.split('\n');
  const blocks = [];
  const headingStack = [];
  let inFence = false;
  let buf = [];
  let bufKind = 'para';

  const currentHeadingPath = () => headingStack.map((h) => h.title).join(' / ');
  const flushBuf = () => {
    const body = buf.join('\n').trim();
    if (body) blocks.push({ kind: bufKind, headingPath: currentHeadingPath(), text: body });
    buf = [];
    bufKind = 'para';
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      if (!inFence) {
        flushBuf();
        inFence = true;
        bufKind = 'code';
        buf.push(line);
      } else {
        buf.push(line);
        inFence = false;
        flushBuf();
      }
      continue;
    }
    if (inFence) {
      buf.push(line);
      continue;
    }
    const hm = /^(#{1,4})\s+(.+?)\s*#*$/.exec(trimmed);
    if (hm) {
      flushBuf();
      const level = hm[1].length;
      const title = hm[2].trim().slice(0, 60);
      while (headingStack.length && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, title });
      continue;
    }
    const isTableLine = /^\|.*\|$/.test(trimmed);
    if (isTableLine) {
      if (bufKind !== 'table') {
        flushBuf();
        bufKind = 'table';
      }
      buf.push(line);
      continue;
    }
    if (bufKind === 'table') flushBuf();
    if (!trimmed) {
      flushBuf();
    } else {
      buf.push(line);
    }
  }
  flushBuf();

  if (!blocks.length) {
    const prefix = makePrefix('');
    return chunkText(normalized, s, overlap).map((body, idx) => ({
      text: `${prefix}${body}`,
      headingPath: '',
      parentIndex: idx
    }));
  }

  const out = [];
  let cur = '';
  let curHeading = blocks[0].headingPath;
  const pushChunk = (body, heading) => {
    const cleanBody = String(body || '').trim();
    if (!cleanBody) return;
    const prefix = makePrefix(heading);
    const full = cleanBody.startsWith(prefix.trim()) ? cleanBody : `${prefix}${cleanBody}`;
    out.push({ text: full, headingPath: heading, parentIndex: out.length });
  };

  for (const blk of blocks) {
    // 切换大标题时自然落块，不跨章节混拼
    if (cur && blk.headingPath !== curHeading) {
      pushChunk(cur, curHeading);
      cur = '';
    }
    curHeading = blk.headingPath;
    // 代码块/表格尽可能完整保留（超硬顶 2*s 才切）
    if ((blk.kind === 'code' || blk.kind === 'table') && blk.text.length <= s * 1.8) {
      if (cur && cur.length + blk.text.length + 2 > s) {
        pushChunk(cur, curHeading);
        cur = '';
      }
      cur = cur ? `${cur}\n\n${blk.text}` : blk.text;
      if (cur.length >= s) {
        pushChunk(cur, curHeading);
        cur = '';
      }
      continue;
    }
    if (!cur) {
      cur = blk.text;
    } else if (cur.length + blk.text.length + 2 <= s) {
      cur += `\n\n${blk.text}`;
    } else {
      pushChunk(cur, curHeading);
      cur = blk.text;
    }
    while (cur.length > s) {
      const subPieces = chunkText(cur, s, overlap);
      for (let i = 0; i < subPieces.length - 1; i += 1) {
        pushChunk(subPieces[i], curHeading);
      }
      cur = subPieces[subPieces.length - 1] || '';
      if (cur.length > s) {
        pushChunk(cur.slice(0, s), curHeading);
        cur = cur.slice(Math.max(1, s - overlap));
      }
    }
  }
  if (cur.trim()) pushChunk(cur, curHeading);
  return out;
}

/** 增量创建 P0 认知知识库表（kb_files / kb_manifests / kb_upgrade_state / docs_stage），老库零破坏。 */
export function ensureCognitiveTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS kb_files(
      lib_id TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      chunk_count INTEGER DEFAULT 0,
      embed_model_sig TEXT DEFAULT '',
      indexed_at INTEGER NOT NULL,
      PRIMARY KEY(lib_id, rel_path)
    );
    CREATE TABLE IF NOT EXISTS kb_manifests(
      lib_id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      chunk_total INTEGER DEFAULT 0,
      summary_text TEXT NOT NULL,
      top_entities_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS kb_upgrade_state(
      lib_id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'idle',
      total_sources INTEGER DEFAULT 0,
      done_sources INTEGER DEFAULT 0,
      upgraded_chunks INTEGER DEFAULT 0,
      last_source TEXT DEFAULT '',
      error TEXT DEFAULT '',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS docs_stage(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lib TEXT NOT NULL,
      source TEXT NOT NULL,
      chunk_no INTEGER NOT NULL,
      heading_path TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      sha256 TEXT NOT NULL DEFAULT '',
      UNIQUE(lib, source, chunk_no)
    );
    CREATE TABLE IF NOT EXISTS kb_usage_log(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lib_id TEXT NOT NULL,
      chunk_id TEXT NOT NULL,
      chat_key TEXT NOT NULL DEFAULT '',
      query TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      snippet TEXT NOT NULL DEFAULT '',
      hit_score REAL NOT NULL DEFAULT 0,
      hit_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_kb_usage_lib_chunk ON kb_usage_log(lib_id, chunk_id, hit_at DESC);
  `);
}

/** 从指定资料库快速采样并生成 30~60 字元认知书目卡 + Top 15 高频实体词（毫秒级，不删旧数据）。 */
export function refreshLibraryManifest(db, libId, displayName = '') {
  ensureCognitiveTables(db);
  const total = Number(db.prepare('SELECT COUNT(*) AS n FROM docs WHERE lib=?').get(libId)?.n) || 0;
  if (total <= 0) return null;
  const step = Math.max(1, Math.floor(total / 80));
  const samples = db.prepare(`
    SELECT source, substr(text, 1, 220) AS head
    FROM docs
    WHERE lib = ? AND (id % ? = 0)
    LIMIT 100
  `).all(libId, step);
  const rows = samples.length ? samples : db.prepare('SELECT source, substr(text, 1, 220) AS head FROM docs WHERE lib=? LIMIT 60').all(libId);

  const freq = new Map();
  const stop = new Set(['这个', '那个', '可以', '什么', '没有', '如果', '一个', '使用', '通过', '以及', '需要', '进行', '效果', '描述', '说明', '包含', '提供', '增加', '减少']);
  const sourceNames = new Set();
  for (const r of rows) {
    const src = path.basename(String(r.source || ''), path.extname(String(r.source || ''))).trim();
    if (src && src.length <= 28) sourceNames.add(src);
    const txt = String(r.head || '');
    for (const m of txt.matchAll(/【([^】]{2,12})】|「([^」]{2,12})」|《([^》]{2,14})》/g)) {
      const term = (m[1] || m[2] || m[3] || '').trim();
      if (term && !stop.has(term)) freq.set(term, (freq.get(term) || 0) + 4);
    }
    for (const m of txt.matchAll(/[\u4e00-\u9fa5]{2,6}/g)) {
      const w = m[0];
      if (stop.has(w)) continue;
      freq.set(w, (freq.get(w) || 0) + 1);
    }
  }
  const topEntities = [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([k]) => k);
  const sampleSrc = [...sourceNames].slice(0, 4);
  const label = String(displayName || libId).trim();
  const topicHint = topEntities.slice(0, 6).join('/');
  const srcHint = sampleSrc.length ? `文档含 ${sampleSrc.join('、')}` : '';
  const summary = [
    `涵盖「${label}」相关设定与条目`,
    srcHint,
    topicHint ? `高频词：${topicHint}` : ''
  ].filter(Boolean).join('；').slice(0, 90);
  const now = Date.now();
  db.prepare(`
    INSERT OR REPLACE INTO kb_manifests(lib_id, display_name, chunk_total, summary_text, top_entities_json, updated_at)
    VALUES(?, ?, ?, ?, ?, ?)
  `).run(libId, label, total, summary, JSON.stringify(topEntities), now);
  return { libId, displayName: label, chunkTotal: total, summaryText: summary, topEntities, updatedAt: now };
}

/** 自动为所有已有索引但缺少元认知书目卡的老库补建 kb_manifests（零重建、毫秒级）。 */
export function ensureLibraryManifests(dataDir) {
  const libs = loadLibraries(dataDir);
  const p = indexPath(dataDir);
  if (!fs.existsSync(p)) return [];
  const db = new DatabaseSync(p);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='docs'").get()) return [];
    ensureCognitiveTables(db);
    const out = [];
    for (const [id, lib] of Object.entries(libs)) {
      if (lib.enabled === false) continue;
      const chunkTotal = Number(db.prepare('SELECT COUNT(*) AS n FROM docs WHERE lib=?').get(id)?.n) || 0;
      if (chunkTotal <= 0) continue;
      const existing = db.prepare('SELECT * FROM kb_manifests WHERE lib_id=?').get(id);
      if (existing && Number(existing.chunk_total) === chunkTotal && String(existing.summary_text || '').trim()) {
        out.push({
          libId: id,
          displayName: String(existing.display_name || lib.name || id),
          chunkTotal,
          summaryText: String(existing.summary_text),
          topEntities: (() => { try { return JSON.parse(existing.top_entities_json || '[]'); } catch { return []; } })(),
          updatedAt: Number(existing.updated_at) || 0
        });
      } else {
        const built = refreshLibraryManifest(db, id, lib.name || id);
        if (built) out.push(built);
      }
    }
    return out;
  } catch {
    return [];
  } finally {
    try { db.close(); } catch {}
  }
}

/** 渲染常驻极简元认知书架目录（每个启用库 1 行 ~50 字，解决“有库不知查/无库瞎调用”）。 */
export function renderKnowledgeShelfPrompt(dataDir, { allowWorkPartition = false } = {}) {
  const allLibs = loadLibraries(dataDir);
  const manifests = ensureLibraryManifests(dataDir).filter((m) => {
    const lib = allLibs[m.libId];
    if (lib?.partition === 'work' && !allowWorkPartition) return false;
    return true;
  });
  if (!manifests.length) return '';
  const lines = manifests.slice(0, 10).map((m) =>
    `- ${m.displayName}（lib="${m.libId}"，${m.chunkTotal}段${allLibs[m.libId]?.partition === 'work' ? '，工作分区' : ''}）：${m.summaryText}`
  );
  return [
    '【你的本地参考资料书架（仅在聊到相关具体事实时按需用 kb_search 翻阅，别硬背、别提“资料库”）】',
    ...lines
  ].join('\n');
}

/** 自适应查询意图分类：专有名词/精确条款提高 FTS5/关键词权重，口语模糊提问提高向量权重。 */
export function classifyQueryIntent(query) {
  const q = String(query || '').trim();
  const hasCodeOrId = /[A-Z0-9_]{3,}|《[^》]+》|「[^」]+」|第[一二三四五六七八九十\d]+[条章款]|报错|错误码|数值|加成|效果/.test(q);
  const isShortEntity = q.length <= 10 && !/(那个|什么来着|叫啥|怎么回事|好像|记得)/.test(q);
  if (hasCodeOrId || isShortEntity) {
    return { kind: 'exact_term', kwWeight: 0.65, vecWeight: 0.35 };
  }
  return { kind: 'colloquial', kwWeight: 0.35, vecWeight: 0.65 };
}

// 供 knowledge-upgrade.js 复用内部工具函数，保持唯一真源
export {
  writeStatsSnapshot as writeStatsSnapshotPublic,
  ftsTokenizeText as ftsTokenizeTextPublic,
  embedBatch as embedBatchPublic,
  resolveVecPath as resolveVecPathPublic,
  preloadVec as preloadVecPublic
};

// ── 文件发现 ──────────────────────────────────────────────────────────────
// 递归扫每个库的 dirs，只收 exts 里声明的后缀；跳过隐藏文件与 node_modules。
// ★ max 是硬上限，防止有人把 D:\ 整个指进来时把索引撑爆。
function walkFiles(dirs, exts, max = 20000) {
  const out = [];
  const extset = new Set((exts || []).map((e) => String(e).toLowerCase()));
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
        out.push(full);
      }
    };
    walk(root, 0);
  }
  return out;
}

/** 为知识库 FTS5 生成中英混合检索 tokens（英文词 + 中文单字 + 中文二元组）。 */
function ftsTokenizeText(text) {
  const s = String(text ?? '').toLowerCase();
  const out = [];
  for (const w of s.match(/[a-z0-9_]{2,}/g) || []) out.push(w);
  for (const run of s.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) || []) {
    const chars = [...run];
    for (let i = 0; i < chars.length; i += 1) {
      out.push(chars[i]);
      if (i + 1 < chars.length) out.push(chars[i] + chars[i + 1]);
    }
  }
  return out.join(' ');
}

function ensureFtsTable(db) {
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
        lib UNINDEXED,
        tokens,
        tokenize='unicode61'
      );
    `);
    return true;
  } catch {
    return false;
  }
}

export async function buildIndex(dataDir, libId, opts = {}) {
  const libs = loadLibraries(dataDir);
  const lib = libs[libId];
  if (!lib) throw new Error(`没有这个库：${libId}`);
  const vec = await preloadVec();
  const store = robotDurable();
  if (store) for (const dir of lib.dirs) managedCorpus(store, dir);
  fs.mkdirSync(path.dirname(indexPath(dataDir)), { recursive: true });
  const db = new DatabaseSync(indexPath(dataDir), { allowExtension: true });
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA busy_timeout=5000');
    // ★ 无论托管还是独立模式一律开启事务：中途失败/中断自动回滚，绝不再出现“重建失败直接清库”事故
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = await buildLibraryRows({ db, dataDir, libId, lib, vec, opts });
      db.exec('COMMIT');
      // 同步刷新 stats.json 便于手机端即时看到最新段数与更新时间
      try { writeStatsSnapshot(dataDir, db); } catch { /* ignore */ }
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  } finally { db.close(); }
}

function writeStatsSnapshot(dataDir, db) {
  const chunks = {};
  for (const r of db.prepare('SELECT lib, COUNT(*) AS n FROM docs GROUP BY lib').all()) {
    chunks[String(r.lib)] = Number(r.n) || 0;
  }
  const hasFts = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='docs_fts'").get());
  const updated = {};
  try {
    for (const r of db.prepare("SELECT key, value FROM meta WHERE key LIKE 'lib:%'").all()) {
      const id = String(r.key).slice(4);
      const v = JSON.parse(String(r.value || '{}'));
      updated[id] = Number(v.updatedAt) || 0;
    }
  } catch { /* ignore */ }
  const statsFile = path.join(String(dataDir || ''), 'knowledge-lib', 'stats.json');
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(statsFile, 'utf8')); } catch { prev = {}; }
  const next = {
    ...prev,
    chunks,
    updatedAt: Date.now(),
    fts: hasFts,
    libUpdatedAt: updated
  };
  fs.mkdirSync(path.dirname(statsFile), { recursive: true });
  fs.writeFileSync(statsFile, JSON.stringify(next, null, 2), 'utf8');
}

/** 查询所有知识库的实时索引状态（段数、FTS5 状态、更新时间），供手机端展示。 */
export function getLibraryStatus(dataDir) {
  const libs = loadLibraries(dataDir);
  const p = indexPath(dataDir);
  const chunks = {};
  const libMeta = {};
  const manifests = {};
  const upgradeStates = {};
  let hasFts = false;
  let hasVec = false;
  if (fs.existsSync(p)) {
    const db = new DatabaseSync(p, { readOnly: true });
    try {
      const hasDocs = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='docs'").get());
      hasFts = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='docs_fts'").get());
      hasVec = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='docs_vec'").get());
      if (hasDocs) {
        for (const r of db.prepare('SELECT lib, COUNT(*) AS n FROM docs GROUP BY lib').all()) {
          chunks[String(r.lib)] = Number(r.n) || 0;
        }
      }
      const hasMeta = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get());
      if (hasMeta) {
        for (const r of db.prepare("SELECT key, value FROM meta WHERE key LIKE 'lib:%'").all()) {
          try { libMeta[String(r.key).slice(4)] = JSON.parse(String(r.value || '{}')); } catch { /* ignore */ }
        }
      }
      const hasMan = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='kb_manifests'").get());
      if (hasMan) {
        for (const r of db.prepare('SELECT * FROM kb_manifests').all()) {
          manifests[String(r.lib_id)] = {
            libId: String(r.lib_id),
            displayName: String(r.display_name || r.lib_id),
            chunkTotal: Number(r.chunk_total) || 0,
            summaryText: String(r.summary_text || ''),
            topEntities: (() => { try { return JSON.parse(r.top_entities_json || '[]'); } catch { return []; } })(),
            updatedAt: Number(r.updated_at) || 0
          };
        }
      }
      const hasUpg = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='kb_upgrade_state'").get());
      if (hasUpg) {
        for (const r of db.prepare('SELECT * FROM kb_upgrade_state').all()) {
          upgradeStates[String(r.lib_id)] = {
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
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  }
  return {
    ok: true,
    hasIndex: fs.existsSync(p),
    hasFts,
    hasVec,
    chunks,
    libMeta,
    manifests,
    upgradeStates,
    semanticEngine: semanticEngineStatus(dataDir),
    libraries: Object.keys(libs).map((id) => ({
      id,
      name: libs[id]?.name || id,
      enabled: libs[id]?.enabled !== false,
      chunks: chunks[id] || 0,
      updatedAt: Number(libMeta[id]?.updatedAt) || 0,
      manifestSummary: manifests[id]?.summaryText || '',
      upgrade: upgradeStates[id] || null
    }))
  };
}

async function buildLibraryRows({ db, dataDir, libId, lib, vec, opts }) {
  let hasVec = false;
  try {
    db.loadExtension(resolveVecPath(vec, dataDir)); hasVec = true;
  } catch { hasVec = false; }
  db.exec(`
    CREATE TABLE IF NOT EXISTS docs(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lib TEXT NOT NULL, source TEXT NOT NULL, chunk_no INTEGER NOT NULL,
      text TEXT NOT NULL, UNIQUE(lib, source, chunk_no));
    CREATE TABLE IF NOT EXISTS meta(
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL);
  `);
  const hasFts = ensureFtsTable(db);
  ensureCognitiveTables(db);
  if (hasVec) {
    try { db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS docs_vec USING vec0(embedding float[${DIM}])`); } catch { hasVec = false; }
  }

  const chunkChars = Number(opts.chunkChars) || 900;
  const overlapChars = Number(opts.overlapChars ?? 120);
  const maxFiles = Math.min(50000, Math.max(1, Number(opts.maxFiles) || 20000));
  const maxTotalBytes = Math.min(2048, Math.max(1, Number(opts.maxTotalMb) || 512)) * 1024 * 1024;
  const incremental = opts.fullRebuild !== true;

  const files = walkFiles(lib.dirs, lib.exts, maxFiles);
  // ★ 先查旧索引条数；若源目录为空但库里原本有索引，必须拒绝清空（防空目录/预建索引库被一键误删！）
  const oldIds = db.prepare('SELECT id FROM docs WHERE lib=?').all(libId).map((r) => Number(r.id)).filter(Boolean);
  if (files.length === 0 && oldIds.length > 0 && opts.allowEmptyWipe !== true) {
    throw new Error(`源目录中未找到可索引文件，已保护资料库「${libId}」原有 ${oldIds.length} 条索引未被清空`);
  }

  // ★ P0 sha256 增量索引：未变更文件秒级跳过，只重切并替换变更或新增的文件（绝不全库清空重扫）
  const prevFiles = new Map();
  if (incremental) {
    for (const r of db.prepare('SELECT rel_path, sha256 FROM kb_files WHERE lib_id=?').all(libId)) {
      prevFiles.set(String(r.rel_path), String(r.sha256 || ''));
    }
  }
  const seenRels = new Set();
  let filesSkipped = 0;

  if (!incremental || prevFiles.size === 0) {
    // 首次从零建库或显式全量重建时清理旧 rowid（在外层 BEGIN IMMEDIATE 事务内，失败自动 ROLLBACK）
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
    db.prepare('DELETE FROM docs WHERE lib=?').run(libId);
    db.prepare('DELETE FROM kb_files WHERE lib_id=?').run(libId);
  }

  const removeSourceRows = (relPath) => {
    const ids = db.prepare('SELECT id FROM docs WHERE lib=? AND source=?').all(libId, relPath).map((r) => Number(r.id)).filter(Boolean);
    if (!ids.length) return;
    if (hasVec) {
      const delVec = db.prepare('DELETE FROM docs_vec WHERE rowid=?');
      for (const id of ids) { try { delVec.run(BigInt(id)); } catch {} }
    }
    if (hasFts) {
      const delFts = db.prepare('DELETE FROM docs_fts WHERE rowid=?');
      for (const id of ids) { try { delFts.run(id); } catch {} }
    }
    db.prepare('DELETE FROM docs WHERE lib=? AND source=?').run(libId, relPath);
  };

  let filesDone = 0, chunksDone = 0, bytes = 0, embedded = 0, embedFailed = 0;
  const pending = [];   // {lib, source, chunkNo, text}
  const insFile = db.prepare(`
    INSERT OR REPLACE INTO kb_files(lib_id, rel_path, sha256, mtime_ms, chunk_count, embed_model_sig, indexed_at)
    VALUES(?, ?, ?, ?, ?, ?, ?)
  `);

  const flush = async () => {
    if (!pending.length) return;
    const batch = pending.splice(0, EMBED_BATCH);
    let embs = null;
    if (hasVec) {
      try { embs = await embedBatch(batch.map((b) => b.text)); } catch { embs = null; }
    }
    const insDoc = db.prepare('INSERT OR REPLACE INTO docs(lib,source,chunk_no,text) VALUES(?,?,?,?)');
    const insFts = hasFts ? db.prepare('INSERT INTO docs_fts(rowid, lib, tokens) VALUES(?, ?, ?)') : null;
    const insVec = hasVec ? db.prepare('INSERT INTO docs_vec(rowid, embedding) VALUES(?, ?)') : null;
    for (let i = 0; i < batch.length; i++) {
      const b = batch[i];
      const r = insDoc.run(b.lib, b.source, b.chunkNo, b.text);
      const rowid = Number(r.lastInsertRowid);
      if (hasFts && insFts && rowid) {
        try { insFts.run(rowid, b.lib, ftsTokenizeText(`${b.source} ${b.text}`)); } catch { /* ignore */ }
      }
      if (hasVec && insVec && embs && embs[i]) {
        try { db.prepare('DELETE FROM docs_vec WHERE rowid=?').run(BigInt(rowid)); } catch { /* 没有就跳过 */ }
        try {
          insVec.run(BigInt(rowid), new Uint8Array(embs[i].buffer));   // ★ BigInt，见文件头
          embedded += 1;
        } catch { embedFailed += 1; }
      }
    }
    chunksDone += batch.length;
    opts.onProgress?.({ filesDone, filesTotal: files.length, filesSkipped, chunksDone, embedded, embedFailed });
  };

  for (const file of files) {
    let text, mtimeMs = Date.now();
    try {
      const st = fs.statSync(file);
      if (bytes + st.size > maxTotalBytes) break;
      bytes += st.size;
      mtimeMs = Number(st.mtimeMs) || Date.now();
      text = fs.readFileSync(file, 'utf8');
    } catch { continue; }
    const ownerRoot = (lib.dirs || []).find((d) => file.toLowerCase().startsWith(String(d).toLowerCase())) || '';
    const rel = (ownerRoot ? path.relative(ownerRoot, file) : path.basename(file)).split(path.sep).join('/');
    seenRels.add(rel);
    const hash = createHash('sha256').update(text, 'utf8').digest('hex');
    if (incremental && prevFiles.size > 0 && prevFiles.get(rel) === hash) {
      filesSkipped += 1;
      filesDone += 1;
      continue;
    }
    if (incremental && prevFiles.has(rel)) {
      removeSourceRows(rel);
    }
    // ★ P0 结构感知切片 + 零成本标题路径上下文前缀
    const pieces = chunkTextStructured(text, {
      size: chunkChars,
      overlap: overlapChars,
      libName: lib.name || libId,
      source: rel
    });
    for (let i = 0; i < pieces.length; i++) {
      pending.push({ lib: libId, source: rel, chunkNo: i, text: pieces[i].text });
      if (pending.length >= EMBED_BATCH) await flush();
    }
    insFile.run(libId, rel, hash, mtimeMs, pieces.length, hasVec ? ecnuConfig().model : 'fts', Date.now());
    filesDone += 1;
    if (filesDone % 50 === 0) opts.onProgress?.({ filesDone, filesTotal: files.length, filesSkipped, chunksDone, embedded, embedFailed });
  }
  while (pending.length) await flush();

  // 增量模式下清理已从磁盘删除的文件索引
  if (incremental && prevFiles.size > 0) {
    for (const oldRel of prevFiles.keys()) {
      if (!seenRels.has(oldRel)) {
        removeSourceRows(oldRel);
        db.prepare('DELETE FROM kb_files WHERE lib_id=? AND rel_path=?').run(libId, oldRel);
      }
    }
  }
  // 刷新元认知书架目录
  try { refreshLibraryManifest(db, libId, lib.name || libId); } catch {}
  const totalLibChunks = Number(db.prepare('SELECT COUNT(*) AS n FROM docs WHERE lib=?').get(libId)?.n) || chunksDone;
  const stats = {
    lib: libId, files: filesDone, filesSkipped, chunks: totalLibChunks, newChunks: chunksDone,
    incremental: incremental && prevFiles.size > 0,
    fts: hasFts, vector: hasVec, embedded, embedFailed,
    bytes, updatedAt: Date.now(), db: indexPath(dataDir)
  };
  try {
    db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)')
      .run(`built:${libId}`, JSON.stringify({ ...stats, at: Date.now() }));
  } catch { /* 锦上添花 */ }
  return stats;
}

// ── 检索 ──────────────────────────────────────────────────────────────────
// ★★ 2026-10-31 重写（实测驱动，改动前请读这段）：
//
//   老版本有三个毛病，实测「铸铜术解锁什么」「兵营能训练什么」直接排到前 3 之外：
//   ① **疑问句整串被当成 term**：「铸铜术解锁什么」会切出 术解 / 锁什 这种**跨词碎片**
//      —— 它们既不是词，又必然在别处零散命中，把真正的实体名（铸铜术）挤下去。
//   ② **虚字二元组**：锁什 / 么产 / 营能 全是垃圾，命中一次算一次分。
//   ③ **高频词靠刷次数翻盘**：老代码对每个 term 的出现次数最多数 12 次，
//      于是「解锁」「产出」「训练」这种在几百条里都出现的词，
//      只要在一条里重复几次就能压过只出现一次的实体名。
//
//   修法（三条都验证过，见 _probe-kb-*.mjs）：
//   a. 先去疑问词，再切 term；
//   b. 中文二元组里**只要含虚字就丢掉**（实词二元组保留，'术解' 这种留着也无害）；
//   c. 打分改成 **min(次数,1) × idf × 头部加权**：
//      · cap=1 —— 一个 term 在一条里出现 1 次和 10 次给一样的分（治刷次数）；
//      · idf  —— 在几百条里都出现的词权重趋近 0（治高频动词）；
//      · 头部 ×8（前 32 字内命中）—— 结构化条目是「【建筑】兵营（BUILDING_BARRACKS）…」，
//        实体名就在最前面，这是最强的信号。
//
//   ★ 效果（两库各 8~10 题，`_probe-kb-sweep.mjs` / `_probe-kb-holdout.mjs`）：
//     调参集 18/18（原 16/18）；**留出集 15/16（原 13/16）** —— 留出集没参与调参，不算过拟合。
//   ★ 纯 A/B 复现：`_probe-kb-ab.mjs` / `_probe-kb-final.mjs`。
const QUESTION_WORDS = /(有什么|是什么|怎么样|怎么|怎样|如何|多少|哪些|哪个|哪里|为什么|是不是|有没有|能不能|可以|需要|应该|好不好)/g;
// 虚词/功能字：含这些字的二元组几乎全是跨词碎片（锁什 / 么产 / 营能）
const FUNC_CHARS = new Set('什么哪怎吗呢吧如何多少可以不有的是的要应该好能会就都也还很太更最和与及或但对把被让使给在从到为了一二三四五六七八九十'.split(''));

/**
 * ★★★ 2026-11-01 新增：中英别名映射。
 *
 * 【为什么必须有它】实测「棉花堡的奇观加成是什么」搜不到正确答案，根因是：
 *   · 64143 条：`LOC_FEATURE_PAMUKKALE_NAME ▸ 棉花堡` —— 有中文，但**没有加成内容**
 *   · 64147 条：`LOC_FEATURE_PAMUKKALE_DESCRIPTION ▸ 占2个单元格…+1宜居度…` —— 有加成，但**没有中文**
 *   ⇒ 查中文「棉花堡」永远命中不了 64147；只有查英文 Pamukkale 才行。
 *
 * 【怎么修的】从库里扫出 `KEY_NAME ▸ 中文` 这类行，建 中文→英文键 的映射；
 *   检索时把查询里的中文名**展开成英文键**一起搜。
 *   映射缓存在进程内（按 index 文件 mtime 失效），不写库、不改变任何现有行为。
 */
const ALIAS_RE = /([A-Z][A-Z0-9_]{2,})_(?:NAME|DESCRIPTION)\s*▸\s*([^\n\r]{1,40})/g;
let _aliasCache = null;
let _aliasCacheKey = '';

function buildAliasMap(db, want) {
  try {
    const ph = want.map(() => '?').join(',');
    const rows = db.prepare(`SELECT text FROM docs WHERE lib IN (${ph})`).all(...want);
    const map = new Map();   // 中文 -> Set(英文基名)
    for (const r of rows) {
      const text = String(r.text || '');
      if (!text.includes('▸')) continue;
      ALIAS_RE.lastIndex = 0;
      let m;
      while ((m = ALIAS_RE.exec(text)) !== null) {
        const key = m[1];                  // 例如 PAMUKKALE
        const cn = String(m[2] || '').trim();
        if (!cn || cn.length < 2 || cn.length > 20) continue;
        if (!/^[\u4e00-\u9fa5]/.test(cn)) continue;
        if (!map.has(cn)) map.set(cn, new Set());
        map.get(cn).add(key);
      }
    }
    return map;
  } catch { return new Map(); }
}

/** 把查询里的中文名展开成对应的英文基名（只加高价值的长名，不滥加）。 */
function expandAliases(q, aliasMap, out) {
  const addedList = [];
  if (!aliasMap || !aliasMap.size) return;
  const lowerQ = String(q || '').toLowerCase();
  let added = 0;
  for (const [cn, keys] of aliasMap) {
    if (cn.length < 3) continue;              // ★ 只展开 3 字以上的名（"棉花"太泛，会污染）
    if (!lowerQ.includes(cn)) continue;
    for (const k of keys) {
      const tk = k.toLowerCase();
      if (tk.length < 4) continue;
      out.add(tk);
      addedList.push(tk);
      added += 1;
    }
    if (added > 30) break;
  }
  return addedList;
}

function queryTerms(query) {
  const q = String(query || '').trim();
  const stripped = q.toLowerCase().replace(QUESTION_WORDS, ' ');
  const out = new Set();
  for (const t of stripped.split(/[\s,，。;；、:：!！?？()（）\[\]【】"'“”]+/)) {
    // 纯中文且超过 6 字：几乎不可能原样命中，只会白占一个 term
    if (/^[\u4e00-\u9fa5]+$/.test(t) && t.length > 6) continue;
    if (t.length >= 2 && t.length <= 24) out.add(t);
  }
  // 中文二元组：让"飞升天赋"能命中"飞升"与"天赋"（同时丢掉含虚字的碎片）
  const cn = stripped.replace(/[^\u4e00-\u9fa5]+/g, '');
  for (let i = 0; i + 2 <= cn.length && i < 40; i++) {
    const bg = cn.slice(i, i + 2);
    if ([...bg].some((c) => FUNC_CHARS.has(c))) continue;
    out.add(bg);
  }
  // ★★★ 2026-11-01 修（只做这一件事）：把**完整中文词**也加进 terms。
  //   原来只切二元组，「棉花堡」永远不是一个 term ⇒ 强度比不过高频的「棉花」。
  //   实测：查「棉花堡」时"棉花资源"得分 67.4，真正的棉花堡只有 48.3，被挤出前 3；
  //        而用 Pamukkale 查，第 1 条就是正确条目（94.1）。
  //   ★ 这里**不改任何打分权重**，只是让完整词参与进来 —— 先验证效果再决定要不要调。
  for (let len = 8; len >= 3; len -= 1) {
    for (let i = 0; i + len <= cn.length && i < 20; i += 1) {
      const sub = cn.slice(i, i + len);
      if ([...sub].some((c) => FUNC_CHARS.has(c))) continue;
      out.add(sub);
    }
    if (out.size > 80) break;
  }
  return [...out];
}

/** 关键词打分参数（集中放在这里，调参只动这 3 个数） */
const KW_TERM_CAP = 1;      // 单个 term 在一条里最多计几次（1 = 只管有没有，不管几次）
const KW_HEAD_LEN = 32;     // 「头部」长度
const KW_HEAD_MUL = 8;      // 头部命中的权重倍数

// ★★★ 2026-11-01 修（实测）：KW_HEAD_MUL=8 会让"文本开头碰巧出现高频短词"的条目
//   碾压"精确匹配长词"的条目。算一下：
//     · 2 字词「棉花」在开头 ⇒ idf × 8(head) = 8·idf
//     · 3 字词「棉花堡」在中部 ⇒ idf × 1 = 1·idf
//   ⇒ 精确匹配必然输。所以 3 字词的基础权重必须 > 8，取 10。
const KW_LEN3_BONUS = 10.0;   // 3 字中文完整词
const KW_LEN4_BONUS = 14.0;   // 4 字
const KW_LEN5_BONUS = 18.0;   // 5 字及以上
const KW_EXACT_BONUS = 80;    // 整句原样命中（最强信号）
const KW_ALIAS_BONUS = 120;   // ★ 通过中英别名命中的加分（强于普通词，略低于整句原样）

/**
 * 混合检索：向量召回（有 vec 时）+ 关键词打分，两路结果合并去重。
 * @returns {Promise<{results:Array<{lib,source,text,score,how}>, stats:object}>}
 */
export async function search(dataDir, query, { libs = null, limit = DEFAULT_LIMIT, allowWorkPartition = false } = {}) {
  const found = await searchManagedOrStandalone(dataDir, query, { libs, limit, allowWorkPartition });
  const remaining = Math.min(20, Math.max(1, Number(limit) || DEFAULT_LIMIT)) - found.results.length;
  if (remaining > 0) found.results.push(...primaryLibraryHits(String(query || '').trim(), libs, remaining));
  return found;
}
async function searchManagedOrStandalone(dataDir, query, { libs, limit, allowWorkPartition = false }) {
  const q = String(query || '').trim();
  if (!q) return { results: [], stats: { reason: 'empty query' } };

  const allLibs = loadLibraries(dataDir);
  const permitted = (id) => {
    const lib = allLibs[id];
    if (!lib) return false;
    if (lib.partition === 'work' && !allowWorkPartition) return false;
    return true;
  };
  const want = Array.isArray(libs) && libs.length
    ? libs.filter((id) => permitted(id))
    : Object.keys(allLibs).filter((id) => allLibs[id].enabled && permitted(id));
  if (!want.length) return { results: [], stats: { reason: '没有启用任何库', libs: Object.keys(allLibs) } };

  const file = indexPath(dataDir);
  if (!fs.existsSync(file)) return { results:[], stats:{ reason:'索引尚未建立' } };
  const vec = await preloadVec();
  const db = new DatabaseSync(file, { readOnly:true, allowExtension: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='docs'").get()) return { results:[], stats:{ reason:'索引尚未建立' } };
    return await searchIndex(db,dataDir,q,allLibs,want,vec,limit);
  } finally { db.close(); }
}
async function searchIndex(db,dataDir,q,allLibs,want,vec,limit) {
  let hasVec = false;
  try { db.loadExtension(resolveVecPath(vec, dataDir)); hasVec = true; } catch { hasVec = false; }

  const max = Math.max(1, Math.min(20, Number(limit) || DEFAULT_LIMIT));
  const byId = new Map();   // docId -> {lib,source,text,score,how}

  // ── 路线 A：关键词（永远可用，不怕 embedding 挂）──
  // ★ 2026-10-31 改打分（理由见 queryTerms 上方那段长注释）：
  //   min(次数, KW_TERM_CAP) × idf × (头部命中 ? KW_HEAD_MUL : 1)
  let aliasTerms = [];
  const terms = queryTerms(q);
  // 接入共用三层引擎的中文近义词扩展（未配向量模型时也能按意思捞回相关资料）
  for (const extra of expandSemanticTerms(q, { maxExtra: 6 })) {
    if (!terms.includes(extra)) terms.push(extra);
  }
  // ★ 中文名展开成英文键（治「棉花堡」搜不到 PAMUKKALE_DESCRIPTION）
  {
    const idxPath = indexPath(dataDir);
    let mt = '';
    try { const st = fs.statSync(idxPath); mt = String(st.mtimeMs) + ':' + want.join(','); } catch { mt = 'none'; }
    if (_aliasCacheKey !== mt) {
      _aliasCache = buildAliasMap(db, want);
      _aliasCacheKey = mt;
    }
    const termSet = new Set(terms);
    aliasTerms = expandAliases(q, _aliasCache, termSet);
    terms.length = 0;
    terms.push(...termSet);
  }
  const _aliasHits = new Set(aliasTerms || []);
  const ph = want.map(() => '?').join(',');

  // ★ 优先使用 SQLite FTS5 初筛候选（O(log N) 毫秒级，告别全库拉进 JS 内存卡顿）；老索引无 FTS5 时自动回退全表扫描
  let hasFts = false;
  let rows = [];
  let ftsUsed = false;
  try {
    hasFts = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='docs_fts'").get());
  } catch { hasFts = false; }

  if (hasFts && terms.length) {
    try {
      const ftsTokens = [...new Set(
        terms.flatMap((t) => ftsTokenizeText(t).split(/\s+/).filter((x) => x.length >= 2 || /^[a-z0-9_]+$/.test(x)))
      )].slice(0, 32);
      if (ftsTokens.length) {
        const matchExpr = ftsTokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
        const candRows = db.prepare(`
          SELECT d.id, d.lib, d.source, d.chunk_no, d.text
          FROM docs_fts f
          JOIN docs d ON d.id = f.rowid
          WHERE docs_fts MATCH ? AND d.lib IN (${ph})
          ORDER BY bm25(docs_fts)
          LIMIT 400
        `).all(matchExpr, ...want);
        if (candRows.length > 0) {
          rows = candRows;
          ftsUsed = true;
        }
      }
    } catch { /* FTS 查询异常时无缝回退 */ }
  }
  if (!ftsUsed) {
    rows = db.prepare(`SELECT id, lib, source, chunk_no, text FROM docs WHERE lib IN (${ph})`).all(...want);
  }

  const lowerRows = rows.map((r) => String(r.text).toLowerCase());
  const docFreq = new Map();
  for (const t of terms) {
    let n = 0;
    for (const lower of lowerRows) if (lower.includes(t)) n += 1;
    docFreq.set(t, n);
  }
  const totalDocs = Math.max(1, rows.length);
  const kwRanked = [];
  for (let ri = 0; ri < rows.length; ri += 1) {
    const r = rows[ri];
    const lower = lowerRows[ri];
    const head = lower.slice(0, KW_HEAD_LEN);
    let score = 0;
    for (const t of terms) {
      const df = docFreq.get(t) || 0;
      if (!df) continue;
      let c = 0, at = lower.indexOf(t);
      while (at >= 0 && c < KW_TERM_CAP) { c += 1; at = lower.indexOf(t, at + t.length); }
      if (!c) continue;
      const idf = Math.log(1 + totalDocs / df);
      const isCn = /^[\u4e00-\u9fa5]+$/.test(t);
      const lenBonus = !isCn ? 1 : (t.length >= 5 ? KW_LEN5_BONUS : t.length === 4 ? KW_LEN4_BONUS : t.length === 3 ? KW_LEN3_BONUS : 1);
      score += c * idf * (head.includes(t) ? KW_HEAD_MUL : 1) * lenBonus;
      if (_aliasHits.has(t)) score += KW_ALIAS_BONUS;
    }
    if (q.length >= 2 && lower.includes(q.toLowerCase())) score += KW_EXACT_BONUS;
    if (score > 0) {
      kwRanked.push({ id: Number(r.id), lib: r.lib, source: r.source, text: r.text, kwScore: score });
    }
  }
  kwRanked.sort((a, b) => b.kwScore - a.kwScore);

  // ── 路线 B：向量（修 distance === 0 腰斩 Bug）──
  let vecCount = 0;
  const vecRanked = [];
  if (hasVec) {
    try {
      const emb = (await embedBatch([q]))?.[0];
      if (emb) {
        const hits = db.prepare('SELECT rowid, distance FROM docs_vec WHERE embedding MATCH ? AND k = ?')
          .all(new Uint8Array(emb.buffer), Math.min(60, max * 8));
        for (const h of hits) {
          const id = Number(h.rowid);
          const doc = db.prepare('SELECT lib, source, text FROM docs WHERE id=?').get(id);
          if (!doc || !want.includes(doc.lib)) continue;
          // ★ 修复 distance === 0 时 Number(0) || 1 错算成 1 导致满分腰斩的 Bug
          const rawDist = Number(h.distance);
          const dist = Number.isFinite(rawDist) && rawDist >= 0 ? rawDist : 1;
          const sim = 1 / (1 + dist);
          vecRanked.push({ id, lib: doc.lib, source: doc.source, text: doc.text, vecScore: sim * 20 });
          vecCount += 1;
        }
      }
    } catch { /* 向量路失败不影响关键词结果 */ }
  }
  vecRanked.sort((a, b) => b.vecScore - a.vecScore);

  // ── 融合：自适应查询路由加权 RRF（专有名词偏关键词，口语模糊偏向量）──
  const intent = classifyQueryIntent(q);
  const RRF_K = 60;
  const hasBoth = kwRanked.length > 0 && vecRanked.length > 0;
  for (let i = 0; i < kwRanked.length; i += 1) {
    const item = kwRanked[i];
    const rrf = (1000 / (RRF_K + i + 1)) * (hasBoth ? intent.kwWeight * 2 : 1);
    byId.set(item.id, {
      lib: item.lib,
      source: item.source,
      text: item.text,
      score: hasBoth ? rrf : item.kwScore,
      rawKw: item.kwScore,
      rawVec: 0,
      how: 'keyword'
    });
  }
  for (let i = 0; i < vecRanked.length; i += 1) {
    const item = vecRanked[i];
    const rrf = (1000 / (RRF_K + i + 1)) * (hasBoth ? intent.vecWeight * 2 : 1);
    const prev = byId.get(item.id);
    if (prev) {
      prev.score += rrf;
      prev.rawVec = item.vecScore;
      prev.how = 'keyword+vector';
    } else {
      byId.set(item.id, {
        lib: item.lib,
        source: item.source,
        text: item.text,
        score: hasBoth ? rrf : item.vecScore,
        rawKw: 0,
        rawVec: item.vecScore,
        how: 'vector'
      });
    }
  }

  const merged = [...byId.entries()]
    .map(([id, v]) => ({ id, ...v }))
    .sort((a, b) => b.score - a.score)
    .slice(0, max);

  // 每个库最多占一半名额，避免"一个库把结果全吃掉"（用户是三领域并存）
  const perLibCap = Math.max(1, Math.ceil(max / Math.max(1, want.length)));
  const used = {};
  const balanced = [];
  for (const m of merged) {
    used[m.lib] = (used[m.lib] || 0) + 1;
    if (used[m.lib] <= perLibCap) balanced.push(m);
  }
  for (const m of merged) if (balanced.length < max && !balanced.includes(m)) balanced.push(m);

  // 可选：启用统一重排模型（在线 Rerank API 或本地 ONNX 重排）对召回候选精排，失败零阻塞回落
  let finalRanked = balanced.slice(0, max);
  let rerankEngine = 'passthrough';
  if (finalRanked.length > 1) {
    try {
      const rr = await rerankDocuments(q, finalRanked, { getText: (m) => m.text, topN: max });
      if (rr?.items?.length) {
        finalRanked = rr.items;
        rerankEngine = rr.engine || 'passthrough';
      }
    } catch { /* 永不阻塞检索 */ }
  }

  // 归一化顶条置信度（0..1），支撑 Self-RAG 低置信度 HyDE 复查与诚实拒答
  const top = finalRanked[0] || null;
  let topConfidence = 0;
  if (top) {
    const vecConf = Math.min(1, (Number(top.rawVec) || 0) / 14);
    const kwConf = Math.min(1, (Number(top.rawKw) || 0) / 45);
    topConfidence = Number(Math.max(vecConf, kwConf, top.how === 'keyword+vector' ? 0.55 : 0).toFixed(3));
  }

  return {
    results: finalRanked.slice(0, max).map((m) => ({
      chunkId: String(m.id || ''),
      lib: m.lib, libName: allLibs[m.lib]?.name || m.lib,
      source: m.source, text: String(m.text).replace(/\s+/g, ' ').trim(),
      score: Math.round(m.score * 10) / 10, how: m.how,
      ...(typeof m.rerankScore === 'number' ? { rerankScore: Math.round(m.rerankScore * 1000) / 1000 } : {})
    })),
    stats: {
      libs: want, queryIntent: intent.kind, fts: ftsUsed, vector: hasVec, rerank: rerankEngine,
      vecHits: vecCount, keywordHits: rows.length, returned: finalRanked.length,
      topConfidence, lowConfidence: !finalRanked.length || topConfidence < 0.25
    }
  };
}

/**
 * [layer: core-bot] P0 自适应检索 + 低置信度 HyDE 改写复查（统一走关闭思考的主模型）：
 * 首轮命中置信度足够直接返回（零额外开销）；低置信度/空命中时由关闭思考主模型生成规范化检索词或假设答案短句复查 1 次。
 */
export async function searchWithHyde(dataDir, query, {
  libs = null,
  limit = DEFAULT_LIMIT,
  hydeChat = null,
  lowConfidenceThreshold = 0.25,
  allowWorkPartition = false
} = {}) {
  const first = await search(dataDir, query, { libs, limit, allowWorkPartition });
  const threshold = Math.max(0.05, Math.min(0.8, Number(lowConfidenceThreshold) || 0.25));
  const firstConf = Number(first?.stats?.topConfidence) || 0;
  if ((first.results?.length > 0 && firstConf >= threshold) || typeof hydeChat !== 'function') {
    return {
      ...first,
      stats: { ...first.stats, hydeUsed: false, lowConfidence: !first.results?.length || firstConf < threshold }
    };
  }
  // 触发 1 次关闭思考主模型 HyDE 改写复查
  let rewritten = '';
  try {
    const resp = await hydeChat([
      {
        role: 'system',
        content: '你是知识库检索改写器。把用户的口语或模糊提问改写成 1 行最可能出现在文档/百科/设定集里的规范专有名词与核心关键词（不超过 40 字，不要解释）。'
      },
      { role: 'user', content: String(query || '').trim() }
    ]);
    rewritten = String(resp?.message?.content ?? resp?.content ?? (typeof resp === 'string' ? resp : ''))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
  } catch {
    rewritten = '';
  }
  if (!rewritten || rewritten === String(query || '').trim()) {
    return {
      ...first,
      stats: { ...first.stats, hydeUsed: false, lowConfidence: !first.results?.length || firstConf < threshold }
    };
  }
  const second = await search(dataDir, rewritten, { libs, limit, allowWorkPartition });
  const secondConf = Number(second?.stats?.topConfidence) || 0;
  const best = secondConf >= firstConf && second.results?.length ? second : first;
  const finalConf = Math.max(firstConf, secondConf);
  return {
    ...best,
    stats: {
      ...best.stats,
      hydeUsed: true,
      hydeQuery: rewritten,
      topConfidence: finalConf,
      lowConfidence: !best.results?.length || finalConf < threshold
    }
  };
}

/** 索引概况（给工具/脚本看现在装了多少）。 */
export async function stats(dataDir) {
  const libs = loadLibraries(dataDir);
  const p = indexPath(dataDir);
  if (!fs.existsSync(p)) {
    return { libs: Object.keys(libs), indexed: {}, note: '索引文件还不存在（还没建过）' };
  }
  const db = new DatabaseSync(p, { readOnly: true, allowExtension: false });
  const out = {};
  try {
    for (const id of Object.keys(libs)) {
      const c = db.prepare('SELECT COUNT(*) n FROM docs WHERE lib=?').get(id)?.n || 0;
      out[id] = { name: libs[id].name, chunks: Number(c) };
    }
  } finally { db.close(); }
  return { libs: Object.keys(libs), indexed: out, db: p };
}

/** P2 查后内化飞轮：记录资料库检索命中，用于识别 7 天高频知识点。 */
export function recordKbUsage(dataDir, hits = [], { chatKey = '', query = '' } = {}) {
  const list = Array.isArray(hits) ? hits : [];
  if (!dataDir || !list.length) return 0;
  const p = indexPath(dataDir);
  if (!fs.existsSync(p)) return 0;
  let db;
  try {
    db = new DatabaseSync(p, { allowExtension: false });
    db.exec('PRAGMA busy_timeout = 3000;');
    ensureCognitiveTables(db);
    const ins = db.prepare(`
      INSERT INTO kb_usage_log (lib_id, chunk_id, chat_key, query, title, snippet, hit_score, hit_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const ts = Date.now();
    let count = 0;
    for (const h of list.slice(0, 6)) {
      const libId = String(h?.lib || '').trim();
      const chunkId = String(h?.chunkId || h?.source || '').trim();
      if (!libId || !chunkId) continue;
      ins.run(
        libId.slice(0, 80),
        chunkId.slice(0, 120),
        String(chatKey || '').slice(0, 80),
        String(query || '').slice(0, 120),
        String(h?.libName || libId).slice(0, 80),
        String(h?.text || '').replace(/\s+/g, ' ').trim().slice(0, 420),
        Number(h?.score) || 0,
        ts
      );
      count += 1;
    }
    return count;
  } catch {
    return 0;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** 查询近期高频命中知识点候选，供睡眠期离线巩固自动内化入 living-memory（带 source_ref）。 */
export function listInternalizationCandidates(dataDir, { minHits = 2, windowDays = 7, limit = 8 } = {}) {
  const p = indexPath(dataDir);
  if (!dataDir || !fs.existsSync(p)) return [];
  let db;
  try {
    db = new DatabaseSync(p, { readOnly: true, allowExtension: false });
    const hasTbl = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='kb_usage_log'").get();
    if (!hasTbl) return [];
    const cutoff = Date.now() - Math.max(1, Number(windowDays) || 7) * 86400_000;
    const rows = db.prepare(`
      SELECT lib_id, chunk_id, chat_key, MAX(title) AS lib_name, MAX(query) AS last_query,
             MAX(snippet) AS snippet, COUNT(*) AS hits, MAX(hit_at) AS last_at
      FROM kb_usage_log
      WHERE hit_at >= ?
      GROUP BY lib_id, chunk_id
      HAVING hits >= ?
      ORDER BY hits DESC, last_at DESC
      LIMIT ?
    `).all(cutoff, Math.max(1, Number(minHits) || 2), Math.max(1, Math.min(30, Number(limit) || 8)));
    return rows.map((r) => ({
      sourceRef: `kb:${r.lib_id}:${r.chunk_id}`,
      libId: String(r.lib_id),
      libName: String(r.lib_name || r.lib_id),
      chunkId: String(r.chunk_id),
      chatKey: String(r.chat_key || ''),
      query: String(r.last_query || ''),
      summary: `${r.lib_name}｜${String(r.last_query || r.chunk_id)}：${String(r.snippet || '').slice(0, 120)}`,
      content: String(r.snippet || ''),
      hits: Number(r.hits) || 0,
      lastAt: Number(r.last_at) || 0
    }));
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}
