import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOneBotService } from '../src/service.mjs';
import { createAgentOneBotClient } from '../input/agent-app/src/onebot/onebot.js';
import { createOriginalChatBridge } from '../src/host/original-chat-bridge.mjs';
import { NativeBridge } from '../src/bridge/native-bridge.mjs';
import { OneBotCore } from '../src/core.mjs';
import { IPCBridge } from '../src/host/bridge-ipc.mjs';
import { BOT_UIN, OWNER_UIN } from '../src/config/account.mjs';

const BOT = BOT_UIN, MAIN = OWNER_UIN;
const identity = { user_id: BOT, uid: 'u_bot', sessionId: 'synthetic-original' };
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
function message(id, extra = {}) {
  return { chatType: 2, peerUid: '20001', senderUin: MAIN, senderUid: 'u_main', msgId: String(id), msgSeq: String(id),
    msgTime: '4102444800', elements: [{ elementType: 1, textElement: { content: 'synthetic' } }], ...extra };
}
function fixture(t, { handle = 1, weak = false, registrationThrows = false, stateDir = '' } = {}) {
  let listener, current = true, sid = identity.sessionId, sequence = 800;
  const raw = new Map(), sent = [], updates = [], diagnostics = [], unknown = [];
  let adds = 0, removes = 0, hints = 0, reads = 0;
  const listenerOf = () => weak ? listener?.deref() : listener;
  const msg = {
    addKernelMsgListener(value) { adds++; listener = weak ? new WeakRef(value) : value; if (registrationThrows) throw Error('synthetic'); return handle; },
    removeKernelMsgListener(value) { assert.equal(value, handle); removes++; },
    generateMsgUniqueId() { return String(++sequence); },
    sendMsg(_first, peer, elements) {
      sent.push({ peer, elements });
      listenerOf().onMsgInfoListUpdate([message(++sequence, { ...peer, elements, senderUin: BOT, senderUid: identity.uid, sendStatus: 2 })]);
      return { result: 0 };
    },
    getMsgsByMsgId(peer, ids) { return { result: 0, msgList: ids.map(id => raw.get(id)).filter(Boolean), metadata: 9n }; },
    getAioFirstViewLatestMsgs(peer) {
      return { result: 0, needContinueGetMsg: false, msgList: [message(101, { ...peer, senderUid: 'u_main', metadata: Buffer.from('synthetic') })] };
    },
    getMsgs(peer) { return this.getAioFirstViewLatestMsgs(peer); },
    setMsgRead() { reads++; return { result: 0 }; },
    sendShowInputStatusReq() { hints++; return { result: 0 }; },
  };
  const group = {
    getUidByUins(accounts) { return { errCode: 0, uids: new Map(accounts.map(account => [account, account === MAIN ? 'u_main' : 'u_other'])) }; },
    getAllMemberList() { return { errCode: 0, result: { finish: true,
      infos: new Map([['member', { uin: MAIN, uid: 'u_main', nick: 'synthetic' }]]) } }; },
  };
  const session = { getSessionId: () => sid, getMsgService: () => msg, getGroupService: () => group,
    getBuddyService: () => ({ isBuddy: () => true }) };
  const bridge = createOriginalChatBridge({ session, identity, stateDir, isCurrent: () => current,
    onUpdate: value => updates.push(value), onDiagnostics: value => diagnostics.push(value), onUnknown: value => unknown.push(value) });
  const core = new OneBotCore({ bridge, authorizationPolicy: 'native-session', conversationPolicy: 'original', minimumWriteIntervalMs: 0 });
  t.after(() => { core.close(); bridge.close(); });
  return { bridge, core, msg, group, raw, sent, updates, diagnostics, unknown,
    get adds() { return adds; }, get removes() { return removes; }, get hints() { return hints; }, get reads() { return reads; },
    setCurrent(value) { current = value; }, setSession(value) { sid = value; },
    async start() { await bridge.attach(); assert(await core.refreshIdentity(new AbortController().signal)); await nextTurn(); },
    receive(value) { const id = Object.getOwnPropertyDescriptor(value, 'msgId')?.value; if (id) raw.set(id, value); listenerOf().onRecvMsg([value]); },
    update(value) { listenerOf().onMsgInfoListUpdate(value); },
  };
}
const call = (f, action, params = {}) => f.core.dispatch({ action, params });

