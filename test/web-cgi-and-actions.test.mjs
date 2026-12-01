import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebCgiClient, isValidQqDomain, computeBkn } from '../src/bridge/web-cgi.mjs';
import { NativeBridge } from '../src/bridge/native-bridge.mjs';
import { BOT_UIN } from '../src/config/account.mjs';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function makeBaseSession(overrides = {}) {
  const listeners = { msg: null, group: null };
  const msg = {
    addKernelMsgListener(l) { listeners.msg = l; return 1; },
    removeKernelMsgListener() {},
    sendMsg: async () => ({ result: 0 }),
    generateMsgUniqueId: () => '999000111',
    getMsgsByMsgId: async () => ({ result: 0, msgList: [] }),
    ...(overrides.msg || {}),
  };
  const group = {
    addKernelGroupListener(l) { listeners.group = l; return 2; },
    removeKernelGroupListener() {},
    getUidByUins: async (uins) => ({ errCode: 0, uids: new Map(uins.map((u) => [String(u), `u_${u}`])) }),
    getUinByUids: async (uids) => ({ errCode: 0, uins: new Map(uids.map((u) => [String(u), String(u).replace(/^u_/, '')])) }),
    ...(overrides.group || {}),
  };
  const session = {
    getSessionId: () => 'sess_test_1',
    getMsgService: () => msg,
    getGroupService: () => group,
    getBuddyService: () => ({}),
    getProfileService: () => ({}),
    getRichMediaService: () => overrides.richMedia,
    getTipOffService: () => overrides.tipOff,
    getTicketService: () => overrides.ticket,
    getSearchService: () => overrides.search,
    getAvatarService: () => overrides.avatar,
    getAppService: () => overrides.app,
  };
  return { session, listeners, msg, group };
}

async function attachBridge(sessionOverrides = {}) {
  const { session, listeners, msg, group } = makeBaseSession(sessionOverrides);
  const bridge = new NativeBridge({
    session,
    identityProbe: () => ({
      user_id: Number(BOT_UIN),
      uid: 'u_bot_self_123',
      sessionId: 'sess_test_1',
      authenticated: true,
      sessionAuthorized: true,
      online: true,
      online_known: true,
      nickname: 'TestBot',
    }),
    authorizationPolicy: 'native-session',
    conversationPolicy: 'original',
    timeoutMs: 3000,
  });
  await bridge.attach();
  return { bridge, session, listeners, msg, group };
}

test('isValidQqDomain and computeBkn enforce strict qq.com domain & GTK hash', () => {
  assert.equal(isValidQqDomain('qun.qq.com'), true);
  assert.equal(isValidQqDomain('user.qzone.qq.com'), true);
  assert.equal(isValidQqDomain('qq.com'), true);
  assert.equal(isValidQqDomain('evil.com'), false);
  assert.equal(isValidQqDomain('qq.com.evil.com'), false);
  assert.equal(isValidQqDomain('https://qun.qq.com'), false);
  assert.equal(isValidQqDomain('qun.qq.com:443'), false);
  assert.equal(computeBkn('@testSkey1'), computeBkn('@testSkey1'));
  assert.ok(computeBkn('@testSkey1') > 0);
});

