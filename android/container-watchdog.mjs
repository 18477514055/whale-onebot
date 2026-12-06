// [layer: shell-android] 容器内统一登录/重连/双看门狗纯状态机与安全辅助（零外部依赖，随 APK 同步到 /opt/whale/）：
// 1. 协议端原生通道零误杀看门狗（绝不盲目杀进程把在线会话踢进扫码态：先核验快登可用性）
// 2. agent 控制台独立看门狗（只精准重启假死的 agentProc，保住 QQ 登录态与 OneBot 进程）
// 3. 登录失败分类、安全 verifyUrl 提取、稳定 machineId 派生、脱敏占位符免疫与禁登主号防线
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/** 不允许看门狗自动重启的交互/离线阶段（防 140022015 / 1006501 循环重启与刷码）。 */
const NON_RESTARTABLE_PHASES = new Set([
  'waiting-manual-login',
  'qr-ready',
  'qr-polling',
  'scanned',
  'pwd-logging-in',
  'verify-required',
  'kicked-offline',
  'token-expired',
  'stopping',
  'stopped'
]);

const BLOCK_RESTART_REASONS = new Set([
  'kicked_1006501',
  'token_expired_140022015',
  'manual_logout',
  'switch_account',
  'verify_required'
]);

export function isInteractiveOrOfflinePhase(phase) {
  return NON_RESTARTABLE_PHASES.has(String(phase || '').trim());
}

/** 从任意 MSF 错误文本提取 NTQQ 会话票据失效码（-10003 / -10004）；未命中返回空串。 */
export function extractMsfTicketErrorCode(raw) {
  const m = /(?:^|[^\d-])(-1000[34])\b/.exec(String(raw ?? '').trim());
  return m ? m[1] : '';
}

/** 识别 NTQQ MSF 会话票据失效错误（-10004 A2/D2 失效、-10003 未登录/无 A2）：温和 wake 无法自愈，需靠免扫码快登重建会话。 */
export function isMsfTicketInvalidError(code) {
  const s = extractMsfTicketErrorCode(code);
  return s === '-10003' || s === '-10004';
}

/**
 * 连续 MSF 票据失效风暴追踪器（根治 `-10003`/`-10004` 连环报错但 `msfStatus` 仍假报 `'1'` 的静默掉线）：
 * - 只有 `-10003` / `-10004` 会累加连续错码计数；
 * - MSF 瞬时抖动回调 `onMSFStatusChange 1` 绝不清零风暴；
 * - 只有真实健康证据（入站消息、成功出站或主动探活/热重连成功）才会重置风暴。
 */
export function createSsoTicketStormTracker({
  minCount = 3,
  defaultHoldMs = 180_000,
  defaultInboundSilenceMs = 180_000
} = {}) {
  let count = 0;
  let firstErrAt = 0;
  let lastErrAt = 0;
  let lastCode = '';
  let lastHealthyAt = 0;

  return {
    noteError(rawCode, now = Date.now()) {
      const code = extractMsfTicketErrorCode(rawCode);
      if (!code) return false;
      if (firstErrAt <= 0) firstErrAt = now;
      count += 1;
      lastErrAt = now;
      lastCode = code;
      return true;
    },
    noteHealthy(now = Date.now()) {
      const wasActive = count > 0 || firstErrAt > 0;
      count = 0;
      firstErrAt = 0;
      lastErrAt = 0;
      lastCode = '';
      lastHealthyAt = now;
      return wasActive;
    },
    snapshot(now = Date.now()) {
      return {
        count,
        firstErrAt,
        lastErrAt,
        lastCode,
        lastHealthyAt,
        activeDurationMs: firstErrAt > 0 ? Math.max(0, now - firstErrAt) : 0
      };
    },
    evaluate({
      now = Date.now(),
      inboundSilentMs = 0,
      holdMs = defaultHoldMs,
      inboundSilenceNeedMs = defaultInboundSilenceMs
    } = {}) {
      const activeDurationMs = firstErrAt > 0 ? Math.max(0, now - firstErrAt) : 0;
      const stormActive = count >= minCount;
      const held = stormActive && activeDurationMs >= holdMs;
      const inboundSilent = Number(inboundSilentMs || 0) >= inboundSilenceNeedMs;
      return {
        stormActive,
        held,
        inboundSilent,
        dead: held && inboundSilent,
        count,
        firstErrAt,
        lastErrAt,
        lastCode,
        activeDurationMs
      };
    }
  };
}

/** 识别 NTQQ MSF 长连接断开态（onMSFStatusChange 2 = kDisconnected，或 login-disconnected）。 */
export function isMsfDisconnectedStatus(status) {
  const s = String(status ?? '').trim().toLowerCase();
  return s === '2' || s === 'disconnected' || s === 'kdisconnected' || s === 'login-disconnected';
}

/** 识别 NTQQ MSF 中间悬空态（onMSFStatusChange 0 = connecting/unknown）；短暂瞬态正常，持续 >= 60s 须判为疑似挂起。 */
export function isMsfZeroStatus(status) {
  const s = String(status ?? '').trim().toLowerCase();
  return s === '0' || s === 'connecting';
}

