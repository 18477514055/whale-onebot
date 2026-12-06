import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';

import { OneBotCore } from '../src/core.mjs';
import { BOT_UIN } from '../src/config/account.mjs';
import { readForwardMessages } from '../input/agent-app/src/onebot/forward-reader.js';
import { extractMediaFromSegments } from '../input/agent-app/src/onebot/onebot.js';
import { createLocalDnsLookup } from '../input/agent-app/src/llm/local-dns.js';
import { resolveRecordUrl, resolveVideoLocalPath } from '../input/agent-app/src/tools/audio-transcribe.js';

function createStubBridge(handler) {
  const bridge = new EventEmitter();
  bridge.identity = {
    user_id: Number(BOT_UIN), nickname: 'Bot', online: true, online_known: true,
    sessionId: 'sess-1', uid: 'u_bot', authorization: 'native-session'
  };
  bridge.capabilities = () => [
    'get_login_info', 'get_status', 'send_group_msg', 'set_msg_emoji_like',
    'get_message_videos', 'get_message_images', 'get_msg', 'get_image', 'get_record', 'get_file'
  ];
  bridge.probe = async () => bridge.identity;
  bridge.call = async (action, params, opts) => handler(action, params, opts);
  return bridge;
}

test('OneBotCore: set_msg_emoji_like 走轻状态桶不占主发信 120/hr 配额，且媒体读超时护栏生效', async (t) => {
  const calls = [];
  const bridge = createStubBridge(async (action) => {
    calls.push(action);
    return { message_id: calls.length };
  });
  let now = 1_700_000_000_000;
  const core = new OneBotCore({
    bridge,
    clock: () => now,
    minimumWriteIntervalMs: 1000,
    globalMaxPerMinute: 2,
    globalMaxPerHour: 2,
    lightStateMaxPerMinute: 10,
    maxWritePaceWaitMs: 0,
  });
  t.after(() => core.close());

  // 连续 4 次贴表情回应，绝不能吃掉全局 2/hr 的主发信配额
  for (let i = 0; i < 4; i++) {
    const r = await core.dispatch({ action: 'set_msg_emoji_like', params: { message_id: 100 + i, emoji_id: '4', set: true } });
    assert.equal(r.retcode, 0, `emoji like #${i} should succeed`);
  }
  now += 2000;
  const msg1 = await core.dispatch({ action: 'send_group_msg', params: { group_id: 123456, message: 'hi-1' } });
  assert.equal(msg1.retcode, 0);
  now += 2000;
  const msg2 = await core.dispatch({ action: 'send_group_msg', params: { group_id: 123456, message: 'hi-2' } });
  assert.equal(msg2.retcode, 0);
  now += 2000;
  const msg3 = await core.dispatch({ action: 'send_group_msg', params: { group_id: 123456, message: 'hi-3' } });
  assert.equal(msg3.retcode, 1429);

  // 核对 core.mjs 中读侧媒体超时护栏源码存在
  const coreSrc = fs.readFileSync(new URL('../src/protocol/core.mjs', import.meta.url), 'utf8');
  assert.match(coreSrc, /MEDIA_VIDEO_READ_ACTIONS/);
  assert.match(coreSrc, /Math\.max\(this\.timeoutMs,\s*45000\)/);
  assert.match(coreSrc, /Math\.max\(this\.timeoutMs,\s*25000\)/);
});

test('forward-reader: 兼容 Whale OneBot 单数 { message } 与标准复数 { messages }', async () => {
  const fakeOnebotSingle = {
    async call(action) {
      if (action === 'get_forward_msg') return { message: [{ type: 'node', data: { nickname: 'A', content: [] } }] };
      return null;
    }
  };
  const nodesSingle = await readForwardMessages(fakeOnebotSingle, 999, [{ type: 'forward', data: { id: 'res-1' } }]);
  assert.equal(nodesSingle.length, 1);

  const fakeOnebotPlural = {
    async call(action) {
      if (action === 'get_forward_msg') return { messages: [{ type: 'node', data: { nickname: 'B', content: [] } }] };
      return null;
    }
  };
  const nodesPlural = await readForwardMessages(fakeOnebotPlural, 999, [{ type: 'forward', data: { id: 'res-2' } }]);
  assert.equal(nodesPlural.length, 1);
});

