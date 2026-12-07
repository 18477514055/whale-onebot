import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { OneBotCore } from '../src/core.mjs';
import { WebCgiClient, buildDesktopCgiUa } from '../src/bridge/web-cgi.mjs';
import { parseRawQqHealth } from '../linux/web-ui/src/utils/qqHealth.js';
import { buildOneLineInstallCommand, DEFAULT_LINUX_RELEASE_BASE, LINUX_SHELL_VERSION } from '../desktop/deploy/ssh-deployer.mjs';
import { openManualQrRequests } from '../android/health/manual-qr-request.mjs';
import { BOT_UIN } from '../src/config/account.mjs';

class MockBridge extends EventEmitter {
  constructor() {
    super();
    this.calls = [];
    this.session = {
      bgCount: 0,
      fgCount: 0,
      switchToBackGround() { this.bgCount += 1; },
      switchToFront() { this.fgCount += 1; }
    };
  }
  capabilities() {
    return [
      'send_group_msg', 'send_private_msg', 'send_group_forward_msg',
      'mark_msg_as_read', 'set_online_status', 'set_input_status',
      'set_group_kick_members', 'set_group_special_title', 'get_login_info'
    ];
  }
  async probe() {
    return {
      user_id: Number(BOT_UIN), nickname: 'Bot', online: true, online_known: true,
      sessionId: 's-1', uid: 'u_bot', authorization: 'native-session'
    };
  }
  async call(action, params) {
    this.calls.push({ action, params, at: Date.now() });
    return { message_id: this.calls.length };
  }
}

test('R1: mark_msg_as_read / set_online_status / set_input_status 不占全局发信配额，不饿死 send_group_msg', async (t) => {
  let now = 1000;
  const bridge = new MockBridge();
  const core = new OneBotCore({
    bridge,
    clock: () => now,
    minimumWriteIntervalMs: 850,
    globalMaxPerMinute: 3,
    lightStateMaxPerMinute: 60
  });
  t.after(() => core.close());

  for (let i = 0; i < 20; i++) {
    const r = await core.dispatch({ action: 'mark_msg_as_read', params: { message_id: String(1000 + i) } });
    assert.equal(r.retcode, 0, `第 ${i + 1} 次已读应成功`);
  }
  assert.equal((await core.dispatch({ action: 'set_online_status', params: { status: 30 } })).retcode, 0);
  assert.equal((await core.dispatch({ action: 'set_input_status', params: { user_id: 200001 } })).retcode, 0);

  // 紧接着立即发消息：不能被已读回执占光 3/min 配额，也不能被 #lastWrite 拦成 1429
  const sendRes = await core.dispatch({ action: 'send_group_msg', params: { group_id: 900001, message: '正常回复消息' } });
  assert.equal(sendRes.retcode, 0);
});

test('R2: 跨群并发发信撞抖动窗自动平滑排队等待而非直接 1429 拒发', async (t) => {
  const bridge = new MockBridge();
  const core = new OneBotCore({
    bridge,
    minimumWriteIntervalMs: 80,
    writeJitterMaxMs: 0,
    maxWritePaceWaitMs: 2000
  });
  t.after(() => core.close());

  const [r1, r2] = await Promise.all([
    core.dispatch({ action: 'send_group_msg', params: { group_id: 900001, message: '群1消息内容' } }),
    core.dispatch({ action: 'send_group_msg', params: { group_id: 900002, message: '群2不同消息内容' } })
  ]);
  assert.equal(r1.retcode, 0);
  assert.equal(r2.retcode, 0, '跨群第二条应平滑等待通过而非 1429');
  assert.ok(bridge.calls[1].at - bridge.calls[0].at >= 60, '两条发送应间隔最小抖动窗');
});