/**
 * 真机假绿灯/哑火异常状态追踪器（2026-12-02 保守纯观测口径）：
 * 1) 捕获持续 MSF=0 (>= 60s) 与连续出站失败（如 1504 >= 2 次且期间无成功出站）；
 * 2) 捕获 LIMITED_GENTLE_WAKE 把 msfStatus 翻回 '1' 后，观察期(默认 5m)仍零入站/零成功出站的「唤醒后哑火」；
 * 3) 空抖动 onMSFStatusChange 1 绝不刷新真实健康时间（lastTrueHealthyAt），也不清除温和唤醒审计与出站失败连击。
 */
export function createHealthAnomalyTracker({
  msfZeroHoldMs = 60_000,
  outboundFailThreshold = 2,
  postWakeObserveMs = 5 * 60_000,
  shortMsfZeroMaxMs = 5_000,
  msfFlapWindowMs = 2 * 60_000,
  msfFlapThreshold = 3,
  msfFlapStormThreshold = 5
} = {}) {
  let msfZeroSince = 0;
  const shortMsfRecoveries = [];
  // 独立于单条入站清零的 2 分钟滑动窗口：即使期间零星漏进一两条消息，
  // 只要 2 分钟内仍持续每 ~18s 发生 0→1 瞬断（>=5 次），依然如实暴露高频抖动风暴（纯观测，不自动重登）。
  const rollingShortMsfRecoveries = [];
  let outboundFailCount = 0;
  let lastOutboundFailCode = '';
  let lastOutboundFailAt = 0;
  let postWakeAt = 0;
  let postWakePending = false;
  let postWakeAlerted = false;
  let lastTrueHealthyAt = 0;

  return {
    noteMsfStatus(status, now = Date.now()) {
      if (isMsfZeroStatus(status)) {
        if (!msfZeroSince) msfZeroSince = now;
        return;
      }
      const s = String(status ?? '').trim().toLowerCase();
      if (msfZeroSince > 0 && now >= msfZeroSince && now - msfZeroSince <= shortMsfZeroMaxMs &&
          ['1', 'online', 'connected'].includes(s)) {
        shortMsfRecoveries.push(now);
        if (shortMsfRecoveries.length > 64) shortMsfRecoveries.shift();
        rollingShortMsfRecoveries.push(now);
        if (rollingShortMsfRecoveries.length > 128) rollingShortMsfRecoveries.shift();
      }
      msfZeroSince = 0;
    },
    noteInbound(now = Date.now()) {
      lastTrueHealthyAt = Math.max(lastTrueHealthyAt, now);
      shortMsfRecoveries.length = 0;
      outboundFailCount = 0;
      lastOutboundFailCode = '';
      if (postWakePending && now > postWakeAt) {
        postWakePending = false;
        postWakeAlerted = false;
      }
    },
    noteOutboundOk(now = Date.now()) {
      lastTrueHealthyAt = Math.max(lastTrueHealthyAt, now);
      shortMsfRecoveries.length = 0;
      outboundFailCount = 0;
      lastOutboundFailCode = '';
      if (postWakePending && now > postWakeAt) {
        postWakePending = false;
        postWakeAlerted = false;
      }
    },
    noteOutboundFail(code = '', now = Date.now()) {
      outboundFailCount += 1;
      lastOutboundFailCode = String(code ?? '').trim() || 'unknown';
      lastOutboundFailAt = now;
    },
    noteGentleWake(now = Date.now()) {
      postWakeAt = now;
      postWakePending = true;
      postWakeAlerted = false;
    },
    noteForceRelogin() {
      msfZeroSince = 0;
      shortMsfRecoveries.length = 0;
      rollingShortMsfRecoveries.length = 0;
      outboundFailCount = 0;
      lastOutboundFailCode = '';
      lastOutboundFailAt = 0;
      postWakeAt = 0;
      postWakePending = false;
      postWakeAlerted = false;
    },
    markPostWakeAlerted() {
      postWakeAlerted = true;
    },
    evaluate(now = Date.now()) {
      const msfZeroHeldMs = msfZeroSince > 0 ? Math.max(0, now - msfZeroSince) : 0;
      const msfZeroHeld = msfZeroSince > 0 && msfZeroHeldMs >= msfZeroHoldMs;
      const outboundFailActive = outboundFailCount >= outboundFailThreshold;
      const postWakeElapsedMs = postWakePending && postWakeAt > 0 ? Math.max(0, now - postWakeAt) : 0;
      const postWakeSilentSuspected = postWakePending && postWakeAt > 0 && postWakeElapsedMs >= postWakeObserveMs;
      const recentMsfFlaps = shortMsfRecoveries.filter(at => now >= at && now - at <= msfFlapWindowMs).length;
      const msfFlaps2m = rollingShortMsfRecoveries.filter(at => now >= at && now - at <= msfFlapWindowMs).length;
      const msfFlapStorm = msfFlaps2m >= msfFlapStormThreshold;
      // Repeated short 0→1 callbacks with an unconfirmed send and no later
      // traffic are noteworthy, not proof of a lost login. Keep this separate
      // from anyDegraded: observing it must never cut off the same live bridge.
      const replyPathSuspected = recentMsfFlaps >= msfFlapThreshold &&
        lastOutboundFailCode === '1504' && lastOutboundFailAt > lastTrueHealthyAt;
      const anyDegraded = postWakeSilentSuspected || outboundFailActive || msfZeroHeld;
      let reason = '';
      if (postWakeSilentSuspected) reason = 'post_wake_silent_zombie';
      else if (outboundFailActive) reason = 'outbound_fail_streak_' + (lastOutboundFailCode || 'err');
      else if (msfZeroHeld) reason = 'msf_zero_sustained';
      return {
        msfZeroHeld,
        msfZeroHeldMs,
        outboundFailActive,
        outboundFailCount,
        lastOutboundFailCode,
        postWakeSilentSuspected,
        postWakeElapsedMs,
        postWakeAlerted,
        recentMsfFlaps,
        msfFlapThreshold,
        msfFlaps2m,
        msfFlapStormThreshold,
        msfFlapStorm,
        replyPathSuspected,
        anyDegraded,
        reason
      };
    },
    snapshot(now = Date.now()) {
      const ev = this.evaluate(now);
      return {
        msfZeroSince,
        msfZeroHeldMs: ev.msfZeroHeldMs,
        outboundFailCount,
        lastOutboundFailCode,
        lastOutboundFailAt,
        recentMsfFlaps: ev.recentMsfFlaps,
        msfFlaps2m: ev.msfFlaps2m,
        msfFlapStorm: ev.msfFlapStorm,
        replyPathSuspected: ev.replyPathSuspected,
        postWakeAt,
        postWakePending,
        postWakeSilentSuspected: ev.postWakeSilentSuspected,
        lastTrueHealthyAt
      };
    }
  };
}

