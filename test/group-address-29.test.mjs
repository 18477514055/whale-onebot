import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registerHooks} from 'node:module';

const dir=mkdtempSync(join(tmpdir(),'whale-address-'));
Object.assign(process.env,{QQ_AGENT_DATA_DIR:dir,QQ_AGENT_BOT_CONFIG:join(dir,'config.json'),WHALE_STATE_DIR:dir,
  QQ_BOT_UIN:'100001',WHALE_STANDALONE_SELF_ID:'100001',QQ_OWNER_UIN:'100002'});
delete process.env.WHALE_HEALTH_DIR;
delete process.env.QQ_AGENT_BINDING_ID;
// 进程级心情/记忆库在 Windows 中会持有文件锁，夹具捕获自己开的真实连接并在清理前关掉。
globalThis.__groupDbs=new Set();
const hooks=registerHooks({resolve(s,c,next){
  if (s==='node:sqlite' && c.parentURL?.includes('/input/agent-app/')) {
    const src="import {DatabaseSync as DB} from 'node:sqlite';export * from 'node:sqlite';export class DatabaseSync extends DB {constructor(...args){super(...args);globalThis.__groupDbs.add(this);}}";
    return {url:'data:text/javascript,'+encodeURIComponent(src),shortCircuit:true};
  }
  // 仅替代编排器的模型边界，实际认领、历史、提示词、工具执行与结算保持生产代码。
  if (c.parentURL?.endsWith('/core/orchestrator.js') && s==='../llm/llm.js') {
    const url=next(s,c).url;
    const src=`export * from '${url}';export const chatCompletionWithRetry=o=>globalThis.__replyFixture(o);export const chatCompletion=async o=>globalThis.__intentFixture?.(o)??({message:{content:'{}'}});`;
    return {url:'data:text/javascript,'+encodeURIComponent(src),shortCircuit:true};
  }
  try{return next(s,c);}catch(e){
    if(e.code!=='ERR_MODULE_NOT_FOUND'||s.startsWith('.'))throw e;
    return next(s,{...c,parentURL:new URL('../.tools/agent-app-prod-modules/bootstrap.js',import.meta.url).href});
  }
}});
after(()=>{hooks.deregister();for(const db of globalThis.__groupDbs)if(db.isOpen)db.close();delete globalThis.__groupDbs;rmSync(dir,{recursive:true,force:true});});
writeFileSync(join(dir,'config.json'),JSON.stringify({onebot:{enabled:false},api:{model:'fixture'},allow:{groups:['10002']},runtime:{mode:'active',paused:false},
  timeControl:{enabled:false},humanize:{enabled:false},moodEngine:{enabled:false},asr:{provider:'openai'},send:{typingIndicator:false}}));
const {buildTriggerBlock,buildPastState,groupAddress,groupDialogue,groupReplyFocus,resolveContextTier}=await import('../input/agent-app/src/llm/prompt.js');
const {isDirectedAtBot,Orchestrator}=await import('../input/agent-app/src/core/orchestrator.js');
const {GroupDynamicsTracker,evaluateLiteToM}=await import('../input/agent-app/src/core/group-dynamics.js');
const {ChatStore}=await import('../input/agent-app/src/core/store.js');
const {SendQueue}=await import('../input/agent-app/src/onebot/sender.js');
const {StickerManager}=await import('../input/agent-app/src/onebot/sticker-manager.js');
const {buildToolDefs,executeTool}=await import('../input/agent-app/src/tools/tools-core.js');
const defs=buildToolDefs();
const chatKey='group:10002', me={selfId:'100001',botName:'小鲸鱼',selfNickname:'小鲸'};
const a={mid:'11',senderId:'201',senderName:'甲',text:'@小鲸 你来答',mentionsSelf:true,ts:Date.now()};
const b={mid:'-12',senderId:'202',senderName:'乙',text:'然后呢',reply:{senderId:me.selfId,sender:'小鲸',messageId:'62'},ts:Date.now()};
const c={mid:'13',senderId:'203',senderName:'丙',text:'@小鲸 小鲸鱼 你来答',mentionsOther:true,ts:Date.now()};
const directed=m=>isDirectedAtBot({kind:'group',triggerEntries:[m],persona:me,selfId:me.selfId});
const tier=(rows,roll,p=40,mode='legacy')=>resolveContextTier({...me,triggerEntries:rows,roll,conversationMode:mode,cfg:{keywords:['小鲸鱼','你来答'],randomPercent:p}});
function fixture(t,rows=[a,b,c]){
  const store=new ChatStore(0,{dataDir:mkdtempSync(join(dir,'db-'))});t.after(()=>store.close());
  for(const row of rows)store.appendIncoming(chatKey,row);
  const calls=[];
  const session={leaseId:'run',sent:[]};
  const ctx={chatKey,kind:'group',store,session,emit(){},triggerEntries:rows,replyFocus:groupReplyFocus(rows,me),
    sender:{async sendTextBatch(k,body,opt){calls.push([k,body,opt]);return {sent:[{messageId:'80',text:body[0]}],failed:[]};}}};
  const send=(args,tool='send_message')=>executeTool(defs,ctx,tool,JSON.stringify({messages:'答复',...args}));
  return {ctx,send,calls,store};
}

