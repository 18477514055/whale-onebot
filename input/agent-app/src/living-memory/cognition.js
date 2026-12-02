// [layer: core-bot] P1-模块3：记忆认知动力学纯逻辑引擎
// - ACT-R 幂律基础水平激活 + 1 小时最小间隔巩固（绝不物理删记忆，manual/rule/identity 永不衰减）
// - 预测编码惊奇度 + 情感显著性写入门控（私聊/承诺/纠错/高情绪直放，仅过滤群聊纯水群废话）
// - 双时间轴（valid_from / valid_to / ingested_at / invalidated_at）与历史追溯识别

const HOUR_MS = 3600_000;

const NEVER_DECAY_TYPES = new Set(['rule', 'identity']);
const DECAY_BY_TYPE = {
  rule: 0,
  identity: 0,
  profile: 0.22,
  preference: 0.25,
  commitment: 0.20,
  project: 0.28,
  fact: 0.35,
  episode: 0.50
};

function clamp(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

export function decayRateForMemory(memory) {
  const type = String(memory?.type || 'episode').toLowerCase();
  const srcKind = String(memory?.source?.kind || '').toLowerCase();
  const srcOrigin = String(memory?.source?.origin || '').toLowerCase();
  if (
    NEVER_DECAY_TYPES.has(type)
    || srcKind === 'manual'
    || srcKind === 'admin'
    || srcOrigin.startsWith('manual')
    || srcOrigin === 'admin'
  ) {
    return 0;
  }
  return DECAY_BY_TYPE[type] ?? 0.45;
}

/**
 * 1 小时最小间隔巩固：距上次巩固点不足 minSpacingMs 不重复追加，防止短时间刷爆激活值。
 */
export function appendSpacedAccess(existingTimestamps = [], now = Date.now(), minSpacingMs = HOUR_MS) {
  const list = Array.isArray(existingTimestamps)
    ? existingTimestamps.map(Number).filter((t) => Number.isFinite(t) && t > 0)
    : [];
  const last = list.length ? list[list.length - 1] : 0;
  if (!last || (now - last) >= minSpacingMs) {
    list.push(now);
  }
  return list.length > 32 ? list.slice(-32) : list;
}

/**
 * 计算 ACT-R 幂律基础水平激活分（归一化 0..1）与回忆清晰度标签：
 *   B_i = ln(sum_j (t_ij_hours ^ -d))
 * - d = 0（manual/rule/identity）永不衰减，固定 clear；
 * - 仅用于排序权重与 [清晰记得]/[隐约记得] 标签展示，绝不物理删除任何记忆。
 */
export function computeActrActivation(memory, now = Date.now()) {
  const d = decayRateForMemory(memory);
  const salience = clamp(memory?.salienceScore ?? ((Number(memory?.importance) || 3) / 10), 0, 1);
  if (d === 0) {
    return {
      decayRate: 0,
      rawBaseLevel: 2.0,
      activation: 1.0,
      clarity: 'clear',
      clarityLabel: '清晰记得'
    };
  }

  let stamps = Array.isArray(memory?.accessTimestamps)
    ? memory.accessTimestamps.map(Number).filter((t) => Number.isFinite(t) && t > 0 && t <= now + 60_000)
    : [];
  if (!stamps.length) {
    const created = Number(memory?.createdAt) || Number(memory?.updatedAt) || now;
    const recalled = Number(memory?.lastRecalledAt) || 0;
    stamps = recalled > created + HOUR_MS ? [created, recalled] : [created];
  }

  let sum = 0;
  for (const ts of stamps) {
    const hoursAgo = Math.max(0.5, (now - ts) / HOUR_MS);
    sum += Math.pow(hoursAgo, -d);
  }
  const rawBaseLevel = Math.log(Math.max(1e-6, sum));
  // 映射到 0..1（rawBaseLevel 典型范围 [-3.5, +2.0]），再叠加情感显著性微调
  const baseNorm = clamp((rawBaseLevel + 3.2) / 4.8, 0.05, 1.0);
  const activation = Math.round(clamp(baseNorm * 0.82 + salience * 0.18, 0.05, 1.0) * 1000) / 1000;
  const clarity = activation >= 0.52 ? 'clear' : 'fuzzy';
  return {
    decayRate: d,
    rawBaseLevel: Math.round(rawBaseLevel * 1000) / 1000,
    activation,
    clarity,
    clarityLabel: clarity === 'clear' ? '清晰记得' : '隐约记得'
  };
}

const EXPLICIT_MEMORY_SIGNAL = /(答应|承诺|约定|记得|别忘|提醒我|以后|下次|明天|下周|搬到|搬去|换了|辞职|入职|开学|毕业|我叫|叫我|生日|喜欢|讨厌|过敏|规则|原则|别再|禁止|不对|搞错了|说错了|答错了|记错了|记混了|并非|不是这样|更新数据库|指正|其实是|并不是|其实我|现在在)/;
const CHATTER_NOISE_RE = /^(?:[哈呵嘿嘻呜草卧槽牛逼6啊哦嗯噢行好是的对吧呢呀嘛~～!！?？.。,\s]+|收到|明白|ok|okay|lol|xd|nb|\+1|1|确实|笑死|离谱|真的吗)+$/i;

function biGrams(text) {
  const clean = String(text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const set = new Set();
  if (clean.length < 2) {
    if (clean) set.add(clean);
    return set;
  }
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2));
  return set;
}