/**
 * 原生通道零误杀看门狗状态机（2026-11-27 升级：兼顾「无快登绝不误杀」与「有快登遇到 MSF -10003/-10004 票据失效自动免扫码自愈」）：
 * - 连续 fail 2 次 → 返回 'wake'（进程内温和唤醒，不重登）；
 * - 温和唤醒后仍失败（MSF -10003/-10004 持续失败 3 次，或常规探活连续失败 4 次）：
 *   - 处于人工待机/扫码/被踢/过期态 → 返回 'none'；
 *   - 命中被踢/过期原因或 canQuickLogin !== true → 绝不杀进程，返回 'notify_offline' 立即通知人工介入；
 *   - 若 canQuickLogin === true 且 (allowRestart === true 或 allowQuickLoginRestart === true)：
 *     通过冷静期/15分钟冷却/每小时上限（默认 2 次）时返回 'quick_restart'（平滑退出走免扫码快登重建新鲜 A2/D2 票据）；
 *     超出限频预算仍恢复失败则立刻升级返回 'notify_offline'，杜绝任何静默假死。
 */
export function createNativeWatchdogState({
  wakeAfterFails = 2,
  restartAfterFails = 4,
  msfInvalidRestartAfterFails = 3,
  msfDisconnectRestartAfterFails = 3,
  restartCooldownMs = null,
  restartBackoffScheduleMs = [2 * 60_000, 5 * 60_000, 15 * 60_000],
  minUptimeBeforeRestartMs = 3 * 60_000,
  maxRestartsPerHour = 3,
  allowRestart = false,
  allowQuickLoginRestart = false,
  allowMsfDisconnectRecovery = false,
  allowZombieProbeRecovery = false
} = {}) {
  let consecutiveFails = 0;
  let wakeAttempted = false;
  let offlineNotified = false;
  let lastHealthyAt = 0;

  return {
    snapshot() {
      return { consecutiveFails, wakeAttempted, offlineNotified, lastHealthyAt };
    },
    recordSuccess(now = Date.now()) {
      consecutiveFails = 0;
      wakeAttempted = false;
      offlineNotified = false;
      lastHealthyAt = now;
    },
    recordFailure({
      phase = '',
      uptimeMs = 0,
      now = Date.now(),
      recentRestarts = [],
      canQuickLogin = false,
      offlineReason = '',
      msfTicketInvalid = false,
      msfDisconnected = false,
      zombieProbeDetected = false
    } = {}) {
      consecutiveFails += 1;
      if (isInteractiveOrOfflinePhase(phase)) {
        return 'none';
      }
      if (consecutiveFails >= wakeAfterFails && !wakeAttempted) {
        wakeAttempted = true;
        return 'wake';
      }
      const msfDisconnectTriggered = allowMsfDisconnectRecovery === true && msfDisconnected === true;
      const zombieProbeTriggered = allowZombieProbeRecovery === true && zombieProbeDetected === true;
      const threshold = msfTicketInvalid
        ? Math.min(restartAfterFails, msfInvalidRestartAfterFails)
        : (msfDisconnectTriggered ? Math.min(restartAfterFails, msfDisconnectRestartAfterFails) : restartAfterFails);
      if (consecutiveFails >= threshold && wakeAttempted) {
        if (BLOCK_RESTART_REASONS.has(String(offlineReason || '').trim())) {
          if (!offlineNotified) {
            offlineNotified = true;
            return 'notify_offline';
          }
          return 'none';
        }
        const quickSelfHealAllowed = canQuickLogin === true
          && (allowRestart || (allowQuickLoginRestart && (msfTicketInvalid === true || msfDisconnectTriggered || zombieProbeTriggered)));
        // 核心防反噬防线（Q14）：无可用快登票据或已移除/普通网络半开绝不盲杀重启；
        // 一旦无法恢复，停在 notify_offline，不再无依据反复尝试。
        if (!quickSelfHealAllowed) {
          if (!offlineNotified) {
            offlineNotified = true;
            return 'notify_offline';
          }
          // 2026-11-29 裁定（B2/B4）：这里原本还有一行
          //   if (canQuickLogin === true && (consecutiveFails - threshold) % 3 === 0) return 'wake';
          // 效果是"只要探活一直失败，就每 4.5 分钟无限发一次 wake"——一个自持的正反馈环。
          // 探活本身已被证明是坏尺子（恒返 1500/1502），因此这条无限唤醒**删除**，
          // 未满足重启条件时只停在 notify_offline，绝不再周期性制造网络变更事件。
          return 'none';
        }
        // 有可用快登票据且满足退避冷却与每小时上限：触发平滑免扫码快登重建会话
        if (uptimeMs >= minUptimeBeforeRestartMs) {
          const recentWindow = (Array.isArray(recentRestarts) ? recentRestarts : [])
            .filter((t) => Number.isFinite(t) && t > 0 && now - t < 3600_000);
          const lastRestartAt = recentWindow.length ? Math.max(...recentWindow) : 0;
          const scheduleIdx = Math.min(Math.max(0, recentWindow.length - 1), Math.max(0, restartBackoffScheduleMs.length - 1));
          const requiredCooldown = Number.isFinite(restartCooldownMs) && restartCooldownMs >= 0
            ? restartCooldownMs
            : (restartBackoffScheduleMs[scheduleIdx] ?? 15 * 60_000);
          const cooledDown = !lastRestartAt || (now - lastRestartAt >= requiredCooldown);
          if (cooledDown && recentWindow.length < maxRestartsPerHour) {
            return allowRestart ? 'restart' : 'quick_restart';
          }
        }
        // 处于冷静期或本小时自愈预算用尽：立即发离线告警，绝不静默
        if (!offlineNotified) {
          offlineNotified = true;
          return 'notify_offline';
        }
        return 'none';
      }
      return 'none';
    }
  };
}

