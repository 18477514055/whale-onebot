import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeBridge } from '../src/bridge/native-bridge.mjs';
import { OneBotCore } from '../src/core.mjs';
import { BOT_UIN, OWNER_UIN } from '../src/config/account.mjs';

const pokes = ['send_poke', 'group_poke', 'friend_poke'];
const user_id = 10001, group_id = 20001;

async function fixture(t, { uid = 'u_self', original = false, ...options } = {}) {
  let listener, seq = 100;
  const calls = [], reads = [], builds = [], sends = [];
  const identity = { user_id: BOT_UIN, uid, online: true, authenticated: true, sessionAuthorized: true, sessionId: 'fixture-a' };
  const group = {
    getUidByUins: ([uin]) => ({ errCode: 0, uids: new Map([[uin, 'u_' + uin]]) }),
  };
  const msg = {
    addKernelMsgListener(value) { listener = value; return 1; }, removeKernelMsgListener() {},
    sendNudge(param) { calls.push(param); return { result: 0 }; },
    setMsgRead(peer) { reads.push(peer); return { result: 0 }; },
    buildMultiForwardMsg(input) {
      builds.push(input);
      return { result: 0, rspInfo: { elements: [{ elementType: 16, multiForwardMsgElement: { resId: 'fixture' } }] } };
    },
    generateMsgUniqueId() { return String(++seq); },
    sendMsg(id, peer, elements) {
      sends.push(peer);
      listener.onMsgInfoListUpdate([{ ...peer, elements, sendStatus: 2, senderUin: BOT_UIN,
        msgId: String(++seq), msgSeq: '42', msgTime: '1700000001' }]);
      return { result: 0 };
    },
  };
  const policy = original ? { authorizationPolicy: 'native-session', conversationPolicy: 'original' } : {};
  const bridge = new NativeBridge({ ...policy, experimentalNudge:true, identityProbe: async () => identity,
    session: { getMsgService: () => msg, getGroupService: () => group, getSessionId: () => identity.sessionId } });
  await bridge.attach();
  const core = new OneBotCore({ bridge, minimumWriteIntervalMs: 0, ...policy, ...options });
  t.after(() => { core.close(); bridge.detach(); });
  const call = (action, params) => core.dispatch({ action, params });
  assert.equal((await call('get_login_info')).retcode, 0);
  const supported = async () => (await call('get_supported_actions')).data.filter(x => pokes.includes(x)).sort();
  const index = (overrides = {}) => bridge.messages.put({ msgId: '90071992547409931', msgSeq: '51',
    chatType: 2, peerUid: String(group_id), senderUin: String(user_id), ...overrides });
  return { bridge, core, msg, group, identity, calls, reads, builds, sends, call, supported, index };
}

test('group reactions verify the original group before lookup and share the emoji write budget', async t => {
  const f = await fixture(t, {lightStateMaxPerMinute: 2});
  const submitted = [];
  const { msg } = f;
  const supported = async () => (await f.call('get_supported_actions')).data.includes('set_group_reaction');
  assert.equal(await supported(), false);
  const record = { msgId:'187654321', chatType:2, peerUid:String(group_id), senderUin:String(user_id), msgSeq:'9007199254740993' };
  let queries = 0;
  msg.getMsgsByMsgId = () => { queries++; return { result:0, msgList:[record] }; };
  msg.setMsgEmojiLikes = (...args) => { submitted.push(args); return {result:0}; };
  assert.equal(await supported(), true);
  const message_id = f.index(record);
  const p = { message_id, code:'128077' };
  for (const bad of [{code:'0'}, {is_set:'maybe'}, {emoji_id:4}, {group_id:null}])
    assert.equal((await f.call('set_group_reaction', {...p,...bad})).retcode,1400);
  await assert.rejects(f.bridge.call('set_group_reaction', {...p,group_id:group_id+1}), {code:'INVALID_PARAMS'});
  assert.equal(queries,0);
  assert.equal((await f.call('set_group_reaction', {...p,group_id})).retcode,0);
  assert.equal((await f.call('set_group_reaction', {...p,is_set:'false'})).retcode,0);
  assert.equal((await f.call('set_msg_emoji_like', {message_id,emoji_id:'4'})).retcode,1429);
  assert.deepEqual(submitted.map(([peer,...rest])=>[peer.peerUid,...rest]),[true,false].map(set=>[String(group_id),record.msgSeq,'128077','2',set]));
});

