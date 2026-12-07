// [layer: test] 阶段一（v1.3.4 / v1.1.4 / v1.4.4）风控根治与指纹自洽专项单测
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EventEmitter } from 'node:events';

import { BotSupervisor, isLaaOrInvalidMac, stableDeviceMac } from '../linux/daemon/bot-registry.mjs';
import { validate7zStartHeader } from '../linux/daemon/qq-client.mjs';
import { buildDesktopCgiUa } from '../src/bridge/web-cgi.mjs';
import { OneBotCore } from '../src/core.mjs';
import { BOT_UIN } from '../src/config/account.mjs';
import { classifyLoginError } from '../android/container-watchdog.mjs';
import { advance, isBotSleepingNow, tickUptimeCycle } from '../input/agent-app/src/features/mood-engine.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeBridge() {
  const b = new EventEmitter();
  b.calls = [];
  b.capabilities = () => ['send_group_msg', 'mark_msg_as_read', 'set_input_status', 'set_group_kick', 'get_login_info'];
  b.probe = async () => ({
    online: true, online_known: true, user_id: Number(BOT_UIN), nickname: 'test-bot',
    sessionId: 's-1', uid: 'u_bot', authorization: 'native-session'
  });
  b.call = async (action, params) => {
    b.calls.push({ action, params });
    return { message_id: b.calls.length };
  };
  return b;
}