/** 从 wrapper.node 登录响应对象安全提取滑块/新设备/非常用设备多步验证字段（不含任何密码）。 */
export function extractLoginChallengeFields(resp) {
  const errInfo = resp?.loginErrorInfo || {};
  const rawUrl = errInfo?.proofWaterUrl || errInfo?.verifyUrl || errInfo?.jumpUrl
    || resp?.proofWaterUrl || resp?.verifyUrl || resp?.jumpUrl || '';
  const verifyUrl = sanitizeVerifyUrl(rawUrl);
  let urlSid = '';
  if (verifyUrl) {
    try {
      const parsed = new URL(verifyUrl);
      urlSid = parsed.searchParams.get('proofWaterSid') || parsed.searchParams.get('sid') || '';
      if (!urlSid && parsed.hash) {
        const hp = new URLSearchParams(parsed.hash.replace(/^#\/?/, ''));
        urlSid = hp.get('proofWaterSid') || hp.get('sid') || '';
      }
    } catch {}
  }
  const tipsMsg = [errInfo?.tipsTitle, errInfo?.tipsContent, errInfo?.jumpWord]
    .map((x) => String(x ?? '').trim())
    .filter(Boolean)
    .join(' · ');
  const errMsg = String(errInfo?.errMsg ?? resp?.errMsg ?? '').trim() || tipsMsg;
  const rawStep = errInfo?.step ?? resp?.step;
  const nextStep = (rawStep !== undefined && rawStep !== null && rawStep !== '' && Number.isFinite(Number(rawStep)))
    ? Number(rawStep)
    : null;
  return {
    result: String(resp?.result ?? resp?.errCode ?? '').trim(),
    errMsg,
    nextStep,
    verifyUrl,
    errKeys: Object.keys(errInfo),
    proofWaterRand: String(errInfo?.proofWaterRand || resp?.proofWaterRand || errInfo?.randStr || resp?.randStr || '').trim(),
    proofWaterSid: String(errInfo?.proofWaterSid || resp?.proofWaterSid || errInfo?.sid || resp?.sid || urlSid).trim(),
    newDeviceLoginSig: String(errInfo?.newDeviceLoginSig || resp?.newDeviceLoginSig || '').trim(),
    newDeviceCheckSig: String(errInfo?.newDeviceCheckSig || resp?.newDeviceCheckSig || '').trim(),
    unusualDeviceCheckSig: String(errInfo?.unusualDeviceCheckSig || resp?.unusualDeviceCheckSig || '').trim(),
    unusualDeviceQrSig: String(errInfo?.unusualDeviceQrSig || resp?.unusualDeviceQrSig || '').trim(),
    newDevicePullQrCodeSig: String(errInfo?.newDevicePullQrCodeSig || resp?.newDevicePullQrCodeSig || '').trim(),
    deviceCheckSucceedSig: String(errInfo?.deviceCheckSucceedSig || resp?.deviceCheckSucceedSig || '').trim(),
    unusualDeviceCheckSucceedSig: String(errInfo?.unusualDeviceCheckSucceedSig || resp?.unusualDeviceCheckSucceedSig || '').trim(),
    registerSucceedSig: String(errInfo?.registerSucceedSig || resp?.registerSucceedSig || '').trim()
  };
}

/**
 * 计算本次账密登录（全新提交或滑块/新设备验证续步）应使用的请求参数与下一份内存状态。
 *
 * 根治两类真机死锁 Bug（2026-12-02 手机端 38479 现场实锤）：
 * 1. step 双重 +1 错位：服务端返 140022008 + errStep=1 时，续步必须直接发 step=1，不能再把 1 加成 2 导致腾讯秒拒 result=2；
 * 2. 重输账密污染旧 sid：全新提交（captchaExtra 为空）必须强制归零 step=0 并彻底丢弃旧验证上下文，否则携带过期 sid 会导致弹不出验证页且循环报 140022012。
 */
export function resolvePasswordLoginPlan({ uin, passwordMd5, requestId = '', captchaExtra = null, prevPending = null }) {
  const isCaptchaContinuation = Boolean(captchaExtra && typeof captchaExtra === 'object');
  const prev = (isCaptchaContinuation && prevPending && prevPending.uin === uin) ? prevPending : null;

  let step = 0;
  if (isCaptchaContinuation) {
    if (Number.isInteger(captchaExtra.step)) {
      step = captchaExtra.step;
    } else if (Number.isInteger(prev?.nextStep)) {
      step = prev.nextStep;
    } else if (Number.isInteger(prev?.lastSentStep)) {
      step = prev.lastSentStep + 1;
    } else if (Number.isInteger(prev?.step)) {
      step = prev.step + 1;
    } else {
      step = 1;
    }
  }

  const pick = (extraVal, prevVal) => String((isCaptchaContinuation ? (extraVal || prevVal) : '') || '').trim();
  const nextRand = pick(captchaExtra?.randStr, prev?.proofWaterRand);
  const nextSid = pick(captchaExtra?.sid, prev?.proofWaterSid);
  const nextNewDevSig = pick(captchaExtra?.newDeviceLoginSig, prev?.newDeviceLoginSig);
  const nextNewDevCheckSig = pick(captchaExtra?.newDeviceCheckSig, prev?.newDeviceCheckSig);
  const nextUnusualSig = pick(captchaExtra?.unusualDeviceCheckSig, prev?.unusualDeviceCheckSig);
  const nextDevSucceedSig = pick(captchaExtra?.deviceCheckSucceedSig, prev?.deviceCheckSucceedSig);
  const nextUnusualSucceedSig = pick(captchaExtra?.unusualDeviceCheckSucceedSig, prev?.unusualDeviceCheckSucceedSig);
  const nextRegSig = pick(captchaExtra?.registerSucceedSig, prev?.registerSucceedSig);
  const ticket = isCaptchaContinuation && captchaExtra?.ticket ? String(captchaExtra.ticket).trim() : '';

  const pending = {
    uin,
    requestId: String(requestId || ''),
    passwordMd5,
    step,
    lastSentStep: step,
    nextStep: null,
    proofWaterRand: nextRand,
    proofWaterSid: nextSid,
    newDeviceLoginSig: nextNewDevSig,
    newDeviceCheckSig: nextNewDevCheckSig,
    unusualDeviceCheckSig: nextUnusualSig,
    deviceCheckSucceedSig: nextDevSucceedSig,
    unusualDeviceCheckSucceedSig: nextUnusualSucceedSig,
    registerSucceedSig: nextRegSig
  };

  const req = {
    uin,
    passwordMd5,
    step,
    proofWaterSig: ticket,
    proofWaterRand: nextRand,
    proofWaterSid: nextSid,
    newDeviceLoginSig: nextNewDevSig,
    unusualDeviceCheckSig: nextUnusualSig,
    registerSucceedSig: nextRegSig
  };
  if (nextNewDevCheckSig) req.newDeviceCheckSig = nextNewDevCheckSig;
  if (nextDevSucceedSig) req.deviceCheckSucceedSig = nextDevSucceedSig;
  if (nextUnusualSucceedSig) req.unusualDeviceCheckSucceedSig = nextUnusualSucceedSig;

  return { step, ticket, pending, req };
}

export function isUnsupportedEcdhVerifyChallenge(result, verifyUrl = '') {
  const codeStr = String(result ?? '').trim();
  const urlStr = String(verifyUrl ?? '').trim().toLowerCase();
  if (urlStr.includes('accounts.qq.com/safe/verify')) return true;
  if (codeStr === '140022010' && (!urlStr || urlStr.includes('accounts.qq.com/'))) return true;
  return false;
}

/**
 * 将服务端返回的账密挑战结果合入内存待续上下文：
 * - 若有可承接的 verifyUrl（如 ti.qq.com 滑块）：记录服务端期望的 nextStep 与最新 sid/sig，绝不覆盖 lastSentStep；
 * - 若命中 accounts.qq.com/safe/verify（140022010 手 Q 私有 ECDH 设备锁页）或无 verifyUrl（非验证类失败）：立刻返回 null 清空上下文，杜绝死循环。
 */
export function applyPasswordChallengeResult(pending, uin, ch) {
  if (!pending || pending.uin !== uin || !ch || !ch.verifyUrl) return null;
  if (isUnsupportedEcdhVerifyChallenge(ch.result, ch.verifyUrl)) return null;
  const lastSent = Number.isInteger(pending.lastSentStep)
    ? pending.lastSentStep
    : (Number.isInteger(pending.step) ? pending.step : 0);
  const nextStep = (Number.isInteger(ch.nextStep) && ch.nextStep > lastSent)
    ? ch.nextStep
    : (lastSent + 1);
  return {
    ...pending,
    step: lastSent,
    lastSentStep: lastSent,
    nextStep,
    proofWaterRand: ch.proofWaterRand || pending.proofWaterRand || '',
    proofWaterSid: ch.proofWaterSid || pending.proofWaterSid || '',
    newDeviceLoginSig: ch.newDeviceLoginSig || pending.newDeviceLoginSig || '',
    newDeviceCheckSig: ch.newDeviceCheckSig || pending.newDeviceCheckSig || '',
    unusualDeviceCheckSig: ch.unusualDeviceCheckSig || pending.unusualDeviceCheckSig || '',
    deviceCheckSucceedSig: ch.deviceCheckSucceedSig || pending.deviceCheckSucceedSig || '',
    unusualDeviceCheckSucceedSig: ch.unusualDeviceCheckSucceedSig || pending.unusualDeviceCheckSucceedSig || '',
    registerSucceedSig: ch.registerSucceedSig || pending.registerSucceedSig || ''
  };
}

/**
 * 分类 QQ 原生登录/断连错误码，映射为统一可读中文原因与状态阶段。
 */
export function classifyLoginError(result, errMsg = '', verifyUrl = '') {
  const codeStr = String(result ?? '').trim();
  const msgStr = String(errMsg ?? '').trim();
  const safeVerify = sanitizeVerifyUrl(verifyUrl);
  if (isUnsupportedEcdhVerifyChallenge(codeStr, safeVerify)) {
    return {
      code: 'qq_device_ecdh_verify_140022010',
      phase: 'waiting-manual-login',
      message: '滑块校验已通过，但腾讯触发了手机 QQ 专属 ECDH 设备锁核验（140022010），普通网页无法承接此页（继续打开只会提示升级手机 QQ）。请直接点击上方「扫码登录」完成一次登录即可建立设备信任',
      verifyUrl: '',
      needsManualLogin: true,
      blockAutoRestart: true
    };
  }
  if (safeVerify) {
    const isNewDevice = /新设备|非常用|短信|device|unusual/i.test(msgStr) || /device|sms|unusual/i.test(safeVerify);
    return {
      code: isNewDevice ? 'new_device_verify_required' : 'verify_required',
      phase: 'verify-required',
      message: msgStr || (isNewDevice
        ? '腾讯安全中心要求完成新设备或短信验证，请点击验证按钮完成后继续'
        : '腾讯安全中心要求完成滑块验证，请点击验证按钮完成后继续'),
      verifyUrl: safeVerify,
      needsManualLogin: true,
      blockAutoRestart: true
    };
  }
  if (codeStr === '2' || codeStr === '140022012' || /太久没有操作|验证.*(?:过期|失效|超时)|滑块.*(?:过期|失效|超时)/i.test(msgStr)) {
    return {
      code: codeStr ? ('pwd_session_expired_' + codeStr) : 'pwd_session_expired',
      phase: 'waiting-manual-login',
      message: (msgStr || '本次登录验证已超时失效') + '（已自动清空旧验证上下文，请重新点一次登录）',
      verifyUrl: '',
      needsManualLogin: true,
      blockAutoRestart: true
    };
  }
  if (codeStr === '140022015' || /140022015|(?:快登|令牌|票据|token).*(?:过期|失效|expired)|invalid.*token/i.test(msgStr)) {
    return {
      code: 'token_expired_140022015',
      phase: 'token-expired',
      message: 'QQ 快登令牌已过期（140022015），请手动通过扫码重新上线',
      verifyUrl: '',
      needsManualLogin: true,
      blockAutoRestart: true
    };
  }
  if (codeStr === '1006501' || /1006501|风控|外挂|安全中心|踢|kicked|风险|被迫下线/i.test(msgStr)) {
    return {
      code: 'kicked_1006501',
      phase: 'kicked-offline',
      message: msgStr || '账号被 QQ 安全中心或异地登录踢下线（1006501），请核查网络出口是否直连后手动重登',
      verifyUrl: '',
      needsManualLogin: true,
      blockAutoRestart: true
    };
  }
  if (codeStr === '1006514' || /1006514|网络|timeout|disconnect|连接异常/i.test(msgStr)) {
    return {
      code: 'net_err_1006514',
      phase: 'degraded',
      message: msgStr || 'QQ 原生网络连接异常（1006514），等待网络恢复后温和重连',
      verifyUrl: '',
      needsManualLogin: false,
      blockAutoRestart: false
    };
  }
  if (/密码错误|password.*invalid|incorrect/i.test(msgStr)) {
    return {
      code: codeStr ? ('qq_err_' + codeStr) : 'password_invalid',
      phase: 'waiting-manual-login',
      message: msgStr || '账号或密码不正确，请核对后重试',
      verifyUrl: '',
      needsManualLogin: true,
      blockAutoRestart: true
    };
  }
  if (codeStr === '140022008') {
    return {
      code: 'qq_err_140022008',
      phase: 'waiting-manual-login',
      message: msgStr
        ? ('账密登录被拒（140022008）：' + msgStr + '（建议直接切「扫码登录」一次）')
        : '账密登录被腾讯拒绝（140022008：当前桌面协议环境或账号被腾讯策略限制仅允许扫码），建议点击上方「扫码登录」一次建立快登票据',
      verifyUrl: '',
      needsManualLogin: true,
      blockAutoRestart: true
    };
  }
  return {
    code: codeStr ? ('qq_err_' + codeStr) : 'login_failed',
    phase: 'waiting-manual-login',
    message: msgStr || (codeStr ? ('QQ 登录未通过（错误码 ' + codeStr + '），请手动重新登录') : 'QQ 登录未通过，请手动重新登录'),
    verifyUrl: '',
    needsManualLogin: true,
    blockAutoRestart: true
  };
}

/** 仅放行腾讯官方 HTTPS 验证页域名，防止将非法链接推送给 WebView。 */
export function sanitizeVerifyUrl(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s || s.length > 2048) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return '';
    const h = u.hostname.toLowerCase();
    const ok = h === 'qq.com' || h.endsWith('.qq.com')
      || h === 'tencent.com' || h.endsWith('.tencent.com')
      || h === 'gtimg.com' || h.endsWith('.gtimg.com')
      || h === 'gtimg.cn' || h.endsWith('.gtimg.cn');
    return ok ? s : '';
  } catch {
    return '';
  }
}

