// [layer: core-bot] P1-模块2：表情包情感-向量检索引擎 + 后台关闭思考主模型精标器
//
// 依据（2026-12-01 P1 专门对齐）：
// - P1-Q5：后台分批调用关闭思考主模型给全量老表情打出高精度 description + pad_vector + scene_tags，
//          持久化断点、聊天高优让路、支持暂停/恢复；完成后无缝切换 [sticker: 意图] 检索，彻底淘汰 60 条清单塞提示词。
// - P1-Q6：防重复惩罚（30 分钟强抑制、2 小时降权 60%）+ Top-3 加权抽样，低于匹配阈值宁可不发也不乱发。

import { createLogger } from '../core/logger.js';

const log = createLogger('sticker-pad');

export const STICKER_PAD_TAG_VERSION = 1;

function clamp(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

export function normalizePadVector(raw) {
  if (!raw) return null;
  if (Array.isArray(raw) && raw.length >= 3) {
    return {
      p: Math.round(clamp(raw[0], -1, 1) * 1000) / 1000,
      a: Math.round(clamp(raw[1], -1, 1) * 1000) / 1000,
      d: Math.round(clamp(raw[2], -1, 1) * 1000) / 1000
    };
  }
  if (typeof raw === 'object') {
    const p = raw.p ?? raw.pleasure;
    const a = raw.a ?? raw.arousal;
    const d = raw.d ?? raw.dominance;
    if (Number.isFinite(Number(p)) || Number.isFinite(Number(a)) || Number.isFinite(Number(d))) {
      return {
        p: Math.round(clamp(p ?? 0, -1, 1) * 1000) / 1000,
        a: Math.round(clamp(a ?? 0, -1, 1) * 1000) / 1000,
        d: Math.round(clamp(d ?? 0, -1, 1) * 1000) / 1000
      };
    }
  }
  return null;
}

/** 清理 [sticker: xxx] 包装语法，提取核心意图描述。 */
export function extractStickerIntent(rawQuery) {
  const s = String(rawQuery || '').trim();
  const m = /^\[sticker\s*[:：]\s*([^\]]+)\]$/i.exec(s);
  return (m ? m[1] : s).trim();
}

/** 构建字符 2-gram 与词元集合，作为本地零延迟 (<1ms) 中文语义相似度引擎。 */
function tokenizeForSticker(text) {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim();
  if (!clean) return new Set();
  const grams = new Set();
  for (const part of clean.split(' ')) {
    if (!part) continue;
    grams.add(part);
    if (part.length >= 2) {
      for (let i = 0; i < part.length - 1; i++) grams.add(part.slice(i, i + 2));
    }
    if (part.length === 1) grams.add(part);
  }
  return grams;
}

/** 中文情绪/意图同义词簇：解决纯 2-gram 无法泛化（如「爆笑吐槽」命中「哈哈大笑/乐了」）。 */
const STICKER_SYNONYM_CLUSTERS = [
  ['笑', '哈哈', '乐', '爆笑', '笑死', '大笑', '绷不住', '草', '噗', '开心', '偷笑', '坏笑', '滑稽', '离谱搞笑'],
  ['哭', '大哭', '难过', '伤心', '呜呜', '委屈', '破防', '泪目', '流泪', '心碎', '惨', '痛'],
  ['怒', '生气', '气死', '发火', '暴躁', '拳头硬了', '打你', '敲打', '无语', '翻白眼', '地铁老人', '吐槽', '嫌弃', '黑线'],
  ['惊', '震惊', '卧槽', '离谱', '啊这', '吓人', '呆住', '懵', '问号', '疑惑', '困惑', '不懂', '什么鬼'],
  ['爱', '喜欢', '贴贴', '抱抱', '比心', '可爱', '萌', '撒娇', '蹭蹭', '亲亲', '赞', '厉害', '牛', '夸', '鼓掌', '大佬', '膜拜'],
  ['睡', '困', '晚安', '摸鱼', '累', '摆烂', '躺平', '咸鱼', '下班', '打工人', '崩溃', '加班'],
  ['吃瓜', '看戏', '围观', '好奇', '暗中观察', '偷看', '窥屏', '期待', '搓手'],
  ['谢', '感谢', '谢谢', '拜托', '求求', '大佬救命', '辛苦', '加油', '冲鸭', '收到', '好的', '明白', 'ok'],
  ['害羞', '脸红', '尴尬', '社死', '汗颜', '溜了', '跑路', '装死', '心虚', '对不起', '道歉'],
  ['早安', '早上好', '你好', '打招呼', '挥手', '欢迎', '再见', '拜拜']
];

