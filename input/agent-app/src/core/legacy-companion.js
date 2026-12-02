// Project only the primary's global character, selected model and global safety settings.
// Old QQ ACLs, per-chat preferences, unrelated credentials and data paths never become Bili config.
export function projectLegacyCompanion(raw, instance, peer) {
  if (instance?.platform !== 'bilibili' || instance.botId !== 'whale-1' || typeof peer !== 'string' || (peer !== '' && (!/^[1-9]\d*$/.test(peer) || !Number.isSafeInteger(+peer))) || peer === instance.selfId || !raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid legacy companion configuration');
  const pick = (value, keys) => Object.fromEntries(keys.filter(k=>value && Object.hasOwn(value,k)).map(k=>[k,value[k]]));
  const pid=String(raw.api?.provider ?? '').trim();
  const api=pick(raw.api,['baseUrl','model','provider','apiKey','fallback','vision','thinking','thinkingByService','thinkingParams','extraBody','temperature','maxRounds','timeoutMs','runTimeoutMs','maxRunTokens','contextWindowTokens','budget']);
  if(pid) delete api.apiKey;
  const selected = Array.isArray(raw.providers) ? raw.providers.find(p=>p?.id===pid) : undefined;
  const cfg={api, providers:pid && selected ? [pick(selected,['id','name','baseUrl','models','apiKey'])]:[],providerKeys:pid && Object.hasOwn(raw.providerKeys||{},pid)?{[pid]:raw.providerKeys[pid]}:{},
    persona:pick(raw.persona,['botName','selfNickname','roleText','behaviorProfile','participation','customRules','templateId']),
    humanize:pick(raw.humanize,['enabled','personaState']),runtime:pick(raw.runtime,['mode','paused']),
    memory:pick(raw.memory,['enabled','visibility']),knowledge:{enabled:raw.knowledge?.enabled===true && !raw.knowledge?.dir},
    proactive:{enabled:false, followUpEnabled:false, selfWakeEnabled:false, groupEnabled:false,privateEnabled:false},
    bindingAccess:{[`bilibili:${instance.selfId}`]:{allow:{private:[peer]}}}};
  if (!peer) { cfg.runtime = {mode:'observe',paused:true}; cfg.bindingAccess[`bilibili:${instance.selfId}`].allow.private = []; }
  if(raw.timeControl) cfg.timeControl={...pick(raw.timeControl,['enabled','schedule']),overrides:{}};
  return cfg;
}