test('整合宿主显式回读保留本槽缓存，普通事件不泄露路径，过期链接不遮蔽本地原图', async t => {
  const stateDir=fs.mkdtempSync(path.join((await import('node:os')).tmpdir(),'whale-cache-'));
  t.after(()=>fs.rmSync(stateDir,{recursive:true,force:true}));
  const f=fixture(t,{stateDir});let calls=0;
  f.msg.downloadRichMedia=()=>{calls++;throw Error('unexpected');};
  const media=path.join(stateDir,'global','fixture','nt_data');
  const local=(type,name,bytes)=>{const dest=path.join(media,type,'2026-12','Ori',name);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,bytes);return dest;};
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
  const file=local('Pic','test.png',png),video=local('Video','clip.mp4',Buffer.from('video fixture'));
  const pic={elementType:2,elementId:'2',picElement:{fileName:'test.png',picUrl:'https://gchat.qpic.cn/stale',sourcePath:file}};
  const events=[];f.core.on('event',v=>events.push(v));await f.start();
  f.receive(message(981,{elements:[pic,{elementType:5,elementId:'3',videoElement:{fileName:'clip.mp4',filePath:video}}]}));await nextTurn();
  assert.doesNotMatch(JSON.stringify(events),/nt_data|base64:/);
  const message_id=events.at(-1).message_id;
  const images=await call(f,'get_message_images',{message_id});
  assert.equal(images.data?.[0].data.url,'base64://'+png.toString('base64'));
  const videos=await call(f,'get_message_videos',{message_id});assert.equal(videos.data?.videos[0].path,video);assert.equal(calls,0);
});

test('显式取图只使用本槽有效图片，拒绝越界路径和非图片；保留原生备用地址',async t=>{
  const stateDir=fs.mkdtempSync(path.join((await import('node:os')).tmpdir(),'whale-bounds-'));
  t.after(()=>fs.rmSync(stateDir,{recursive:true,force:true}));
  const f=fixture(t,{stateDir});await f.start();const events=[];f.core.on('event',v=>events.push(v));
  const pic=path.join(stateDir,'global','fixture','nt_data','Pic','2026-12','Ori','bad.png');
  fs.mkdirSync(path.dirname(pic),{recursive:true});fs.writeFileSync(pic,'not an image');
  const outside=path.join(stateDir,'not-media.png');fs.writeFileSync(outside,Buffer.from('89504e470d0a1a0a','hex'));
  const url='https://gchat.qpic.cn/old',alt='https://c2cpicdw.qpic.cn/replacement';
  f.receive(message(982,{elements:[outside,pic].map((sourcePath,i)=>({elementType:2,elementId:String(i+1),picElement:{fileName:'i.png',sourcePath,picUrl:url,originImageUrl:alt}}))}));await nextTurn();
  const images=await call(f,'get_message_images',{message_id:events.at(-1).message_id});
  assert.equal(images.data.length,2);
  for (const seg of images.data) assert.deepEqual(seg.data,{file:'i.png',url,alternate_url:alt});
});

test('original binding receives all group senders and private MAIN, preserving native future time and self semantics', async t => {
  const f = fixture(t); await f.start();
  const events = []; f.core.on('event', value => events.push(value));
  f.receive(message(1));
  f.receive(message(2, { peerUid: '20002', senderUin: '10002', senderUid: 'u_other' }));
  f.receive(message(3, { chatType: 1, peerUid: 'u_main', peerUin: MAIN }));
  f.receive(message(4, { senderUin: BOT, senderUid: identity.uid }));
  await nextTurn();
  assert.equal(events.length, 4);
  assert.deepEqual(events.map(x => x.message_type), ['group', 'group', 'private', 'group']);
  assert.equal(events[0].time, 4102444800);
  assert.equal(events[3].post_type, 'message_sent');
  assert.equal(events[3].sender.user_id, Number(BOT));
  // ★ 语义变更（2026-11-17）：native-session 模式下 `online` 表示「机器人此刻能用」，
  //   不再是「腾讯侧显示在线」——后者我们只能观测到 unknown。旧断言（online=false）
  //   会让外部工具把可用会话判成离线（验收探针因此拒绝发送），已按新语义改写。
  assert.equal(f.core.status().online, true);
  assert.equal(f.core.status().online_known, true);
  assert.equal(f.core.status().platform_state, 'unknown');
  assert.equal(f.diagnostics.at(-1).nativeReceiveCallbacks, 4);
  assert.equal(f.diagnostics.at(-1).receiveCallbacks, 4);
  assert.equal(f.diagnostics.at(-1).callbackProofRejected, 0);
  assert.equal(f.diagnostics.at(-1).publishedInboundChatMessages, 3);
  assert.ok(f.diagnostics.at(-1).lastPublishedInboundChatAt > 0);
});

