import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  createNativeWatchdogState,
  createAgentConsoleWatchdogState,
  createSsoTicketStormTracker,
  createHealthAnomalyTracker,
  extractMsfTicketErrorCode,
  isMsfTicketInvalidError,
  isMsfDisconnectedStatus,
  isMsfZeroStatus,
  extractLoginChallengeFields,
  resolvePasswordLoginPlan,
  applyPasswordChallengeResult,
  classifyLoginError,
  sanitizeVerifyUrl,
  sanitizeQrUrl,
  readStableMachineId,
  readRestartHistory,
  recordRestartTimestamp,
  resolveContainerAccount,
  applyResolvedAccountToEnv,
  pickQuickLoginEntry,
  isAcceptableLoginIdentity,
  probeTcpConnectivity
} from '../android/container-watchdog.mjs';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-watchdog-'));
try {
  check('默认零误杀看门狗：不盲目重启（第2次唤醒，第4次转 notify_offline，绝不把会话踢进扫码态）', () => {
    const wd = createNativeWatchdogState();
    const t0 = 1_700_000_000_000;
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0, canQuickLogin: false }), 'none');
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 90_000, canQuickLogin: false }), 'wake');
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 180_000, canQuickLogin: false }), 'none');
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 270_000, canQuickLogin: false }), 'notify_offline');
    // 即使后续继续失败，绝不返回 restart
    assert.notEqual(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 360_000, canQuickLogin: false }), 'restart');

    wd.recordSuccess(t0 + 400_000);
    assert.deepEqual(wd.snapshot(), {
      consecutiveFails: 0,
      wakeAttempted: false,
      offlineNotified: false,
      lastHealthyAt: t0 + 400_000
    });
  });

  check('显式允许重启模式下仍严格把关：无快登/被踢/人工待机/冷却/每小时上限均拦截重启', () => {
    const wd = createNativeWatchdogState({
      wakeAfterFails: 2,
      restartAfterFails: 4,
      restartCooldownMs: 10 * 60_000,
      minUptimeBeforeRestartMs: 180_000,
      maxRestartsPerHour: 3,
      allowRestart: true
    });
    const now = 1_700_000_000_000;
    // qr-ready / waiting-manual-login / kicked-offline 一律静默 none
    assert.equal(wd.recordFailure({ phase: 'qr-ready', uptimeMs: 600_000, now, canQuickLogin: true }), 'none');
    assert.equal(wd.recordFailure({ phase: 'waiting-manual-login', uptimeMs: 600_000, now, canQuickLogin: true }), 'none');
    assert.equal(wd.recordFailure({ phase: 'kicked-offline', uptimeMs: 600_000, now, canQuickLogin: true }), 'none');

    // 在线阶段失败触发 wake
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now, canQuickLogin: true }), 'wake');

    // 无可用快登票据（canQuickLogin=false）→ 严禁重启，转 notify_offline
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now, canQuickLogin: false }), 'notify_offline');

    // 启动冷静期/10 分钟冷却/每小时 3 次上限拦截
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 60_000, now, canQuickLogin: true }), 'none');
    assert.equal(wd.recordFailure({
      phase: 'agent-running', uptimeMs: 600_000, now, canQuickLogin: true,
      recentRestarts: [now - 5 * 60_000]
    }), 'none');
    assert.equal(wd.recordFailure({
      phase: 'agent-running', uptimeMs: 600_000, now, canQuickLogin: true,
      recentRestarts: [now - 50 * 60_000, now - 35 * 60_000, now - 15 * 60_000]
    }), 'none');

    // 全部条件满足才放行重启
    assert.equal(wd.recordFailure({
      phase: 'agent-running', uptimeMs: 600_000, now, canQuickLogin: true,
      recentRestarts: [now - 50 * 60_000]
    }), 'restart');
  });

  check('登录失败精准分类与 URL 白名单防钓鱼校验', () => {
    const expired = classifyLoginError('140022015', 'token expired');
    assert.equal(expired.code, 'token_expired_140022015');
    assert.equal(expired.phase, 'token-expired');
    assert.equal(expired.blockAutoRestart, true);

    const kicked = classifyLoginError('1006501', '安全中心风险踢下线');
    assert.equal(kicked.code, 'kicked_1006501');
    assert.equal(kicked.phase, 'kicked-offline');
    assert.equal(kicked.blockAutoRestart, true);

    const net = classifyLoginError('1006514', '网络连接异常');
    assert.equal(net.code, 'net_err_1006514');
    assert.equal(net.phase, 'degraded');
    assert.equal(net.blockAutoRestart, false);

    const verify = classifyLoginError('1', '需要滑块验证', 'https://ssl.captcha.qq.com/cap_union_new_show?aid=1');
    assert.equal(verify.phase, 'verify-required');
    assert.equal(verify.verifyUrl, 'https://ssl.captcha.qq.com/cap_union_new_show?aid=1');

    assert.equal(sanitizeVerifyUrl('http://ssl.captcha.qq.com/x'), '');
    assert.equal(sanitizeVerifyUrl('https://evil.example.com/phish'), '');
    assert.equal(sanitizeQrUrl('https://txz.qq.com/p?k=abc123'), 'https://txz.qq.com/p?k=abc123');
    assert.equal(sanitizeQrUrl('https://evil.com/p?k=abc123'), '');
  });

  check('稳定 machineId 读取', () => {
    const devDir = path.join(tmpDir, 'device');
    fs.mkdirSync(devDir, { recursive: true });
    fs.writeFileSync(path.join(devDir, 'machine-id'), '0123456789abcdef0123456789abcdef\n', 'utf8');
    assert.equal(readStableMachineId(devDir), '0123456789abcdef0123456789abcdef');
  });

  check('agent 控制台看门狗：启动冷静期不误杀，连续3次无响应仅杀 agentProc，长期健康复位次数', () => {
    const cw = createAgentConsoleWatchdogState({
      graceAfterStartMs: 120_000,
      failThreshold: 3,
      healthyResetAttemptsAfterMs: 600_000
    });
    const start = 1_700_000_000_000;
    assert.deepEqual(cw.recordFailure({ now: start + 30_000, startedAt: start }), {
      restartAgentOnly: false,
      ignoredInGrace: true
    });
    assert.equal(cw.recordFailure({ now: start + 130_000, startedAt: start }).restartAgentOnly, false);
    assert.equal(cw.recordFailure({ now: start + 190_000, startedAt: start }).restartAgentOnly, false);
    assert.equal(cw.recordFailure({ now: start + 250_000, startedAt: start }).restartAgentOnly, true);

    cw.resetForNewProcess();
    const s2 = start + 300_000;
    assert.equal(cw.recordHealthy({ now: s2 + 60_000, startedAt: s2 }).shouldResetAttempts, false);
    assert.equal(cw.recordHealthy({ now: s2 + 650_000, startedAt: s2 }).shouldResetAttempts, true);
    assert.equal(cw.recordHealthy({ now: s2 + 710_000, startedAt: s2 }).shouldResetAttempts, false);
  });

  check('重启时间戳落盘与 1 小时窗口裁剪', () => {
    const stampFile = path.join(tmpDir, 'watchdog-restarts.json');
    const t = 1_700_000_000_000;
    fs.writeFileSync(stampFile, JSON.stringify([t - 4000_000, t - 1200_000]), 'utf8');
    const hist = recordRestartTimestamp(stampFile, t);
    assert.deepEqual(hist, [t - 1200_000, t]);
    assert.deepEqual(readRestartHistory(stampFile, t + 1000), [t - 1200_000, t]);
  });

  check('脱敏占位 account.mjs (10000/10001) 不屏蔽 identity.json 与 config.json，且防误登主号', () => {
    const stateDir = path.join(tmpDir, 'qq-state');
    const cfgDir = path.join(tmpDir, 'agent-data');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });

    const accountFile = path.join(tmpDir, 'account.mjs');
    fs.writeFileSync(accountFile, [
      "export const BOT_UIN = process.env.QQ_BOT_UIN ?? '10000';",
      "export const OWNER_UIN = process.env.QQ_OWNER_UIN ?? '10001';",
      "export const BOT_UID = process.env.QQ_BOT_UID ?? 'u_placeholder';"
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(stateDir, 'identity.json'), JSON.stringify({
      uin: '100000001',
      uid: 'u_real_bot_uid'
    }), 'utf8');
    const agentCfgFile = path.join(cfgDir, 'config.json');
    fs.writeFileSync(agentCfgFile, JSON.stringify({ admin: { ownerUin: '100000002' } }), 'utf8');

    const env = { QQ_BOT_UIN: '', QQ_OWNER_UIN: '', QQ_BOT_UID: '' };
    const resolved = resolveContainerAccount({ env, stateDir, agentConfigFile: agentCfgFile, accountFile });
    assert.equal(resolved.botUin, '100000001');
    assert.equal(resolved.ownerUin, '100000002');
    assert.equal(resolved.botUid, 'u_real_bot_uid');

    applyResolvedAccountToEnv(resolved, env);
    assert.equal(env.QQ_BOT_UIN, '100000001');
    assert.equal(env.QQ_OWNER_UIN, '100000002');

    const list = [
      { uin: '100000002', isQuickLogin: true },
      { uin: '100000001', isQuickLogin: true }
    ];
    assert.equal(pickQuickLoginEntry(list, resolved.botUin, resolved.ownerUin)?.uin, '100000001');
    assert.equal(pickQuickLoginEntry(list, '', resolved.ownerUin)?.uin, '100000001');
    assert.equal(isAcceptableLoginIdentity({ uin: '100000002', uid: 'u_main' }, { expectedBotUin: '', ownerUin: '100000002' }).ok, false);
    assert.equal(isAcceptableLoginIdentity({ uin: '100000001', uid: 'u_bot' }, { expectedBotUin: '', ownerUin: '100000002' }).ok, true);
  });

  check('MSF -10004/-10003 票据失效：有快登时限频触发 quick_restart 自愈，无快登或超限立刻 notify_offline 防静默', () => {
    assert.equal(isMsfTicketInvalidError('-10003'), true);
    assert.equal(isMsfTicketInvalidError(-10004), true);
    assert.equal(isMsfTicketInvalidError('1006514'), false);

    const wd = createNativeWatchdogState({ allowQuickLoginRestart: true, maxRestartsPerHour: 2, restartCooldownMs: 15 * 60_000 });
    const t0 = 1_700_000_000_000;
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0, canQuickLogin: true, msfTicketInvalid: true }), 'none');
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 90_000, canQuickLogin: true, msfTicketInvalid: true }), 'wake');
    // 第 3 次且有可用快登票据 → 触发 quick_restart（而非卡死 degraded）
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 180_000, canQuickLogin: true, msfTicketInvalid: true }), 'quick_restart');
    // 若本小时自愈次数用尽（2次）→ 立刻升级 notify_offline，绝不静默
    assert.equal(wd.recordFailure({
      phase: 'agent-running', uptimeMs: 600_000, now: t0 + 270_000, canQuickLogin: true, msfTicketInvalid: true,
      recentRestarts: [t0 - 40 * 60_000, t0 - 20 * 60_000]
    }), 'notify_offline');
    // 无快登票据 → 绝不重启
    const wd2 = createNativeWatchdogState({ allowQuickLoginRestart: true });
    assert.equal(wd2.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0, canQuickLogin: false, msfTicketInvalid: true }), 'none');
    assert.equal(wd2.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 90_000, canQuickLogin: false, msfTicketInvalid: true }), 'wake');
    assert.equal(wd2.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 180_000, canQuickLogin: false, msfTicketInvalid: true }), 'notify_offline');
  });

  check('普通网络半开/1502（msfTicketInvalid=false）即使开启 allowQuickLoginRestart 与有快登也绝不误杀重启', () => {
    const wd = createNativeWatchdogState({ allowRestart: false, allowQuickLoginRestart: true });
    const t0 = 1_700_000_000_000;
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0, canQuickLogin: true, msfTicketInvalid: false }), 'none');
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 90_000, canQuickLogin: true, msfTicketInvalid: false }), 'wake');
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 180_000, canQuickLogin: true, msfTicketInvalid: false }), 'none');
    // 第 4 次失败仍不触发 quick_restart，转为 notify_offline 告警防推进 140022015
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 270_000, canQuickLogin: true, msfTicketInvalid: false }), 'notify_offline');
  });

  check('退避冷却调度 [2m,5m,15m] 与无登录态/被移除后绝不尝试；extractLoginChallengeFields 完整抽取多步字段', () => {
    const wd = createNativeWatchdogState({ allowQuickLoginRestart: true });
    const t0 = 1_700_000_000_000;
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0, canQuickLogin: true, msfTicketInvalid: true }), 'none');
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 90_000, canQuickLogin: true, msfTicketInvalid: true }), 'wake');
    // 第一次无历史 → 放行 quick_restart
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 180_000, canQuickLogin: true, msfTicketInvalid: true, recentRestarts: [] }), 'quick_restart');
    // 已有 1 次重启距今 1m (< 2m 冷却) → 拦下并 notify_offline
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 270_000, canQuickLogin: true, msfTicketInvalid: true, recentRestarts: [t0 + 210_000] }), 'notify_offline');
    // 已有 1 次重启距今 3m (>= 2m 冷却) → 再次放行 quick_restart
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 390_000, canQuickLogin: true, msfTicketInvalid: true, recentRestarts: [t0 + 180_000] }), 'quick_restart');

    // 提取多步新设备与防水墙验证字段（含 verifyUrl sid 自动兜底、errInfo.step 与 tipsTitle 兜底文案）
    const ch = extractLoginChallengeFields({
      result: 1,
      loginErrorInfo: {
        step: 2,
        tipsTitle: '新设备安全验证',
        tipsContent: '请完成一次验证后继续',
        proofWaterUrl: 'https://ti.qq.com/safe/verify?sid=s1#extra=1',
        proofWaterRand: 'r1',
        newDeviceLoginSig: 'nd_sig_1',
        newDeviceCheckSig: 'nd_chk_1',
        unusualDeviceCheckSig: 'ud_sig_1',
        deviceCheckSucceedSig: 'dev_ok_1',
        unusualDeviceCheckSucceedSig: 'ud_ok_1'
      }
    });
    assert.equal(ch.nextStep, 2);
    assert.equal(ch.errMsg, '新设备安全验证 · 请完成一次验证后继续');
    assert.equal(ch.verifyUrl, 'https://ti.qq.com/safe/verify?sid=s1#extra=1');
    assert.equal(ch.proofWaterSid, 's1');
    assert.equal(ch.newDeviceLoginSig, 'nd_sig_1');
    assert.equal(ch.newDeviceCheckSig, 'nd_chk_1');
    assert.equal(ch.unusualDeviceCheckSig, 'ud_sig_1');
    assert.equal(ch.deviceCheckSucceedSig, 'dev_ok_1');
    assert.equal(ch.unusualDeviceCheckSucceedSig, 'ud_ok_1');
  });

  check('MSF 长连接断链（status=2/disconnected）开启 allowMsfDisconnectRecovery 时先 wake 再限频 quick_restart，无快登绝不重启', () => {
    assert.equal(isMsfDisconnectedStatus('2'), true);
    assert.equal(isMsfDisconnectedStatus(2), true);
    assert.equal(isMsfDisconnectedStatus('login-disconnected'), true);
    assert.equal(isMsfDisconnectedStatus('1'), false);
    assert.equal(isMsfDisconnectedStatus('online'), false);

    const wd = createNativeWatchdogState({
      allowQuickLoginRestart: true,
      allowMsfDisconnectRecovery: true,
      maxRestartsPerHour: 2,
      restartBackoffScheduleMs: [2 * 60_000, 10 * 60_000]
    });
    const t0 = 1_700_000_000_000;
    assert.equal(wd.recordFailure({ phase: 'degraded', uptimeMs: 600_000, now: t0, canQuickLogin: true, msfDisconnected: true }), 'none');
    assert.equal(wd.recordFailure({ phase: 'degraded', uptimeMs: 600_000, now: t0 + 90_000, canQuickLogin: true, msfDisconnected: true }), 'wake');
    assert.equal(wd.recordFailure({ phase: 'degraded', uptimeMs: 600_000, now: t0 + 180_000, canQuickLogin: true, msfDisconnected: true }), 'quick_restart');
    // 超出本小时 2 次限额 → 立刻 notify_offline
    assert.equal(wd.recordFailure({
      phase: 'degraded', uptimeMs: 600_000, now: t0 + 270_000, canQuickLogin: true, msfDisconnected: true,
      recentRestarts: [t0 - 30 * 60_000, t0 - 15 * 60_000]
    }), 'notify_offline');
    // 无快登票据 → 绝不重启
    const wdNoQl = createNativeWatchdogState({ allowQuickLoginRestart: true, allowMsfDisconnectRecovery: true });
    assert.equal(wdNoQl.recordFailure({ phase: 'degraded', uptimeMs: 600_000, now: t0, canQuickLogin: false, msfDisconnected: true }), 'none');
    assert.equal(wdNoQl.recordFailure({ phase: 'degraded', uptimeMs: 600_000, now: t0 + 90_000, canQuickLogin: false, msfDisconnected: true }), 'wake');
    assert.equal(wdNoQl.recordFailure({ phase: 'degraded', uptimeMs: 600_000, now: t0 + 180_000, canQuickLogin: false, msfDisconnected: true }), 'notify_offline');
  });

  await (async () => {
    const { NativeBridge } = await import('../src/bridge/native-bridge.mjs');
    const { OneBotCore } = await import('../src/core.mjs');
    const { BOT_UIN } = await import('../src/config/account.mjs');
    const calls = [];
    const fakeMsg = {
      addKernelMsgListener() { return 1; },
      removeKernelMsgListener() {},
      startMsgSync() { calls.push('msg.startMsgSync'); }
    };
    const fakeMsf = {
      getMsfStatus() { return 2; },
      online() { calls.push('msf.online'); }
    };
    const fakeSession = {
      getSessionId() { return 'nt_1'; },
      getMsgService() { return fakeMsg; },
      getGroupService() { return { addKernelGroupListener() { return 1; }, removeKernelGroupListener() {} }; },
      getBuddyService() { return {}; },
      getProfileService() { return {}; },
      getMSFService() { return fakeMsf; },
      switchToBackGround() { calls.push('session.switchToBackGround'); },
      switchToFront() { calls.push('session.switchToFront'); },
      setOnNetworkChanged(st) { calls.push(`session.setOnNetworkChanged(${st})`); }
    };
    const bridge = new NativeBridge({
      session: fakeSession,
      identityProbe: () => ({
        user_id: Number(BOT_UIN),
        uid: 'u_test',
        sessionId: 'nt_1',
        authenticated: true,
        sessionAuthorized: true
      }),
      authorizationPolicy: 'native-session',
      conversationPolicy: 'original'
    });
    await bridge.attach();
    const wakeRes = await bridge.wakeSession({ networkStatus: 1, toggleNetwork: true });
    assert.equal(wakeRes.awake, true);
    assert.equal(wakeRes.msfBefore, 2);
    assert.deepEqual(calls, [
      'session.switchToBackGround',
      'session.switchToFront',
      'session.setOnNetworkChanged(0)',
      'session.setOnNetworkChanged(1)',
      'msf.online',
      'msg.startMsgSync'
    ]);
    assert.deepEqual(wakeRes.invoked, calls);

    const core = new OneBotCore({
      bridge,
      authorizationPolicy: 'native-session',
      conversationPolicy: 'original'
    });
    await core.refreshIdentity(new AbortController().signal);
    assert.equal(core.status().online, true);
    assert.equal(core.status().good, true);
    bridge.setMsfStatus('2');
    assert.equal(core.status().online, false);
    assert.equal(core.status().good, false);
    assert.equal(core.status().write_ready, false);
    assert.equal(core.status().platform_state, 'msf_disconnected');
    bridge.setMsfStatus('online');
    assert.equal(core.status().online, true);
    assert.equal(core.status().good, true);
    // 在线态防误触保护：MSF=1 且未断链、未探活降级时不重复发 setOnNetworkChanged / msf.online
    fakeMsf.getMsfStatus = () => 1;
    calls.length = 0;
    const onlineWake = await bridge.wakeSession({ networkStatus: 1, toggleNetwork: true });
    assert.equal(onlineWake.skippedOnlineMsf, true);
    assert.deepEqual(calls, ['msg.startMsgSync']);

    // 假在线僵尸态（MSF=1 但探活连续 1502 超时）：setProbeDegraded(true) 同步消除假绿灯并放行真实断网重拨
    bridge.setProbeDegraded(true);
    assert.equal(core.status().online, false);
    assert.equal(core.status().good, false);
    assert.equal(core.status().write_ready, false);
    assert.equal(core.status().platform_state, 'native_probe_failed');
    calls.length = 0;
    const zombieWake = await bridge.wakeSession({ networkStatus: 1, toggleNetwork: true });
    assert.equal(Boolean(zombieWake.skippedOnlineMsf), false);
    assert.ok(calls.includes('session.setOnNetworkChanged(0)'));
    assert.ok(calls.includes('msf.online'));
    bridge.setProbeDegraded(false);
    assert.equal(core.status().online, true);
    assert.equal(core.status().good, true);

    // Unconfirmed writes are not the result of a native connectivity probe.
    bridge.setProbeDegraded(true, 'outbound_unconfirmed');
    assert.equal(core.status().platform_state, 'outbound_unconfirmed');
    assert.equal(core.status().service_ready, true);
    assert.equal(core.status().write_ready, false);
    bridge.setMsfStatus('2');
    assert.equal(core.status().platform_state, 'msf_disconnected');
    bridge.setMsfStatus('online');
    bridge.setProbeDegraded(false);
    assert.notEqual(core.status().platform_state, 'outbound_unconfirmed');

    // A manual existing-session sync must not escalate when the getter
    // catches a transient 0, native status is disconnected, or no getter exists.
    bridge.setProbeDegraded(true);
    for (const status of [0, 2, null]) {
      fakeMsf.getMsfStatus = status === null ? undefined : () => status;
      for (const options of [
        { force: false, networkStatus: null, toggleNetwork: false },
        { force: true, networkStatus: 1, toggleNetwork: true },
      ]) {
        calls.length = 0;
        const sync = await bridge.wakeSession({ ...options, syncOnly: true });
        assert.equal(sync.awake, true);
        assert.deepEqual(sync.invoked, ['msg.startMsgSync']);
        assert.deepEqual(calls, ['msg.startMsgSync']);
      }
    }
    bridge.setProbeDegraded(false);
    fakeMsf.getMsfStatus = () => 1;

    // The on-line no-network-toggle branch used to return awake=true even
    // when the sync method was absent, rejected, or never acknowledged.
    delete fakeMsg.startMsgSync;
    const missingWake = await bridge.wakeSession();
    assert.equal(missingWake.awake, false);
    assert.deepEqual(missingWake.invoked, []);
    assert.deepEqual(missingWake.timedOut, []);
    fakeMsg.startMsgSync = () => Promise.reject(new Error('sync rejected'));
    const failedWake = await bridge.wakeSession();
    assert.equal(failedWake.awake, false);
    assert.deepEqual(failedWake.failed, ['msg.startMsgSync:sync rejected']);
    fakeMsg.startMsgSync = () => new Promise(() => {});
    const timedWake = await bridge.wakeSession();
    assert.equal(timedWake.awake, false);
    assert.deepEqual(timedWake.invoked, []);
    assert.deepEqual(timedWake.timedOut, ['msg.startMsgSync']);
    bridge.detach();
    passed += 1;
    console.log(`PASS [${passed}]: NativeBridge.wakeSession 真实调用 NAPI 且 OneBotCore.status 如实反映 msfDisconnected/probeDegraded`);
  })();

  check('MSF 假在线僵尸态（外网通但 SSO 持续超时）：开启 allowZombieProbeRecovery 时第 4 次限频 quick_restart，外网不通绝不重启', () => {
    const wd = createNativeWatchdogState({
      allowQuickLoginRestart: true,
      allowZombieProbeRecovery: true,
      maxRestartsPerHour: 2,
      restartBackoffScheduleMs: [2 * 60_000, 10 * 60_000]
    });
    const t0 = 1_700_000_000_000;
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0, canQuickLogin: true, zombieProbeDetected: false }), 'none');
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 90_000, canQuickLogin: true, zombieProbeDetected: false }), 'wake');
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 180_000, canQuickLogin: true, zombieProbeDetected: false }), 'none');
    // 外网畅通（zombieProbeDetected=true）+ 有快登票据 → 第 4 次触发免扫码重建
    assert.equal(wd.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 270_000, canQuickLogin: true, zombieProbeDetected: true }), 'quick_restart');
    // 外网不通（zombieProbeDetected=false）→ 绝不重启，转为 notify_offline
    const wdNetDown = createNativeWatchdogState({ allowQuickLoginRestart: true, allowZombieProbeRecovery: true });
    assert.equal(wdNetDown.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0, canQuickLogin: true, zombieProbeDetected: false }), 'none');
    assert.equal(wdNetDown.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 90_000, canQuickLogin: true, zombieProbeDetected: false }), 'wake');
    assert.equal(wdNetDown.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 180_000, canQuickLogin: true, zombieProbeDetected: false }), 'none');
    assert.equal(wdNetDown.recordFailure({ phase: 'agent-running', uptimeMs: 600_000, now: t0 + 270_000, canQuickLogin: true, zombieProbeDetected: false }), 'notify_offline');
  });

  await (async () => {
    const srv = net.createServer((s) => s.end());
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    try {
      const ok = await probeTcpConnectivity([{ host: '127.0.0.1', port }], 1500);
      assert.equal(ok.reachable, true);
      assert.equal(ok.target, `127.0.0.1:${port}`);
    } finally {
      await new Promise((r) => srv.close(r));
    }
    const bad = await probeTcpConnectivity([{ host: '127.0.0.1', port: 1 }], 500);
    assert.equal(bad.reachable, false);
    passed += 1;
    console.log(`PASS [${passed}]: probeTcpConnectivity 准确区分可达与不可达 TCP 端点`);
  })();

  check('连续 MSF 票据失效风暴追踪器：单次 -10004 不误报、连环 -10003 达阈值+入站静默即判死、仅真实收发可清零', () => {
    assert.equal(extractMsfTicketErrorCode('{"ret":-10003}'), '-10003');
    assert.equal(extractMsfTicketErrorCode('-10004'), '-10004');
    assert.equal(extractMsfTicketErrorCode('1502'), '');
    assert.equal(isMsfTicketInvalidError('code=-10003'), true);

    const tracker = createSsoTicketStormTracker({ minCount: 3 });
    const t0 = 1_700_000_000_000;
    // 单次 -10004 不构成风暴
    assert.equal(tracker.noteError('-10004', t0), true);
    assert.equal(tracker.evaluate({ now: t0 + 300_000, inboundSilentMs: 300_000 }).dead, false);

    // 连续两次 -10003 构成 3 次风暴，但入站未静默前绝不误判死
    assert.equal(tracker.noteError('-10003', t0 + 60_000), true);
    assert.equal(tracker.noteError('-10003', t0 + 180_000), true);
    assert.equal(tracker.evaluate({ now: t0 + 190_000, inboundSilentMs: 30_000 }).stormActive, true);
    assert.equal(tracker.evaluate({ now: t0 + 190_000, inboundSilentMs: 30_000 }).dead, false);

    // 持续 ≥3 分钟 且 入站静默 ≥3 分钟 → 实锤静默掉线
    const hit = tracker.evaluate({ now: t0 + 200_000, inboundSilentMs: 200_000 });
    assert.equal(hit.dead, true);
    assert.equal(hit.lastCode, '-10003');
    assert.equal(hit.count, 3);

    // 仅真实健康消息到来才清零风暴
    assert.equal(tracker.noteHealthy(t0 + 205_000), true);
    assert.equal(tracker.snapshot(t0 + 205_000).count, 0);
    assert.equal(tracker.evaluate({ now: t0 + 400_000, inboundSilentMs: 400_000 }).dead, false);
  });

  check('真机假绿灯与哑火追踪器：持续 MSF=0 / 连出 1504 / 温和唤醒后哑火与空抖动隔离', () => {
    assert.equal(isMsfZeroStatus('0'), true);
    assert.equal(isMsfZeroStatus(0), true);
    assert.equal(isMsfZeroStatus('connecting'), true);
    assert.equal(isMsfZeroStatus('1'), false);

    const anom = createHealthAnomalyTracker({
      msfZeroHoldMs: 60_000,
      outboundFailThreshold: 2,
      postWakeObserveMs: 300_000
    });
    const t0 = 1_700_000_000_000;

    // 1) MSF=0 瞬态 30s 不误报，持续 ≥60s 判 msf_zero_sustained
    anom.noteMsfStatus('0', t0);
    assert.equal(anom.evaluate(t0 + 30_000).anyDegraded, false);
    const evZero = anom.evaluate(t0 + 60_000);
    assert.equal(evZero.msfZeroHeld, true);
    assert.equal(evZero.anyDegraded, true);
    assert.equal(evZero.reason, 'msf_zero_sustained');

    // 2) 空抖动 MSF=1 只结束 MSF=0 计时，若此时叠加温和唤醒观察期，则空回调 1 绝不解除唤醒后哑火
    anom.noteGentleWake(t0 + 65_000);
    anom.noteMsfStatus('1', t0 + 70_000);
    assert.equal(anom.evaluate(t0 + 200_000).postWakeSilentSuspected, false);
    const evWakeDead = anom.evaluate(t0 + 365_000);
    assert.equal(evWakeDead.postWakeSilentSuspected, true);
    assert.equal(evWakeDead.anyDegraded, true);
    assert.equal(evWakeDead.reason, 'post_wake_silent_zombie');

    // 3) 连续出站 1504 ≥2 次 → outbound_fail_streak_1504；只有真实入站/出站 OK 才能解除
    anom.noteInbound(t0 + 370_000);
    assert.equal(anom.evaluate(t0 + 371_000).anyDegraded, false);
    anom.noteOutboundFail('1504', t0 + 380_000);
    assert.equal(anom.evaluate(t0 + 381_000).outboundFailActive, false);
    anom.noteOutboundFail('1504', t0 + 385_000);
    const evFail = anom.evaluate(t0 + 386_000);
    assert.equal(evFail.outboundFailActive, true);
    assert.equal(evFail.outboundFailCount, 2);
    assert.equal(evFail.reason, 'outbound_fail_streak_1504');
    // noteMsfStatus('1') 绝不清除出站连败
    anom.noteMsfStatus('1', t0 + 387_000);
    assert.equal(anom.evaluate(t0 + 388_000).outboundFailActive, true);
    // 真实出站成功清零
    anom.noteOutboundOk(t0 + 390_000);
    assert.equal(anom.evaluate(t0 + 391_000).anyDegraded, false);
  });

  check('账密登录多步验证状态机：杜绝 step 双重 +1（err=2）与重输账密继承旧 sid 死锁（140022012）', () => {
    const uin = '100000001';
    const md5 = '0123456789abcdef0123456789abcdef';

    // 1) 首次全新提交：step 必为 0，所有滑块/设备签名字段必为空
    const p0 = resolvePasswordLoginPlan({ uin, passwordMd5: md5, requestId: 'req-1', captchaExtra: null, prevPending: null });
    assert.equal(p0.step, 0);
    assert.equal(p0.req.step, 0);
    assert.equal(p0.req.proofWaterSid, '');
    assert.equal(p0.req.proofWaterSig, '');

    // 2) 腾讯返 140022008 + errStep=1 + verifyUrl（携带 sid=s_fresh）
    const ch1 = extractLoginChallengeFields({
      result: 140022008,
      loginErrorInfo: {
        step: 1,
        errMsg: '请完成滑块验证',
        proofWaterUrl: 'https://ti.qq.com/safe/tools/?sid=s_fresh'
      }
    });
    const pendingAfterChallenge = applyPasswordChallengeResult(p0.pending, uin, ch1);
    assert.ok(pendingAfterChallenge);
    assert.equal(pendingAfterChallenge.lastSentStep, 0);
    assert.equal(pendingAfterChallenge.nextStep, 1);
    assert.equal(pendingAfterChallenge.proofWaterSid, 's_fresh');

    // 3) 用户提交滑块 ticket+randStr：step 必须严格等于 1（绝不可错加成 2！）
    const p1 = resolvePasswordLoginPlan({
      uin,
      passwordMd5: md5,
      requestId: 'req-1',
      captchaExtra: { ticket: 'tkt_ok', randStr: '@abc', sid: 's_fresh' },
      prevPending: pendingAfterChallenge
    });
    assert.equal(p1.step, 1);
    assert.equal(p1.req.step, 1);
    assert.equal(p1.req.proofWaterSig, 'tkt_ok');
    assert.equal(p1.req.proofWaterRand, '@abc');
    assert.equal(p1.req.proofWaterSid, 's_fresh');

    // 4) 若服务端返回非验证类失败（如 result=2 或 140022012 且无 verifyUrl），必须立即清空 pendingPwdLogin
    const chFail = extractLoginChallengeFields({
      result: 2,
      loginErrorInfo: { step: 0, errMsg: '你太久没有操作，请重新登录。' }
    });
    const cleared = applyPasswordChallengeResult(p1.pending, uin, chFail);
    assert.equal(cleared, null);

    // 5) 即使内存里仍有旧 pending（含过期 sid/rand/newDeviceSig），用户重输账密（captchaExtra=null）必须强制清空并回到 step=0
    const pFresh = resolvePasswordLoginPlan({
      uin,
      passwordMd5: md5,
      requestId: 'req-2',
      captchaExtra: null,
      prevPending: pendingAfterChallenge
    });
    assert.equal(pFresh.step, 0);
    assert.equal(pFresh.req.step, 0);
    assert.equal(pFresh.req.proofWaterSid, '');
    assert.equal(pFresh.req.proofWaterRand, '');
    assert.equal(pFresh.req.newDeviceLoginSig, '');
    assert.equal(pFresh.pending.nextStep, null);

    // 6) result=2 / 140022012 绝不误分类为 token_expired_140022015（快登过期）
    const c2 = classifyLoginError('2', '你太久没有操作，请重新登录。');
    assert.equal(c2.phase, 'waiting-manual-login');
    assert.notEqual(c2.code, 'token_expired_140022015');
    const c12 = classifyLoginError('140022012', '验证已过期，请重新操作');
    assert.equal(c12.phase, 'waiting-manual-login');
    assert.notEqual(c12.code, 'token_expired_140022015');

    // 7) 140022010 / accounts.qq.com/safe/verify（手机 QQ 私有 ECDH 设备锁页）：清空上下文且不下发死链，明确引导扫码
    const chEcdh = extractLoginChallengeFields({
      result: 140022010,
      loginErrorInfo: {
        step: 2,
        proofWaterUrl: 'https://accounts.qq.com/safe/verify?_wv=2&_wwv=128&from=nt&sig=abc'
      }
    });
    assert.equal(applyPasswordChallengeResult(p1.pending, uin, chEcdh), null);
    const c10 = classifyLoginError(chEcdh.result, chEcdh.errMsg, chEcdh.verifyUrl);
    assert.equal(c10.phase, 'waiting-manual-login');
    assert.equal(c10.code, 'qq_device_ecdh_verify_140022010');
    assert.equal(c10.verifyUrl, '');
  });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
