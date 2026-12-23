import {socialActions} from './actions/social.mjs';
import {communityActions} from './actions/community.mjs';
import {publishActions} from './actions/publish.mjs';
import {liveActions} from './actions/live.mjs';
import {browserActions} from './actions/browser.mjs';
import {replyActions} from './actions/reply.mjs';

// No URL passthrough. A wire action can only select one of these product contracts.
// ★ `bili_send_comment` 有两份实现：浏览器版（首选，能过设备指纹）与纯 Node 版（无浏览器时的回退）。
//   两份**同名**，所以不能同时进这张表 —— 建表时浏览器版先占位，纯 Node 版单独放着，运行时按
//   有没有 browser 决定用哪份（见 createAccountActions 里的 resolve()）。
export const accountActions = new Map();
for (const group of [socialActions,communityActions,publishActions,liveActions,browserActions]) {
  for (const [name, spec] of Object.entries(group)) {
    if (!/^bili_[a-z0-9_]+$/.test(name) || accountActions.has(name) || typeof spec.write !== 'boolean' || typeof spec.run !== 'function')
      throw new Error('Invalid or duplicate Bilibili action: ' + name);
    accountActions.set(name,spec);
  }
}
const nodeFallbacks = new Map(Object.entries(replyActions));

// 授权按动作白名单解析。不存在新字段才接受旧版大开关；新字段缺项永远为关。
const grantFor = new Map([
  ['bili_send_comment','comment'], ['bili_comment_like','like'], ['bili_video_like','like'],
  ['bili_video_favorite','favorite'], ['bili_video_coin','coin'], ['bili_relation_modify','follow'],
]);
const grantKeys = new Set(grantFor.values());
function grantedKeys(input) {
  if (input === undefined) return null;
  if (!input || typeof input !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(input)) ||
      Object.entries(input).some(([k,v]) => !grantKeys.has(k) || typeof v !== 'boolean')) throw new TypeError('Invalid Bilibili write grants');
  return new Set(Object.keys(input).filter(key => input[key] === true));
}

export function createAccountActions({client,browser,selfId,peerId,deviceId,allowWrites,writeGrants,allowDmReply,dmAllowed=()=>true,inboxSince=0,emit,onClose}) {
  if (typeof client.request !== 'function' || typeof allowWrites !== 'boolean') throw new TypeError('Account actions require a web client');
  const ctx = Object.freeze({selfId:String(selfId),peerId:peerId == null ? null : String(peerId),deviceId,browser,
    request:options=>client.request(options),emit,onClose});
  // 同名时：有浏览器走浏览器版；没浏览器走纯 Node 版（否则这个动作在手机上永远是 1404）。
  const resolve = (name) => {
    const primary = accountActions.get(name);
    if (primary && (!primary.browser || browser)) return primary;
    const fallback = nodeFallbacks.get(name);
    if (fallback) return fallback;
    return primary;
  };
  const available = spec => !!spec && (!spec.browser || !!browser) && (!spec.peer || !!ctx.peerId);
  // 旧协议没有独立授权键；新授权只能回复本代读到的最新来信，不能变成任意 UID 私发。
  const granted = grantedKeys(writeGrants);
  function canWrite(name, params) {
    if (name === 'bili_dm_send_text') return (allowDmReply ?? (!granted && allowWrites)) === true;
    if (!granted) return allowWrites;
    if (!granted.has(grantFor.get(name))) return false;
    if (params === undefined) return true; // 目录只做动作级筛选，真正调用时还要校验操作方向。
    switch (name) {
      case 'bili_comment_like': case 'bili_video_like': return params.like === true;
      case 'bili_video_favorite': return params.operation === 'add';
      case 'bili_video_coin': return params.select_like === undefined || params.select_like === false ||
        (params.select_like === true && granted.has('like'));
      case 'bili_relation_modify': return params.operation === 'follow';
      default: return name === 'bili_send_comment';
    }
  }
  const inbox = accountActions.get('bili_dm_inbox');
  const history = accountActions.get('bili_dm_peer_history');
  const send = accountActions.get('bili_dm_send_text');
  const replySlots = new Map(), consumed = new Set();
  function run(spec,params) {
    if(spec.params && Object.keys(params).some(k=>!spec.params.includes(k))) throw new TypeError('Unknown action parameter');
    if (granted && spec.write) {
      const name = spec === send ? 'bili_dm_send_text' : [...grantFor.keys()].find(key => resolve(key) === spec);
      if (!canWrite(name,params)) throw new TypeError('Bilibili action not granted');
    }
    return execute(spec,params);
  }
  async function execute(spec,params) {
    const talker = String(params.talker_id ?? '');
    if ((spec === send || spec === history) && !dmAllowed(talker)) throw new TypeError('DM not allowed');
    if (spec === send && allowDmReply === true) {
      const slot = replySlots.get(talker);
      if (!slot?.key || slot.expires <= Date.now() || consumed.has(slot.key) || consumed.size >= 100000)
        throw new TypeError('No fresh inbound text');
      consumed.add(slot.key);
      try { return await spec.run(ctx,params); }
      catch (error) {
        if (error?.outcome === 'not_sent') consumed.delete(slot.key);
        throw error;
      }
    }
    const result = await spec.run(ctx,params);
    if (spec === inbox) {
      if (ctx.peerId && allowDmReply !== true) result.onebot_peer_id = ctx.peerId;
      result.session_list = result.session_list.filter(s => dmAllowed(s.talker_id));
      if (allowDmReply === true) {
        result.dm_started_at = inboxSince;
        replySlots.clear();
        for (const s of result.session_list) {
          if (s.unread_count > 0 && s.talker_id !== ctx.selfId)
            replySlots.set(s.talker_id, { expires: Date.now() + 300000 });
        }
      }
    } else if (spec === history && allowDmReply === true && params.end_seqno == null) {
      const slot = replySlots.get(talker), first = result.messages[0];
      if (slot) slot.key = first?.sender_uid === talker && Number(first.msg_type) === 1 && Number(first.timestamp) > inboxSince ? talker + ':' + first.msg_key : null;
    }
    return result;
  }
  const names = () => {
    const out = new Set();
    for (const name of [...accountActions.keys(), ...nodeFallbacks.keys()]) {
      const spec = resolve(name);
      if (available(spec) && (!spec.write || canWrite(name))) out.add(name);
    }
    return [...out];
  };
  return {
    names,
    get:name=>{const s=resolve(name);return s && available(s) ? s : undefined;},
    allowWrites:granted ? granted.size > 0 : allowWrites, allowDmReply:canWrite('bili_dm_send_text'), canWrite, run,
  };
}