test('published inbound age records delayed traffic without treating future timestamps as fresh', async t => {
  const f = fixture(t); await f.start();
  const now = Math.floor(Date.now() / 1000);
  f.receive(message(103, { msgTime: String(now - 540) }));
  await nextTurn();
  let stats = f.diagnostics.at(-1);
  assert.ok(stats.lastPublishedInboundChatAgeMs >= 540_000);
  const delayedAge = stats.lastPublishedInboundChatAgeMs;
  assert.equal(stats.maxPublishedInboundChatAgeMs, delayedAge);
  f.receive(message(104, { msgTime: String(now) }));
  await nextTurn();
  stats = f.diagnostics.at(-1);
  assert.ok(stats.lastPublishedInboundChatAgeMs >= 0 && stats.lastPublishedInboundChatAgeMs < delayedAge);
  assert.equal(stats.maxPublishedInboundChatAgeMs, delayedAge);
  f.receive(message(105, { msgTime: String(now + 60) }));
  await nextTurn();
  stats = f.diagnostics.at(-1);
  assert.equal(stats.lastPublishedInboundChatAgeMs, null);
  assert.equal(stats.maxPublishedInboundChatAgeMs, delayedAge);
  assert.equal(stats.publishedInboundChatMessages, 3);
});

test('a projected gray record is not a published inbound chat message', async t => {
  const f = fixture(t); await f.start();
  const events = []; f.core.on('event', value => events.push(value));
  f.receive(message(99, { elements: [{ elementType: 8 }] }));
  await nextTurn();
  const stats = f.diagnostics.at(-1);
  assert.equal(stats.projectedMessages, 1);
  assert.equal(stats.publishedInboundChatMessages, 0);
  assert.equal(stats.lastPublishedInboundChatAt, 0);
  assert.equal(events.filter(event => event.post_type === 'message').length, 0);
});

test('buffered chat counts as published only when the bridge releases it', async t => {
  const f = fixture(t); await f.bridge.attach();
  const messages = []; f.bridge.on('event', event => messages.push(event));
  f.receive(message(98)); await nextTurn();
  assert.equal(f.diagnostics.at(-1).bufferedEvents, 1);
  assert.equal(f.diagnostics.at(-1).publishedInboundChatMessages, 0);
  assert.equal(messages.length, 0);
  await f.bridge.probe(); await nextTurn();
  assert.equal(messages.length, 1);
  assert.equal(f.diagnostics.at(-1).publishedInboundChatMessages, 1);
  assert.ok(f.diagnostics.at(-1).lastPublishedInboundChatAt > 0);
});

test('a raw receive that fails local identity proof is visible but never forwarded', async t => {
  const f = fixture(t); await f.start();
  const events = []; f.core.on('event', value => events.push(value));
  f.setCurrent(false);
  f.receive(message(120));
  await nextTurn();
  const stats = f.diagnostics.at(-1);
  assert.equal(stats.nativeReceiveCallbacks, 1);
  assert.equal(stats.callbackProofRejected, 1);
  assert.equal(stats.receiveCallbacks, 0);
  assert.equal(stats.closed, true);
  assert.equal(events.filter(event => event.post_type === 'message').length, 0);
});

test('original projection ignores SDK Buffer/BigInt metadata and unrelated getters without mutating source', async t => {
  const f = fixture(t); await f.start();
  const events = []; f.core.on('event', value => events.push(value));
  const value = message(5, { metadata: Buffer.from('synthetic'), other: 1n });
  value.elements[0].textElement.metadata = 4n;
  Object.defineProperty(value, 'unrelated', { get() { throw Error('must not evaluate'); } });
  f.receive(value); await nextTurn();
  assert.equal(events.length, 1);
  assert.equal(events[0].raw_message, 'synthetic');
  assert.equal(value.other, 1n);
  assert.equal(value.msgTime, '4102444800');
  assert.equal(f.diagnostics.at(-1).projectionFailures, 0);
  const bad = message(6);
  Object.defineProperty(bad, 'msgId', { get() { throw Error('must not evaluate'); } });
  f.receive(bad); await nextTurn();
  assert.equal(events.length, 1);
  assert.equal(f.diagnostics.at(-1).projectionFailures, 1);
  assert(!JSON.stringify(f.diagnostics).includes('synthetic-original'));
  assert(!JSON.stringify(f.diagnostics).includes(MAIN));
});

