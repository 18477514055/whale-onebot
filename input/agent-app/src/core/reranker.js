/**
 * [layer: agent] 统一检索重排引擎（Reranker）：
 * - 第 1 层：在线 Rerank API（SiliconFlow / Jina / Cohere / BGE / Ollama `/rerank` 或 `/v1/rerank`）；
 * - 第 2 层：本机轻量 ONNX 重排模型（由桌面模型库下载至 `<WHALE_HOME>/models/rerank/<id>/`，若运行环境安装有 `@huggingface/transformers` 或 `onnxruntime-node` 则自动启用本地精排）；
 * - 第 3 层：零崩溃词法+语义重合加权精排兜底（永不阻塞聊天）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from './config.js';

let _onnxRerankPipelineCache = new Map();

function normalizeBaseUrl(raw) {
  return String(raw || '').trim().replace(/\/+$/, '');
}

export function resolveRerankConfig(cfg = getConfig()) {
  const r = cfg?.rerank || {};
  const baseUrl = normalizeBaseUrl(r.baseUrl || process.env.WHALE_RERANK_BASE_URL || '');
  const apiKey = String(r.apiKey || process.env.WHALE_RERANK_API_KEY || '').trim();
  const model = String(r.model || process.env.WHALE_RERANK_MODEL || '').trim();
  const localPath = String(r.localPath || process.env.WHALE_RERANK_LOCAL_PATH || '').trim();
  const mode = r.mode || (localPath ? 'local-onnx' : 'api');
  const enabled = r.enabled === true && (mode === 'local-onnx' ? Boolean(localPath) : Boolean(baseUrl && model));
  return {
    enabled,
    mode,
    baseUrl,
    apiKey: apiKey === '******' ? '' : apiKey,
    model,
    localPath,
    timeoutMs: Math.max(500, Math.min(20_000, Number(r.timeoutMs) || 4000))
  };
}

/** 在线 Rerank API 调用（兼容 SiliconFlow / Jina / Cohere / OneAPI）。 */
async function rerankViaApi(query, texts, rc, fetchImpl = globalThis.fetch) {
  const candidates = rc.baseUrl.endsWith('/rerank')
    ? [rc.baseUrl]
    : [`${rc.baseUrl}/rerank`, `${rc.baseUrl}/v1/rerank`];
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), rc.timeoutMs);
  try {
    let lastErr = null;
    for (const url of [...new Set(candidates)]) {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(rc.apiKey ? { Authorization: `Bearer ${rc.apiKey}` } : {})
        },
        body: JSON.stringify({
          model: rc.model,
          query,
          documents: texts,
          top_n: texts.length,
          return_documents: false
        }),
        signal: ctl.signal
      });
      if (!res.ok) {
        lastErr = new Error(`Rerank HTTP ${res.status}`);
        continue;
      }
      const data = await res.json().catch(() => ({}));
      const list = Array.isArray(data?.results) ? data.results : (Array.isArray(data?.data) ? data.data : []);
      if (list.length) {
        return list.map((item) => ({
          index: Number(item.index),
          score: Number(item.relevance_score ?? item.score ?? 0)
        })).filter((x) => Number.isInteger(x.index) && x.index >= 0 && x.index < texts.length);
      }
    }
    throw lastErr || new Error('Rerank API returned empty results');
  } finally {
    clearTimeout(timer);
  }
}

/** 尝试用本地 ONNX 重排模型打分（依赖可选的 @huggingface/transformers，无则平滑降级）。 */
async function rerankViaLocalOnnx(query, texts, rc) {
  if (!rc.localPath || !fs.existsSync(rc.localPath)) {
    throw new Error(`本地重排模型目录不存在：${rc.localPath}`);
  }
  let pipe = _onnxRerankPipelineCache.get(rc.localPath);
  if (!pipe) {
    const mod = await import('@huggingface/transformers').catch(() => null);
    if (!mod?.AutoTokenizer || !mod?.AutoModelForSequenceClassification) {
      throw new Error('本地 ONNX 运行时未安装 @huggingface/transformers，将降级词法精排');
    }
    const tokenizer = await mod.AutoTokenizer.from_pretrained(rc.localPath, { local_files_only: true });
    const model = await mod.AutoModelForSequenceClassification.from_pretrained(rc.localPath, { local_files_only: true, quantized: true });
    pipe = { tokenizer, model };
    _onnxRerankPipelineCache.set(rc.localPath, pipe);
  }
  const scores = [];
  for (let i = 0; i < texts.length; i++) {
    const inputs = await pipe.tokenizer(query, { text_pair: texts[i], padding: true, truncation: true });
    const out = await pipe.model(inputs);
    const logit = Number(out?.logits?.data?.[0] ?? 0);
    const prob = 1 / (1 + Math.exp(-logit));
    scores.push({ index: i, score: prob });
  }
  return scores;
}

/** 轻量词法双字/词组重合精排兜底（零依赖、毫秒级）。 */
export function lexicalRerankScores(query, texts) {
  const q = String(query || '').trim().toLowerCase();
  const grams = new Set();
  for (let i = 0; i < q.length; i++) {
    if (!/\s/.test(q[i])) grams.add(q[i]);
    if (i + 1 < q.length) grams.add(q.slice(i, i + 2));
  }
  return texts.map((t, index) => {
    const low = String(t || '').toLowerCase();
    if (!grams.size || !low) return { index, score: 0 };
    let hit = 0;
    for (const g of grams) if (low.includes(g)) hit++;
    return { index, score: hit / grams.size };
  });
}

/**
 * 统一对候选文档数组执行重排。
 * @param {string} query
 * @param {Array<object|string>} items
 * @param {{ cfg?: object, getText?: (item:any)=>string, topN?: number, fetchImpl?: typeof fetch }} opts
 */
export async function rerankDocuments(query, items, { cfg, getText = (x) => (typeof x === 'string' ? x : (x?.text || x?.content || '')), topN = 0, fetchImpl = globalThis.fetch } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length <= 1) return { items: list, engine: 'passthrough' };

  const rc = resolveRerankConfig(cfg || getConfig());
  const texts = list.map((it) => String(getText(it) || '').slice(0, 1200));

  let scored = null;
  let engine = 'passthrough';
  if (rc.enabled) {
    try {
      if (rc.mode === 'local-onnx') {
        scored = await rerankViaLocalOnnx(query, texts, rc);
        engine = 'local-onnx';
      } else {
        scored = await rerankViaApi(query, texts, rc, fetchImpl);
        engine = 'api';
      }
    } catch {
      scored = lexicalRerankScores(query, texts);
      engine = 'lexical-fallback';
    }
  } else {
    return { items: topN > 0 ? list.slice(0, topN) : list, engine: 'passthrough' };
  }

  const scoreMap = new Map(scored.map((s) => [s.index, s.score]));
  const ranked = list
    .map((item, idx) => ({ item, idx, rerankScore: scoreMap.has(idx) ? scoreMap.get(idx) : -1 }))
    .sort((a, b) => b.rerankScore - a.rerankScore || a.idx - b.idx)
    .map(({ item, rerankScore }) => (item && typeof item === 'object' ? { ...item, rerankScore } : item));

  return {
    items: topN > 0 ? ranked.slice(0, topN) : ranked,
    engine
  };
}