function overlapSim(a, b) {
  const sa = biGrams(a);
  const sb = biGrams(b);
  if (!sa.size || !sb.size) return 0;
  let hit = 0;
  for (const g of sa) if (sb.has(g)) hit += 1;
  return hit / Math.min(sa.size, sb.size);
}

/**
 * 预测编码惊奇度 + 情感显著性写入门控（P1-Q7 拍板）：
 * - 私聊、显式承诺/纠错/个人事实声明、高情绪冲击（|A|≥0.45 或 |P|≥0.50）无条件直放；
 * - 群聊普通水群过滤纯废话与低新颖度重复，显著降低记忆整理开销并提升信噪比。
 */
export function evaluateSalienceGate({
  text = '',
  isPrivate = false,
  padState = null,
  existingTexts = [],
  noveltyThreshold = 0.24
} = {}) {
  const clean = String(text || '').trim();
  if (!clean) {
    return { pass: false, reason: 'empty', salienceScore: 0, novelty: 0 };
  }
  const affectA = Math.abs(Number(padState?.a) || 0);
  const affectP = Math.abs(Number(padState?.p) || 0);
  const affectBoost = Math.min(0.4, affectA * 0.35 + affectP * 0.25);

  if (isPrivate) {
    return { pass: true, reason: 'private_direct', salienceScore: Math.min(1, 0.72 + affectBoost), novelty: 1 };
  }
  if (EXPLICIT_MEMORY_SIGNAL.test(clean)) {
    return { pass: true, reason: 'explicit_signal', salienceScore: Math.min(1, 0.85 + affectBoost), novelty: 1 };
  }
  if (affectA >= 0.45 || affectP >= 0.50) {
    return { pass: true, reason: 'high_affect', salienceScore: Math.min(1, 0.78 + affectBoost), novelty: 0.9 };
  }

  const strippedLen = clean.replace(/[\s\p{P}\p{S}]+/gu, '').length;
  if (strippedLen < 6 || CHATTER_NOISE_RE.test(clean)) {
    return { pass: false, reason: 'chatter_noise', salienceScore: 0.1, novelty: 0.05 };
  }

  let maxSim = 0;
  for (const prev of Array.isArray(existingTexts) ? existingTexts : []) {
    const sim = overlapSim(clean, prev);
    if (sim > maxSim) maxSim = sim;
  }
  const novelty = Math.round(Math.max(0, 1 - maxSim) * 1000) / 1000;
  if (novelty < noveltyThreshold) {
    return { pass: false, reason: 'low_novelty', salienceScore: Math.round((novelty * 0.5 + affectBoost) * 1000) / 1000, novelty };
  }
  const salienceScore = Math.round(clamp(0.45 + novelty * 0.35 + affectBoost, 0.1, 1.0) * 1000) / 1000;
  return { pass: true, reason: 'novel_info', salienceScore, novelty };
}

/** 识别用户是否在追问历史事实（用于双时间轴回溯已过时/superseded 记忆）。 */
export function isHistoricalQuery(query) {
  return /(以前|曾经|去年|前年|之前|原来|原本|过去|那时候|早先|最早|原先|以前在|之前是)/.test(String(query || ''));
}

export function formatYearMonth(ts) {
  const n = Number(ts) || 0;
  if (n <= 0) return '';
  const d = new Date(n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