test('R3: HIGH_RISK_WRITE_ACTIONS 拦截批量踢人与头衔设置；图片/转发跨群去重与 setRateScale 生效', async (t) => {
  let now = 10_000;
  const bridge = new MockBridge();
  const core = new OneBotCore({
    bridge,
    clock: () => now,
    minimumWriteIntervalMs: 100,
    globalMaxPerMinute: 10,
    highRiskWriteMinGapMs: 3000,
    highRiskDailyCap: 20,
    dedupWindowMs: 600_000,
    dedupMaxTargets: 1
  });
  t.after(() => core.close());

  // 1) 批量踢人进入高危节流
  assert.equal((await core.dispatch({ action: 'set_group_kick_members', params: { group_id: 900001, user_ids: [111, 222] } })).retcode, 0);
  now += 500;
  const kick2 = await core.dispatch({ action: 'set_group_kick_members', params: { group_id: 900002, user_ids: [333] } });
  assert.equal(kick2.retcode, 1429, '3s 内第二次批量踢人必须触发高危限流');

  // 2) 图片跨群重复触发去重闸门（dedupMaxTargets=1 => 允许 1 个群，第 2 个目标群拦截）
  now += 5000;
  const imgSeg = [{ type: 'image', data: { file: 'https://cdn.example.invalid/pic-abc.png' } }];
  assert.equal((await core.dispatch({ action: 'send_group_msg', params: { group_id: 910001, message: imgSeg } })).retcode, 0);
  now += 500;
  const dupImg = await core.dispatch({ action: 'send_group_msg', params: { group_id: 910002, message: imgSeg } });
  assert.equal(dupImg.retcode, 1429, '跨群发送相同图片应触发去重闸门');

  // 3) setRateScale(0.4) 真实缩放发信配额（10 * 0.4 = 4/min；目前已发 2 条，再发 2 条即满，第 5 条拦）
  core.setRateScale(0.4);
  assert.equal(core.getRateScale(), 0.4);
  now += 500;
  assert.equal((await core.dispatch({ action: 'send_group_msg', params: { group_id: 920001, message: 'msg-unique-1' } })).retcode, 0);
  now += 500;
  assert.equal((await core.dispatch({ action: 'send_group_msg', params: { group_id: 920002, message: 'msg-unique-2' } })).retcode, 0);
  now += 500;
  const capped = await core.dispatch({ action: 'send_group_msg', params: { group_id: 920003, message: 'msg-unique-3' } });
  assert.equal(capped.retcode, 1429, '冷启动 0.4x 限速倍率应真实生效');
});

test('R4: OneBotCore 放行并广播 kicked_offline meta_event 且随后作废当前会话', async (t) => {
  const bridge = new MockBridge();
  const core = new OneBotCore({ bridge, minimumWriteIntervalMs: 0 });
  t.after(() => core.close());
  assert.equal((await core.dispatch({ action: 'get_login_info' })).retcode, 0);
  assert.equal(core.status().online, true);

  const received = [];
  core.on('event', (ev) => received.push(ev));
  bridge.emit('event', {
    time: Math.floor(Date.now() / 1000),
    self_id: Number(BOT_UIN),
    post_type: 'meta_event',
    meta_event_type: 'lifecycle',
    sub_type: 'disable',
    reason: 'kicked_offline'
  });

  assert.equal(received.length, 1);
  assert.equal(received[0].reason, 'kicked_offline');
  assert.equal(core.status().online, false, '广播 kicked_offline 后应立即作废会话');
});

test('R5: WebCgiClient 并发节流严格串行化且按架构/版本动态生成 UA', async () => {
  const armUa = buildDesktopCgiUa({ platform: 'linux', arch: 'arm64', clientVer: '3.2.35-54395' });
  assert.match(armUa, /X11; Linux aarch64/);
  assert.match(armUa, /QQ\/3\.2\.35-54395/);
  const x64Ua = buildDesktopCgiUa({ platform: 'linux', arch: 'x64', clientVer: '3.2.36-60000' });
  assert.match(x64Ua, /X11; Linux x86_64/);
  assert.match(x64Ua, /QQ\/3\.2\.36-60000/);

  const timestamps = [];
  const cgi = new WebCgiClient({
    getUin: () => '100000001',
    getTipOff: () => ({ getPskey: async () => ({ domainPskeyMap: new Map([['qun.qq.com', 'testpskey123456']]) }) }),
    fetchImpl: async () => {
      timestamps.push(Date.now());
      return { ok: true, status: 200, text: async () => '{"ec":0,"join":[]}', headers: new Headers() };
    },
    minIntervalMs: 80,
    maxPerMinute: 20
  });
  // 连续并发 3 次调用：必须串行间隔 >= 80ms，不可同毫秒齐射
  await Promise.all([
    cgi.getGroupList().catch(() => {}),
    cgi.clear() || cgi.getGroupList().catch(() => {}),
    cgi.clear() || cgi.getGroupList().catch(() => {})
  ]);
  assert.ok(timestamps.length >= 2);
  for (let i = 1; i < timestamps.length; i++) {
    assert.ok(timestamps[i] - timestamps[i - 1] >= 60, `并发 CGI 请求应串行节流 (gap=${timestamps[i] - timestamps[i - 1]}ms)`);
  }
});