test('original get_msg, member read, @MAIN and quote work in the BOT group context', async t => {
  const f = fixture(t); await f.start();
  const events = []; f.core.on('event', value => events.push(value));
  f.receive(message(11)); await nextTurn();
  const mid = events[0].message_id;
  assert.equal((await call(f, 'get_msg', { message_id: mid })).data.user_id, Number(MAIN));
  assert.equal((await call(f, 'get_group_member_info', { group_id: 20001, user_id: MAIN })).retcode, 0);
  const response = await call(f, 'send_group_msg', { group_id: 20001, message: [
    { type: 'reply', data: { id: String(mid) } }, { type: 'at', data: { qq: MAIN } }, { type: 'text', data: { text: 'synthetic reply' } },
  ] });
  assert.equal(response.retcode, 0);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].elements[0].replyElement.senderUin, MAIN);
  assert.equal(f.sent[0].elements[1].textElement.atUid, MAIN);
});

test('original private MAIN supports input hint, mark-read and more than three unmarked normal sends', async t => {
  const f = fixture(t); await f.start();
  const events = []; f.core.on('event', value => events.push(value));
  f.receive(message(21, { chatType: 1, peerUid: 'u_main', peerUin: MAIN })); await nextTurn();
  assert.equal((await call(f, 'set_input_status', { user_id: MAIN, event_type: 1 })).retcode, 0);
  assert.equal((await call(f, 'mark_msg_as_read', { message_id: events[0].message_id })).retcode, 0);
  for (let index = 0; index < 4; index++) {
    const result = await call(f, 'send_private_msg', { user_id: MAIN, message: `synthetic-${index}` });
    assert.equal(result.retcode, 0);
  }
  assert.equal(f.hints, 1); assert.equal(f.reads, 1); assert.equal(f.sent.length, 4);
  assert(f.sent.every(x => x.peer.chatType === 1 && x.peer.peerUid === 'u_main'));
  assert.equal(f.sent[0].elements[0].textElement.content, 'synthetic-0');
});