test('onebot extractMediaFromSegments: 保留 image/video/record/file 本地落盘 path', () => {
  const media = extractMediaFromSegments([
    { type: 'image', data: { file: 'a.jpg', url: 'https://gchat.qpic.cn/x', path: '/tmp/a.jpg' } },
    { type: 'video', data: { file: 'b.mp4', path: '/tmp/b.mp4' } },
    { type: 'record', data: { file: 'c.silk', path: '/tmp/c.silk' } },
    { type: 'file', data: { name: 'd.mp4', file_id: 'f1', path: '/tmp/d.mp4' } },
  ]);
  const img = media.find((m) => m.kind === 'image');
  const vid = media.find((m) => m.kind === 'video' && m.file === 'b.mp4');
  const rec = media.find((m) => m.kind === 'audio' && m.file === 'c.silk');
  const fileVid = media.find((m) => m.kind === 'video' && m.file === 'd.mp4');
  assert.equal(img?.path, '/tmp/a.jpg');
  assert.equal(vid?.path, '/tmp/b.mp4');
  assert.equal(rec?.path, '/tmp/c.silk');
  assert.equal(fileVid?.path, '/tmp/d.mp4');
});

test('local-dns: IPv4 地址永远排在 IPv6 之前且关闭 verbatim', async () => {
  let receivedOpts = null;
  const lookup = createLocalDnsLookup({
    lookup: async (_host, opts) => {
      receivedOpts = opts;
      return [
        { address: '2606:4700::6812:a42', family: 6 },
        { address: '104.18.10.66', family: 4 },
      ];
    }
  });
  const res = await lookup('gchat.qpic.cn');
  assert.equal(receivedOpts?.verbatim, false);
  assert.equal(res[0].family, 4);
  assert.equal(res[0].address, '104.18.10.66');
  assert.equal(res[1].family, 6);
});

test('audio-transcribe: resolveRecordUrl 与 resolveVideoLocalPath 支持同容器本地绝对路径', async () => {
  const recPath = await resolveRecordUrl({
    onebot: { call: async () => ({ file: '/opt/whale/qq-state/voice.silk' }) }
  }, { name: 'voice.silk' });
  assert.equal(recPath, '/opt/whale/qq-state/voice.silk');

  const vidPath = await resolveVideoLocalPath({
    onebot: {
      call: async (action, params) => {
        assert.equal(action, 'get_message_videos');
        assert.equal(params.message_id, 42);
        return { videos: [{ file: 'v.mp4', path: '/opt/whale/qq-state/v.mp4' }] };
      }
    }
  }, 42);
  assert.equal(vidPath, '/opt/whale/qq-state/v.mp4');
});

test('源码关键护栏核验: tpad 补帧 / rememberRichMediaDownload 校验 / findReply 类型兼容 / llm 降级剥图', () => {
  const dsSrc = fs.readFileSync(new URL('../input/agent-app/src/tools/image-downsample.js', import.meta.url), 'utf8');
  assert.match(dsSrc, /export async function convertLocalVideoToFrameStrip/);
  assert.match(dsSrc, /tpad=stop_mode=clone:stop=3,tile=2x2/);
  assert.match(dsSrc, /if \(probed >= 2\)/);

  const nbSrc = fs.readFileSync(new URL('../src/bridge/native-bridge.mjs', import.meta.url), 'utf8');
  assert.match(nbSrc, /3:\s*\['fileElement',\s*\['fileName',\s*'fileSize',\s*'fileUuid',\s*'filePath'\]\]/);
  assert.match(nbSrc, /typeof done\.result === 'number' && done\.result !== 0/);
  assert.match(nbSrc, /String\(supplied\) !== String\(expected \?\? ''\)/);

  const llmSrc = fs.readFileSync(new URL('../input/agent-app/src/llm/llm.js', import.meta.url), 'utf8');
  assert.match(llmSrc, /downgradeImagesForTextOnlyModel/);
  assert.match(llmSrc, /verdict !== 'no-vision'/);
});