test('他人账号优先于同名、纯提及和引用预览；同条实际 @ 自己保留',()=>{
  for (const m of [c,{reply:{senderId:'204',sender:'小鲸鱼'}},{reply:{sender:'小鲸鱼'}},{text:'昨天说到 小鲸鱼 在吗'},
    {text:'小鲸鱼昨天掉了'},{text:'[合并转发] @小鲸鱼 在吗'},{text:'[引用#83·甲：@小鲸鱼] 对啊'},
    {text:'[CQ:at,qq=204] @小鲸鱼 你来答'},{text:'@另一个机器人 小鲸鱼 在吗'}]) assert.equal(directed(m),false,JSON.stringify(m));
  for (const m of [a,b,{...c,mentionsSelf:true},{...c,mentionsSelf:true,reply:{senderId:'204'}},
    {text:'小鲸鱼在吗'},{text:'小鲸，帮我看看'},{text:'[CQ:at,qq=100001]'},{eventKind:'poke',targetUserId:me.selfId}]) assert.equal(directed(m),true,JSON.stringify(m));
  assert.equal(isDirectedAtBot({kind:'private',triggerEntries:[c]}),true);
});

test('他人对话无关键词必回、无第二次掷骰；普通话题、直接点名不误伤',()=>{
  for(const mode of ['legacy','threaded','lifecycle']){
    assert.equal(tier([c],39.999,40,mode).tier,3);
    assert.equal(tier([c],40,40,mode).shouldRespond,false);
    for (const p of [0,8,40,75,100]) {
      for (const row of [c,{text:'吃什么？'},{reply:{senderId:'206'},text:'然后呢？'},{text:'刚才提到小鲸鱼'}]) {
        const hits=Array.from({length:100},(_,roll)=>tier([row],roll,p,mode).shouldRespond).filter(Boolean);
        assert.equal(hits.length,p,`${mode} ${p} ${row.text}`);
      }
    }
    assert.equal(tier([c],0,0,mode).shouldRespond,false);
    assert.equal(tier([c,a],99,0,mode).tier,1);
    assert.equal(tier([c,{text:'大家觉得呢'}],39,40,mode).tier,3);
    assert.equal(tier([{text:'提到了小鲸鱼'}],99,0,mode).shouldRespond,false);
    assert.equal(tier([{text:'[合并转发] @小鲸鱼 你来答'}],50,0,mode).shouldRespond,false);
  }
});