test('Android service and Agent client carry a synthetic group @ and private reply with receipts', async t => {
  // The Agent client gives env endpoints precedence. Never let this fixture
  // connect to anything but its own ephemeral loopback service.
  for (const key of ['WHALE_ONEBOT_WS_URL', 'WHALE_ONEBOT_HTTP_URL', 'WHALE_ONEBOT_TOKEN']) {
    assert.ok(!process.env[key], `fixture requires isolation from ${key}`);
  }
  const scratch = fileURLToPath(new URL('../.tmp/', import.meta.url));
  fs.mkdirSync(scratch, { recursive: true });
  const parent = fs.mkdtempSync(path.join(scratch, 'qq-reply-loopback-'));
  const projectRoot = path.join(parent, 'qq-onebot');
  fs.mkdirSync(projectRoot);
  const f = fixture(t);
  let app, client;
  const inbound = [];
  const both = Promise.withResolvers();
  try {
    await f.bridge.attach();
    const token = 'synthetic-local-qq-test-token';
    app = await createOneBotService({ projectRoot, bridge: f.bridge, token,
      port: 0, wsPort: 0, authorizationPolicy: 'native-session', conversationPolicy: 'original',
      timeoutMs: 1200, minimumWriteIntervalMs: 0, writeJitterMaxMs: 0, agentPlusCompatibility: true });
    const injected = {
      WHALE_ONEBOT_WS_URL: `ws://127.0.0.1:${app.wsAddress.port}`,
      WHALE_ONEBOT_HTTP_URL: `http://127.0.0.1:${app.address.port}`,
      WHALE_ONEBOT_TOKEN: token,
    };
    const before = Object.fromEntries(Object.keys(injected).map(key => [key, process.env[key]]));
    try {
      Object.assign(process.env, injected);
      // The legacy constructor has a deliberately hard-coded account. An
      // explicitly bound fixture uses the same guard with the fixture identity.
      client = createAgentOneBotClient({ platform: 'qq', selfId: String(BOT) }, {
        heartbeat: 'off',
        onEvent(event) {
          if (event.post_type !== 'message') return;
          inbound.push(event);
          if (inbound.length === 2) both.resolve();
        },
      });
    } finally {
      for (const [key, old] of Object.entries(before)) {
        if (old === undefined) delete process.env[key];
        else process.env[key] = old;
      }
    }
    client.skipQqCatalog = true;
    const connected = Promise.withResolvers();
    client.onStatus(status => { if (status.connected) connected.resolve(); });
    const wait = async promise => {
      let timer;
      try {
        return await Promise.race([promise, new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('synthetic loopback did not reach the requested stage')), 2000);
        })]);
      } finally { clearTimeout(timer); }
    };
    await client.connect();
    await wait(connected.promise);
    const proof = await client.call('get_login_info', {}, 2000, AbortSignal.timeout(2500));
    assert.equal(String(proof.user_id), String(BOT));
    f.receive(message(81, { elements: [
      { elementType: 1, textElement: { content: '@Synthetic', atType: 2, atNtUid: identity.uid } },
      { elementType: 1, textElement: { content: 'synthetic-group-inbound' } },
    ] }));
    f.receive(message(82, { chatType: 1, peerUid: 'u_main', peerUin: MAIN }));
    await wait(both.promise);
    const group = inbound.find(event => event.message_type === 'group');
    const dm = inbound.find(event => event.message_type === 'private');
    assert.equal(group.group_id, 20001);
    assert.ok(group.message.some(seg => seg.type === 'at' && String(seg.data.qq) === String(proof.user_id)));
    assert.equal(dm.user_id, Number(MAIN));
    const groupReply = await client.call('send_group_msg', { group_id: group.group_id, message: 'fixture-group-reply' }, 2000);
    const dmReply = await client.call('send_private_msg', { user_id: dm.user_id, message: 'fixture-private-reply' }, 2000);
    for (const receipt of [groupReply, dmReply]) {
      assert.ok(receipt.message_id);
      assert.notEqual(receipt.accepted_without_receipt, true);
    }
    assert.equal(f.sent.length, 2);
    const archive = fs.readFileSync(path.join(projectRoot, 'runtime/outbound-archive.jsonl'), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(archive.map(x => x.message_id), [groupReply.message_id, dmReply.message_id]);
    assert.ok(archive.every(x => x.accepted_without_receipt === false));
    assert.equal(f.diagnostics.at(-1).publishedInboundChatMessages, 2);

    let unconfirmedSubmissions = 0;
    f.msg.sendMsg = () => { unconfirmedSubmissions++; return { result: 0 }; };
    const unknown = await client.call('send_private_msg', { user_id: dm.user_id, message: 'fixture-without-receipt' }, 3500);
    assert.equal(unknown.message_id, null);
    assert.equal(unknown.accepted_without_receipt, true);
    assert.equal(unconfirmedSubmissions, 1);
    const last = JSON.parse(fs.readFileSync(path.join(projectRoot, 'runtime/outbound-archive.jsonl'), 'utf8').trim().split(/\r?\n/).at(-1));
    assert.equal(last.message_id, null);
    assert.equal(last.accepted_without_receipt, true);
    assert.equal((await client.call('get_status', {}, 2000)).online, true);
    f.bridge.setProbeDegraded(true, 'outbound_unconfirmed');
    const status = await client.call('get_status', {}, 2000);
    assert.equal(status.platform_state, 'outbound_unconfirmed');
    assert.equal(status.service_ready, true);
    assert.equal(status.write_ready, false);
  } finally {
    client?.close();
    await app?.close();
    const resolved = fs.realpathSync(parent);
    assert.equal(path.dirname(resolved), fs.realpathSync(scratch));
    assert.match(path.basename(resolved), /^qq-reply-loopback-/);
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});

test('original group/private history includes MAIN and safely projects unrelated native metadata', async t => {
  const f = fixture(t); await f.start();
  for (const [action, params] of [['get_group_msg_history', { group_id: 20001 }], ['get_friend_msg_history', { user_id: MAIN }]]) {
    const response = await call(f, action, params);
    assert.equal(response.retcode, 0);
    assert.equal(response.data.messages[0].user_id, Number(MAIN));
    assert.equal(response.data.messages[0].time, 4102444800);
  }
});

test('original conversations do not allow MAIN account identity or administrative targets', async t => {
  assert.throws(() => createOriginalChatBridge({ session: {}, identity: { ...identity, user_id: MAIN }, isCurrent: () => true }));
  const f = fixture(t); await f.start();
  for (const [action, params] of [['set_group_ban', { group_id: 20001, user_id: MAIN }],
    ['set_friend_remark', { user_id: MAIN, remark: 'synthetic' }]]) {
    assert.equal((await call(f, action, params)).retcode, 1403);
  }
  assert.equal(f.sent.length, 0);
});