function expandSynonymClusters(text) {
  const lower = String(text || '').toLowerCase();
  const hits = new Set();
  for (let i = 0; i < STICKER_SYNONYM_CLUSTERS.length; i++) {
    const cluster = STICKER_SYNONYM_CLUSTERS[i];
    if (cluster.some((w) => lower.includes(w))) hits.add(i);
  }
  return hits;
}

function lexicalSimilarity(queryText, candidateText) {
  const q = String(queryText || '').trim().toLowerCase();
  const c = String(candidateText || '').trim().toLowerCase();
  if (!q || !c) return 0;
  if (c.includes(q)) return Math.min(1, 0.78 + Math.min(0.22, q.length / Math.max(4, c.length)));
  const qSet = tokenizeForSticker(q);
  const cSet = tokenizeForSticker(c);
  let lexScore = 0;
  if (qSet.size && cSet.size) {
    let hit = 0;
    for (const g of qSet) {
      if (cSet.has(g)) hit += 1;
    }
    const recall = hit / qSet.size;
    const jaccard = hit / (qSet.size + cSet.size - hit);
    lexScore = Math.min(1, recall * 0.72 + jaccard * 0.28);
  }
  // 同义词簇兜底：情绪语义吻合但字面不重合时给出 0.48~0.68 基础语义分
  const qClusters = expandSynonymClusters(q);
  const cClusters = expandSynonymClusters(c);
  let synScore = 0;
  if (qClusters.size && cClusters.size) {
    let overlap = 0;
    for (const id of qClusters) if (cClusters.has(id)) overlap += 1;
    if (overlap > 0) synScore = Math.min(0.68, 0.48 + (overlap / qClusters.size) * 0.20);
  }
  return Math.max(lexScore, synScore);
}

/** 计算表情包 PAD 与当前情绪 PAD 的契合度（0..1，距离越近分越高）。 */
export function padAffinity(stickerPad, currentPad) {
  const sp = normalizePadVector(stickerPad);
  const cp = normalizePadVector(currentPad);
  if (!sp || !cp) return 0.65;
  const dist = Math.sqrt(
    Math.pow(sp.p - cp.p, 2) + Math.pow(sp.a - cp.a, 2) + Math.pow(sp.d - cp.d, 2)
  );
  // 三维 [-1,1]^3 最大欧氏距离约 3.464；按 /2.4 归一化让相近情绪获得明显高分
  return Math.max(0, Math.min(1, 1 - dist / 2.4));
}

/**
 * 本地 5ms 表情包情感-语义选图（P1-Q6 拍板）：
 * - 语义匹配 (0.65) + PAD 情感契合度 (0.35)；
 * - 防重复惩罚：30 分钟内强抑制（-0.55），2 小时内降权 60%（* 0.40）；
 * - 过滤掉低于 minScore 的弱匹配（宁可不发也不乱发），从 Top-3 中按分数平方加权抽样。
 */
