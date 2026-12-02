// [layer: core-bot] P0 统一工作记忆竞争上屏与自然化回忆呈现协议（MemGPT 分层预算 + 源监测硬拦截）。
//
// 职责：
//   1. 设立硬性 Token 总预算（群聊默认 1200 Token / 私聊 1800 Token），告别多路静态硬塞 3500+ Token；
//   2. 源监测隐私硬拦截：群聊且 hidePrivateInGroup 开启时，在拼装层物理拦截任何 private: 来源记忆；
//   3. 自然化回忆清晰度标注：[清晰记得] vs [隐约记得 · 约 N 天/个月前]，引导模型自然口吻带出，消灭“背档案感”。

/** 估算中英混排 Token 数（中文约 1.4 字 ≈ 1 Token，英文约 4 字符 ≈ 1 Token）。 */
export function estimateTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  let cn = 0;
  let other = 0;
  for (const ch of s) {
    if (/[\u3400-\u9fff\uf900-\ufaff]/.test(ch)) cn += 1;
    else other += 1;
  }
  return Math.max(1, Math.ceil(cn / 1.4 + other / 4));
}

/** 根据重要度、保护状态与距今天数生成自然化回忆清晰度标记。 */
export function formatClarityTag({ importance = 0.5, ageDays = 0, protectedManual = false } = {}) {
  const days = Math.max(0, Math.round(Number(ageDays) || 0));
  if (protectedManual || importance >= 0.78 || days <= 14) {
    return '[清晰记得]';
  }
  if (days >= 45) {
    const months = Math.max(1, Math.round(days / 30));
    return `[隐约记得 · 约${months}个月前]`;
  }
  if (days >= 15) {
    return `[大致记得 · 约${days}天前]`;
  }
  return '[清晰记得]';
}

/** 源监测标签（Source Monitoring）：清晰标明该条记忆的来源边界。 */
export function formatSourceTag({ scopeKey = '', currentChatKey = '' } = {}) {
  const scope = String(scopeKey || '').trim();
  const cur = String(currentChatKey || '').trim();
  if (!scope || scope === cur) return cur.startsWith('private:') ? '[来源: 私聊]' : '[来源: 本群]';
  if (scope.startsWith('private:')) return '[来源: 私聊]';
  if (scope.startsWith('bilibili:') || scope.includes('bili')) return '[来源: B站]';
  if (scope === 'owner-global') return '[来源: 全局设定]';
  return '[来源: 跨群]';
}

/** 判断某条候选记忆是否在群聊下触犯私聊隐私隔离红线。 */
export function violatesGroupPrivacy({ scopeKey = '', sourceText = '', currentChatKey = '', hidePrivateInGroup = true } = {}) {
  if (!hidePrivateInGroup) return false;
  const cur = String(currentChatKey || '').trim();
  if (!cur.startsWith('group:')) return false;
  const scope = String(scopeKey || '').trim();
  if (scope.startsWith('private:')) return true;
  if (/\[来源:\s*私聊\]/.test(String(sourceText || ''))) return true;
  return false;
}

/**
 * 统一工作记忆竞争上屏调度器：
 * candidates: Array<{
 *   category: 'impression' | 'relational' | 'episode' | 'proactive' | 'living',
 *   text: string,
 *   score?: number,          // 综合竞争激活分（0..1，越大越优先）
 *   importance?: number,
 *   updatedAt?: number,
 *   protectedManual?: boolean,
 *   scopeKey?: string
 * }>
 */