/** 仅放行腾讯官方一次性登录授权链接（如 https://txz.qq.com/p?k=...）。 */
export function sanitizeQrUrl(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s || s.length > 512) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return '';
    const h = u.hostname.toLowerCase();
    if (h === 'txz.qq.com' || h.endsWith('.qq.com')) return s;
    return '';
  } catch {
    return '';
  }
}

/** 从设备伪造目录读取稳定 32 位十六进制 machineId，保证跨重启一致。 */
export function readStableMachineId(deviceDir = '/opt/whale/device') {
  const customFile = path.join(deviceDir, 'machine-id');
  for (const p of [customFile, '/etc/machine-id']) {
    try {
      const s = fs.readFileSync(p, 'utf8').trim().toLowerCase();
      if (/^[0-9a-f]{16,64}$/.test(s)) return s.slice(0, 32);
    } catch { /* try next */ }
  }
  // Windows 或无 /etc/machine-id 容器：在 deviceDir 持久化一份稳定 32 位 hex machine-id
  try {
    fs.mkdirSync(deviceDir, { recursive: true });
    const generated = crypto.createHash('sha256')
      .update(`${os.hostname()}:${os.platform()}:${os.arch()}:${deviceDir}`)
      .digest('hex')
      .slice(0, 32);
    fs.writeFileSync(customFile, generated + '\n', 'utf8');
    return generated;
  } catch { /* fallback */ }
  return '';
}

