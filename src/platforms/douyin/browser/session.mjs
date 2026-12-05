// Session monitor: the instrument that answers "will our own relay get kicked offline?".
//
// The question cannot be answered by inspection. It is answered by a timeline: sample the
// session at a fixed interval, classify each sample, and keep the transitions. Two signals
// are sampled together because they fail independently:
//
//   1. Cookie presence (sessionid / sessionid_ss / sid_tt). Authoritative for "am I still
//      logged in" and unaffected by response-body shape changes.
//   2. A real authenticated read. Catches the case where cookies survive but the account
//      has been restricted, throttled, or pushed to a challenge page.
//
// A sample is only "healthy" when both agree. Disagreement is reported as its own verdict
// instead of being averaged away, because "cookies present but reads refused" is exactly
// the state that precedes a kick and is worth seeing on its own.

const SESSION_COOKIES = Object.freeze(['sessionid', 'sessionid_ss', 'sid_tt', 'sid_guard', 'uid_tt', 'passport_csrf_token']);
const DEFAULT_INTERVAL = 5 * 60 * 1000;
const MIN_INTERVAL = 15 * 1000;

function failure(code, extra = {}) {
  return Object.assign(new Error(`Douyin session: ${code}`), { code: `DY_${code}`, ...extra });
}

// Which session cookies are present, and whether any of them is about to expire on its own.
// `expires` is -1 for a browser-session cookie, which is not an expiry signal.
export function sessionCookies(cookies, now = Date.now()) {
  const byName = new Map();
  for (const c of Array.isArray(cookies) ? cookies : []) {
    if (!c || typeof c.name !== 'string') continue;
    if (!/(^|\.)douyin\.com$/i.test(String(c.domain || ''))) continue;
    if (!SESSION_COOKIES.includes(c.name)) continue;
    byName.set(c.name, c);
  }
  const present = SESSION_COOKIES.filter(n => byName.has(n));
  const expiring = [];
  for (const [name, c] of byName) {
    if (typeof c.expires === 'number' && c.expires > 0) {
      const remaining = c.expires * 1000 - now;
      if (remaining <= 0) expiring.push({ name, state: 'expired' });
      else if (remaining <= 60 * 60 * 1000) expiring.push({ name, state: 'soon', seconds: Math.floor(remaining / 1000) });
    }
  }
  // sessionid and sid_tt are the pair that actually gate authenticated reads on web.
  const loggedIn = byName.has('sessionid') || byName.has('sessionid_ss') || byName.has('sid_tt');
  return { present, loggedIn, expiring };
}

/**
 * Combine both signals into one verdict.
 *
 * cookie: 'present' | 'absent'   read: the page-fetch verdict
 */
export function verdictOf(cookie, read) {
  if (cookie !== 'present' && cookie !== 'absent') return 'unknown';
  const r = typeof read === 'string' ? read : 'unknown';
  if (cookie === 'absent') return r === 'challenge' ? 'challenge' : 'logged_out';
  if (r === 'healthy') return 'healthy';
  if (r === 'challenge') return 'challenge';
  if (r === 'risk') return 'risk';
  if (r === 'logged_out') return 'logged_out';
  if (r === 'unavailable') return 'degraded';
  return 'unknown';
}

// A verdict that means "this session is not usable right now" and should stop the run
// rather than be retried. `degraded` is deliberately not fatal: a transient upstream error
// is not evidence about the account.
export function isFatal(verdict) {
  return verdict === 'logged_out' || verdict === 'challenge';
}

export function createSessionMonitor({ cdp, pageFetch, intervalMs = DEFAULT_INTERVAL, now = () => Date.now(), maxSamples = 2000 } = {}) {
  if (!cdp || typeof cdp.cookies !== 'function') throw failure('NO_CDP');
  if (!pageFetch || typeof pageFetch.probe !== 'function') throw failure('NO_PAGE_FETCH');
  if (!Number.isInteger(intervalMs) || intervalMs < MIN_INTERVAL) throw failure('INVALID_INTERVAL');

  const samples = [];
  let timer;
  let running = false;
  let stopped = false;
  let current = null;
  const listeners = new Set();

  function record(sample) {
    samples.push(sample);
    if (samples.length > maxSamples) samples.splice(0, samples.length - maxSamples);
    const previous = current;
    current = sample;
    if (previous && previous.verdict !== sample.verdict) {
      for (const fn of listeners) { try { fn(sample, previous); } catch {} }
    }
    return sample;
  }

  async function sampleOnce() {
    if (stopped) throw failure('STOPPED');
    const at = now();
    let cookie;
    try {
      const read = sessionCookies(await cdp.cookies(), at);
      cookie = { state: read.loggedIn ? 'present' : 'absent', ...read };
    } catch {
      cookie = { state: 'unknown', present: [], loggedIn: false, expiring: [] };
    }
    let read;
    try { read = (await pageFetch.probe()).verdict; }
    catch (err) { read = err && err.verdict === 'NOT_HEALTHY' ? 'unknown' : 'unknown'; }
    const verdict = verdictOf(cookie.state, read);
    return record({ at, verdict, cookie: cookie.state, cookies: cookie.present, expiring: cookie.expiring, read });
  }

  return {
    async sample() { return sampleOnce(); },
    get current() { return current; },
    get samples() { return samples.slice(); },
    // The timeline the whole instrument exists for: when did the verdict change, and what
    // was the state immediately before each change.
    timeline() {
      const out = [];
      for (let i = 0; i < samples.length; i++) {
        if (i === 0 || samples[i].verdict !== samples[i - 1].verdict) {
          out.push({ at: samples[i].at, verdict: samples[i].verdict, previous: i === 0 ? null : samples[i - 1].verdict });
        }
      }
      return out;
    },
    // Longest observed stretch of continuous `healthy`, in milliseconds. This is the number
    // that answers "can it stay online", so it is computed rather than eyeballed.
    longestHealthy() {
      let best = 0, start = null;
      for (const s of samples) {
        if (s.verdict === 'healthy') { if (start === null) start = s.at; best = Math.max(best, s.at - start); }
        else start = null;
      }
      return best;
    },
    onChange(fn) { if (typeof fn === 'function') { listeners.add(fn); return () => listeners.delete(fn); } return () => {}; },
    start() {
      if (running || stopped) return;
      running = true;
      const tick = async () => {
        if (stopped) return;
        try { await sampleOnce(); } catch {}
        if (!stopped) { timer = setTimeout(tick, intervalMs); timer.unref?.(); }
      };
      timer = setTimeout(tick, 0); timer.unref?.();
    },
    stop() { stopped = true; running = false; if (timer) { clearTimeout(timer); timer = undefined; } },
  };
}
