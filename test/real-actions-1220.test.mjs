import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {NativeBridge} from '../src/bridge/native-bridge.mjs';
import {OneBotCore} from '../src/core.mjs';
import {BOT_UIN} from '../src/config/account.mjs';
const dir=mkdtempSync(join(tmpdir(),'whale-real-actions-'));
after(()=>rmSync(dir,{recursive:true,force:true}));
process.env.QQ_AGENT_DATA_DIR=dir;
process.env.QQ_AGENT_BOT_CONFIG=join(dir,'config.json');
const {buildToolDefs,executeTool}=await import('../input/agent-app/src/tools/tools-core.js');
const {expandForwardNodes,cardToText}=await import('../input/agent-app/src/onebot/onebot.js');
const qq=await import('../input/agent-app/src/platform-bridges/qq/index.mjs');
const defs=buildToolDefs();
const node={type:'node',data:{nickname:'Alice',user_id:'123',content:[{type:'text',data:{text:'Hello'}}]}};
const forward={type:'forward',data:{id:'fwd_synthetic'}};
const card={type:'json',data:{data:JSON.stringify({app:'com.tencent.multimsg',meta:{detail_1:{resid:'PRIVATE_RESOURCE',news:[{text:'Alice: excerpt'}],summary:'共10条聊天记录'}}})}};
function tool(reply,entry={}) {
  const calls=[],writes=[];
  const item={mid:'42',senderId:'123',text:'[合并转发聊天记录]',...entry};
  const ctx={chatKey:'group:20001',kind:'group',chatId:'20001',session:{},
    store:{findByMid:(key,id)=>key==='group:20001'&&id==='42'?item:null,updateByMid:(...args)=>writes.push(args),recent:()=>[]},
    onebot:{async call(name,p){calls.push(name);return reply(name,p);}}};
  return {calls,writes,ctx,read:()=>executeTool(defs,ctx,'read_forward',{messageId:'#42'})};
}
async function fixture(t,experimentalNudge=false){
  const calls=[];
  const msg={addKernelMsgListener:()=>1,removeKernelMsgListener(){},sendNudge(){calls.push('nudge');}};
  const group={getUidByUins:([u])=>({errCode:0,uids:new Map([[u,'u_test']])}),
    getGroupBulletin(){},getGroupBulletinList(){calls.push('notice');throw Error('PRIVATE');},
    deleteGroupBulletin(){calls.push('delete');}, getSingleScreenNotifies(){calls.push('notify');throw Error('PRIVATE');},
    listAllAIVoice(){return {result:0};}};
  const rich={getScreenOCR:()=>({result:0})};
  const bridge=new NativeBridge({experimentalNudge,timeoutMs:100,identityProbe:async()=>({user_id:BOT_UIN,uid:'u_bot',online:true,sessionId:'fixture'}),
    session:{getMsgService:()=>msg,getGroupService:()=>group,getRichMediaService:()=>rich}});
  await bridge.attach();const core=new OneBotCore({bridge,minimumWriteIntervalMs:0});
  t.after(()=>{core.close();bridge.detach();});
  const call=(action,params={})=>core.dispatch({action,params});
  await call('get_login_info');return {bridge,core,msg,group,rich,calls,call};
}