export function pickStickerByIntent(entries, rawQuery, {
  currentPad = null,
  now = Date.now(),
  minScore = 0.22,
  repeatBlockMs = 30 * 60_000,
  repeatDecayMs = 120 * 60_000,
  eligible = null,
  random = Math.random
} = {}) {
  const query = extractStickerIntent(rawQuery);
  if (!query || !Array.isArray(entries) || !entries.length) {
    return { entry: null, score: 0, candidates: [], query };
  }

  const scored = [];
  for (const e of entries) {
    if (!e || e.hidden === true) continue;
    const textBlob = [
      e.desc,
      e.localNote,
      e.usage,
      ...(Array.isArray(e.tags) ? e.tags : []),
      ...(Array.isArray(e.sceneTags) ? e.sceneTags : [])
    ].filter(Boolean).join(' ');
    if (!textBlob) continue;

    const sem = lexicalSimilarity(query, textBlob);
    if (sem <= 0.05) continue;
    const aff = padAffinity(e.padVector, currentPad);
    let score = sem * 0.65 + aff * 0.35;

    // 防重复惩罚
    const lastUsed = Number(e.lastUsedAt) || 0;
    const age = lastUsed > 0 ? Math.max(0, now - lastUsed) : Infinity;
    if (age < repeatBlockMs) {
      score -= 0.55;
    } else if (age < repeatDecayMs) {
      score *= 0.40;
    }

    if (score >= minScore) {
      scored.push({
        entry: e,
        score: Math.round(score * 1000) / 1000,
        sem: Math.round(sem * 1000) / 1000,
        aff: Math.round(aff * 1000) / 1000
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  // [layer: core] 发送侧只在得分排序后检查可用性；不要为一个短语逐张访问整个磁盘库。
  const top3 = [];
  for (const candidate of scored) {
    if (eligible && !eligible(candidate.entry)) continue;
    top3.push(candidate);
    if (top3.length === 3) break;
  }
  if (!top3.length) {
    return { entry: null, score: 0, candidates: [], query };
  }

  // Top-3 按 (score - minScore + 0.05)^2 加权随机抽样，兼顾精准与新鲜感
  const weights = top3.map((c) => Math.pow(Math.max(0.05, c.score - minScore + 0.05), 2));
  const totalW = weights.reduce((acc, w) => acc + w, 0);
  let roll = clamp(random(), 0, 0.999999) * totalW;
  let picked = top3[0];
  for (let i = 0; i < top3.length; i++) {
    roll -= weights[i];
    if (roll <= 0) {
      picked = top3[i];
      break;
    }
  }

  return {
    entry: picked.entry,
    score: picked.score,
    candidates: top3.map((c) => ({ id: c.entry.id, score: c.score, sem: c.sem, aff: c.aff })),
    query
  };
}

/** 从模型输出中安全提取 JSON 数组。 */
function parseLooseJsonArray(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1].trim() : text;
  const s = body.indexOf('[');
  const e = body.lastIndexOf(']');
  if (s < 0 || e <= s) return null;
  try {
    const arr = JSON.parse(body.slice(s, e + 1));
    return Array.isArray(arr) ? arr : null;
  } catch {
    return null;
  }
}

/**
 * 后台全量老表情精标器（P1-Q5 拍板）：
 * - 分批调用关闭思考主模型（chatFn）给未精标表情补全 description / padVector / sceneTags；
 * - 每批持久化断点，聊天高优让路，支持 pause() / resume() / status()。
 */
export function createStickerPadTagger({
  loadEntries,
  saveEntries,
  chatFn,
  isBusyFn = () => false,
  batchSize = 6,
  yieldMs = 450
} = {}) {
  let running = false;
  let paused = false;
  let lastError = '';
  let lastBatchAt = 0;
  let processedThisRun = 0;

  function summarize(entries) {
    const visible = (Array.isArray(entries) ? entries : []).filter((e) => e && e.hidden !== true);
    const tagged = visible.filter((e) => Number(e.padTagVersion) >= STICKER_PAD_TAG_VERSION && e.padVector).length;
    return {
      total: visible.length,
      tagged,
      remaining: Math.max(0, visible.length - tagged),
      readyForVectorSearch: visible.length > 0 && tagged >= Math.min(visible.length, Math.max(1, Math.ceil(visible.length * 0.5))),
      running,
      paused,
      processedThisRun,
      lastBatchAt,
      lastError
    };
  }

  async function tagOneBatch() {
    const entries = loadEntries();
    const pending = entries
      .filter((e) => e && e.hidden !== true && !(Number(e.padTagVersion) >= STICKER_PAD_TAG_VERSION && e.padVector))
      .slice(0, Math.max(1, Math.min(12, batchSize)));
    if (!pending.length) return { done: true, taggedCount: 0 };

    const itemsPayload = pending.map((e) => ({
      id: e.id,
      desc: e.desc || '',
      note: e.localNote || '',
      tags: Array.isArray(e.tags) ? e.tags : [],
      usage: e.usage || ''
    }));

    const sysPrompt = [
      '你是表情包情感与场景精标助手。只输出一个严格 JSON 数组，不要任何额外解释。',
      '请为输入数组中的每张表情包生成高精度情感 PAD 向量（每维范围 -1.0 到 +1.0）与中文场景词：',
      '- id: 原样保留输入 id',
      '- description: 25字以内简明语义描述（融合已有名称/备注/用途）',
      '- pad: [pleasure, arousal, dominance] 三个小数（如爆笑 [0.85, 0.80, 0.30]，无奈 [-0.30, -0.20, -0.35]，生气 [-0.65, 0.75, 0.50]）',
      '- scene_tags: 3~6 个适合群聊搜索的中文场景词数组（如 ["笑死","吐槽","吃瓜"]）'
    ].join('\n');

    const resp = await chatFn([
      { role: 'system', content: sysPrompt },
      { role: 'user', content: JSON.stringify(itemsPayload) }
    ]);
    const rawText = resp?.message?.content ?? resp?.content ?? (typeof resp === 'string' ? resp : '');
    const parsed = parseLooseJsonArray(rawText);
    if (!parsed) throw new Error('表情精标模型返回非合法 JSON 数组');

    const byId = new Map(parsed.filter((x) => x && x.id).map((x) => [String(x.id).trim(), x]));
    const now = Date.now();
    let count = 0;
    const latest = loadEntries();
    const updated = latest.map((entry) => {
      if (!entry) return entry;
      const hit = byId.get(entry.id);
      if (!hit) return entry;
      const padVec = normalizePadVector(hit.pad || hit.pad_vector) || { p: 0.1, a: 0.1, d: 0 };
      const sceneTags = Array.isArray(hit.scene_tags || hit.sceneTags)
        ? (hit.scene_tags || hit.sceneTags).map((s) => String(s || '').trim().slice(0, 16)).filter(Boolean).slice(0, 10)
        : [];
      const desc = String(hit.description || '').trim().slice(0, 80);
      count += 1;
      return {
        ...entry,
        localNote: entry.localNote || desc,
        padVector: padVec,
        sceneTags,
        padTaggedAt: now,
        padTagVersion: STICKER_PAD_TAG_VERSION,
        updatedAt: new Date(now).toISOString()
      };
    });
    if (count > 0) {
      saveEntries(updated);
      processedThisRun += count;
      lastBatchAt = now;
    }
    return { done: false, taggedCount: count };
  }

  async function runLoop() {
    if (running) return;
    running = true;
    lastError = '';
    try {
      while (!paused) {
        if (isBusyFn()) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        const res = await tagOneBatch();
        if (res.done) break;
        if (res.taggedCount === 0) break;
        if (yieldMs > 0) await new Promise((r) => setTimeout(r, yieldMs));
      }
    } catch (err) {
      lastError = String(err?.message ?? err).slice(0, 180);
      log.warn('[sticker-pad-tagger] 后台精标中止:', lastError);
    } finally {
      running = false;
    }
  }

  return {
    status() { return summarize(loadEntries()); },
    start() {
      paused = false;
      if (!running) void runLoop();
      return this.status();
    },
    pause() {
      paused = true;
      return this.status();
    },
    resume() {
      paused = false;
      if (!running) void runLoop();
      return this.status();
    },
    tagOneBatch
  };
}