export function createAgentConsoleWatchdogState({
  graceAfterStartMs = 120_000,
  failThreshold = 3,
  healthyResetAttemptsAfterMs = 10 * 60_000
} = {}) {
  let consecutiveFails = 0;
  let seenHealthy = false;
  let attemptsResetDone = false;

  return {
    resetForNewProcess() {
      consecutiveFails = 0;
      seenHealthy = false;
      attemptsResetDone = false;
    },
    snapshot() {
      return { consecutiveFails, seenHealthy, attemptsResetDone };
    },
    recordHealthy({ now = Date.now(), startedAt = 0 } = {}) {
      consecutiveFails = 0;
      seenHealthy = true;
      const elapsed = startedAt > 0 ? now - startedAt : 0;
      if (!attemptsResetDone && elapsed >= healthyResetAttemptsAfterMs) {
        attemptsResetDone = true;
        return { shouldResetAttempts: true };
      }
      return { shouldResetAttempts: false };
    },
    recordFailure({ now = Date.now(), startedAt = 0 } = {}) {
      const elapsed = startedAt > 0 ? now - startedAt : 0;
      if (!seenHealthy && elapsed < graceAfterStartMs) {
        return { restartAgentOnly: false, ignoredInGrace: true };
      }
      consecutiveFails += 1;
      if (consecutiveFails >= failThreshold) {
        consecutiveFails = 0;
        seenHealthy = false;
        return { restartAgentOnly: true, ignoredInGrace: false };
      }
      return { restartAgentOnly: false, ignoredInGrace: false };
    }
  };
}

