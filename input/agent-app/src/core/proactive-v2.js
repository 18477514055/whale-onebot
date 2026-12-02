/**
 * [layer: core-bot] P2 克制主动性 v2：
 * - 牵挂闭环（Commitment Follow-up）：识别「考试/面试/看病/出差/约定」等时间窗内未跟进卡片，主动关心一次；
 * - 兴趣匹配分享（Interest Share）：用本地语义/余弦对 B 站科普摘要与 lifeFeed 候选与熟人群画像匹配；
 * - 严格按 P2-Q1 拍板执行：熟人群亲密度 ≥ 45 默认允许轻度触发，单群/单人每日上限 1–2 次，休息/低电量硬禁发。
 */
import fs from 'node:fs';
import path from 'node:path';
import { safeSlice } from '../core/util.js';
import { embedTexts, expandSemanticTerms } from '../core/semantic-engine.js';
const cleanText = (v, n) => safeSlice(String(v ?? '').replace(/\s+/g, ' ').trim(), n);

const STATE_FILE = 'proactive-v2-state.json';
const CARE_EVENT_RE = /(考试|面试|答辩|发烧|生病|看病|打针|复查|手术|竞赛|比赛|答复|结果|出发|出差|搬家|答完|体检|开奖|约定)/;

function localDay(ts = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(ts));
}

function readState(dataDir) {
  const file = path.join(String(dataDir || '.'), STATE_FILE);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      day: String(raw?.day || ''),
      dailyCounts: raw?.dailyCounts && typeof raw.dailyCounts === 'object' ? raw.dailyCounts : {},
      followedCommitments: raw?.followedCommitments && typeof raw.followedCommitments === 'object' ? raw.followedCommitments : {},
      sharedRefs: raw?.sharedRefs && typeof raw.sharedRefs === 'object' ? raw.sharedRefs : {}
    };
  } catch {
    return { day: localDay(), dailyCounts: {}, followedCommitments: {}, sharedRefs: {} };
  }
}