test('native default withdraws all three outgoing pokes and built-in QQ tool, including queued actions',async t=>{
  const f=await fixture(t);
  const caps=(await f.call('get_supported_actions')).data;
  for(const action of ['friend_poke','group_poke','send_poke']){
    assert(!caps.includes(action));
    for(const suffix of ['','_async','_rate_limited'])assert.equal((await f.call(action+suffix,{user_id:10001,...(action==='group_poke'?{group_id:20001}:{})})).retcode,1404);
  }
  assert.deepEqual(f.calls,[]);assert.equal(qq.allowsBuiltin('send_poke'),false);assert.equal(qq.allowsBuiltin('read_forward'),true);
});
test('experimental poke missing reply is unknown, not success, no global write latch',async t=>{
  const f=await fixture(t,true);
  const r=await f.call('group_poke',{group_id:20001,user_id:10001});
  assert.equal(r.retcode,1504);assert.deepEqual(f.calls,['nudge']);assert.equal(f.core.metrics.lastUnknownLatching,false);
});
test('legacy tool result null never counts as a visible reply or a confirmed poke',async()=>{
  let submitted=0;
  const ctx={kind:'private',chatId:'10001',chatKey:'private:10001',session:{leaseId:'test'},sender:{poke:async()=>{submitted++;return null;}}};
  const r=await executeTool(defs,ctx,'send_poke',{});
  assert.equal(submitted,0,'even a stale QQ tool table must not dispatch');
  assert.notEqual(ctx.session.visibleReply,true);assert.doesNotMatch(r.content,/"poked":\s*true/);assert.match(r.content,/未确认|不可用/);
});
test('singular Whale nodes preserve names, text, media, nested nodes and event-shaped nodes',async()=>{
  const result=await expandForwardNodes([node,{sender:{nickname:'Bob'},message:'World'},
    {type:'node',data:{nickname:'Carol',content:[forward,{type:'image',data:{file:'a.png'}}]}}],{fetchNested:async()=>[node]});
  assert.equal(result.text.match(/Alice: Hello/g)?.length,2);assert.match(result.text,/Bob: World/);assert.equal(result.media[0].file,'a.png');
  assert.equal(await expandForwardNodes([{type:'node',data:{content:[]}}]),null);
});
test('read_forward uses the exact local mid, repairs header-only history and saves real content',async()=>{
  const f=tool(name=>name==='get_msg'?{message:[forward]}:{message:[node]},{text:'[合并转发 共1条]'});
  const r=await f.read();assert.match(r.content,/Alice: Hello/);assert.equal(f.writes.length,1);
  assert.deepEqual(f.calls,['get_msg','get_forward_msg']);
});
test('truncation is visible, an interrupted lookup cannot overwrite history',async()=>{
  assert.match((await expandForwardNodes([{message:'a'.repeat(401)}])).text,/已截断/);
  const f=tool(name=>{if(name==='get_msg')return {message:[forward]};f.ctx.onebot.socket={};return {message:[node]};});
  const r=await f.read();assert.equal(r.isError,true);assert.match(r.content,/连接已切换/);assert.equal(f.writes.length,0);
});
test('empty, malformed and cached rejection differ, do not write phantom history or expose diagnostics',async()=>{
  for(const [value,pattern] of [[{message:[]},/节点列表为空/],[{},/返回格式/],[{message:[{}]},/没有可读正文/]]){
    const f=tool(name=>name==='get_msg'?{message:[forward]}:value);
    const r=await f.read();assert.equal(r.isError,true);assert.match(r.content,pattern);assert.doesNotMatch(r.content,/丢弃|发送时间太久/);assert.equal(f.writes.length,0);
  }
  const f=tool(name=>{if(name==='get_msg')return {message:[forward]};throw Object.assign(Error('PRIVATE'),{retcode:1500});});
  const one=await f.read(),two=await f.read();assert.match(one.content,/1500/);assert.doesNotMatch(one.content,/PRIVATE/);assert.match(two.content,/冷却/);
  assert.equal(f.calls.length,2);assert.equal(f.writes.length,0);
});
test('JSON chat card exposes bounded preview only, never a resource or full record',async()=>{
  const text=cardToText(card);assert.match(text,/仅预览/);assert.match(text,/Alice: excerpt/);assert.doesNotMatch(text,/PRIVATE_RESOURCE/);
  const f=tool(()=>{throw Object.assign(Error('PRIVATE'),{retcode:1404});},{text});
  const r=await f.read();assert.match(r.content,/仅预览/);assert.match(r.content,/Alice:\s*excerpt/);assert.doesNotMatch(r.content,/PRIVATE/);assert.equal(f.writes.length,0);
});
test('foreign group, changed sender, different message and hidden entries stop before forward fetch',async()=>{
  for(const bad of [{group_id:10000},{user_id:999},{message_id:93}]){
    const f=tool(()=>({...bad,message:[forward]}));assert.equal((await f.read()).isError,true);assert.deepEqual(f.calls,['get_msg']);
  }
  const f=tool(()=>({}),{eventKind:'game-secret'});assert.equal((await f.read()).isError,true);assert.equal(f.calls.length,0);
});
test('group notices and system reads never reissue a failed native call or silently succeed',async t=>{
  const f=await fixture(t);
  for(const [action,p,signal] of [['get_group_notice',{group_id:20001},'notice'],['get_group_system_msg',{count:10},'notify']]){
    assert.equal((await f.call(action,p)).retcode,1502);assert.equal(f.calls.filter(v=>v===signal).length,1);
  }
  assert(!f.bridge.capabilities().includes('del_group_notice'));
});
test('list actions distinguish rejected, malformed and genuinely empty responses',async t=>{
  const f=await fixture(t);
  for(const [action,key,field,params] of [['get_group_notice','getGroupBulletinList','feet',{group_id:20001}],['get_group_system_msg','getSingleScreenNotifies','notifies',{}],['get_ai_characters','listAllAIVoice','aiVoiceList',{group_id:20001}]]){
    for(const [page,rc] of [[{result:5,[field]:[]},1500],[{result:0},1502],[{result:0,[field]:[null]},1502],[{result:0,[field]:[]},0]]){
      f.group[key]=()=>page;assert.equal((await f.call(action,params)).retcode,rc,action);
    }
  }
});
test('legacy bulletin read projects text once without private fields or invented settings',async t=>{
  const f=await fixture(t);let reads=0;
  f.group.getGroupBulletinList=()=>{reads++;return {result:0,feet:[{groupCode:'20001',feedId:'abc',uin:'10234',time:345,msg:{content:'hello'},private:'PRIVATE'}]};};
  const result=await f.call('_get_group_notice',{group_id:20001});
  assert.equal(result.retcode,0);assert.equal(reads,1);
  assert.deepEqual(result.data,[{notice_id:'abc',sender_id:10234,publish_time:345,message:{text:'hello'}}]);
  f.group.getGroupBulletinList=()=>({result:5,feet:[]});
  assert.equal((await f.call('_get_group_notice',{group_id:20001})).retcode,1500);
});
test('group profile accepts native and legacy notice shapes without making up settings or repeating reads',async()=>{
  for(const page of [[{message:{text:'hello'}}],{notices:[{content:'hello'}]},{}]){
    const f=tool(()=>page);const r=await executeTool(defs,f.ctx,'get_group_profile',{what:'notice'});
    assert.deepEqual(f.calls,['_get_group_notice']);
    if(!Array.isArray(page)&&!page.notices) assert.equal(r.isError,true);
    else assert.deepEqual(JSON.parse(r.content).notices,[{text:'hello',time:null}]);
  }
});

