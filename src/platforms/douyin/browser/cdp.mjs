// Minimal Chrome DevTools Protocol client for the Douyin browser transport.
//
// Scope: connect to an ALREADY RUNNING Chrome that the operator launched with
// --remote-debugging-port and a fixed --user-data-dir. This module never launches a
// browser, never installs one, never drives a profile we did not create, and never
// solves a CAPTCHA. Those are operator actions, documented in README.md.
//
// Only loopback endpoints are accepted: a remote CDP port is a full remote-code-execution
// surface, so there is deliberately no way to point this at another host.
import { WebSocket } from 'ws';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const DEFAULT_TIMEOUT = 15000;

function failure(code, extra = {}) {
  return Object.assign(new Error(`Douyin browser: ${code}`), { code: `DY_${code}`, ...extra });
}

function assertLoopback(host) {
  if (typeof host !== 'string' || !LOOPBACK.has(host)) throw failure('NON_LOOPBACK_HOST');
  return host;
}

function assertPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw failure('INVALID_PORT');
  return port;
}

/**
 * Pick the page target to attach to. A real Douyin window may expose several page
 * targets (extensions, devtools); we take the one whose URL is on douyin.com and fall
 * back to the first page, so a stray about:blank tab cannot hijack the session.
 */
export function pickTarget(targets) {
  if (!Array.isArray(targets)) return null;
  const pages = targets.filter(t => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string');
  const onDouyin = pages.find(t => /^https?:\/\/([a-z0-9-]+\.)*douyin\.com(\/|$)/i.test(String(t.url || '')));
  return onDouyin || pages[0] || null;
}

export function createCdp({
  host = '127.0.0.1',
  port = 9222,
  fetch: fetchImpl = globalThis.fetch,
  WebSocketImpl = WebSocket,
  timeoutMs = DEFAULT_TIMEOUT,
} = {}) {
  assertLoopback(host);
  assertPort(port);
  if (typeof fetchImpl !== 'function') throw failure('NO_FETCH');
  if (typeof WebSocketImpl !== 'function') throw failure('NO_WEBSOCKET');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) throw failure('INVALID_TIMEOUT');

  let socket;
  let seq = 0;
  const pending = new Map();
  let closed = false;

  function settle(id, payload) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    if (payload.error) entry.reject(failure('CDP_ERROR', { detail: String(payload.error.message || '').slice(0, 200) }));
    else entry.resolve(payload.result);
  }

  function onMessage(raw) {
    let message;
    try { message = JSON.parse(String(raw)); } catch { return; }
    if (message && Number.isInteger(message.id)) settle(message.id, message);
  }

  async function open() {
    if (socket) return;
    let targets;
    try {
      const res = await fetchImpl(`http://${host}:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error();
      targets = await res.json();
    } catch { throw failure('DEVTOOLS_UNREACHABLE'); }
    const target = pickTarget(targets);
    if (!target) throw failure('NO_PAGE_TARGET');
    await new Promise((resolve, reject) => {
      const ws = new WebSocketImpl(target.webSocketDebuggerUrl, { handshakeTimeout: timeoutMs });
      const timer = setTimeout(() => { try { ws.terminate(); } catch {} reject(failure('CONNECT_TIMEOUT')); }, timeoutMs);
      ws.once('open', () => { clearTimeout(timer); socket = ws; resolve(); });
      ws.once('error', () => { clearTimeout(timer); reject(failure('CONNECT_FAILED')); });
    });
    socket.on('message', onMessage);
    socket.once('close', () => {
      closed = true;
      for (const [id, entry] of pending) { clearTimeout(entry.timer); entry.reject(failure('DISCONNECTED')); pending.delete(id); }
    });
    socket.on('error', () => {});
  }

  function send(method, params = {}) {
    if (typeof method !== 'string' || !method) return Promise.reject(failure('INVALID_METHOD'));
    if (closed || !socket) return Promise.reject(failure('DISCONNECTED'));
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(failure('TIMEOUT', { method })); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { socket.send(JSON.stringify({ id, method, params })); }
      catch { clearTimeout(timer); pending.delete(id); reject(failure('SEND_FAILED')); }
    });
  }

  // Evaluate in the page and return the value. A thrown page exception is surfaced as a
  // typed failure rather than being coerced into a falsy result the caller might trust.
  async function evaluate(expression) {
    if (typeof expression !== 'string' || !expression) throw failure('INVALID_EXPRESSION');
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: false,
    });
    if (result && result.exceptionDetails) throw failure('PAGE_EXCEPTION', { detail: String(result.exceptionDetails.text || '').slice(0, 200) });
    return result && result.result ? result.result.value : undefined;
  }

  // Authoritative cookie read. Storage.getCookies needs no domain filter and no Network
  // enable, and unlike document.cookie it also sees httpOnly cookies such as sessionid.
  async function cookies() {
    const result = await send('Storage.getCookies', {});
    if (!result || !Array.isArray(result.cookies)) throw failure('COOKIE_READ_FAILED');
    return result.cookies.map(c => ({
      name: String(c.name || ''),
      domain: String(c.domain || ''),
      path: String(c.path || ''),
      secure: c.secure === true,
      httpOnly: c.httpOnly === true,
      session: c.session === true,
      expires: typeof c.expires === 'number' ? c.expires : -1,
    }));
  }

  async function close() {
    closed = true;
    if (!socket) return;
    const ws = socket;
    socket = undefined;
    await new Promise(resolve => { ws.once('close', resolve); try { ws.close(); } catch { resolve(); } setTimeout(resolve, 1000).unref?.(); });
  }

  return { open, send, evaluate, cookies, close, get connected() { return Boolean(socket) && !closed; } };
}