function writeState(dataDir, state) {
  try {
    const file = path.join(String(dataDir || '.'), STATE_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* ignore */ }
}

function normalizedStateForToday(dataDir, now = Date.now()) {
  const today = localDay(now);
  const st = readState(dataDir);
  if (st.day !== today) {
    st.day = today;
    st.dailyCounts = {};
  }
  return st;
}

export function markProactiveV2Sent(dataDir, { chatKey, kind = 'general', refId = '', now = Date.now() } = {}) {
  if (!dataDir || !chatKey) return;
  const st = normalizedStateForToday(dataDir, now);
  st.dailyCounts[chatKey] = (Number(st.dailyCounts[chatKey]) || 0) + 1;
  if (kind === 'care' && refId) st.followedCommitments[refId] = { at: now, chatKey };
  if (kind === 'interest' && refId) st.sharedRefs[`${chatKey}::${refId}`] = now;
  writeState(dataDir, st);
}

function lexicalSimilarity(a, b) {
  const clean = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const sa = clean(a);
  const sb = clean(b);
  if (sa.length < 2 || sb.length < 2) return 0;
  const gram = (s) => {
    const out = new Set();
    for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
    return out;
  };
  const ga = gram(sa);
  const gb = gram(sb);
  let hit = 0;
  for (const g of ga) if (gb.has(g)) hit += 1;
  return (2 * hit) / Math.max(1, ga.size + gb.size);
}

function cosineSim(u, v) {
  if (!u || !v || u.length !== v.length || !u.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < u.length; i += 1) {
    const a = Number(u[i]) || 0;
    const b = Number(v[i]) || 0;
    dot += a * b; na += a * a; nb += b * b;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function chatEligibleForV2(chatKey, {
  intimacy = 0,
  isWhitelist = false,
  minIntimacy = 45,
  canWake = true,
  dailyUsed = 0,
  dailyCap = 1,
  privateEnabled = false
} = {}) {
  if (!canWake) return false;
  if (dailyUsed >= dailyCap) return false;
  if (String(chatKey).startsWith('private:')) {
    return privateEnabled || isWhitelist || intimacy >= minIntimacy;
  }
  return isWhitelist || intimacy >= minIntimacy;
}

/**
 * 选出 1 条符合牵挂闭环的待关心线索。
 */
export function pickCommitmentFollowup({
  dataDir = '',
  memories = [],
  intimacyOf = () => 0,
  canWake = () => true,
  whitelistSet = new Set(),
  cfg = {},
  now = Date.now()
} = {}) {
  if (cfg?.proactive?.careEnabled === false) return null;
  const st = dataDir ? normalizedStateForToday(dataDir, now) : { dailyCounts: {}, followedCommitments: {} };
  const minIntimacy = Math.max(0, Math.min(100, Number(cfg?.proactive?.minGroupIntimacy) || 45));
  const dailyCap = Math.max(1, Math.min(2, Number(cfg?.proactive?.dailyCapPerChat) || 1));
  const privateEnabled = cfg?.proactive?.privateEnabled === true;
  const minAgeMs = Math.max(2 * 3600_000, (Number(cfg?.proactive?.careMinHours) || 12) * 3600_000);
  const maxAgeMs = Math.max(minAgeMs, (Number(cfg?.proactive?.careMaxHours) || 72) * 3600_000);

  const ranked = [];
  for (const mem of Array.isArray(memories) ? memories : []) {
    if (!mem || mem.status !== 'active') continue;
    const chatKey = String(mem.scopeKey || '');
    if (!/^(group|private):\d+$/.test(chatKey)) continue;
    if (st.followedCommitments[mem.id]) continue;
    const text = `${mem.summary || ''} ${mem.content || ''}`;
    if (mem.type !== 'commitment' && !CARE_EVENT_RE.test(text)) continue;
    const age = now - (Number(mem.createdAt || mem.updatedAt) || 0);
    if (age < minAgeMs || age > maxAgeMs) continue;
    const intimacy = Number(intimacyOf(chatKey, mem)) || 0;
    const ok = chatEligibleForV2(chatKey, {
      intimacy,
      isWhitelist: whitelistSet.has(chatKey),
      minIntimacy,
      canWake: Boolean(canWake(chatKey)),
      dailyUsed: Number(st.dailyCounts[chatKey]) || 0,
      dailyCap,
      privateEnabled
    });
    if (!ok) continue;
    ranked.push({
      kind: 'care',
      chatKey,
      memory: mem,
      refId: mem.id,
      intimacy,
      score: (mem.type === 'commitment' ? 1.0 : 0.7) + intimacy / 200,
      hint: `之前对方提过：${cleanText(mem.summary || mem.content, 120)}。现在顺路自然关心问一句后续如何（只提这一件，轻松简短，不审问）。`
    });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked[0] || null;
}

/**
 * 选出 1 条与活跃熟人群/私聊兴趣契合的 B 站/见闻分享线索。
 */
export async function pickInterestShare({
  dataDir = '',
  candidates = [],
  chatProfiles = [], // [{ chatKey, topicText, intimacy, isWhitelist }]
  canWake = () => true,
  cfg = {},
  now = Date.now()
} = {}) {
  if (cfg?.proactive?.interestShareEnabled === false) return null;
  if (!candidates.length || !chatProfiles.length) return null;
  const st = dataDir ? normalizedStateForToday(dataDir, now) : { dailyCounts: {}, sharedRefs: {} };
  const minIntimacy = Math.max(0, Math.min(100, Number(cfg?.proactive?.minGroupIntimacy) || 45));
  const dailyCap = Math.max(1, Math.min(2, Number(cfg?.proactive?.dailyCapPerChat) || 1));
  const privateEnabled = cfg?.proactive?.privateEnabled === true;
  const minScore = Math.max(0.15, Math.min(0.9, Number(cfg?.proactive?.interestMinScore) || 0.28));

  const eligible = chatProfiles.filter((cp) => chatEligibleForV2(cp.chatKey, {
    intimacy: Number(cp.intimacy) || 0,
    isWhitelist: cp.isWhitelist === true,
    minIntimacy,
    canWake: Boolean(canWake(cp.chatKey)),
    dailyUsed: Number(st.dailyCounts[cp.chatKey]) || 0,
    dailyCap,
    privateEnabled
  }));
  if (!eligible.length) return null;

  const usableItems = candidates
    .map((c) => ({
      refId: String(c.refId || c.bvid || c.id || c.title || ''),
      title: cleanText(c.title, 100),
      summary: cleanText(c.summary || c.text || c.title, 180),
      source: cleanText(c.source || 'bili', 32)
    }))
    .filter((c) => c.refId && (c.title || c.summary));
  if (!usableItems.length) return null;

  // 优先走本地 WZVEC001/共用三层向量算相似度，未配时自动回落同义词 + 二元组相似度
  let itemVecs = null;
  let chatVecs = null;
  try {
    const res = await embedTexts([
      ...usableItems.map((it) => `${it.title} ${it.summary}`),
      ...eligible.map((cp) => cp.topicText || '')
    ], { timeoutMs: 2500 });
    if (res?.vectors && res.vectors.length === usableItems.length + eligible.length) {
      itemVecs = res.vectors.slice(0, usableItems.length);
      chatVecs = res.vectors.slice(usableItems.length);
    }
  } catch { /* fallback to lexical */ }

  let best = null;
  for (let i = 0; i < eligible.length; i += 1) {
    const cp = eligible[i];
    const expandedTopic = [cp.topicText, ...expandSemanticTerms(cp.topicText || '', { maxExtra: 4 })].join(' ');
    for (let j = 0; j < usableItems.length; j += 1) {
      const it = usableItems[j];
      const cooldownKey = `${cp.chatKey}::${it.refId}`;
      if (st.sharedRefs[cooldownKey] && now - st.sharedRefs[cooldownKey] < 7 * 86400_000) continue;
      const sem = itemVecs && chatVecs ? Math.max(0, cosineSim(itemVecs[j], chatVecs[i])) : 0;
      const lex = lexicalSimilarity(`${it.title} ${it.summary}`, expandedTopic);
      const score = itemVecs ? (sem * 0.72 + lex * 0.28) : lex;
      if (score >= minScore && (!best || score > best.score)) {
        best = {
          kind: 'interest',
          chatKey: cp.chatKey,
          item: it,
          refId: it.refId,
          score: Math.round(score * 1000) / 1000,
          hint: `你刚才在${it.source === 'bilibili' ? 'B 站巡看' : '浏览'}看到个跟大家聊得上的东西：「${it.title}」（${it.summary}）。用自己平时说话的口吻顺嘴分享一下，别硬推销、别念简介。`
        };
      }
    }
  }
  return best;
}