const imageBytes='base64://iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const ocr=f=>executeTool(defs,f.ctx,'read_image_text',{messageId:'#42'});
test('OCR accepts verified image bytes only, never file names or other chats; stale reads stop',async()=>{
  for(const mode of ['inline','lookup','mismatch','changed','rejected','hidden','path']){
    const f=tool((name,p)=>{
      if(name==='get_msg')return {message_id:42,user_id:123,message_type:'group',group_id:mode==='mismatch'?999:20001,message:[{type:'image',data:{file:'PRIVATE'}}]};
      if(name==='get_message_images'){
        if(mode==='changed')f.ctx.onebot.connectionEpoch=2;
        if(mode==='rejected')throw Object.assign(Error('PRIVATE'),{retcode:1503});
        return [{type:'image',data:{file:mode==='path'?'/PRIVATE':imageBytes}}];
      }
      assert.deepEqual(p,{image:imageBytes});return {texts:[{text:'hello'}]};
    },{eventKind:mode==='hidden'?'game-secret':'message',media:[{kind:'image',file:mode==='inline'?imageBytes:'/PRIVATE'}]});
    const r=await ocr(f);
    assert.doesNotMatch(r.content,/PRIVATE/);
    assert.deepEqual(f.calls,mode==='inline'?['ocr_image']:mode==='hidden'?[]:mode==='mismatch'?['get_msg']:
      ['get_msg','get_message_images',...(mode==='lookup'?['ocr_image']:[])]);
    if(['inline','lookup'].includes(mode))assert.match(r.content,/hello/);else assert.equal(r.isError,true);
    if(mode==='rejected')assert.match(r.content,/1503/);
  }
});
test('passive forward expansion defaults off and survives explicit on-disk config updates',async()=>{
  const {CONFIG_FILE,loadConfig}=await import('../input/agent-app/src/core/config-legacy.js');
  assert.equal(CONFIG_FILE,join(dir,'config.json'));
  for(const value of [undefined,true,'true',false]){
    writeFileSync(CONFIG_FILE,JSON.stringify({asr:{provider:'openai'},messageTypes:{expandForwardPassiveGroup:value}}));
    assert.equal(loadConfig().messageTypes.expandForwardPassiveGroup,value===true);
  }
});
test('OCR missing textInfos is not an empty successful scan',async t=>{
  const f=await fixture(t);const image='base64://QUJD';
  assert.equal((await f.call('ocr_image',{image})).retcode,1502);
  f.rich.getScreenOCR=()=>({result:0,ocrResult:{textInfos:[]}});
  assert.deepEqual((await f.call('ocr_image',{image})).data.texts,[]);
});