test('WebCgiClient exchanges clientKey via ptlogin2 jump and serves group list / qzone / album without logging secrets', async () => {
  const seenUrls = [];
  const fakeFetch = async (url, init = {}) => {
    seenUrls.push(String(url));
    if (String(url).startsWith('https://ssl.ptlogin2.qq.com/jump')) {
      return {
        status: 302,
        headers: {
          get: (k) => k.toLowerCase() === 'location' ? 'https://ptlogin2.qun.qq.com/check_sig?sig=ok' : null,
          getSetCookie: () => [],
        },
        text: async () => '',
      };
    }
    if (String(url).startsWith('https://ptlogin2.qun.qq.com/check_sig')) {
      return {
        status: 302,
        headers: {
          get: () => null,
          getSetCookie: () => [
            'p_skey=SECRET_PSKEY_VALUE_123456; Path=/; Domain=.qq.com',
            'skey=@SECRET_SKEY_999; Path=/; Domain=.qq.com',
          ],
        },
        text: async () => '',
      };
    }
    if (String(url).includes('qun_mgr/get_group_list')) {
      return {
        status: 200,
        headers: { get: () => null, getSetCookie: () => [] },
        text: async () => JSON.stringify({
          ec: 0,
          create: [{ gc: 100001, gn: '测试自建群', cnt: 12, max: 200 }],
          manage: [],
          join: [{ gc: 100002, gn: '测试加入群', cnt: 88, max: 500 }],
        }),
      };
    }
    if (String(url).includes('emotion_cgi_msglist_v6')) {
      return {
        status: 200,
        headers: { get: () => null, getSetCookie: () => [] },
        text: async () => JSON.stringify({
          code: 0,
          total: 1,
          msglist: [{ tid: 'tid_1', uin: Number(BOT_UIN), name: 'Bot', content: '你好空间', created_time: 1700000000, cmtnum: 2 }],
        }),
      };
    }
    if (String(url).includes('emotion_cgi_publish_v6')) {
      return {
        status: 200,
        headers: { get: () => null, getSetCookie: () => [] },
        text: async () => JSON.stringify({ code: 0, tid: 'tid_new_99', now: 1700000123 }),
      };
    }
    if (String(url).includes('qun_list_album_v2')) {
      return {
        status: 200,
        headers: { get: () => null, getSetCookie: () => [] },
        text: async () => JSON.stringify({
          code: 0,
          data: { album: [{ id: 'alb_1', title: '群日常', desc: '', photocnt: 5, createtime: 1700000000 }] },
        }),
      };
    }
    return { status: 404, headers: { get: () => null, getSetCookie: () => [] }, text: async () => '{}' };
  };

  let ticketCalls = 0;
  const cgi = new WebCgiClient({
    getUin: () => BOT_UIN,
    getTipOff: () => ({}),
    getTicketService: () => ({
      forceFetchClientKey: async () => {
        ticketCalls += 1;
        return { result: 0, clientKey: 'SECRET_CLIENT_KEY_ABCDEFGHIJK', keyIndex: 19 };
      },
    }),
    fetchImpl: fakeFetch,
  });

  const c1 = await cgi.getCookies('qun.qq.com');
  assert.ok(c1.cookies.includes('p_skey=SECRET_PSKEY_VALUE_123456'));
  assert.equal(c1.bkn, computeBkn('SECRET_PSKEY_VALUE_123456'));
  // cached second call should not hit ticketService again
  const c2 = await cgi.getCookies('qun.qq.com');
  assert.equal(c2.cookies, c1.cookies);
  assert.equal(ticketCalls, 1);

  const groups = await cgi.getGroupList();
  assert.equal(groups.length, 2);
  assert.equal(groups[0].group_name, '测试自建群');
  assert.equal(groups[1].group_id, 100002);

  // Reject invalid domain
  await assert.rejects(() => cgi.getCookies('evil.example.com'), (e) => e.retcode === 1400);

  // Qzone & Album CGI
  const qzoneList = await cgi.getQzoneMsgList();
  assert.equal(qzoneList.total, 1);
  assert.equal(qzoneList.msglist[0].content, '你好空间');
  const pub = await cgi.sendQzoneMsg({ content: '测试动态' });
  assert.equal(pub.tid, 'tid_new_99');
  const alb = await cgi.getGroupAlbumList({ group_id: 100001 });
  assert.equal(alb.albums[0].album_id, 'alb_1');
});

