import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeBridge } from '../src/bridge/native-bridge.mjs';
import { OneBotCore } from '../src/core.mjs';
import { BOT_UIN, OWNER_UIN } from '../src/config/account.mjs';
import { validateParams } from '../src/actions.mjs';

const action = 'search_local_msgs';
const scoped = { keyword: ' Find ', group_id: '20001' };
const direct = { keyword: 'find', user_id: 10001 };
const globalQuery = { keyword: 'find' };
const raw = (msgId, content = 'FIND', overrides = {}) => ({
  msgId, msgSeq: msgId, msgTime: '1700000000', chatType: 2, peerUid: '20001', senderUin: '10001',
  elements: [{ elementType: 1, textElement: { content } }], ...overrides,
});
async function fixture(t) {
  const calls = [], state = { page: { result: 0, msgList: [] }, sessionId: 'synthetic-search' };
  const msg = { addKernelMsgListener: () => 1, removeKernelMsgListener() {},
    queryMsgsWithFilterEx(...args) { calls.push(['page', ...args]); return state.page; } };
  const search = { searchMsgWithKeywords(...args) { calls.push(['global', ...args]); return state.page; } };
  const group = { getUidByUins([uin]) { calls.push(['uid', uin]); return { errCode: 0, uids: new Map([[uin, 'u_friend']]) }; } };
  const bridge = new NativeBridge({ session: { getMsgService: () => msg, getSearchService: () => search, getGroupService: () => group },
    identityProbe: async () => ({ user_id: BOT_UIN, uid: 'u_self', online: true, sessionId: state.sessionId }) });
  await bridge.attach();
  const core = new OneBotCore({ bridge, readOnly: true });
  t.after(() => { core.close(); bridge.detach(); });
  const call = params => core.dispatch({ action, params });
  return { call, state, msg, search, group, bridge, calls };
}

test('search normalizes one bounded page and never widens invalid filters', async t => {
  const f = await fixture(t);
  assert.deepEqual(validateParams(action, scoped), { keyword: 'Find', count: 20, group_id: 20001 });
  for (const bad of [{ user_id: 10001 }, { group_id: null }, { group_id: ['20001'] }, { group_id: undefined },
    { keyword: '  ' }, { keyword: 'a'.repeat(201) }, { groupId: 20001 }, ...[null, 0, 101, 1.1, true, '01', [1]].map(count => ({ count }))])
    assert.equal((await f.call({ ...scoped, ...bad })).retcode, 1400);
  assert.deepEqual(f.calls, []);
});

test('no fallback in either direction, absent private resolver or protected peer submits nothing', async t => {
  const f = await fixture(t);
  assert.equal((await f.call({ ...direct, user_id: OWNER_UIN })).retcode, 1403);
  delete f.group.getUidByUins;
  assert.equal((await f.call(direct)).retcode, 1404);
  const global = f.search.searchMsgWithKeywords;
  delete f.search.searchMsgWithKeywords;
  assert.equal((await f.call(globalQuery)).retcode, 1404);
  f.search.searchMsgWithKeywords = global;
  delete f.msg.queryMsgsWithFilterEx;
  for (const req of [scoped, direct]) assert.equal((await f.call(req)).retcode, 1404);
  assert.deepEqual(f.calls, []);
  delete f.search.searchMsgWithKeywords;
  assert(!f.bridge.capabilities().includes(action));
});

test('explicit global and scoped searches distinguish rejection, malformed pages and genuine empty lists', async t => {
  const f = await fixture(t);
  for (const req of [scoped, globalQuery]) {
    for (const [page, rc] of [[null, 1502], [{ result: 0 }, 1502], [{ msgList: [] }, 1502],
      [{ result: 7, errMsg: 'PRIVATE', msgList: [] }, 1500], [{ result: 0, errCode: 8, msgList: [] }, 1500],
      [{ result: 0, msgList: [null] }, 1502], [{ result: 0, msgList: [raw('1'), raw('2')] }, 1502],
      [{ result: 0, msgList: [] }, 0]]) {
      f.state.page = page;
      const result = await f.call({ ...req, count: '1' });
      assert.equal(result.retcode, rc);
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
      if (!rc) assert.deepEqual(result.data, req === scoped ? { messages: [], total: 0 } : { results: page });
    }
  }
  assert.equal(f.calls.length, 16);
  assert.deepEqual(f.calls.at(-1), ['global', 'find', 1]);
});