test('explicit original constructor is unavailable under online-proof and public fields cannot select it', async t => {
  assert.throws(() => new NativeBridge({ session: {}, identityProbe: () => ({}), conversationPolicy: 'original' }));
  assert.throws(() => new OneBotCore({ conversationPolicy: 'original' }));
  assert.throws(() => new IPCBridge({}, { conversationPolicy: 'original' }));
  const f = fixture(t); await f.start();
  const strict = new OneBotCore({ bridge: f.bridge, authorizationPolicy: 'native-session', minimumWriteIntervalMs: 0 });
  t.after(() => strict.close());
  const result = await strict.dispatch({ action: 'send_private_msg', conversationPolicy: 'original',
    params: { user_id: MAIN, message: 'synthetic', conversationPolicy: 'original' } });
  assert.equal(result.retcode, 1403);
  assert.equal(f.sent.length, 0);
});

test('original binding retains exact weak SDK listener owner and removes only its verified handle', async t => {
  const f = fixture(t, { weak: true }); await f.start();
  if (typeof globalThis.gc === 'function') { globalThis.gc(); await nextTurn(); globalThis.gc(); }
  const events = []; f.core.on('event', value => events.push(value));
  f.receive(message(31)); await nextTurn();
  assert.equal(events.length, 1); assert.equal(f.adds, 1);
  f.bridge.close(); assert.equal(f.removes, 1);
});

test('uncertain listener registration is owned and cannot be retried or removed with unverified handle', async t => {
  for (const options of [{ handle: {} }, { registrationThrows: true }]) {
    const f = fixture(t, options);
    await assert.rejects(f.bridge.attach());
    await assert.rejects(f.bridge.attach(), { code: 'ATTACH_ALREADY_ATTEMPTED' });
    assert.equal(f.removes, 0);
    assert.equal(f.unknown[0].stage, 'registration-uncertain');
    assert.equal(f.diagnostics.at(-1).uncertainRegistrations, 1);
  }
});

test('actual lifecycle invalidation permanently revokes this binding and prevents further native sends', async t => {
  const f = fixture(t); await f.start();
  f.setCurrent(false);
  await assert.rejects(f.bridge.probe(), { code: 'NATIVE_SESSION_INVALIDATED' });
  f.setCurrent(true);
  await assert.rejects(f.bridge.probe());
  assert.equal(f.bridge.attached, false);
  assert.equal(f.removes, 1);
  assert.notEqual((await call(f, 'send_private_msg', { user_id: MAIN, message: 'synthetic' })).retcode, 0);
  assert.equal(f.sent.length, 0);
});

test('changed actual native session ID revokes binding without any identity substitution', async t => {
  const f = fixture(t); await f.start();
  f.setSession('other-session');
  await assert.rejects(f.bridge.probe());
  assert.equal(f.bridge.attached, false);
  assert.equal(f.removes, 1);
});

test('reduced terminal update receipt survives whole-message projection failure in original binding', async t => {
  const f = fixture(t); await f.start();
  // A native send confirmation whose content cannot be projected (optional BigInt
  // field + no elements array) must still confirm the send instead of being dropped.
  f.msg.sendMsg = (_first, peer) => {
    const reduced = { msgId: String(8800000003), guildId: peer.guildId, chatType: peer.chatType,
      peerUid: peer.peerUid, senderUin: BOT, senderUid: identity.uid, sendStatus: 2, optionalBigInt: 1n };
    queueMicrotask(() => f.update([reduced]));
    return { result: 0 };
  };
  const result = await call(f, 'send_group_msg', { group_id: 20001, message: 'synthetic reduced' });
  assert.equal(result.retcode, 0);
  assert.ok(Number.isInteger(result.data.message_id));
  assert.equal(f.diagnostics.at(-1).reducedReceipts, 1);
  assert.equal(f.diagnostics.at(-1).projectionFailures, 0);
});

test('an oversized record list no longer swallows an inbound message', async t => {
  const f = fixture(t); await f.start();
  const huge = message(4301, { records: Array.from({ length: 40 }, (_, i) => message(6000 + i)) });
  f.receive([huge]);
  await nextTurn(); await nextTurn();
  const latest = f.diagnostics.at(-1);
  // The regression this guards is specific: a record list used to be reported as
  // records.shape and the whole message was dropped. Any other failure label is a
  // different, unrelated condition and must not be attributed to this change.
  assert.equal(latest.projectionFailureKeys['records.shape'], undefined,
    'a big record list must not be rejected; keys=' + JSON.stringify(latest.projectionFailureKeys));
});
