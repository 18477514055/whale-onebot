// Tests for the Douyin browser transport.
//
// Everything here runs offline. No Chrome is launched, no Douyin host is resolved, and no
// credentials exist. The CDP layer is exercised against a fake transport that speaks the
// same message shape, so the protocol handling, the allowlist, the query encoder and the
// verdict classifier are all covered without a browser.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickTarget, createCdp } from '../src/platforms/douyin/browser/cdp.mjs';
import { READ_PATHS, WRITE_PATHS, workId, assertPath, queryString, classify, createPageFetch } from '../src/platforms/douyin/browser/page-fetch.mjs';
import { sessionCookies, verdictOf, isFatal, createSessionMonitor } from '../src/platforms/douyin/browser/session.mjs';
import { feedItems, createReadProvider } from '../src/platforms/douyin/browser/read-provider.mjs';

// ---- CDP target selection ----

test('target selection prefers a real douyin page over a stray blank tab', () => {
  const targets = [
    { type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1' },
    { type: 'page', url: 'https://www.douyin.com/jingxuan', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/2' },
    { type: 'service_worker', url: 'https://www.douyin.com/sw.js', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/3' },
  ];
  assert.equal(pickTarget(targets).url, 'https://www.douyin.com/jingxuan');
  assert.equal(pickTarget([{ type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://x/1' }]).url, 'about:blank');
  assert.equal(pickTarget([{ type: 'service_worker', url: 'https://www.douyin.com/sw.js' }]), null);
  assert.equal(pickTarget(null), null);
});

test('CDP refuses non-loopback hosts and bad ports before any network call', () => {
  let calls = 0;
  const fetch = async () => { calls++; return { ok: true, json: async () => [] }; };
  assert.throws(() => createCdp({ host: '10.0.0.5', fetch }), { code: 'DY_NON_LOOPBACK_HOST' });
  assert.throws(() => createCdp({ host: 'evil.invalid', fetch }), { code: 'DY_NON_LOOPBACK_HOST' });
  assert.throws(() => createCdp({ port: 0, fetch }), { code: 'DY_INVALID_PORT' });
  assert.throws(() => createCdp({ port: 70000, fetch }), { code: 'DY_INVALID_PORT' });
  assert.equal(calls, 0);
});

test('CDP surfaces an unreachable devtools port as a typed failure', async () => {
  const fetch = async () => { throw new Error('ECONNREFUSED'); };
  const cdp = createCdp({ fetch });
  await assert.rejects(cdp.open(), { code: 'DY_DEVTOOLS_UNREACHABLE' });
});

test('CDP reports no page target when devtools is up but nothing is open', async () => {
  const fetch = async () => ({ ok: true, json: async () => [{ type: 'service_worker', url: 'x' }] });
  const cdp = createCdp({ fetch });
  await assert.rejects(cdp.open(), { code: 'DY_NO_PAGE_TARGET' });
});

test('CDP sends and settles one request, and rejects an unknown method shape', async () => {
  const sent = [];
  class FakeSocket {
    constructor(url) { this.url = url; this.handlers = new Map(); setTimeout(() => this.emit('open'), 0); }
    once(ev, fn) { this.handlers.set(ev, fn); }
    on(ev, fn) { this.handlers.set(ev, fn); }
    emit(ev, arg) { const fn = this.handlers.get(ev); if (fn) fn(arg); }
    send(raw) { const msg = JSON.parse(raw); sent.push(msg); setTimeout(() => this.emit('message', JSON.stringify({ id: msg.id, result: { result: { value: 'pong' } } })), 0); }
    close() { this.emit('close'); }
    terminate() {}
  }
  const fetch = async () => ({ ok: true, json: async () => [{ type: 'page', url: 'https://www.douyin.com/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/9' }] });
  const cdp = createCdp({ fetch, WebSocketImpl: FakeSocket });
  await cdp.open();
  assert.equal(await cdp.evaluate('1+1'), 'pong');
  assert.equal(sent[0].method, 'Runtime.evaluate');
  assert.equal(sent[0].params.returnByValue, true);
  await assert.rejects(cdp.evaluate(''), { code: 'DY_INVALID_EXPRESSION' });
  await cdp.close();
});

// ---- path allowlist ----

test('the allowlist is closed: no write path, no arbitrary host, no traversal', () => {
  for (const path of READ_PATHS) assert.equal(assertPath(path), path);
  for (const bad of ['/aweme/v1/web/comment/publish/', '/aweme/v1/web/commit/item/digg/', 'https://evil.invalid/x',
    '//evil.invalid/aweme/v1/web/aweme/detail/', '/aweme/v1/web/aweme/detail/../publish/', '', null, undefined, 42]) {
    assert.throws(() => assertPath(bad), { code: 'DY_PATH_NOT_ALLOWED' });
  }
  // Every write endpoint the platform has must be unreachable from the read transport.
  assert.ok(WRITE_PATHS.length > 0);
  for (const path of WRITE_PATHS) {
    assert.ok(!READ_PATHS.includes(path), path);
    assert.throws(() => assertPath(path), { code: 'DY_PATH_NOT_ALLOWED' }, path);
  }
});

test('query values are constrained rather than escaped', () => {
  assert.equal(queryString(undefined), '');
  assert.equal(queryString({ count: 10, aid: 6383 }), '?count=10&aid=6383');
  assert.equal(queryString({ aweme_id: '7123456789012345678' }), '?aweme_id=7123456789012345678');
  for (const bad of [{ 'A': 1 }, { 'k k': 1 }, { 'k': 'a b' }, { 'k': 'a&b' }, { 'k': '../x' }, { 'k': 1.5 },
    { 'k': -1 }, { 'k': 2 ** 60 }, { 'k': null }, { 'k': {} }, { 'k': ['a'] }]) {
    assert.throws(() => queryString(bad), { code: /^DY_INVALID_QUERY_(KEY|VALUE)$/ }, JSON.stringify(bad));
  }
  assert.throws(() => queryString({ k: 'a&b' }), { code: 'DY_INVALID_QUERY_VALUE' });
  assert.throws(() => queryString({ 'A': 1 }), { code: 'DY_INVALID_QUERY_KEY' });
});

test('work ids are strings because 19-digit ids exceed safe integers', () => {
  assert.equal(workId('7123456789012345678'), '7123456789012345678');
  assert.equal(Number('7123456789012345678') > Number.MAX_SAFE_INTEGER, true);
  for (const bad of [7123456789012345678, '0', '01', '123\n', ' 123', '', null, undefined, '71234567890123456789x']) {
    assert.equal(workId(bad), null);
  }
});

// ---- verdict classifier ----

test('classify separates a challenge page from an empty result', () => {
  assert.equal(classify(200, '{"status_code":0,"aweme_list":[]}'), 'healthy');
  assert.equal(classify(200, '{"status_code":8}'), 'risk');
  assert.equal(classify(200, '{"status_code":2154}'), 'risk');
  assert.equal(classify(200, '{"status_code":-101}'), 'unavailable');
  assert.equal(classify(200, '{"status_code":10008}'), 'unavailable');
  assert.equal(classify(200, '{"status_code":99}'), 'unavailable');
  assert.equal(classify(200, '<html>验证码中间页</html>'), 'challenge');
  assert.equal(classify(200, '<html>请先登录</html>'), 'logged_out');
  assert.equal(classify(200, 'not json at all'), 'unavailable');
  assert.equal(classify(401, ''), 'logged_out');
  assert.equal(classify(403, ''), 'logged_out');
  assert.equal(classify(429, ''), 'risk');
  assert.equal(classify(503, ''), 'unavailable');
  assert.equal(classify(0, ''), 'unknown');
  assert.equal(classify(200, 'null'), 'unavailable');
});

// ---- page fetch transport ----

function fakeCdp(responses) {
  let i = 0;
  const seen = [];
  return {
    seen,
    async evaluate(expr) { seen.push(expr); const r = responses[Math.min(i++, responses.length - 1)]; return typeof r === 'function' ? r() : r; },
  };
}

test('page fetch returns parsed JSON only when the verdict is healthy', async () => {
  const cdp = fakeCdp([JSON.stringify({ __dy: 'ok', status: 200, url: 'https://www.douyin.com/x', body: '{"status_code":0,"aweme_list":[{"aweme_id":"1"}]}' })]);
  const pf = createPageFetch({ cdp });
  const out = await pf.get('/aweme/v1/web/aweme/detail/', { aweme_id: '1' });
  assert.deepEqual(out.aweme_list, [{ aweme_id: '1' }]);
  assert.match(cdp.seen[0], /credentials:'include'/);
  assert.match(cdp.seen[0], /"https:\/\/www\.douyin\.com\/aweme\/v1\/web\/aweme\/detail\/\?aweme_id=1"/);
});

test('page fetch refuses to hand back data from a challenge or risk response', async () => {
  for (const [body, verdict] of [['<html>验证码</html>', 'challenge'], ['{"status_code":8}', 'risk'], ['{"status_code":2154}', 'risk'], ['<html>请先登录</html>', 'logged_out']]) {
    const cdp = fakeCdp([JSON.stringify({ __dy: 'ok', status: 200, body })]);
    await assert.rejects(createPageFetch({ cdp }).get('/aweme/v1/web/aweme/detail/', { aweme_id: '1' }), { code: 'DY_NOT_HEALTHY', verdict });
  }
});

test('page fetch rejects oversized bodies and malformed envelopes', async () => {
  await assert.rejects(createPageFetch({ cdp: fakeCdp([JSON.stringify({ __dy: 'too_large', status: 200 })]) }).get('/aweme/v1/web/aweme/detail/', { aweme_id: '1' }), { code: 'DY_RESPONSE_TOO_LARGE' });
  await assert.rejects(createPageFetch({ cdp: fakeCdp(['not json']) }).get('/aweme/v1/web/aweme/detail/', { aweme_id: '1' }), { code: 'DY_BAD_RESULT' });
  await assert.rejects(createPageFetch({ cdp: fakeCdp([undefined]) }).get('/aweme/v1/web/aweme/detail/', { aweme_id: '1' }), { code: 'DY_BAD_RESULT' });
});

test('page fetch is serial: a concurrent call is refused, not queued behind a slow page', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const cdp = fakeCdp([async () => { await gate; return JSON.stringify({ __dy: 'ok', status: 200, body: '{"status_code":0}' }); }]);
  const pf = createPageFetch({ cdp });
  const first = pf.get('/aweme/v1/web/aweme/detail/', { aweme_id: '1' });
  await assert.rejects(pf.get('/aweme/v1/web/aweme/detail/', { aweme_id: '2' }), { code: 'DY_BUSY' });
  release();
  assert.deepEqual(await first, { status_code: 0 });
});

// ---- session monitor ----

test('session cookies are read only from douyin.com and only for session names', () => {
  const now = Date.UTC(2026, 11, 5);
  const cookies = [
    { name: 'sessionid', domain: '.douyin.com', expires: -1 },
    { name: 'sid_tt', domain: 'www.douyin.com', expires: now / 1000 + 30 },
    { name: 'ttwid', domain: '.douyin.com', expires: -1 },
    { name: 'sessionid', domain: '.evil.invalid', expires: -1 },
  ];
  const out = sessionCookies(cookies, now);
  assert.deepEqual(out.present, ['sessionid', 'sid_tt']);
  assert.equal(out.loggedIn, true);
  assert.deepEqual(out.expiring, [{ name: 'sid_tt', state: 'soon', seconds: 30 }]);
  assert.equal(sessionCookies([], now).loggedIn, false);
  assert.equal(sessionCookies([{ name: 'sessionid', domain: '.evil.invalid' }], now).loggedIn, false);
  assert.equal(sessionCookies(null, now).loggedIn, false);
});

test('the combined verdict needs both signals to agree on healthy', () => {
  assert.equal(verdictOf('present', 'healthy'), 'healthy');
  assert.equal(verdictOf('present', 'challenge'), 'challenge');
  assert.equal(verdictOf('present', 'logged_out'), 'logged_out');
  assert.equal(verdictOf('present', 'unavailable'), 'degraded');
  assert.equal(verdictOf('present', 'unknown'), 'unknown');
  // Cookies gone but the page still challenges: it is a challenge, not a logout.
  assert.equal(verdictOf('absent', 'challenge'), 'challenge');
  assert.equal(verdictOf('absent', 'healthy'), 'logged_out');
  assert.equal(verdictOf('unknown', 'healthy'), 'unknown');
  assert.equal(isFatal('logged_out'), true);
  assert.equal(isFatal('challenge'), true);
  assert.equal(isFatal('degraded'), false);
  assert.equal(isFatal('risk'), false);
});

test('the monitor records transitions and the longest healthy stretch', async () => {
  let t = 0;
  // These are raw page-fetch verdicts; `degraded` is derived by the monitor, never fed in.
  const verdicts = ['healthy', 'healthy', 'healthy', 'unavailable', 'healthy', 'logged_out'];
  let i = 0;
  const cdp = { async cookies() { return [{ name: 'sessionid', domain: '.douyin.com', expires: -1 }]; } };
  const pageFetch = { async probe() { return { verdict: verdicts[Math.min(i++, verdicts.length - 1)] }; } };
  const monitor = createSessionMonitor({ cdp, pageFetch, intervalMs: 15000, now: () => (t += 60000) });
  for (let n = 0; n < verdicts.length; n++) await monitor.sample();
  const timeline = monitor.timeline();
  assert.deepEqual(timeline.map(x => x.verdict), ['healthy', 'degraded', 'healthy', 'logged_out']);
  assert.equal(timeline[0].previous, null);
  assert.equal(timeline[1].previous, 'healthy');
  assert.equal(monitor.longestHealthy(), 120000);
  assert.equal(monitor.samples.length, 6);
});

test('a monitor sample with no session cookie is a logout even if the page still answers', async () => {
  let t = 0;
  const cdp = { async cookies() { return []; } };
  const pageFetch = { async probe() { return { verdict: 'healthy' }; } };
  const monitor = createSessionMonitor({ cdp, pageFetch, intervalMs: 15000, now: () => (t += 60000) });
  const sample = await monitor.sample();
  assert.equal(sample.verdict, 'logged_out');
  assert.equal(sample.cookie, 'absent');
});

test('the monitor refuses an interval short enough to look like automation', () => {
  const cdp = { async cookies() { return []; } };
  const pageFetch = { async probe() { return { verdict: 'healthy' }; } };
  assert.throws(() => createSessionMonitor({ cdp, pageFetch, intervalMs: 1000 }), { code: 'DY_INVALID_INTERVAL' });
  assert.throws(() => createSessionMonitor({ pageFetch }), { code: 'DY_NO_CDP' });
  assert.throws(() => createSessionMonitor({ cdp }), { code: 'DY_NO_PAGE_FETCH' });
});

// ---- provider projections ----

test('feed items project both the feed and search shapes, dropping malformed rows', () => {
  const feed = feedItems({
    status_code: 0,
    aweme_list: [
      { aweme_id: '111', text_extra: [{ hashtag_name: '春日' }, { hashtag_name: '春日' }, { hashtag_name: '旅行' }] },
      { aweme_id: 0 },
      { aweme_id: '333' },
      { text_extra: [] },
    ],
  });
  assert.deepEqual(feed, [{ work_id: '111', tags: ['春日', '旅行'] }, { work_id: '333', tags: [] }]);
  const search = feedItems({ data: [{ aweme_info: { aweme_id: '444', text_extra: [] } }, { aweme_info: null }, {}] });
  assert.deepEqual(search, [{ work_id: '444', tags: [] }]);
  assert.deepEqual(feedItems(null), []);
  assert.deepEqual(feedItems({}), []);
});

test('the provider starts offline and exposes no write action at all', async () => {
  const pageFetch = { async get() { return { status_code: 0, aweme_list: [{ aweme_id: '111', text_extra: [] }] }; } };
  const provider = createReadProvider({ botId: 'bot', accountId: 'acct', pageFetch });
  assert.equal(provider.online, false);
  assert.deepEqual(provider.events, []);
  // get_recent_context is deliberately absent: the contract addresses it by conversation,
  // Douyin comment threads are addressed by work_id, and the IM family is shape-unverified.
  assert.deepEqual(Object.keys(provider.actions), ['get_feed']);
  for (const write of ['send_private_msg', 'send_group_msg', 'post_comment', 'reply_comment', 'set_like', 'set_favorite', 'set_follow', 'publish_images', 'update_profile']) {
    assert.equal(provider.actions[write], undefined, write);
  }
  const out = await provider.actions.get_feed({ source: 'recommended', limit: 8 });
  assert.deepEqual(out, { items: [{ work_id: '111', tags: [] }] });
});

test('the provider validates parameters before touching the page', async () => {
  let calls = 0;
  const provider = createReadProvider({ botId: 'b', accountId: 'a', pageFetch: { async get() { calls++; return {}; } } });
  for (const [bad, code] of [
    [{ source: 'recommended', limit: 0 }, 'DY_INVALID_LIMIT'],
    [{ source: 'recommended', limit: 33 }, 'DY_INVALID_LIMIT'],
    [{ source: 'nope', limit: 5 }, 'DY_UNSUPPORTED_SOURCE'],
    [{ source: 'author', limit: 5, value: 'not-a-number' }, 'DY_INVALID_AUTHOR'],
    [{ source: 'search', limit: 5, value: '  ' }, 'DY_INVALID_QUERY_TEXT'],
  ]) await assert.rejects(provider.actions.get_feed(bad), { code }, JSON.stringify(bad));
  assert.equal(calls, 0);
});

test('a logged-out read forces the provider offline so capabilities stop advertising', async () => {
  const provider = createReadProvider({
    botId: 'b', accountId: 'a',
    pageFetch: { async get() { throw Object.assign(new Error('x'), { code: 'DY_NOT_HEALTHY', verdict: 'logged_out' }); } },
  });
  provider.markOnline();
  assert.equal(provider.online, true);
  await assert.rejects(provider.actions.get_feed({ source: 'recommended', limit: 5 }), { code: 'DY_NOT_HEALTHY' });
  assert.equal(provider.online, false);
  assert.equal(provider.lastError, 'DY_NOT_HEALTHY');
});

test('markOnline refuses to flip while the monitor reports a non-healthy sample', () => {
  const provider = createReadProvider({ botId: 'b', accountId: 'a', pageFetch: { async get() { return {}; } }, session: { current: { verdict: 'challenge' } } });
  assert.equal(provider.markOnline(), false);
  assert.equal(provider.online, false);
});
