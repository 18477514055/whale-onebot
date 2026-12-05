// Page-context fetch proxy for Douyin.
//
// Why this exists: Douyin's `a_bogus` / `msToken` request signature is generated inside
// bdms, which replaces `window.fetch` in the page. The algorithm is not present as a
// literal anywhere in the shipped scripts (103 files scanned, 0 hits), so it cannot be
// reproduced from Node and must not be attempted. Instead we let the page sign for us:
// the request is issued from page context, the hijacked fetch injects the signature, and
// only the resulting JSON comes back here.
//
// This module is a transport, not a policy layer. It refuses to become a general web
// proxy: the caller supplies a path from a fixed allowlist plus typed query values, never
// a URL. That keeps a compromised or mistaken caller from turning an authenticated
// browser session into arbitrary same-origin requests.

export const READ_PATHS = Object.freeze([
  '/aweme/v1/web/aweme/detail/',
  '/aweme/v1/web/multi/aweme/detail/',
  '/aweme/v1/web/comment/list/',
  '/aweme/v1/web/comment/list/reply/',
  '/aweme/v1/web/user/profile/other/',
  '/aweme/v1/web/user/profile/self/',
  '/aweme/v1/web/aweme/post/',
  '/aweme/v1/web/module/feed/',
  '/aweme/v1/web/channel/feed/',
  '/aweme/v1/web/follow/feed/',
  '/aweme/v1/web/search/item/',
  '/aweme/v1/web/hot/search/list/',
  '/aweme/v1/web/aweme/listcollection/',
]);

// Write endpoints that exist on the platform. Listed so the tests can prove none of them
// is reachable through the allowlist above; this list is never used to build a request.
export const WRITE_PATHS = Object.freeze([
  '/aweme/v1/web/comment/publish/',
  '/aweme/v1/web/comment/delete/',
  '/aweme/v1/web/commit/item/digg/',
  '/aweme/v1/web/cancel/item/digg/multi/',
  '/aweme/v1/web/aweme/collect/',
  '/aweme/v1/web/commit/follow/user/',
  '/aweme/v1/web/danmaku/post_v2/',
]);

const MAX_BODY = 2 * 1024 * 1024;
const ORIGIN = 'https://www.douyin.com';

function failure(code, extra = {}) {
  return Object.assign(new Error(`Douyin page fetch: ${code}`), { code: `DY_${code}`, ...extra });
}

// Numeric Douyin IDs are 19 digits and exceed Number.MAX_SAFE_INTEGER, so every ID is a
// string all the way through. Accepting a JSON number here would silently truncate it.
export function workId(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) ? value : null;
}

export function assertPath(path) {
  if (typeof path !== 'string' || !READ_PATHS.includes(path)) throw failure('PATH_NOT_ALLOWED');
  return path;
}

// Query values are constrained to the scalar shapes these endpoints actually take:
// decimal IDs, short enums, and bounded integers. Anything else is refused rather than
// escaped, because a permissive encoder is how a path allowlist turns into a URL parser.
export function queryString(query) {
  if (query === undefined) return '';
  if (!query || typeof query !== 'object' || Array.isArray(query)) throw failure('INVALID_QUERY');
  const parts = [];
  for (const [key, value] of Object.entries(query)) {
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(key)) throw failure('INVALID_QUERY_KEY');
    let text;
    if (typeof value === 'string') {
      if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(value)) throw failure('INVALID_QUERY_VALUE');
      text = value;
    } else if (Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000) {
      text = String(value);
    } else throw failure('INVALID_QUERY_VALUE');
    parts.push(`${key}=${text}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

// Build the page-side call. The URL is assembled from an allowlisted path and already
// validated scalars, then embedded with JSON.stringify so no caller-controlled text can
// escape the string literal.
function expression(path, query, limitBytes) {
  const url = JSON.stringify(ORIGIN + path + queryString(query));
  return `(async()=>{const r=await fetch(${url},{credentials:'include',headers:{Accept:'application/json'}});`
    + `const t=await r.text();`
    + `if(t.length>${limitBytes})return JSON.stringify({__dy:'too_large',status:r.status});`
    + `return JSON.stringify({__dy:'ok',status:r.status,url:r.url,body:t});})()`;
}

// A challenge page and a genuine empty result look identical if you only check HTTP 200,
// so the verdict is derived from the body shape as well as the status.
const CHALLENGE = /验证码|安全验证|人机验证|完成验证|访问过于频繁|captcha|verifycenter|verify you are human/i;
const LOGGED_OUT = /登录后查看|请先登录|未登录|not[ _-]?login/i;

// Douyin status codes we actually have evidence for, from our own capture notes
// (_notes/douyin-handoff/CAPABILITY-MATRIX.md §6): 8 and 2154 are the throttle/risk codes
// seen when interaction is refused. No other code is interpreted, because borrowing a code
// table from a different platform would produce confident nonsense.
const RISK_CODES = new Set([8, 2154]);

export function classify(status, body) {
  if (!Number.isInteger(status) || status < 100 || status > 599) return 'unknown';
  if (status === 401 || status === 403) return 'logged_out';
  if (status === 429) return 'risk';
  if (status >= 500) return 'unavailable';
  if (CHALLENGE.test(body)) return 'challenge';
  if (LOGGED_OUT.test(body)) return 'logged_out';
  let json;
  try { json = JSON.parse(body); } catch { return 'unavailable'; }
  if (!json || typeof json !== 'object') return 'unavailable';
  const code = json.status_code;
  if (typeof code === 'number' && code !== 0) {
    return RISK_CODES.has(code) ? 'risk' : 'unavailable';
  }
  return 'healthy';
}

export function createPageFetch({ cdp, timeoutMs = 15000 } = {}) {
  if (!cdp || typeof cdp.evaluate !== 'function') throw failure('NO_CDP');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) throw failure('INVALID_TIMEOUT');

  // One page has one fetch hook and one tab. Concurrent page evaluations interleave in the
  // same event loop and make timing-based risk signals meaningless, so calls are serial.
  let queue = Promise.resolve();
  let busy = false;

  function serial(task) {
    if (busy) return Promise.reject(failure('BUSY'));
    busy = true;
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run.finally(() => { busy = false; });
  }

  async function envelope(path, query) {
    assertPath(path);
    const raw = await cdp.evaluate(expression(path, query, MAX_BODY));
    if (typeof raw !== 'string') throw failure('BAD_RESULT');
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw failure('BAD_RESULT'); }
    if (!parsed || parsed.__dy === 'too_large') throw failure('RESPONSE_TOO_LARGE');
    if (parsed.__dy !== 'ok') throw failure('BAD_RESULT');
    return { status: parsed.status, body: typeof parsed.body === 'string' ? parsed.body : '' };
  }

  async function read(path, query) {
    const { status, body } = await envelope(path, query);
    const verdict = classify(status, body);
    if (verdict !== 'healthy') throw failure('NOT_HEALTHY', { verdict, status });
    let json;
    try { json = JSON.parse(body); } catch { throw failure('NOT_JSON'); }
    return json;
  }

  return {
    get(path, query) { return serial(() => read(path, query)); },
    // Exposed for the session monitor, which needs the verdict without caring about data.
    probe(path = '/aweme/v1/web/user/profile/self/', query) {
      return serial(async () => {
        try {
          const { status, body } = await envelope(path, query);
          return { verdict: classify(status, body), status };
        } catch { return { verdict: 'unknown' }; }
      });
    },
  };
}
