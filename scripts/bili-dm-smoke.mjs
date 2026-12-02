import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const usage = `Usage: node scripts/bili-dm-smoke.mjs [--reply]
Use an authorized test account and a consenting peer. Supply BILI_COOKIE (SESSDATA),
BILI_SELF_ID and BILI_PEER_ID in this process's environment, never on the command line.
Wait for READY; the peer must then send exactly the printed challenge by private text.
Default: receive only. --reply: echo that challenge once to the same peer; requires
bili_jct in BILI_COOKIE and the account's stable BILI_DEVICE_ID (UUIDv4).
Two-minute deadline. A send receipt is not delivery confirmation: ask the peer to check.`;
const positive = v => ['string', 'number'].includes(typeof v) && /^[1-9]\d*$/.test(String(v)) &&
  (typeof v === 'string' || Number.isSafeInteger(v));
const uid = v => positive(v) && Number.isSafeInteger(Number(v));
const uuid4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// The upstream constructor captures these three process variables synchronously.
// Never point it at an existing bot or inherit an existing local token.
function localClient(factory, service, token, options) {
  const urls = { WHALE_ONEBOT_WS_URL: `ws://127.0.0.1:${service.wsAddress.port}/`,
    WHALE_ONEBOT_HTTP_URL: `http://127.0.0.1:${service.address.port}`, WHALE_ONEBOT_TOKEN: token };
  const old = Object.fromEntries(Object.keys(urls).map(k => [k, process.env[k]]));
  try { Object.assign(process.env, urls); return factory(options); }
  finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

// Only the upstream Bili transport is injectable for offline tests, never via CLI/env.
export async function runSmoke({ args = [], env = process.env, log = console.log, client: fixture,
  timeoutMs = 120000, pollMs = 15000, signal } = {}) {
  if (args.length === 1 && args[0] === '--help') { log(usage); return 0; }
  const reply = args.length === 1 && args[0] === '--reply';
  if (args.length && !reply) { log(usage); return 2; }
  const { BILI_COOKIE: cookie, BILI_SELF_ID: selfId, BILI_PEER_ID: peerId, BILI_DEVICE_ID: deviceId } = env;
  if (!uid(selfId) || !uid(peerId) || String(selfId) === String(peerId) || typeof cookie !== 'string' ||
      /[\r\n]/.test(cookie) || !/(?:^|;\s*)SESSDATA=[^;\s]+(?:;|$)/.test(cookie) ||
      (reply && (!uuid4.test(deviceId ?? '') || !/(?:^|;\s*)bili_jct=[^;\s]+(?:;|$)/.test(cookie)))) {
    log('Invalid account, peer or credentials; see --help. Nothing started.'); return 2;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  const timer = setTimeout(stop, timeoutMs);
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  const stopped = new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(Error('stopped')), { once: true }));
  const wait = p => Promise.race([p, stopped]);
  let service, agent, unsubscribe, attempted = false, stage = 'startup', armedAt = 0, challenge;
  try {
    controller.signal.throwIfAborted();
    const [{ startBiliService }, { createBiliOneBotClient }] = await wait(Promise.all([
      import('../src/platforms/bilibili/service.mjs'), import('../input/agent-app/src/onebot/onebot.js')]));
    const token = randomBytes(32).toString('hex');
    service = await wait(startBiliService({ selfId, peerId, cookie, deviceId, token, port: 0, pollMs,
      allowSend: reply, client: fixture }).then(async svc => {
      if (controller.signal.aborted) { await svc.close(); throw Error('stopped'); }
      return svc;
    }));
    stage = 'OneBot identity verification';
    let match, opened;
    const received = new Promise(resolve => { match = resolve; });
    const connected = new Promise(resolve => { opened = resolve; });
    agent = localClient(createBiliOneBotClient, service, token, { selfId, heartbeat: 'off', onEvent(frame) {
      if (!armedAt || frame?.platform !== 'bilibili' || frame.post_type !== 'message' || frame.message_type !== 'private' ||
          String(frame.self_id) !== String(selfId) || String(frame.user_id) !== String(peerId) ||
          String(frame.sender?.user_id) !== String(peerId) || !positive(frame.message_id) ||
          // The local arm and unique challenge prove freshness; allow skew in upstream timestamps.
          !Number.isSafeInteger(frame.time) || frame.time < armedAt - 300 ||
          !Array.isArray(frame.message) || frame.message.length !== 1 || frame.message[0]?.type !== 'text' ||
          frame.message[0].data?.text !== challenge || frame.raw_message !== challenge) return;
      armedAt = 0; match(); // Consume synchronously before any await, including duplicate WS frames.
    }});
    unsubscribe = agent.onStatus(({ connected }) => { if (connected) opened(); else stop(); });
    await wait(agent.connect());
    await wait(connected);
    const info = await wait(agent.call('get_login_info', {}, 10000, controller.signal));
    if (info?.platform !== 'bilibili' || String(info.user_id) !== String(selfId)) throw Error('identity');
    challenge = 'DM-' + randomBytes(5).toString('hex');
    stage = 'waiting for peer';
    armedAt = Math.floor(Date.now() / 1000);
    log(`READY (${reply ? 'one echo enabled' : 'receive only'}). Peer: send exactly ${challenge}`);
    await wait(received);
    controller.signal.throwIfAborted();
    if (!reply) { log('PASS: fresh peer challenge received via OneBot. No reply attempted.'); return 0; }
    stage = 'reply receipt'; attempted = true;
    const receipt = await wait(agent.sendText('private', peerId, challenge, { signal: controller.signal }));
    if (!positive(receipt?.message_id)) throw Error('missing receipt');
    log('PASS: inbound verified; positive reply receipt. Recipient must confirm the echo in their inbox.'); return 0;
  } catch (error) {
    const code = error?.code;
    const safeCode = stage === 'startup' && typeof code === 'string' &&
      /^(?:BILI_(?:IDENTITY_MISMATCH|IDENTITY_UNAVAILABLE|HISTORY_BASELINE|CLIENT_ERROR|API_-?\d{1,9}|HTTP_[1-5]\d\d)|EADDRINUSE)$/.test(code) ? `: ${code}` : '';
    log(`NOT VERIFIED (${stage}${safeCode}). ${attempted ? 'Reply attempted once; delivery unconfirmed. Check with the recipient; no retry.' : 'No reply attempted.'}`);
    return 1;
  } finally {
    clearTimeout(timer); signal?.removeEventListener('abort', stop);
    unsubscribe?.(); agent?.close(); await service?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const exit = new AbortController();
  const stop = () => exit.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try { process.exitCode = await runSmoke({ args: process.argv.slice(2), signal: exit.signal }); }
  catch { console.error('Smoke driver stopped with a local error; do not retry an unconfirmed write.'); process.exitCode = 1; }
  finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
}
