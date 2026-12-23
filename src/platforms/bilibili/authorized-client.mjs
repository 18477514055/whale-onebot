import {setTimeout as sleep} from 'node:timers/promises';
import {BiliClient} from './client.mjs';
import {createPassportChallenge, PASSPORT_POLL_MS} from './passport.mjs';

const cookiePair = /^SESSDATA=[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+; bili_jct=[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+$/;
function validateSaved(cookie) {
  if (typeof cookie !== 'string' || cookie.length > 3072 || /[^\x20-\x7e]/.test(cookie) || !cookiePair.test(cookie)) throw Error('authorization_failed');
  return cookie;
}
function minimumCookie(header) {
  const parts = header.split('; ');
  return validateSaved(['SESSDATA=', 'bili_jct='].map(k => parts.find(p => p.startsWith(k))).join('; '));
}

// The service bridge validates identity as its first startup action. Hand it the result
// of this SAME client's freshly completed nav once; subsequent calls remain live.
class StartupClient extends BiliClient {
  #initial;
  async verify() { this.#initial = await super.identity(); }
  async identity() {
    if (!this.#initial) return super.identity();
    const info = this.#initial; this.#initial = undefined; return info;
  }
}
async function checked(options, cookie, fetchImpl, owned) {
  const {selfId,peerId,deviceId,signal,refreshMeta,onPersist,onRefreshMeta}=options;
  if (signal?.aborted) throw Error('cancelled');
  const Client = owned ? StartupClient : BiliClient;
  const client = new Client({selfId,peerId,deviceId,cookie,refreshMeta,onPersist,onRefreshMeta,fetchImpl:(url,init)=>
    fetchImpl(url,signal ? {...init,signal:AbortSignal.any([signal,init.signal])} : init)});
  if (owned) await client.verify(); else await client.identity();
  if (signal?.aborted) throw Error('cancelled');
  return client;
}

// Existing public QR-only API. It never accepts a saved credential or exports one.
export function authorizeBiliClient(options,deps) { return interactive(options,deps,false); }

// Call only inside the owned host. Saved data originates in the authenticated app's
// private inherited pipe, never in OneBot / HTTP, argv, process environment or a file.
export async function openOwnedBiliClient(options, deps={}) {
  if (options.savedCookie !== undefined) {
    try { return await checked(options,validateSaved(options.savedCookie),deps.fetchImpl??globalThis.fetch,true); }
    catch (e) {
      if (options.signal?.aborted) throw Error('Bilibili authorization cancelled');
      // Only positive evidence of logout/UID mismatch invalidates a saved session.
      const failure=Error(['BILI_API_-101','BILI_IDENTITY_MISMATCH'].includes(e?.code) ? 'reauth_required' : 'authorization_failed');
      failure.phase='resume_identity';failure.transient=e?.transient===true;throw failure;
    }
  }
  if (options.interactive !== true) throw Error('reauth_required');
  return interactive(options,deps,true);
}
async function interactive(options,{fetchImpl = globalThis.fetch, now = Date.now, wait = sleep} = {},owned) {
  const {onQr,signal}=options;
  if (typeof onQr !== 'function' || signal?.aborted) throw Error('Bilibili authorization unavailable');
  let verified, minimum, confirmedId, capturedRefreshToken = '', phase='qr_generate';
  // Only first-time, explicitly interactive enrollment may discover the account.
  // The passport hint is never proof: checked() still verifies it against authenticated nav.
  const enroll=owned && options.enroll===true && options.selfId==null && options.peerId==null;
  const challenge = createPassportChallenge({fetchImpl,now,onStage:step=>{phase=step;},async onApproved(cookie, extra) {
    phase='qr_session';
    if (extra && typeof extra.refreshToken === 'string' && extra.refreshToken) {
      capturedRefreshToken = extra.refreshToken;
    }
    if (owned) minimum=minimumCookie(cookie);
    let target=options;
    if(enroll){const hint=cookie.split('; ').find(p=>p.startsWith('DedeUserID='))?.slice('DedeUserID='.length);
      if(!/^[1-9]\d{0,15}$/.test(hint??'')||!Number.isSafeInteger(Number(hint)))throw Error('authorization_failed');
      target={...options,selfId:hint};}
    // [layer: protocol] Fresh approval owns a new generation. Never import a previous
    // binding's token; all later metadata frames must include this approval's token.
    if (owned) target={...target,refreshMeta:capturedRefreshToken ? {refreshToken:capturedRefreshToken} : null};
    phase='qr_identity';
    try { verified = await checked(target,owned ? minimum : cookie,fetchImpl,owned); }
    catch(e){if(e?.code==='BILI_IDENTITY_MISMATCH')phase='qr_identity_mismatch';throw e;}
    confirmedId=target.selfId;
  }});
  const cancel=()=>challenge.cancel();
  signal?.addEventListener('abort',cancel,{once:true});
  let end='failed';
  try {
    const {qrUrl,expiresAt}=await challenge.start();
    phase='qr_present';
    if (!signal?.aborted) await onQr({url:qrUrl,expiresAt});
    phase='qr_poll';
    while (!signal?.aborted) {
      await wait(PASSPORT_POLL_MS,undefined,{signal});
      const {status}=await challenge.poll();
      if (status==='approved' && verified && !signal?.aborted) {
        if (owned) {
          phase='qr_persist';
          await options.onPersist(minimum,confirmedId);
          if (capturedRefreshToken && typeof options.onRefreshMeta === 'function') {
            await options.onRefreshMeta({ refreshToken: capturedRefreshToken }, confirmedId);
          }
        }
        if (!signal?.aborted) return verified;
        break;
      }
      if (status!=='waiting' && status!=='scanned') { end=status; break; }
    }
  } catch { /* Never forward errors, response text, or URLs across the host boundary. */ }
  finally { minimum=undefined; capturedRefreshToken=''; signal?.removeEventListener('abort',cancel); cancel(); }
  const failure=Error(`Bilibili authorization ${signal?.aborted?'cancelled':end}`);
  if(owned)failure.phase=phase;
  throw failure;
}
