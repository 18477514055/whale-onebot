// [layer: core-bot] 轻量自动路由引擎：支持「场景分流（快模型 / 强模型）+ 有序故障降级池」，
// 所有候选模型均从「模型库（providers[] + providerKeys{}）」按 providerId 解析，严禁跨服务商串用 API Key。

function hostOf(url) {
  try {
    return new URL(String(url || '')).host.toLowerCase();
  } catch {
    return '';
  }
}

function resolveProviderEndpoint(cfg, providerId, model, thinking) {
  const pid = String(providerId || '').trim();
  const mid = String(model || '').trim();
  if (!pid || !mid) return null;
  const prov = (Array.isArray(cfg?.providers) ? cfg.providers : []).find((p) => p && String(p.id) === pid);
  if (!prov) return null;
  const baseUrl = String(prov.baseUrl || prov.baseURL || '').trim();
  if (!baseUrl) return null;
  const fromKeys = String(cfg?.providerKeys?.[pid] ?? '').trim();
  const fromLegacy = String(prov.apiKey ?? '').trim();
  const apiKey = (fromKeys && fromKeys !== '******')
    ? fromKeys
    : ((fromLegacy && fromLegacy !== '******') ? fromLegacy : '');
  if (!apiKey) return null;
  return {
    providerId: pid,
    baseUrl,
    apiKey,
    model: mid,
    thinking: thinking != null && String(thinking).trim() ? String(thinking).trim() : '',
    sessionHeader: String(prov.sessionHeader || '').trim()
  };
}

/**
 * 按请求特征判定路由场景：
 * - 含图片多模态、长上下文（>6000 字）或携带较多工具（>=6 个）→ 'strong'（强推理/多模态模型）
 * - 其余常规短聊/日常问答 → 'fast'（快速日常模型）
 */
export function classifyRouteScenario({ messages = [], tools = [], purpose = 'chat' } = {}) {
  if (purpose && purpose !== 'chat') return 'primary';
  let hasImage = false;
  let totalChars = 0;
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m) continue;
    if (typeof m.content === 'string') {
      totalChars += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (!part) continue;
        if (part.type === 'image_url' || part.image_url) hasImage = true;
        if (typeof part.text === 'string') totalChars += part.text.length;
      }
    }
  }
  if (hasImage || totalChars > 6000 || (Array.isArray(tools) && tools.length >= 6)) {
    return 'strong';
  }
  return 'fast';
}

/**
 * 构造有序候选模型链：[场景命中模型(若有), 故障备用池有序项...]（按 baseUrl+model 去重）。
 * 若未启用自动路由（api.routing.enabled !== true）或 purpose 非聊天场景，返回空数组（走原主模型逻辑）。
 */
export function buildAutoRoutePlan(cfg, args = {}) {
  const routing = cfg?.api?.routing;
  if (!routing || routing.enabled !== true) return { scenario: 'primary', candidates: [] };
  if (args.overrides || (args.purpose && args.purpose !== 'chat')) {
    return { scenario: 'primary', candidates: [] };
  }
  const scenario = classifyRouteScenario(args);
  const rawList = [];
  if (scenario === 'strong' && routing.strong) rawList.push(routing.strong);
  if (scenario === 'fast' && routing.fast) rawList.push(routing.fast);
  // 若强场景未配 strong 则退回 fast，反之亦然
  if (scenario === 'strong' && !routing.strong && routing.fast) rawList.push(routing.fast);
  if (Array.isArray(routing.pool)) {
    for (const item of routing.pool) {
      if (item && typeof item === 'object') rawList.push(item);
    }
  }

  const out = [];
  const seen = new Set();
  for (const spec of rawList) {
    const resolved = resolveProviderEndpoint(cfg, spec.provider, spec.model, spec.thinking);
    if (!resolved) continue;
    const key = `${hostOf(resolved.baseUrl)}|${resolved.baseUrl}|${resolved.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return { scenario, candidates: out };
}