export function readRestartHistory(stampFile, now = Date.now(), windowMs = 3600_000) {
  try {
    const raw = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
    if (!Array.isArray(raw)) return [];
    const win = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0 ? Number(windowMs) : 3600_000;
    return raw.map(Number).filter((t) => Number.isFinite(t) && t > 0 && now - t < win);
  } catch {
    return [];
  }
}

export function recordRestartTimestamp(stampFile, now = Date.now(), windowMs = 3600_000) {
  const next = [...readRestartHistory(stampFile, now, windowMs), now];
  fs.mkdirSync(path.dirname(stampFile), { recursive: true });
  fs.writeFileSync(stampFile, JSON.stringify(next) + '\n', 'utf8');
  return next;
}

const PLACEHOLDER_BOT_UINS = new Set(['', '10000']);
const PLACEHOLDER_OWNER_UINS = new Set(['', '10001']);
const PLACEHOLDER_BOT_UIDS = new Set(['', 'u_placeholder']);
const UIN_RE = /^[1-9]\d{4,15}$/;

export function cleanUin(value, placeholders = PLACEHOLDER_BOT_UINS) {
  const s = String(value ?? '').trim();
  if (!UIN_RE.test(s) || placeholders.has(s)) return '';
  return s;
}

function cleanUid(value) {
  const s = String(value ?? '').trim();
  if (!s || PLACEHOLDER_BOT_UIDS.has(s)) return '';
  return s;
}

function readAccountFileLiterals(accountFile) {
  const out = { botUin: '', ownerUin: '', botUid: '' };
  if (!accountFile) return out;
  try {
    const src = fs.readFileSync(accountFile, 'utf8');
    const matchConst = (name) => {
      const m = new RegExp(`export\\s+const\\s+${name}\\s*=[^;\\n]*['"]([^'"]+)['"]`).exec(src);
      return m ? m[1].trim() : '';
    };
    out.botUin = cleanUin(matchConst('BOT_UIN'), PLACEHOLDER_BOT_UINS);
    out.ownerUin = cleanUin(matchConst('OWNER_UIN'), PLACEHOLDER_OWNER_UINS);
    out.botUid = cleanUid(matchConst('BOT_UID'));
  } catch { /* ignore */ }
  return out;
}

