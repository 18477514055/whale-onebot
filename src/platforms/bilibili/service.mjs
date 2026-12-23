import { createTransport } from '../../transport/server.mjs';
import { BiliBridge } from './bridge.mjs';
import { BiliClient } from './client.mjs';

/** Dedicated account and transport. Never inherits QQ's core, token, or port. */
export async function startBiliService({selfId, peerId, cookie, deviceId, client, token, port=13810, allowSend=false, pollMs=15000,
  accountActions=false, allowAccountWrites=false, writeGrants, allowDmReply, dmAllowUids=[], dmDenyUids=[], browserOptions, browser}={}) {
  if (typeof token !== 'string' || token.length < 16 || /[\r\n]/.test(token)) throw Error('BILI_ONEBOT_TOKEN must be at least 16 characters');
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw Error('Invalid BILI_PORT');
  if (typeof accountActions !== 'boolean' || typeof allowAccountWrites !== 'boolean' || (!accountActions && (allowAccountWrites || writeGrants !== undefined || browserOptions || browser))) throw Error('Invalid Bilibili account action options');
  if (allowDmReply !== undefined && (typeof allowDmReply !== 'boolean' || (allowDmReply && !accountActions))) throw Error('Invalid Bilibili DM grant');
  for (const list of [dmAllowUids, dmDenyUids]) {
    if (!Array.isArray(list) || list.length > 200 || list.some(id => typeof id !== 'string' || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(+id))) throw Error('Invalid Bilibili DM list');
  }
  const allow = new Set(dmAllowUids), deny = new Set(dmDenyUids);
  const dmAllowed = id => !deny.has(String(id)) && (!allow.size || allow.has(String(id)));
  const fixedPeer = peerId != null && dmAllowed(peerId) ? peerId : null;
  const inboxSince = allowDmReply === true ? Math.floor(Date.now()/1000) : 0;
  client ??= new BiliClient({selfId,peerId,cookie,deviceId});
  let accountFactory;
  if(accountActions){
    const {createAccountActions} = await import('./account-actions.mjs');
    const {recommendActions} = await import('./actions/community.mjs');
    // publishActions 已包含私信动作，不能绕过 base 的 peer / 写权限筛选再次拼表。
    if(browserOptions) {
      const {createBiliBrowser} = await import('./actions/browser.mjs');
      browser ??= createBiliBrowser({...browserOptions,selfId,cookie});
    }
    accountFactory=hooks=>{
      if(browser) hooks.onClose(()=>browser.close());
      const base=createAccountActions({client,browser,selfId,peerId:fixedPeer,deviceId,allowWrites:allowAccountWrites,writeGrants,allowDmReply,dmAllowed,inboxSince,...hooks});
      return {
        ...base,
        names:()=>[...new Set([...base.names(),...Object.keys(recommendActions)])],
        get:name=>base.get(name) ?? recommendActions[name],
      };
    };
  }
  // 只有显式授权收件箱时才切换入站责任；原有固定对端的手动发送权限不扩大。
  const bridge = new BiliBridge({selfId,peerId:fixedPeer,client,allowSend:peerId != null && !fixedPeer ? false : allowSend,
    receivePeer:allowDmReply !== true,pollMs,accountFactory});
  const transport = await createTransport({events:bridge, dispatch:r=>bridge.dispatch(r), status:()=>bridge.status(), selfId:Number(selfId), platform:'bilibili', token, port, closeWsOnUnknownOutcome:true});
  const close = async () => { try { await bridge.close(); } finally { await transport.close(); } };
  try { await bridge.start(); } catch (e) { await close(); throw e; }
  return {bridge, address:transport.address, wsAddress:transport.wsAddress, close};
}
