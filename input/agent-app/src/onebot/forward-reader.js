// 合并转发的读取：先拿"转发资源 id"，再向 OneBot 要节点列表。
//
// 为什么要走资源 id（2026-09-21，SnowLuma v1.14.15 实测）：新收到的转发卡片用
// get_forward_msg({ message_id }) 查会返回 `retcode=100 download forward message
// payload is empty`，用卡片里的资源 id 查才能拿到内容。资源 id 从当前事件或 get_msg
// 现取，所以是新鲜的；存档里存的是消息 id（资源 id 会过期，不能存）。
//
// 仅当旧适配器明确不支持参数形态时切换到 message_id。超时或链路中断不换参数重打。
import { forwardIdFromData } from './onebot.js';

const cooling = Object.freeze([]); // legacy callers still receive an empty array
const failure = code => Object.assign(new Error(code), { code });
function nodes(result) {
  if (result?.status === 'failed' || (result?.retcode != null && Number(result.retcode) !== 0))
    throw Object.assign(failure('FORWARD_REJECTED'), {retcode:result.retcode});
  const list = [result?.messages,result?.data?.messages,result?.message,result?.data?.message].find(Array.isArray);
  if (!list) throw failure('FORWARD_SHAPE');
  return list;
}

export function forwardFailureReason(error) {
  switch (error?.code) {
    case 'FORWARD_COOLDOWN': return '上次展开失败，当前处于冷却期，未再次请求';
    case 'FORWARD_SHAPE': return '转发返回格式不符合节点列表契约';
    case 'FORWARD_MISMATCH': return '外层消息与当前会话或发送者不匹配';
    case 'FORWARD_AMBIGUOUS': return '消息中有多份转发，无法唯一定位';
    case 'FORWARD_STALE': return '合并记录读取期间连接已切换';
  }
  if (error?.name === 'TimeoutError') return '读取超时';
  const rc=String(error?.retcode ?? '');
  return /^1[45]\d\d$/.test(rc) ? `协议返回 ${rc}，未取得正文` : '未取得可验证的转发正文';
}

const FAILED_FORWARD_TTL_MS = 10 * 60 * 1000;
const sessions = new WeakMap();
function scope(onebot) {
  let s = sessions.get(onebot);
  if (!s || s.socket !== onebot.socket || s.self !== onebot.selfId || s.epoch !== onebot.connectionEpoch) {
    s = { socket: onebot.socket, self: onebot.selfId, epoch: onebot.connectionEpoch, pending: new Map(), failures: new Map() };
    sessions.set(onebot, s);
  }
  return s;
}
function current(onebot, s) {
  if (s !== scope(onebot)) throw failure('FORWARD_STALE');
}
function legacyParameter(error, lookup = false) {
  if (error?.outcome === 'unknown' || Number(error?.httpStatus) >= 500 || error?.name === 'TimeoutError') return false;
  if (error?.retcode != null) return Number(error.retcode) === 1400 || (lookup && Number(error.retcode) === 1404);
  return /\bretcode\s*=\s*1400\b|\bmessage_id (?:is )?required\b/i.test(String(error?.message ?? ''));
}
function shared(onebot, s, key, read) {
  current(onebot,s);
  if (s.pending.has(key)) return s.pending.get(key);
  if (s.failures.get(key) > Date.now()) return Promise.resolve(cooling);
  s.failures.delete(key);
  const promise = Promise.resolve().then(async () => {
    current(onebot,s);
    const value = await read();
    current(onebot,s);
    return value;
  }).catch(error => {
    s.failures.set(key,Date.now()+FAILED_FORWARD_TTL_MS);
    if (s.failures.size>256) s.failures.delete(s.failures.keys().next().value);
    throw error;
  }).finally(()=>s.pending.delete(key));
  s.pending.set(key,promise);
  return promise;
}

// null 仅表示参数不兼容；成功的空记录和冷却命中都不授权第二次读取。
function byResource(onebot,s,id) {
  return shared(onebot,s,`id:${id}`,async()=>{
    try { return nodes(await onebot.call('get_forward_msg',{id})); }
    catch (error) {
      if (!id.startsWith('fwd_') && legacyParameter(error)) return null;
      throw error;
    }
  });
}
function byMessage(onebot,s,mid) {
  if (!/^-?[1-9]\d*$/.test(mid) || !Number.isSafeInteger(Number(mid))) return [];
  return shared(onebot,s,`by-mid:${mid}`,async()=>nodes(await onebot.call('get_forward_msg',{message_id:Number(mid)})));
}