test('group page returns and indexes only text hits, not skipped senders or nonmatching forwards', async t => {
  const f = await fixture(t), next = f.bridge.messages.next;
  const miss = raw('1', 'other');
  miss.elements.push({ elementType: 16, multiForwardMsgElement: { resId: 'unused' } });
  f.state.page.msgList = [miss, raw('2'), raw('3', 'find', { senderUin: OWNER_UIN })];
  const result = await f.call({ ...scoped, count: '3' });
  assert.equal(result.retcode, 0);
  assert.equal(result.data.total, 1);
  assert.deepEqual(result.data.messages.map(m => m.message_id), [next]);
  assert.equal(f.bridge.messages.get(next).msgId, '2');
  assert.equal(f.bridge.messages.byId.size, 1);
  assert.equal(f.bridge.forwards.size, 0);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].slice(0, 4), ['page', '0', '0', '0']);
  assert.deepEqual(f.calls[0][4].chatInfo, { chatType: 2, peerUid: '20001', guildId: '' });
  assert.equal(f.calls[0][4].pageLimit, 3);
});

test('wrong conversation, duplicates and malformed rows reject the whole page without publishing IDs', async t => {
  const f = await fixture(t), next = f.bridge.messages.next;
  const hit = raw('1');
  hit.elements.push({ elementType: 16, multiForwardMsgElement: { resId: 'unused' } });
  for (const bad of [{ peerUid: '20002' }, { chatType: 1 }, { peerUin: '20002' }, { msgId: '1' },
    { elements: [{ elementType: 1 }] }, { msgTime: null }, { elements: [] }]) {
    f.state.page.msgList = [hit, raw('2', 'miss', bad)];
    assert.equal((await f.call(scoped)).retcode, 1502);
  }
  assert.equal(f.bridge.messages.next, next);
  assert.equal(f.bridge.messages.byId.size, 0);
  assert.equal(f.bridge.forwards.size, 0);
});

test('private page binds resolved UID, UIN and inbound/outbound sender', async t => {
  const f = await fixture(t), peer = { chatType: 1, peerUid: 'u_friend', peerUin: '10001' };
  for (const bad of [{ peerUid: 'u_other' }, { peerUin: '10002' }, { senderUin: '10002' }]) {
    f.state.page.msgList = [raw('1', 'find', { ...peer, ...bad })];
    assert.equal((await f.call(direct)).retcode, 1502);
  }
  f.state.page.msgList = [raw('1', 'find', peer), raw('2', 'find', { ...peer, senderUin: BOT_UIN })];
  assert.equal((await f.call(direct)).data.total, 2);
  assert.deepEqual(f.calls.at(-2), ['uid', '10001']);
  assert.equal(f.calls.at(-1)[4].chatInfo.peerUid, 'u_friend');
});

test('failed projection rolls back forward handles, new IDs and prior entries', async t => {
  const f = await fixture(t);
  const prior = raw('9', 'keep'), id = f.bridge.messages.put(prior), next = f.bridge.messages.next;
  const hit = raw('1');
  hit.elements.push({ elementType: 16, multiForwardMsgElement: { resId: 'unused' } });
  for (const bad of [{ senderUin: '10002' }, { sendNickName: 10 }]) {
    f.state.page.msgList = [hit, raw('9', 'find', bad)];
    assert.equal((await f.call(scoped)).retcode, 1502);
    assert.deepEqual(f.bridge.messages.get(id), prior);
    assert.equal(f.bridge.messages.next, next);
    assert.equal(f.bridge.forwards.size, 0);
  }
});

test('session change while reading cannot publish a stale page', async t => {
  const f = await fixture(t);
  f.msg.queryMsgsWithFilterEx = () => { f.state.sessionId = 'other'; return { result: 0, msgList: [raw('1')] }; };
  await assert.rejects(f.bridge.call(action, scoped), { code: 'STALE_SESSION' });
  assert.equal(f.bridge.messages.byId.size, 0);
});