/**
 * 解析容器运行时真实机器人/主人身份，绝不把仓库脱敏占位符（10000/10001/u_placeholder）当作有效账号，
 * 也不提前 import src/config/account.mjs（避免冻结 ESM 缓存）。
 */
export function resolveContainerAccount({
  env = process.env,
  stateDir = '/opt/whale/qq-state',
  agentConfigFile = '/agent/data/config.json',
  accountFile = '/qq-onebot/src/config/account.mjs'
} = {}) {
  const fileLiterals = readAccountFileLiterals(accountFile);

  let identity = null;
  try {
    identity = JSON.parse(fs.readFileSync(path.join(stateDir, 'identity.json'), 'utf8'));
  } catch { identity = null; }

  let agentCfg = null;
  try {
    agentCfg = JSON.parse(fs.readFileSync(agentConfigFile, 'utf8'));
  } catch { agentCfg = null; }

  const ownerUin =
    cleanUin(env?.QQ_OWNER_UIN, PLACEHOLDER_OWNER_UINS)
    || fileLiterals.ownerUin
    || cleanUin(agentCfg?.admin?.ownerUin, PLACEHOLDER_OWNER_UINS);

  const identityUin = cleanUin(identity?.uin, PLACEHOLDER_BOT_UINS);
  const botUin =
    cleanUin(env?.QQ_BOT_UIN, PLACEHOLDER_BOT_UINS)
    || fileLiterals.botUin
    || (identityUin && identityUin !== ownerUin ? identityUin : '');

  const botUid =
    cleanUid(env?.QQ_BOT_UID)
    || fileLiterals.botUid
    || cleanUid(identity?.uid);

  return { botUin, ownerUin, botUid };
}

export function applyResolvedAccountToEnv({ botUin = '', ownerUin = '', botUid = '' } = {}, env = process.env) {
  if (!env) return;
  if (cleanUin(botUin, PLACEHOLDER_BOT_UINS)) env.QQ_BOT_UIN = String(botUin).trim();
  if (cleanUin(ownerUin, PLACEHOLDER_OWNER_UINS)) env.QQ_OWNER_UIN = String(ownerUin).trim();
  if (cleanUid(botUid)) env.QQ_BOT_UID = String(botUid).trim();
}

export function pickQuickLoginEntry(entries, botUin = '', ownerUin = '') {
  const arr = Array.isArray(entries) ? entries.filter((x) => x && x.isQuickLogin === true && cleanUin(x.uin, PLACEHOLDER_BOT_UINS)) : [];
  if (botUin) return arr.find((x) => String(x.uin).trim() === botUin) || null;
  const nonOwner = arr.filter((x) => !ownerUin || String(x.uin).trim() !== ownerUin);
  return nonOwner.length === 1 ? nonOwner[0] : null;
}

export function isAcceptableLoginIdentity(value, { expectedBotUin = '', ownerUin = '' } = {}) {
  const uin = cleanUin(value?.uin, PLACEHOLDER_BOT_UINS);
  const uid = typeof value?.uid === 'string' ? value.uid.trim() : '';
  if (!uin || !uid) return { ok: false, reason: 'unexpected-login-identity' };
  if (ownerUin && uin === ownerUin) return { ok: false, reason: 'unexpected-owner-identity' };
  if (expectedBotUin && uin !== expectedBotUin) return { ok: false, reason: 'unexpected-login-identity' };
  return { ok: true, uin, uid };
}

/**
 * 轻量本机外网 TCP 连通探测（用于区分「本机断网」与「外网畅通但 NTQQ MSF 假在线僵尸态」）：
 * 并行探测多个目标，任一建连成功立即销毁全部 socket 并返回 reachable:true；全失败或超时返回 false。
 */
export function probeTcpConnectivity(
  targets = [
    { host: 'msfwifi.3g.qq.com', port: 8080 },
    { host: 'qq.com', port: 443 },
    { host: '223.5.5.5', port: 53 }
  ],
  timeoutMs = 3000
) {
  const list = Array.isArray(targets) ? targets.filter((t) => t && t.host && Number(t.port) > 0) : [];
  if (!list.length) return Promise.resolve({ reachable: false, target: '' });
  return new Promise((resolve) => {
    let settled = false;
    let remaining = list.length;
    const sockets = [];
    const finish = (reachable, target = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const s of sockets) { try { s.destroy(); } catch {} }
      resolve({ reachable, target });
    };
    const timer = setTimeout(() => finish(false, ''), Math.max(200, Number(timeoutMs) || 3000));
    timer.unref?.();
    for (const item of list) {
      const label = `${item.host}:${item.port}`;
      let sock;
      try {
        sock = net.connect({ host: item.host, port: Number(item.port) });
        sockets.push(sock);
      } catch {
        if (--remaining <= 0) finish(false, '');
        continue;
      }
      sock.once('connect', () => finish(true, label));
      sock.once('error', () => {
        try { sock.destroy(); } catch {}
        if (--remaining <= 0) finish(false, '');
      });
    }
  });
}