test('同批分行列出提问行，不引内层消息、不把旁观者并入候选',()=>{
  const rows=[a,b,c];const block=buildTriggerBlock(rows,me);
  assert.match(block,/优先回应直接找你的消息：#11、#-12。/);
  assert.match(block,/引用我/);assert.match(block,/艾特别人·不是你/);
  assert.doesNotMatch(block.split('\n').find(s=>s.includes('#13 ')),/@我|提到我/);
  assert.deepEqual(groupReplyFocus(rows,me).choices.map(t=>t.mid),['11','-12']);
  assert.equal(groupAddress({text:'@全体成员 在吗'},me).aside,false);
});

test('转述和嵌套预览不产生新呼叫；引用他人后问我、先问别人再单独问我仍相关',async()=>{
  const {formatQuoteRef}=await import('../input/agent-app/src/core/util.js');
  const reply={senderId:'299',sender:'同名',messageId:'77',text:'[图片] @小鲸鱼 你来答？'};
  for(const row of [{text:'他刚说“@小鲸鱼 你来答？”'},{text:'原话：@小鲸鱼 你来答'},
    {text:formatQuoteRef(reply)+' 是这样',reply},{text:'[合并转发聊天记录] @小鲸鱼 你来答'}]) {
    assert.equal(directed(row),false);assert.equal(tier([row],90).shouldRespond,false);
    assert.doesNotMatch(buildTriggerBlock([row],me).split('\n')[0],/（[^）]*(?:@我|直接叫我|提问)[^）]*）/);
  }
  assert.equal(groupAddress({reply,text:'小鲸，你怎么看？'},me).kind,'joint');
  assert.equal(groupAddress({...c,text:'@别的机器人 先选一个。小鲸，你呢？'},me).kind,'joint');
  assert.equal(groupAddress({...c,text:'@别的机器人 你觉得小鲸鱼说得对吗？'},me).kind,'other-at');
  assert.equal(groupAddress({reply,mentionsSelf:true,text:'这怎么看？'},me).kind,'at');
  assert.equal(groupAddress({reply:b.reply,mentionsOther:true,text:'@别的机器人 你怎么看'},me).kind,'other-at');
});

test('同一句追问，前一轮答话人不同：同名不混，跨群、过旧和游戏私密行不给关联',()=>{
  const next={senderName:'同名',senderId:'200000123',mid:'55',text:'那第二个呢？',ts:300000};
  const answer={chatKey,mid:'41',self:true,targetUserId:next.senderId,text:'先说第一个',ts:290000};
  const other={...answer,self:false,mentionsOther:true,senderName:'同名',senderId:'200000789'};
  const context={...me,chatKey};
  for(const [prior,expected] of [[answer,'我→成员1'],[other,'成员2→成员1']]) {
    const recent=[prior,{mid:'42',senderId:'203',text:'插话',ts:295000}];
    const dialogue=groupDialogue([next],recent,context);
    const history=buildPastState({recent:()=>recent},chatKey,{dialogue});
    const trigger=buildTriggerBlock([next],{...context,dialogue});
    assert.ok(history.text.includes(expected));assert.ok(trigger.includes('上次定向交流 #41 '+expected));
    assert.doesNotMatch(trigger+history.text,/200000123|200000789/);assert.equal(directed(next),false);
  }
  for(const prior of [{...answer,chatKey:'group:other'},{...answer,ts:1},{...answer,eventKind:'game-secret'},
    {...answer,ts:310000},{...answer,targetUserId:'unrelated'}])assert.equal(groupDialogue([next],[prior],context).hint(next),'');
  const changed={...next,mentionsOther:true,text:'@乙 那第二个呢？'};
  assert.equal(groupDialogue([changed],[answer],context).hint(changed),'');
});

test('意图选择只能锚定当前行，不能借旧消息号操作；非玩梗也能以自己的身份补充',async()=>{
  const opts={triggerEntries:[c,{...b,reply:null}],chatKey,selfId:me.selfId,random:()=>0,reactionOnlyChance:100};
  const route=patch=>evaluateLiteToM({...opts,chatFn:async()=>JSON.stringify({recommended_action:'REACTION_ONLY',social_safety:'safe',speaker_intent:'sharing_info',...patch})});
  const selected=await route({focus_mid:'#13',addressed_to:'specific_other',participation:'comment'});
  assert.equal(selected.action,'REACTION_ONLY');assert.equal(selected.focusMid,'13');
  const old=await route({focus_mid:'62'});assert.equal(old.focusMid,'');assert.equal(old.action,'FULL_TURN');
  assert.equal((await route({focus_mid:'13',addressed_to:'specific_other',participation:'answer'})).action,'SILENT_ABSORB');
});

test('同批有乙明确 @、甲间接追问：都能分别引用，不准引用旁人的问题或自己的旧答复',async t=>{
  const next={...a,mid:'14',mentionsSelf:false,text:'那第二个呢？'};
  const rows=[next,{...b,mentionsSelf:true,reply:null},c];
  const {ctx,store,send,calls}=fixture(t,rows);
  const prior={self:true,targetUserId:a.senderId,mid:'90',text:'先说第一个',ts:a.ts-2000};
  store.appendSelf(chatKey,prior);
  const dialogue=groupDialogue(rows,[prior],me);
  ctx.replyFocus=groupReplyFocus(rows,{...me,dialogue});
  assert.deepEqual(ctx.replyFocus.choices.map(m=>m.mid),['-12']);
  assert.deepEqual(ctx.replyFocus.followUps.map(m=>m.mid),['14']);
  assert.equal(directed(next),false);
  for(const mid of ['13','90'])assert.equal((await send({replyToMessageId:mid})).errorCode,'reply-target');
  for(const mid of ['-12','14'])assert.ok(!(await send({replyToMessageId:mid})).isError);
  assert.deepEqual(calls.map(c=>c[2].replyToMessageId),['-12','14']);
});

test('SQLite 真实落库后逐个校验引用、错人和陌生 @；错误不降级，正确重选分两次发送',async t=>{
  const {send,calls,store,ctx}=fixture(t);
  const rows=store.peekUnread(chatKey,100);ctx.replyFocus=groupReplyFocus(rows,me);
  assert.equal(rows.at(-1).mentionsOther,true);
  for(const args of [{},{atUserId:'203'},{atUserId:'201'},{replyToMessageId:13},{replyToMessageId:404},
    {replyToMessageId:11,atUserId:201},{replyToMessageId:'#'}]) assert.equal((await send(args)).errorCode,'reply-target');
  assert.equal((await send({replyToMessageId:13,stickerId:'test'},'send_sticker')).errorCode,'reply-target');
  assert.equal((await send({replyToMessageId:13,name:'14'},'send_face')).errorCode,'reply-target');
  assert.equal(calls.length,0);
  for(const mid of ['#11','#-12']) assert.ok(!(await send({replyToMessageId:mid})).isError);
  assert.deepEqual(calls.map(v=>v[2].replyToMessageId),['11','-12']);
  assert.equal(calls[0][2].afterthought,'');
});

test('单人可不引用；目标校验失败不能去掉目标重发；新的会话不受影响',async t=>{
  const {send,calls,ctx}=fixture(t,[a]);
  assert.ok(!(await send({})).isError);assert.ok(!(await send({atUserId:'201'})).isError);
  assert.equal((await send({atUserId:'999'})).errorCode,'reply-target');
  assert.equal((await send({})).errorCode,'reply-target');
  ctx.session={leaseId:'new',sent:[]};assert.ok(!(await send({})).isError);
  assert.equal(calls.length,3);
});

test('真实发送队列：引用甲且正文谈到另一个机器人，不偷偷发第二个 @',async t=>{
  const {send,ctx,store}=fixture(t);const seen=[];
  ctx.sender=new SendQueue({store,onebot:{async sendText(k,id,text,opt){seen.push([text,opt.replyToMessageId]);return {message_id:81};},
    async sendRichText(){throw Error('不应额外 @');}},onIncident:()=>true});
  const r=await send({messages:'看看 @丙 的说法',replyToMessageId:'11'});
  assert.ok(!r.isError,r.content);assert.deepEqual(seen,[['看看 @丙 的说法','11']]);
});

test('另一位 @ 者只能并入正在聚批的消息；同人、已领取和没有等待批次均不重唤醒',async t=>{
  const {store}=fixture(t,[a]);const o=new Orchestrator({store,onebot:{selfId:me.selfId},sessions:{current:new Map()}});
  t.after(async()=>{await o.abortAll();o.__local.state().episodes?.close();});
  const deferred=(mid,senderId)=>store.appendIncoming(chatKey,{...a,mid,senderId},{deferred:true,recordOnly:true});
  const second=deferred('22','202');assert.equal(o.joinPendingMention(chatKey,second),false);
  o.pendingWake.add(chatKey);o.directPending.add(chatKey);
  assert.equal(o.joinPendingMention(chatKey,second),true);
  assert.equal(o.joinPendingMention(chatKey,deferred('23','201')),false);
  o.runningChats.add(chatKey);assert.equal(o.joinPendingMention(chatKey,deferred('24','204')),false);
  assert.deepEqual(store.peekUnread(chatKey,100).map(m=>String(m.mid)),['11','22']);assert.equal(o.wakeTimers.size,0);
});

test('粘性读取新存档字段，旁观模型误判代答/接口缺失时沉默，明确玩梗可以参与',async()=>{
  const tracker=new GroupDynamicsTracker();tracker.recordBotReply(chatKey,['203']);
  assert.equal(tracker.evaluateStickiness(chatKey,[c],me).clearedByOtherMention,true);
  const opts={asideOnly:true,triggerEntries:[c],selfId:me.selfId,chatKey};
  for (const result of [null,'bad',JSON.stringify({recommended_action:'FULL_TURN',addressed_to:'self',speaker_intent:'seeking_help',social_safety:'safe'})]) {
    assert.equal((await evaluateLiteToM({...opts,chatFn:result?async()=>result:null})).action,'SILENT_ABSORB');
  }
  const joke=await evaluateLiteToM({...opts,chatFn:async()=>JSON.stringify({recommended_action:'FULL_TURN',speaker_intent:'joking',social_safety:'safe'})});
  assert.equal(joke.action,'FULL_TURN');assert.equal(joke.addressedTo,'specific_other');
});

test('意图检索排除过期收藏，读取本地真图，经真实工具单图回应；无合适项不发',async t=>{
  const {ctx,send,calls}=fixture(t,[a]);const manager=new StickerManager({});ctx.stickers=manager;
  mkdirSync(join(dir,'sticker-assets'),{recursive:true});
  writeFileSync(join(dir,'sticker-assets','valid.png'),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64'));
  manager.entries=[...Array.from({length:4},(_,i)=>({id:'collected_'+i,source:'ai',url:'https://example.invalid/old',desc:'无语摊手'})),
    {id:'valid',source:'ai',localFile:'sticker-assets/valid.png',desc:'无语摊手'}];
  const selected=await manager.pickByIntentForSend('[sticker: 无语摊手]');assert.equal(selected.sticker?.id,'valid');assert.equal(selected.candidates.length,1);
  ctx.sender.sendSticker=async(k,sticker)=>{assert.match(sticker.url,/^base64:\/\//);calls.push(sticker.id);return {message_id:100};};
  assert.ok(!(await send({stickerId:'[sticker: 无语摊手]'},'send_sticker')).isError);assert.deepEqual(calls,['valid']);
  assert.equal((await manager.pickByIntentForSend('xyznonmatch')).sticker,null);
});

test('真实 Orchestrator.wake：错引旁人被拦，下一轮分别回复甲乙，丙不留续聊粘性',async t=>{
  const {store,ctx,calls}=fixture(t);const current=new Map();let session;
  const sessions={current,update(){},finish(id,status){session.status=status;},create(info){
    session={...info,id:'test',startedAt:Date.now(),status:'running',messages:[],sent:[],usage:{calls:0,promptTokens:0,completionTokens:0,totalTokens:0,cachedTokens:0}};
    current.set('test',session);return session;
  }};
  const memory={formatForPrompt:()=>'',formatHandoffForPrompt:()=>'',getHandoff:()=>null,setHandoff:()=>null,consolidationState:()=>({}),members:()=>[]};
  const o=new Orchestrator({store,onebot:{selfId:me.selfId,selfNickname:me.selfNickname},sessions,memory,stickers:{entries:[]},sender:ctx.sender,random:()=>0});
  t.after(async()=>{await o.abortAll();o.__local.state().episodes?.close();delete globalThis.__replyFixture;});
  t.mock.method(globalThis,'fetch',async()=>{throw Error('no network');});
  const prompts=[];
  globalThis.__replyFixture=async ({messages})=>{
    prompts.push(structuredClone(messages));const idx=prompts.length;
    const ids=idx===1?['13']:idx===2?['11','-12']:[];
    const tool_calls=ids.map(mid=>({id:`call_${mid}`,type:'function',function:{name:'send_message',arguments:JSON.stringify({messages:'收到',replyToMessageId:mid})}}));
    return {model:'fixture',usage:{},message:{role:'assistant',content:'',tool_calls}};
  };
  await o.wake(chatKey);assert.ok(session,'实际唤醒');assert.equal(session.error??null,null);
  assert.match(prompts[0].at(-1).content,/优先回应直接找你的消息：#11、#-12/);
  assert.match(prompts[1].at(-1).content,/没有发出/);
  assert.deepEqual(calls.map(v=>v[2].replyToMessageId),['11','-12']);
  assert.equal(o.groupDynamics.evaluateStickiness(chatKey,[{senderId:'203',text:'哈哈'}]).sticky,false);
  assert.equal(o.groupDynamics.evaluateStickiness(chatKey,[{senderId:'201',text:'然后呢'}]).sticky,true);
  assert.equal(store.unreadCount(chatKey),0);
});

test('生命周期活跃、刚聊过且关键词命中：问其他机器人仍只旁听，偶尔接梗时也不提供任务工具',async t=>{
  const {getConfig,setRuntimeConfig}=await import('../input/agent-app/src/core/config.js');
  const old=getConfig(),cfg=structuredClone(old);cfg.groupDynamics.enabled=false;cfg.conversation.mode='lifecycle';
  cfg.store.keywords=['你来答'];cfg.store.randomPercent=40;cfg.groupDefaults.randomPercent=40;
  setRuntimeConfig(cfg);t.after(()=>setRuntimeConfig(old));
  const {store,ctx,calls}=fixture(t,[c]);let session;const current=new Map();
  const sessions={current,update(){},finish(id,status){session.status=status;},create(info){
    session={...info,id:'aside',startedAt:Date.now(),messages:[],sent:[],usage:{calls:0,promptTokens:0,completionTokens:0,totalTokens:0,cachedTokens:0}};
    current.set('aside',session);return session;
  }};
  const memory={formatForPrompt:()=>'',formatHandoffForPrompt:()=>'',getHandoff:()=>null,setHandoff:()=>null,consolidationState:()=>({}),members:()=>[]};
  const o=new Orchestrator({store,onebot:{selfId:me.selfId,selfNickname:me.selfNickname},sessions,memory,stickers:{entries:[]},sender:ctx.sender,
    getPlugins:()=>({toolDefsFor:()=>[{name:'external_task',description:'fixture',parameters:{type:'object'}}]})});
  t.after(async()=>{await o.abortAll();o.__local.state().episodes?.close();delete globalThis.__replyFixture;});
  t.mock.method(globalThis,'fetch',async()=>{throw Error('no network');});
  const history=store.getConversationThread.bind(store);
  t.mock.method(store,'getConversationThread',()=>({mode:'lifecycle',state:'active',participantIds:['203'],engagedUntil:Date.now()+10000,threadId:'existing'}));
  o.groupDynamics.recordBotReply(chatKey,['203']);o.pendingRolls.set(chatKey,{roll:70,at:Date.now()});
  const prompts=[];globalThis.__replyFixture=async ({tools})=>{prompts.push(tools.map(t=>t.function.name));return {model:'fixture',usage:{},message:{role:'assistant',content:''}};};
  await o.wake(chatKey);assert.equal(prompts.length,0);assert.equal(store.unreadCount(chatKey),0);
  assert.equal(o.decisionFor(chatKey).percent,40);assert.match(o.decisionFor(chatKey).reason,/旁听/);
  store.getConversationThread=history;
  store.appendIncoming(chatKey,{...c,mid:'15'});o.pendingRolls.set(chatKey,{roll:39,at:Date.now()});
  await o.wake(chatKey);assert.equal(session?.error??null,null);assert.equal(prompts.length,1);
  assert.ok(prompts[0].includes('send_message'));assert.ok(prompts[0].every(n=>['send_message','send_face','send_sticker','list_stickers','get_sticker_image','finish'].includes(n)));
  assert.equal(calls.length,0);assert.equal(o.scheduledWakes.size,0);
});

test('真实编排：判别与主模型共用说话人关系，间接追问不把旧 @ 当本轮目标',async t=>{
  const {getConfig,setRuntimeConfig}=await import('../input/agent-app/src/core/config.js');
  const old=getConfig(),cfg=structuredClone(old);
  Object.assign(cfg.groupDynamics,{enabled:true,liteTomEnabled:true});cfg.memory.useChatModel=true;
  cfg.store.randomPercent=40;cfg.groupDefaults.randomPercent=40;cfg.store.keywords=[];cfg.conversation.mode='legacy';
  setRuntimeConfig(cfg);t.after(()=>setRuntimeConfig(old));
  const {store,ctx,calls}=fixture(t,[]);const now=Date.now();const current=new Map();let session;
  store.appendIncoming(chatKey,{...a,mid:'81',ts:now-4000},{recordOnly:true});
  store.appendSelf(chatKey,{text:'第一个选蓝色',mid:'82',ts:now-3000,targetUserId:a.senderId});
  store.appendIncoming(chatKey,{...c,mid:'83',ts:now-2000,targetUserId:'202'},{recordOnly:true});
  store.appendIncoming(chatKey,{senderId:a.senderId,senderName:'甲',text:'那第二个呢？',mid:'84',ts:now});
  store.appendIncoming(chatKey,{senderId:'204',senderName:'甲',text:'午饭吃饱了',mid:'85',ts:now});
  const sessions={current,update(){},finish(id,status){session.status=status;},create(info){
    session={...info,id:'implicit',startedAt:Date.now(),messages:[],sent:[],usage:{calls:0,promptTokens:0,completionTokens:0,totalTokens:0,cachedTokens:0}};
    current.set('implicit',session);return session;
  }};
  const memory={formatForPrompt:()=>'',formatHandoffForPrompt:()=>'',getHandoff:()=>null,setHandoff:()=>null,consolidationState:()=>({}),members:()=>[]};
  const o=new Orchestrator({store,onebot:{selfId:me.selfId,selfNickname:me.selfNickname},sessions,memory,stickers:{entries:[]},sender:ctx.sender});
  t.after(async()=>{await o.abortAll();o.__local.state().episodes?.close();delete globalThis.__replyFixture;delete globalThis.__intentFixture;});
  t.mock.method(globalThis,'fetch',async()=>{throw Error('no network');});
  o.pendingRolls.set(chatKey,{roll:39,at:Date.now()});let intent='',main='';
  globalThis.__intentFixture=async ({messages})=>{
    if(messages[0].content.includes('Lite-ToM'))intent=messages.at(-1).content;
    return {message:{content:JSON.stringify({addressed_to:'self',focus_mid:'84',participation:'answer',recommended_action:'FULL_TURN',speaker_intent:'seeking_help',social_safety:'safe'})}};
  };
  globalThis.__replyFixture=async({messages})=>{
    const first=!main; if(first)main=messages.at(-1).content;
    return {model:'fixture',usage:{},message:{role:'assistant',content:'',tool_calls:first?[{id:'answer',type:'function',function:{name:'send_message',arguments:JSON.stringify({messages:'第二个选绿色',replyToMessageId:'84'})}}]:[]}};
  };
  await o.wake(chatKey);assert.equal(session?.error??null,null);
  const tag=intent.match(/#82 〔我→(成员[0-9a-f]+)〕/)?.[1];assert.ok(tag,intent);
  for(const content of [intent,main]){
    assert.ok(content.includes(`#84 〔${tag}〕`));assert.ok(!content.includes(`#85 〔${tag}〕`));
    assert.ok(content.includes(`上次定向交流 #82 我→${tag}`));
  }
  assert.match(main,/本批 #84 可能在接你的话/);assert.deepEqual(calls.map(c=>c[2].replyToMessageId),['84']);
  assert.equal(calls[0][2].isDirect,false);
});