test('all three poke capabilities need an attached identity with UID, mapping and nudge', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.supported(), [...pokes].sort());
  const map = f.group.getUidByUins;
  delete f.group.getUidByUins;
  assert.deepEqual(await f.supported(), []);
  assert.equal((await f.call('send_poke', { user_id })).retcode, 1404);
  f.group.getUidByUins = map;
  delete f.msg.sendNudge;
  assert.deepEqual(await f.supported(), []);
  const missing = await fixture(t, { uid: null });
  assert.deepEqual(await missing.supported(), []);
  f.bridge.detach();
  assert.deepEqual(await f.supported(), []);
});

test('send_poke routes once, keeps original policy and shares pacing with old names', async t => {
  const f = await fixture(t, { globalMaxPerMinute: 2 });
  assert.deepEqual(await f.call('send_poke', { user_id, target_id: String(user_id), group_id: String(group_id) }),
    { status: 'ok', retcode: 0, data: null });
  assert.equal((await f.call('send_poke', { user_id })).retcode, 0);
  assert.equal((await f.call('friend_poke', { user_id })).retcode, 1429);
  assert.deepEqual(f.calls, [{ receiverUid: 'u_10001', callerUid: 'u_self', confId: '20001' },
    { receiverUid: 'u_10001', callerUid: 'u_self' }]);
  const original = await fixture(t, { original: true });
  for (const name of ['friend_poke', 'send_poke']) assert.equal((await original.call(name, { user_id: OWNER_UIN })).retcode, 0);
  original.core.setRiskDefenseLevel('red');
  assert.equal((await original.call('send_poke', { user_id })).retcode, 1429);
  assert.equal(original.calls.length, 2);
});

test('invalid, ambiguous and protected poke targets never reach the native method or queue', async t => {
  const f = await fixture(t);
  for (const name of pokes) {
    const destination = name === 'group_poke' ? { group_id } : {};
    const conflict = { ...destination, user_id, target_id: 10002 };
    assert.equal((await f.call(name, conflict)).retcode, 1400);
    await assert.rejects(f.bridge.call(name, conflict), { code: 'INVALID_PARAMS' });
    assert.equal((await f.call(name, { ...destination, user_id: OWNER_UIN })).retcode, 1403);
  }
  for (const params of [{ target_id: user_id }, { user_id: [user_id] }, { user_id, target_id: null },
    { user_id, group_id: null }, { user_id, group_id: '0' }, { user_id, group_id: [group_id] },
    { user_id, group_id: Number.MAX_SAFE_INTEGER + 1 }, { user_id, message_type: 'group' }])
    assert.equal((await f.call('send_poke', params)).retcode, 1400);
  assert.equal((await f.call('friend_poke', { user_id, group_id })).retcode, 1400);
  assert.equal((await f.call('group_poke', { user_id })).retcode, 1400);
  for (const suffix of ['_async', '_rate_limited']) {
    assert.equal((await f.call('send_poke' + suffix, { user_id, target_id: 10002 })).retcode, 1400);
    assert.equal((await f.call('send_poke' + suffix, { user_id: OWNER_UIN })).retcode, 1403);
  }
  assert.equal(f.core.metrics.rateAccepted + f.core.metrics.asyncAccepted, 0);
  assert.deepEqual(f.calls, []);
});

test('read-only service excludes all poke names and rejects compatible writes', async t => {
  const f = await fixture(t, { readOnly: true });
  assert.deepEqual(await f.supported(), []);
  for (const name of [...pokes, 'mark_group_msg_as_read', 'send_forward_msg'])
    assert.equal((await f.call(name, { user_id })).retcode, 1403);
  assert.deepEqual(f.calls, []);
});

