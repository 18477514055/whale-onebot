// Public integration descriptor: reads configuration, not credentials or worker state.
// No platform SDK, agent import, token resolution or network access.
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
const slug=v=>typeof v==='string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(v);
function endpoint(raw,proto){
  let u;try{u=new URL(raw);}catch{throw Error('Invalid binding URL');}
  if(u.protocol!==proto || u.hostname!=='127.0.0.1' || !u.port || u.pathname!=='/' || u.username || u.password || u.search || u.hash) throw Error('Invalid binding URL');
  return u.href;
}
export function describeBot(m){
  if(m?.version!==1 || !slug(m.botId) || !['builtin','custom'].includes(m.runtimeKind ?? 'builtin') || !Array.isArray(m.bindings)) throw Error('Invalid robot manifest');
  const seen=new Set(), accounts=new Set();
  const bindings=m.bindings.map(b=>{
    if(!slug(b?.id) || seen.has(b.id) || !['qq','bilibili'].includes(b.platform) || typeof b.selfId!=='string' || !/^[1-9]\d{0,19}$/.test(b.selfId) || (b.isolated!==undefined && typeof b.isolated!=='boolean') || (b.enabled!==undefined && typeof b.enabled!=='boolean')) throw Error('Invalid robot binding');
    const account=b.platform+':'+b.selfId;if(accounts.has(account))throw Error('Duplicate platform account');accounts.add(account);seen.add(b.id);
    const scope=b.isolated ? `${m.botId}/bindings/${b.id}` : `${m.botId}/shared`;
    return {bindingId:b.id,platform:b.platform,selfId:b.selfId,enabled:b.enabled!==false,protocol:'onebot11',httpUrl:endpoint(b.httpUrl,'http:'),wsUrl:endpoint(b.wsUrl,'ws:'),memoryScope:scope,knowledgeScope:scope};
  });
  return {schema:'whale.bot-bindings/v1',botId:m.botId,runtimeKind:m.runtimeKind ?? 'builtin',bindings};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try{if(process.argv.length!==3)throw Error();console.log(JSON.stringify(describeBot(JSON.parse(await readFile(process.argv[2],'utf8'))),null,2));}
  catch{console.error('Expected one valid local bindings.json. No credentials were resolved.');process.exitCode=2;}
}