/**
 * @param onebot  OneBot 客户端（只用它的 call）
 * @param messageId  转发卡片自己的 QQ 消息 id（存档里那个 #数字）
 * @param segments  可选：收消息时的原始段数组，有就直接从里面取资源 id
 */
export async function readForwardMessages(onebot, messageId, segments, {strict=false, expected}={}) {
  const s=scope(onebot), mid=String(messageId ?? '').trim();
  const read=async()=>{
    let message=segments;
    if (!Array.isArray(message)) {
      if (!/^-?[1-9]\d*$/.test(mid) || !Number.isSafeInteger(Number(mid))) return [];
      try {
        const result=await onebot.call('get_msg',{message_id:Number(mid)});
        current(onebot,s);
        const outer=result?.data?.message != null ? result.data : result;
        const sender=outer?.user_id ?? outer?.sender?.user_id;
        if ((outer?.message_id != null && String(outer.message_id)!==mid) || (expected && (
          (outer?.message_type && outer.message_type!==expected.kind) ||
          (outer?.group_id != null && (expected.kind!=='group'||String(outer.group_id)!==String(expected.chatId))) ||
          (sender != null && /^\d+$/.test(expected.senderId) && String(sender)!==String(expected.senderId)))))
          throw failure('FORWARD_MISMATCH');
        message=outer?.message;
      } catch(error) { if (!legacyParameter(error,true)) throw error; }
    }
    const ids=Array.isArray(message) ? [...new Set(message.map(forwardResIdFromSegment).filter(Boolean))] : [];
    if (ids.length>1) throw failure('FORWARD_AMBIGUOUS');
    const id=ids[0];
    if (id) {
      const list=await byResource(onebot,s,String(id).trim());
      if (list!==null) return list;
    }
    return byMessage(onebot,s,mid);
  };
  // 外层按消息合并 get_msg；资源层与嵌套读取共享 get_forward_msg。
  // Never share an unchecked outer lookup with a caller requiring a particular conversation.
  const key=expected ? JSON.stringify([mid,expected.kind,expected.chatId,expected.senderId]) : mid;
  const list=await (mid ? shared(onebot,s,`card:${key}`,read) : read());
  if (strict && list===cooling) throw failure('FORWARD_COOLDOWN');
  return list;
}

/**
 * 从消息段里取「合并转发 / 聊天记录卡片」的资源 id。
 * - forward 段：data.id / res_id / forward_id / data_id（见 onebot.forwardIdFromData）
 * - json / xml 卡片：聊天记录卡片（app=com.tencent.multimsg）把资源 id 放在 meta.detail_1.resid，
 *   有的适配器塞在 data.data 的字符串 JSON/XML 里 —— 取到就能用 get_forward_msg({ id }) 读出来。
 *   取不到返回 null（卡片只留摘要，这是协议端给不给的问题，不是深度问题）。
 */
export function forwardResIdFromSegment(seg) {
  if (!seg) return null;
  if (seg.type === 'forward') return forwardIdFromData(seg.data);
  if (seg.type !== 'json' && seg.type !== 'xml') return null;
  const d = seg.data ?? {};
  const raw = typeof d.data === 'string' ? d.data
    : (d.data && typeof d.data === 'object' ? JSON.stringify(d.data) : '');
  const source = String(raw || '').trim();
  if (!source) return null;
  const match = /["']?resid["']?\s*[:=]\s*["']?([A-Za-z0-9_-]{8,})/i.exec(source);
  return match ? match[1] : null;
}

/** 按资源 id（不是消息 id）直接取节点：嵌套转发的内层与卡片记录都走它。 */
export async function readForwardNodesById(onebot, resId) {
  const id = String(resId ?? '').trim();
  if (!id) return [];
  const s=scope(onebot);
  const list=await byResource(onebot,s,id);
  if (list!==null) return list;
  return /^\d+$/.test(id) ? byMessage(onebot,s,id) : [];
}
