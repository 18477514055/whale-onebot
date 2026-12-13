// [layer: test] 方向 2B「双号零篡改 GUI 模式（split-gui）」安全门禁与读写分离专项单测
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { BotSupervisor, DEFAULT_QQ_RUN_MODE, QQ_RUN_MODES } from '../linux/daemon/bot-registry.mjs';
import { detectSplitGuiEnv } from '../linux/daemon/network-and-doctor.mjs';
import {
  verifyUnmodifiedOfficialQq,
  buildCleanSpeakerEnv,
  resolveCleanProfileHome
} from '../linux/split-gui/x11-gui-driver.mjs';
import { SplitGuiBridge } from '../linux/split-gui/split-bridge.mjs';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('SG-1: 全局 QQ 运行模式保留轻量原生模式默认，新增双号零篡改 GUI 模式并兼容旧名', () => {
  assert.equal(DEFAULT_QQ_RUN_MODE, 'native-wrapper');
  assert.equal(QQ_RUN_MODES.length, 2);
  assert.equal(QQ_RUN_MODES[0].id, 'native-wrapper');
  assert.equal(QQ_RUN_MODES[1].id, 'split-gui');

  const home = tmpDir('whale-sg-mode-');
  try {
    const sup = new BotSupervisor({ whaleHome: home });
    assert.equal(sup.getQqRunMode(), 'native-wrapper');
    sup.setQqRunMode('split-gui');
    assert.equal(sup.getQqRunMode(), 'split-gui');
    // 向后兼容旧配置值 official-electron → split-gui
    sup.setQqRunMode('official-electron');
    assert.equal(sup.getQqRunMode(), 'split-gui');
    sup.setQqRunMode('native-wrapper');
    assert.equal(sup.getQqRunMode(), 'native-wrapper');
    assert.throws(() => sup.setQqRunMode('unknown'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('SG-2: verifyUnmodifiedOfficialQq 零篡改启动门禁（放行原版，拦截任何 package.json 篡改与残留注入文件）', () => {
  const qqRoot = tmpDir('whale-qq-verify-');
  try {
    const appDir = path.join(qqRoot, 'resources', 'app');
    fs.mkdirSync(appDir, { recursive: true });
    const binPath = path.join(qqRoot, 'qq');
    fs.writeFileSync(binPath, '#!/bin/sh\n');
    const pkgPath = path.join(appDir, 'package.json');

    // 1) 原版未修改 → 放行
    fs.writeFileSync(pkgPath, JSON.stringify({ version: '3.2.36-55173', main: './application.asar/app_launcher/index.js' }));
    const ok = verifyUnmodifiedOfficialQq(binPath);
    assert.equal(ok.ok, true);
    assert.equal(ok.version, '3.2.36-55173');

    // 2) 修改 main → 必须硬拒绝
    fs.writeFileSync(pkgPath, JSON.stringify({ version: '3.2.36-55173', main: './whale-electron-entry.cjs' }));
    const tampered = verifyUnmodifiedOfficialQq(binPath);
    assert.equal(tampered.ok, false);
    assert.match(tampered.reason, /零篡改门禁拒绝启动/);

    // 3) 恢复 main 但残留 whale-electron-entry.cjs → 仍硬拒绝
    fs.writeFileSync(pkgPath, JSON.stringify({ version: '3.2.36-55173', main: './application.asar/app_launcher/index.js' }));
    fs.writeFileSync(path.join(appDir, 'whale-electron-entry.cjs'), '// stub');
    const leftover = verifyUnmodifiedOfficialQq(binPath);
    assert.equal(leftover.ok, false);
    assert.match(leftover.reason, /whale-electron-entry\.cjs/);
  } finally {
    fs.rmSync(qqRoot, { recursive: true, force: true });
  }
});

test('SG-3: 发言号环境变量严格白名单与干净用户目录（零 WHALE_* / LD_PRELOAD / whale-onebot 路径痕迹）', () => {
  const profileHome = resolveCleanProfileHome('desk01');
  assert.equal(/whale-onebot|onebot|bot-/i.test(profileHome), false, `clean profile path must not leak bot name: ${profileHome}`);

  const env = buildCleanSpeakerEnv({
    display: ':91',
    profileHome,
    baseEnv: {
      USER: 'alice',
      PATH: '/usr/bin:/bin',
      WHALE_HOME: '/secret/whale',
      WHALE_BOT_ID: 'bot-1',
      WHALE_ONEBOT_TOKEN: 'secret-token',
      LD_PRELOAD: '/opt/whale/libwhale-device.so',
      NODE_OPTIONS: '--require=evil.js',
      WAYLAND_DISPLAY: 'wayland-0'
    }
  });
  assert.equal(env.DISPLAY, ':91');
  assert.equal(env.HOME, profileHome);
  assert.equal(env.WAYLAND_DISPLAY, '');
  for (const k of Object.keys(env)) {
    assert.equal(k.startsWith('WHALE_'), false, `leaked env: ${k}`);
    assert.equal(k.startsWith('ONEBOT_'), false, `leaked env: ${k}`);
    assert.equal(k, k === 'LD_PRELOAD' ? 'FAIL' : k);
    assert.equal(k, k === 'NODE_OPTIONS' ? 'FAIL' : k);
  }
});

test('SG-4: SplitGuiBridge 强制拦截听筒号写操作，并过滤发言号回显 + 将 self_id 对齐发言号', async () => {
  const sentCalls = [];
  const fakeGui = {
    isRunning: () => true,
    async sendMessage(payload) {
      sentCalls.push(payload);
      return { ok: true, channel: 'unmodified-x11-gui' };
    }
  };
  const bridge = new SplitGuiBridge({
    guiDriver: fakeGui,
    listenerPort: 39991,
    listenerWsPort: 39992,
    speakerUin: '200000088'
  });
  bridge.listenerUin = '100000011';
  bridge.listenerOnline = true;

  // 1) 内部只读守卫硬拦截写动作
  await assert.rejects(() => bridge._callListenerReadOnly('send_group_msg', { group_id: 123, message: 'hi' }), /read-only/i);

  // 2) 入站消息：发言号自己发的回显被过滤，普通群友消息 self_id 对齐为发言号
  const received = [];
  bridge.on('event', (ev) => received.push(ev));
  bridge._handleListenerEvent({ post_type: 'message', message_type: 'group', group_id: 88888, user_id: 200000088, self_id: 100000011, message: [{ type: 'text', data: { text: '我的回显' } }] });
  bridge._handleListenerEvent({ post_type: 'message', message_type: 'group', group_id: 88888, user_id: 300000099, self_id: 100000011, message: [{ type: 'text', data: { text: '你好' } }] });
  assert.equal(received.length, 1);
  assert.equal(received[0].user_id, 300000099);
  assert.equal(received[0].self_id, 200000088);

  // 3) 出站发送全走 X11GuiDriver
  const res = await bridge.call('send_group_msg', { group_id: 88888, message: '测试回复' });
  assert.equal(res.channel, 'unmodified-x11-gui');
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0].targetKey, 'group:88888');
  assert.equal(sentCalls[0].searchQuery, '88888');
  assert.equal(sentCalls[0].text, '测试回复');
});

test('SG-5: detectSplitGuiEnv 返回规范结构', () => {
  const env = detectSplitGuiEnv();
  assert.equal(typeof env.supported, 'boolean');
  assert.equal(typeof env.ready, 'boolean');
  assert.equal(typeof env.installHint, 'string');
});