test('NativeBridge exposes hook-free OCR, avatars, special title, group add request, essence list, and honesty 1404', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-nb-ext-'));
  const filePath = path.join(tmpDir, 'hello.txt');
  fs.writeFileSync(filePath, 'hello onebot file');

  let operated = null;
  let titleSet = null;
  let woke = [];
  const { bridge, listeners } = await attachBridge({
    app: {
      switchBackGround: async () => woke.push('bg'),
      switchForeGround: async () => woke.push('fg'),
      onLine: async () => woke.push('online'),
    },
    richMedia: {
      getScreenOCR: async (p) => {
        assert.ok(fs.existsSync(p));
        return { result: 0, ocrResult: { language: 'zh', textInfos: [{ text: '识别文字OK', confidence: 99 }] } };
      },
      getGroupFileInfo: async (code, fileId) => ({
        fileInfo: { downloadUrl: `https://qun.qq.com/dl/${code}/${fileId}` },
      }),
    },
    group: {
      getSingleScreenNotifies: async () => ({
        notifies: [{ seq: '777888', type: 1, status: 1, group: { groupCode: '888999' }, user1: { uid: 'u_555666' }, postscript: '我是测试' }],
      }),
      operateSysNotifyV2: async (_doubt, payload) => {
        operated = payload;
        return { result: 0 };
      },
      fetchGroupEssenceListV2: async () => ({
        msgList: [{ senderUin: '111222', senderNick: '张三', msgSeq: '42', msgRandom: '100', elements: [] }],
      }),
      setIdentityTitleInfo: async (arg) => {
        titleSet = arg;
        return { result: 0 };
      },
      listAllAIVoice: async () => ({
        result: 0,
        aiVoiceList: [{ character_id: 'lucy', character_name: '露西' }],
      }),
    },
    avatar: {
      getAvatarPathByUin: (u) => `/opt/whale/avatar/${u}.jpg`,
      getGroupAvatarPath: (g) => `/opt/whale/avatar/g_${g}.jpg`,
    },
    tipOff: {
      getPskey: async () => ({ domainPskeyMap: new Map([['qun.qq.com', 'PSKEY_TEST_1234567890']]) }),
    },
  });

  try {
    const caps = bridge.capabilities();
    for (const expected of [
      'get_cookies', 'get_credentials', 'get_csrf_token', 'get_group_list',
      'upload_group_file', 'upload_private_file', 'get_group_file_url',
      'set_group_add_request', 'get_essence_msg_list',
      'ocr_image', 'get_qq_avatar', 'get_group_avatar', 'get_ai_characters',
      'get_protocol_readiness', 'get_qzone_feeds', 'get_group_album_list',
    ]) {
      assert.ok(caps.includes(expected), `capability ${expected} should be advertised`);
    }
    // Unverified hook-dependent or uncalibrated actions must stay unadvertised -> 1404
    for (const unadvertised of ['set_group_sign', 'set_group_todo', 'send_group_ai_record', 'set_group_special_title']) {
      assert.equal(caps.includes(unadvertised), false);
    }

    // wakeSession
    const wakeRes = await bridge.wakeSession();
    assert.equal(wakeRes.awake, true);
    assert.ok(woke.includes('fg'));

    // readiness never leaks plaintext secret values
    const readiness = await bridge.call('get_protocol_readiness', {});
    assert.equal(readiness.tipOffPskey, true);
    assert.equal(JSON.stringify(readiness).includes('PSKEY_TEST'), false);

    // OCR base64 + temp cleanup
    const ocr = await bridge.call('ocr_image', { image: `base64://${PNG_1X1.toString('base64')}` });
    assert.equal(ocr.texts[0].text, '识别文字OK');

    // File URL
    const furl = await bridge.call('get_group_file_url', { group_id: 888999, file_id: '/file-abc' });
    assert.equal(furl.url, 'https://qun.qq.com/dl/888999//file-abc');

    // Group request system msgs -> flag -> set_group_add_request
    const sys = await bridge.call('get_group_system_msg', { count: 10 });
    assert.equal(sys.notifies[0].flag, '777888|888999|1');
    await bridge.call('set_group_add_request', { flag: sys.notifies[0].flag, approve: true });
    assert.equal(operated.operateType, 1);
    assert.equal(operated.targetMsg.groupCode, '888999');

    // Real-time notify callback updates request map too
    listeners.group.onGroupNotifiesUpdated([{ seq: '999000', type: 2, status: 1, group: { groupCode: '888999' }, user1: { uid: 'u_555666' }, postscript: '邀请' }]);
    await bridge.call('set_group_add_request', { flag: '999000', approve: false, reason: '谢绝' });
    assert.equal(operated.operateType, 2);
    assert.equal(operated.targetMsg.postscript, '谢绝');

    // Essence + Avatars + AI characters
    const ess = await bridge.call('get_essence_msg_list', { group_id: 888999 });
    assert.equal(ess[0].sender_nick, '张三');

    await assert.rejects(() => bridge.call('set_group_special_title', { group_id: 888999, user_id: 555666, special_title: '测试头衔' }), { code: 'UNSUPPORTED' });

    const ua = await bridge.call('get_qq_avatar', { user_id: 555666 });
    assert.match(ua.url, /q\.qlogo\.cn\/headimg_dl\?dst_uin=555666/);
    assert.equal(ua.local_path, '/opt/whale/avatar/555666.jpg');

    const ga = await bridge.call('get_group_avatar', { group_id: 888999 });
    assert.match(ga.url, /p\.qlogo\.cn\/gh\/888999\/888999/);

    const ai = await bridge.call('get_ai_characters', { group_id: 888999 });
    assert.equal(ai.characters[0].character_id, 'lucy');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    bridge.detach();
  }
});