test('media readiness needs a sender, image placement and write permission, not just a live service',async t=>{
  const f=await fixture(t);
  const image=async()=> (await f.call('can_send_image')).data.yes;
  const record=async()=> (await f.call('can_send_record')).data.yes;
  assert.equal(await image(),false);assert.equal(await record(),false);
  f.msg.sendMsg=()=>{throw Error('not a probe')};f.msg.generateMsgUniqueId=()=> '1';
  assert.equal(await image(),false);assert.equal(await record(),true);
  f.bridge.imagePlacement={buildImageElement(){throw Error('not a probe')}};
  assert.equal(await image(),true);
  const ro=new OneBotCore({bridge:f.bridge,readOnly:true});t.after(()=>ro.close());
  await ro.dispatch({action:'get_login_info'});
  assert.equal((await ro.dispatch({action:'can_send_image'})).data.yes,false);
  f.core.setRiskDefenseLevel('red');assert.equal(await record(),false);
});

test('end to end: raw outer → real native bridge → OneBot Core → read_forward → saved text; rejected inner never writes',async t=>{
  const f=await fixture(t);
  const outer={msgId:'90071992547409931',msgSeq:'51',msgTime:'1700000000',chatType:2,peerUid:'20001',
    senderUin:'10001',senderUid:'u_test',sendNickName:'Sender',elements:[{elementType:16,multiForwardMsgElement:{resId:'fixture-outer'}}]};
  const mid=f.bridge.messages.put(outer);let inner=0;
  f.msg.getMsgsByMsgId=()=>({result:0,msgList:[outer]});
  f.msg.getMultiMsg=()=>{inner++;return {result:0,msgList:[{senderUin:'10002',sendNickName:'Alice',elements:[{elementType:1,textElement:{content:'Hello'}}]}]};};
  const writes=[];
  const ctx={chatKey:'group:20001',kind:'group',chatId:'20001',
    store:{findByMid:()=>({mid,senderId:'10001',text:'[合并转发聊天记录]'}),updateByMid:(...args)=>writes.push(args)},
    onebot:{async call(name,p){const r=await f.call(name,p);if(r.retcode)throw Object.assign(Error('PRIVATE'),{retcode:r.retcode});return r.data;}}};
  const read=()=>executeTool(defs,ctx,'read_forward',{messageId:'#'+mid});
  const ok=await read();assert.match(ok.content,/Alice:\s*Hello/);assert.match(writes[0][2].text,/Alice: Hello/);
  f.msg.getMultiMsg=()=>{inner++;return {result:5,msgList:[]};};
  assert.match((await read()).content,/1500/);assert.match((await read()).content,/冷却/);
  assert.equal(inner,2);assert.equal(writes.length,1);assert.equal(f.bridge.messages.byId.size,1);
});
