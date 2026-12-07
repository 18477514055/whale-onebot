// [LOCAL-ONLY] 跨平台账号与会话标识统一规范（QQ / B站 / 抖音通用，默认按平台隔离，100% 向下兼容旧 QQ 纯数字）
//
// 规范约定：
// - QQ 用户：沿用历史纯数字（如 "100000001"），也接受 "qq:100000001" 并归一为纯数字以 100% 兼容老库；
// - 其他平台用户：带明确平台前缀 "<platform>:<id>"（如 "bili:123456"、"douyin:MS4wLjAB..."），
//   天然与 QQ 及其他平台隔离、绝不串号；
// - 会话标识 chatKey：
//   · QQ：group:<数字> / private:<数字>
//   · B站/抖音等：<platform>:<scope>:<id> 或 <platform>:<id>（仅允许安全字符，防止路径/SQL 异常）。

const SAFE_ID_PART = /^[A-Za-z0-9._-]{1,80}$/;
const QQ_UIN_RE = /^\d{5,15}$/;
const PREFIXED_ACTOR_RE = /^(qq|bili|bilibili|douyin|dy|web|custom):([A-Za-z0-9._-]{1,80})$/i;
const QQ_CHAT_RE = /^(group|private):\d{1,20}$/;
const PLATFORM_CHAT_RE = /^(bili|bilibili|douyin|dy|web|custom):[A-Za-z0-9._:-]{1,100}$/i;

const PLATFORM_ALIAS = {
  qq: 'qq',
  bili: 'bilibili',
  bilibili: 'bilibili',
  dy: 'douyin',
  douyin: 'douyin',
  web: 'web',
  custom: 'custom'
};

export const PLATFORM_LABELS = Object.freeze({
  qq: 'QQ',
  bilibili: 'B站',
  douyin: '抖音',
  web: '网页',
  custom: '自定义'
});

/**
 * 归一化跨平台用户 ID：
 * - "100000001" / "qq:100000001" => "100000001"（与历史 QQ 库 100% 兼容）
 * - "bili:12345" / "bilibili:12345" => "bilibili:12345"
 * - "dy:abc" / "douyin:abc" => "douyin:abc"
 * 非法返回空串。
 */
export function normalizeActorId(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (QQ_UIN_RE.test(s)) return s;
  const m = PREFIXED_ACTOR_RE.exec(s);
  if (!m) return '';
  const plat = PLATFORM_ALIAS[m[1].toLowerCase()] || m[1].toLowerCase();
  const id = m[2];
  if (plat === 'qq') return QQ_UIN_RE.test(id) ? id : '';
  return SAFE_ID_PART.test(id) ? `${plat}:${id}` : '';
}

/** 是否为合法跨平台用户 ID（兼容旧 QQ 纯数字与 B站/抖音带前缀 ID）。 */
export function isValidActorId(raw) {
  return Boolean(normalizeActorId(raw));
}

/** 判断用户 ID 所属平台（默认纯数字归 qq）。 */
export function platformOfActor(raw) {
  const norm = normalizeActorId(raw);
  if (!norm) return 'qq';
  if (QQ_UIN_RE.test(norm)) return 'qq';
  const idx = norm.indexOf(':');
  return idx > 0 ? norm.slice(0, idx) : 'qq';
}

export function platformLabelOf(platform) {
  return PLATFORM_LABELS[String(platform || '').toLowerCase()] || String(platform || 'QQ');
}

/** 归一化跨平台会话键（兼容 group:/private: 与 bilibili:/douyin: 等）。 */
export function normalizeChatKey(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (QQ_CHAT_RE.test(s)) return s;
  const m = PLATFORM_CHAT_RE.exec(s);
  if (!m) return '';
  const plat = PLATFORM_ALIAS[m[1].toLowerCase()] || m[1].toLowerCase();
  const rest = s.slice(s.indexOf(':') + 1);
  if (!rest || rest.includes('..') || rest.includes('/') || rest.includes('\\')) return '';
  return `${plat}:${rest}`;
}

export function isValidChatKey(raw) {
  return Boolean(normalizeChatKey(raw));
}

export function platformOfChatKey(chatKey) {
  const s = String(chatKey ?? '').trim();
  if (!s || QQ_CHAT_RE.test(s)) return 'qq';
  const idx = s.indexOf(':');
  if (idx <= 0) return 'qq';
  const head = s.slice(0, idx).toLowerCase();
  return PLATFORM_ALIAS[head] || head;
}

/** 两个标识是否属于同一平台（默认按平台严格隔离不串号）。 */
export function samePlatform(a, b) {
  return platformOfActor(a) === platformOfActor(b);
}

/** 给界面和日志展示用的友好标签，例如 "B站 · 12345" 或 "QQ · 100000001"。 */
export function formatActorBadge(raw) {
  const norm = normalizeActorId(raw);
  if (!norm) return String(raw ?? '').trim();
  const plat = platformOfActor(norm);
  const rawId = plat === 'qq' ? norm : norm.slice(norm.indexOf(':') + 1);
  return `${platformLabelOf(plat)} · ${rawId}`;
}