test('R6: qqHealth.js 消灭尸体绿灯并兼容 rateScale/rateFactor', () => {
  const baseRaw = { phase: 'agent-running', uin: '100000001', msfStatus: 'online', coldStartWarmup: { active: true, ageHours: 15, totalHours: 48, rateScale: 0.7 } };
  // 进程存活 + 快照新鲜 => 在线，且读取 rateScale=0.7
  const ok = parseRawQqHealth(baseRaw, { qqRunning: true, snapshotAgeMs: 3000 });
  assert.equal(ok.online, true);
  assert.equal(ok.coldStartWarmup.rateFactor, 0.7);
  // 进程已死 => 绝不亮绿灯
  const dead = parseRawQqHealth(baseRaw, { qqRunning: false, snapshotAgeMs: 3000 });
  assert.equal(dead.online, false);
  assert.equal(dead.shortBadge, '未启动');
  // 快照超 120s 过期 => 绝不亮绿灯
  const stale = parseRawQqHealth(baseRaw, { qqRunning: true, snapshotAgeMs: 180_000 });
  assert.equal(stale.online, false);
  assert.equal(stale.snapshotStale, true);
  assert.equal(stale.shortBadge, '状态未知');
  // 已确认终态即使进程停了也保留终态展示
  const kicked = parseRawQqHealth({ phase: 'kicked-offline', uin: '100000001' }, { qqRunning: false, snapshotAgeMs: 300_000 });
  assert.equal(kicked.online, false);
  assert.match(kicked.badge, /被踢下线/);
});

test('R7: ssh-deployer.mjs 动态版本正确 tag + 参数校验与防注入', () => {
  assert.match(DEFAULT_LINUX_RELEASE_BASE, new RegExp(`shell-linux-v${LINUX_SHELL_VERSION.replace(/\./g, '\\.')}$`));
  const cmd = buildOneLineInstallCommand();
  assert.ok(cmd.includes(`-${LINUX_SHELL_VERSION}.tar.gz`));
  assert.ok(!cmd.includes('1.3.0'));
  assert.throws(() => buildOneLineInstallCommand({ installDir: '/tmp/a"; id #' }), /无效的安装目录/);
  assert.throws(() => buildOneLineInstallCommand({ releaseBaseUrl: 'http://evil.invalid' }), /https/);
  assert.throws(() => buildOneLineInstallCommand({ mirrorPrefix: 'https://m.example/$(id)' }), /Shell 元字符/);
  assert.throws(() => buildOneLineInstallCommand({ httpPort: '41909;id' }), /无效的 HTTP 端口/);
});

test('R8: manual-qr-request.mjs 自动清理超过 24h 的过期收据文件', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-receipt-prune-'));
  try {
    const receiptsDir = path.join(tmp, 'manual-qr-receipts');
    fs.mkdirSync(receiptsDir, { recursive: true });
    const oldFile = path.join(receiptsDir, '11111111-1111-1111-1111-111111111111.submitted');
    fs.writeFileSync(oldFile, '');
    const oldTime = new Date(Date.now() - 48 * 3600_000);
    fs.utimesSync(oldFile, oldTime, oldTime);

    const store = openManualQrRequests(tmp, Date.now, 'qr');
    const ok = store.claim({ id: '22222222-2222-2222-2222-222222222222', at: Date.now(), force: false }, 'submitted');
    assert.equal(ok, true);
    assert.equal(fs.existsSync(oldFile), false, '超过 24h 的旧收据应被自动清理');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R9: 工程卫生与安全配置静态回归（sandbox:true / device-identity / 无脏文件）', () => {
  const mainJs = fs.readFileSync(new URL('../desktop/main.mjs', import.meta.url), 'utf8');
  assert.match(mainJs, /sandbox:\s*true/);
  const devC = fs.readFileSync(new URL('../src/native/device-identity.c', import.meta.url), 'utf8');
  assert.match(devC, /errno == EINTR/);
  assert.doesNotMatch(devC, /0x77,\s*0x68,\s*0x61,\s*0x6c,\s*0x65/);
  assert.match(devC, /strncmp\(entry,\s*"WHALE_",\s*6\)/);
  assert.match(devC, /loader\.node/);
  assert.equal(fs.existsSync(new URL('../input/agent-app/src/onebot/_stickers_probe.js', import.meta.url)), false);
  assert.equal(fs.existsSync(new URL('../input/agent-app/src/onebot/stickers.js.new', import.meta.url)), false);
  assert.equal(fs.existsSync(new URL('../input/agent-app/src/platform-modules', import.meta.url)), false);
});