test('P1-1: 真实物理 OUI 生成无 LAA 位，且 BotSupervisor 一次性洗白存量 LAA MAC 后永久稳定', () => {
  for (let i = 0; i < 32; i += 1) {
    const mac = stableDeviceMac(`seed-${i}`);
    assert.equal(isLaaOrInvalidMac(mac), false, `generated MAC should be universal unicast: ${mac}`);
    const b0 = parseInt(mac.slice(0, 2), 16);
    assert.equal(b0 & 0x03, 0);
  }
  assert.equal(isLaaOrInvalidMac('02:aa:bb:cc:dd:ee'), true);
  assert.equal(isLaaOrInvalidMac('de:ad:be:ef:00:01'), true);
  assert.equal(isLaaOrInvalidMac('a8:a1:59:11:22:33'), false);

  const home = makeTmpDir('whale-mac-wash-');
  try {
    // 写入包含旧 LAA MAC 与缺失 fakeMac 的存量 bots.json
    fs.writeFileSync(path.join(home, 'bots.json'), JSON.stringify({
      schemaVersion: 1,
      keepAliveMode: 'limited',
      activeBotId: 'bot-local-1',
      bots: [
        { id: 'bot-local-1', name: 'old-missing', coreId: 'core-1', botPort: 3001, agentPort: 3210 },
        { id: 'bot-laa-2', name: 'old-laa', coreId: 'core-2', botPort: 3011, botWsPort: 3012, agentPort: 3220, fakeMac: '02:11:22:33:44:55', fakeHostname: 'deb-x64-old1' }
      ],
      cores: []
    }, null, 2));

    const sup = new BotSupervisor({ whaleHome: home });
    const reg1 = sup.loadRegistry();
    const m1 = reg1.bots.find((b) => b.id === 'bot-local-1').fakeMac;
    const m2 = reg1.bots.find((b) => b.id === 'bot-laa-2').fakeMac;
    const h2 = reg1.bots.find((b) => b.id === 'bot-laa-2').fakeHostname;

    assert.equal(isLaaOrInvalidMac(m1), false);
    assert.equal(isLaaOrInvalidMac(m2), false);
    assert.notEqual(m2, '02:11:22:33:44:55');
    assert.equal(/^deb-(arm64|x64)-/.test(h2), false);

    // 二次加载保持完全冻结不变
    const reg2 = sup.loadRegistry();
    assert.equal(reg2.bots.find((b) => b.id === 'bot-local-1').fakeMac, m1);
    assert.equal(reg2.bots.find((b) => b.id === 'bot-laa-2').fakeMac, m2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('P1-2: buildDesktopCgiUa 兼容 Win ARM64 / Win x64 / Linux 双架构并更新默认客户端版本', () => {
  const winArm = buildDesktopCgiUa({ platform: 'win32', arch: 'arm64' });
  assert.match(winArm, /Windows NT 10\.0; ARM64/);
  assert.match(winArm, /QQ\/9\.9\.38-55173/);

  const winX64 = buildDesktopCgiUa({ platform: 'win32', arch: 'x64', clientVer: '9.9.39-60000' });
  assert.match(winX64, /Windows NT 10\.0; Win64; x64/);
  assert.match(winX64, /QQ\/9\.9\.39-60000/);

  const lnxArm = buildDesktopCgiUa({ platform: 'linux', arch: 'arm64' });
  assert.match(lnxArm, /X11; Linux aarch64/);
  assert.match(lnxArm, /QQ\/3\.2\.36-55173/);
});

test('P1-3: OneBotCore 红灯拦截轻状态写动作、冷启动首日冻结高危写且高危日限随 rateScale 缩放', async () => {
  let now = 1_000_000;
  const bridge = makeFakeBridge();
  const core = new OneBotCore({
    bridge,
    clock: () => now,
    minimumWriteIntervalMs: 100,
    globalMaxPerMinute: 100,
    highRiskWriteMinGapMs: 100,
    highRiskDailyCap: 10
  });
  await core.dispatch({ action: 'get_login_info', params: {} });

  // 红灯应连 mark_msg_as_read / set_input_status 一并拦截
  core.setRiskDefenseLevel('red');
  const redRead = await core.dispatch({ action: 'mark_msg_as_read', params: { message_id: '1001' } });
  assert.equal(redRead.retcode, 1429);
  assert.equal(bridge.calls.length, 0);

  // 恢复绿灯 + 开启冷启动首日冻结：高危写被拒
  core.setRiskDefenseLevel('green');
  core.setColdStartFirstDay(true);
  const kickFrozen = await core.dispatch({ action: 'set_group_kick', params: { group_id: 100001, user_id: 200001 } });
  assert.equal(kickFrozen.retcode, 1429);
  assert.match(kickFrozen.wording, /Cold-start first-24h/i);

  // 关闭首日冻结，设 rateScale = 0.3 → 高危日限缩为 floor(10 * 0.3) = 3 次
  core.setColdStartFirstDay(false);
  core.setRateScale(0.3);
  for (let i = 0; i < 3; i += 1) {
    now += 1000;
    const ok = await core.dispatch({ action: 'set_group_kick', params: { group_id: 100001, user_id: 200001 + i } });
    assert.equal(ok.retcode, 0, `kick #${i + 1} should succeed`);
  }
  now += 1000;
  const kick4 = await core.dispatch({ action: 'set_group_kick', params: { group_id: 100001, user_id: 200099 } });
  assert.equal(kick4.retcode, 1429);
  assert.match(kick4.wording, /3\/day/);
  core.close();
});

test('P1-4: mood-engine 默认 17+7=24h 无漂移，且 advance(dataDir) 与 uptime 唯一真源不再分裂', () => {
  const dir = makeTmpDir('whale-mood-sync-');
  try {
    const t0 = Date.UTC(2026, 11, 7, 4, 0, 0); // 北京时间 12:00（clock 模式下清醒）
    const cfg = { moodEngine: { sleepMode: 'uptime', awakeHours: 17, sleepHours: 7, sleepJitterMinutes: 25 } };
    let st = tickUptimeCycle(dir, t0, cfg);
    assert.equal(st.awakeHours, 17);
    assert.equal(st.sleepHours, 7);
    assert.equal(st.sleeping, false);

    // 持续在线 18 小时（超过 17h + 25m 最大抖动上界），必进入 uptime sleeping
    let now = t0;
    for (let i = 0; i < 36; i += 1) {
      now += 30 * 60_000;
      st = tickUptimeCycle(dir, now, cfg);
    }
    assert.equal(st.sleeping, true);
    assert.equal(isBotSleepingNow(dir, now, cfg).sleeping, true);

    // advance 传入 dataDir 后与 uptime 睡眠状态严格一致（不再误退回 clock 模式）
    const adv = advance({ energy: 60, mood: 55, updatedAt: now - 30 * 60_000 }, now, dir);
    assert.equal(adv.sleeping, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-5: validate7zStartHeader 校验 CRC32 与精确归档长度并拦截伪魔数', () => {
  // 构造合法 32 字节 7z StartHeader
  const hdr = Buffer.alloc(32);
  Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]).copy(hdr, 0);
  hdr[6] = 0x00;
  hdr[7] = 0x04;
  hdr.writeBigUInt64LE(1024n, 12); // NextHeaderOffset
  hdr.writeBigUInt64LE(128n, 20);  // NextHeaderSize
  hdr.writeUInt32LE(0x12345678, 28); // NextHeaderCRC
  // 计算 bytes[12..31] IEEE CRC32
  let c = 0xffffffff;
  for (let i = 12; i < 32; i += 1) {
    c ^= hdr[i];
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  hdr.writeUInt32LE((c ^ 0xffffffff) >>> 0, 8);

  const ok = validate7zStartHeader(hdr, 64, 64 + 32 + 1024 + 128 + 500);
  assert.equal(ok.valid, true);
  assert.equal(ok.exactSize, 32 + 1024 + 128);

  // 篡改 1 字节 CRC → 必须判无效
  const badCrc = Buffer.from(hdr);
  badCrc[8] ^= 0xff;
  assert.equal(validate7zStartHeader(badCrc, 64, 5000).valid, false);

  // 文件截断越界 → 必须判无效
  assert.equal(validate7zStartHeader(hdr, 64, 500).valid, false);
});

test('P1-6: classifyLoginError 清理 verify-required 死胡同，统一引导扫码登录', () => {
  const res = classifyLoginError('1', '触发安全验证', 'https://ssl.captcha.qq.com/cap_union_new_show?aid=1');
  assert.equal(res.phase, 'waiting-manual-login');
  assert.equal(res.needsManualLogin, true);
  assert.equal(res.blockAutoRestart, true);
  assert.match(res.message, /扫码登录/);
});