test('mapping failure, explicit rejection and session change are not provisional acknowledgments', async t => {
  const f = await fixture(t);
  f.msg.sendNudge = p => { f.calls.push(p); return { result: 5 }; };
  assert.equal((await f.call('send_poke', { user_id })).retcode, 1500);
  f.group.getUidByUins = () => ({ errCode: 0, uids: new Map() });
  assert.equal((await f.call('send_poke', { user_id })).retcode, 1404);
  f.group.getUidByUins = ([uin]) => {
    f.identity.sessionId = 'fixture-b';
    return { errCode: 0, uids: new Map([[uin, 'u_user']]) };
  };
  assert.equal((await f.call('send_poke', { user_id })).retcode, 1503);
  assert.equal(f.calls.length, 1);
  assert.equal(f.bridge.stats.nudgeProvisionalAcks, 0);
});

test('deadline before nudge invocation is not success; after invocation never retry or latch', async t => {
  const f = await fixture(t, { timeoutMs: 50, freezeOnUnknown: true });
  const map = f.group.getUidByUins;
  f.group.getUidByUins = () => new Promise(() => {});
  assert.equal((await f.call('send_poke', { user_id })).retcode, 1502);
  assert.equal(f.calls.length, 0);
  f.group.getUidByUins = map;
  f.msg.sendNudge = p => { f.calls.push(p); return new Promise(() => {}); };
  const result = await f.call('send_poke', { user_id });
  assert.equal(result.retcode, 1504);
  assert.equal(result.data, null);
  assert.equal(f.calls.length, 1);
  assert.equal(f.core.metrics.lastUnknownLatching, false);
});

test('indexed read hints compare the actual group or private peer, not the sender', async t => {
  const f = await fixture(t);
  const g = f.index(), p = f.index({ chatType: 1, peerUid: 'u_10001', senderUin: BOT_UIN });
  for (const [name, message_id, key, value] of [
    ['mark_msg_as_read', g, 'target_id', group_id], ['mark_group_msg_as_read', g, 'group_id', group_id],
    ['mark_msg_as_read', p, 'target_id', user_id], ['mark_private_msg_as_read', p, 'user_id', user_id],
  ]) {
    assert.equal((await f.call(name, { message_id, [key]: value + 1 })).retcode, 1400);
    assert.equal((await f.call(name, { message_id, [key]: String(value) })).retcode, 0);
  }
  assert.equal((await f.call('mark_msg_as_read', { target_id: group_id })).retcode, 1400);
  assert.equal((await f.call('mark_msg_as_read', { message_id: p, target_id: OWNER_UIN })).retcode, 1403);
  assert.equal((await f.call('mark_group_msg_as_read', { message_id: p, group_id })).retcode, 1400);
  assert.equal((await f.call('mark_msg_as_read', { message_id: g + 100, target_id: group_id })).retcode, 1404);
  assert.deepEqual(f.reads.map(peer => peer.peerUid), ['20001', '20001', 'u_10001', 'u_10001']);
});

test('singular forward message uses exactly the original indexed node pipeline and dedup key', async t => {
  const f = await fixture(t, { dedupMaxTargets: 3 });
  const message = [{ type: 'node', data: { id: f.index() } }];
  for (const [action, peer] of [['send_forward_msg', { group_id }], ['send_group_forward_msg', { group_id: 20002 }],
    ['send_private_forward_msg', { user_id }]]) {
    const result = await f.call(action, { ...peer, message });
    assert.equal(result.retcode, 0);
    assert.ok(result.data.message_id > 0);
    assert.equal((await f.call(action, { ...peer, message, messages: message })).retcode, 1400);
  }
  assert.equal((await f.call('send_forward_msg', { group_id: 20003, messages: message })).retcode, 1429);
  assert.equal((await f.call('send_forward_msg', { group_id, message: [{ type: 'node', data: { content: 'x' } }] })).retcode, 1400);
  assert.equal(f.builds.length, 3);
  assert.deepEqual(f.sends.map(peer => peer.peerUid), ['20001', '20002', 'u_10001']);
});