export function assembleWorkingMemory({
  chatKey = '',
  candidates = [],
  maxTokens = 0,
  hidePrivateInGroup = true,
  annotateClarity = true,
  annotateSource = true,
  now = Date.now()
} = {}) {
  const isPrivate = String(chatKey || '').startsWith('private:');
  const budget = Math.max(200, Number(maxTokens) || (isPrivate ? 1800 : 1200));

  const valid = [];
  let blockedPrivateCount = 0;
  const seenNorm = new Set();

  for (const item of Array.isArray(candidates) ? candidates : []) {
    if (!item) continue;
    const rawText = String(item.text || '').trim();
    if (!rawText) continue;
    if (violatesGroupPrivacy({
      scopeKey: item.scopeKey,
      sourceText: rawText,
      currentChatKey: chatKey,
      hidePrivateInGroup
    })) {
      blockedPrivateCount += 1;
      continue;
    }
    const norm = rawText.toLowerCase().replace(/\s+/g, '').slice(0, 120);
    if (seenNorm.has(norm)) continue;
    seenNorm.add(norm);

    const updatedAt = Number(item.updatedAt) || 0;
    const ageDays = updatedAt > 0 ? Math.max(0, (now - updatedAt) / 86_400_000) : 0;
    const basePriority = item.category === 'impression' ? 0.72
      : (item.category === 'relational' ? 0.68
        : (item.category === 'living' ? 0.75
          : (item.category === 'proactive' ? 0.70 : 0.58)));
    const rawScore = Number.isFinite(Number(item.score)) ? Number(item.score) : basePriority;
    const recencyBoost = updatedAt > 0 ? Math.max(0, 0.12 * Math.exp(-ageDays / 21)) : 0;
    const manualBoost = item.protectedManual ? 0.18 : 0;
    const finalScore = rawScore + recencyBoost + manualBoost;

    const prefixes = [];
    if (annotateClarity) {
      prefixes.push(formatClarityTag({
        importance: Number(item.importance) || (item.protectedManual ? 1 : 0.55),
        ageDays,
        protectedManual: item.protectedManual === true
      }));
    }
    if (annotateSource) {
      prefixes.push(formatSourceTag({ scopeKey: item.scopeKey, currentChatKey: chatKey }));
    }
    const rendered = prefixes.length ? `${prefixes.join('')} ${rawText}` : rawText;
    const tokens = estimateTokens(rendered);
    valid.push({ ...item, rendered, tokens, finalScore });
  }

  valid.sort((a, b) => b.finalScore - a.finalScore);

  const selected = [];
  let usedTokens = 0;
  let droppedByBudget = 0;
  for (const entry of valid) {
    if (usedTokens + entry.tokens <= budget) {
      selected.push(entry);
      usedTokens += entry.tokens;
    } else if (selected.length === 0 && entry.tokens > budget) {
      // 保底至少放入最高分条目的截断版，避免工作记忆完全空白
      const maxChars = Math.max(80, Math.floor(budget * 1.3));
      const trimmed = `${entry.rendered.slice(0, maxChars)}…`;
      selected.push({ ...entry, rendered: trimmed, tokens: estimateTokens(trimmed) });
      usedTokens += estimateTokens(trimmed);
    } else {
      droppedByBudget += 1;
    }
  }

  return {
    selected,
    usedTokens,
    budgetTokens: budget,
    droppedByBudget,
    blockedPrivateCount,
    text: selected.map((x) => `- ${x.rendered}`).join('\n')
  };
}

/**
 * 将已渲染的多段自由文本记忆块（兼容既有 prompt.js 与 local-prompt-segments.js 输出）
 * 拆解并按硬预算竞争收敛，做到零侵入升级且完全向下兼容。
 */
export function compactRenderedMemoryBlocks({
  chatKey = '',
  blocks = [],
  maxTokens = 0,
  hidePrivateInGroup = true,
  annotateClarity = true,
  annotateSource = true
} = {}) {
  const candidates = [];
  for (const blk of Array.isArray(blocks) ? blocks : []) {
    if (!blk || !blk.text) continue;
    const category = blk.category || 'impression';
    const scopeKey = blk.scopeKey || chatKey;
    const lines = String(blk.text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (/^【[^】]+】$/.test(line)) continue;
      const clean = line.replace(/^[-•*\d.、\s]+/, '').trim();
      if (!clean) continue;
      candidates.push({
        category,
        text: clean,
        score: blk.score,
        importance: blk.importance,
        updatedAt: blk.updatedAt,
        protectedManual: blk.protectedManual === true || /\[永久|人工\]/.test(clean),
        scopeKey
      });
    }
  }
  return assembleWorkingMemory({
    chatKey,
    candidates,
    maxTokens,
    hidePrivateInGroup,
    annotateClarity,
    annotateSource
  });
}
