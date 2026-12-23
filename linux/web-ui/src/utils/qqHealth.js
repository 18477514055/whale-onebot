/**
 * 统一 QQ 健康与登录态解析器（与 Android QqAuthState.java 口径严格对齐）：
 * 仅当 onebot-ready / agent-started / agent-running 且无 MSF 断连/票据风暴/保守异常时判为在线，
 * 非在线精确细分：初始化中 / 待扫码 / 已掉线 / 未启动。
 */

export function isSafeTencentUrl(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s.startsWith('https://') || s.length > 2048) return false;
  try {
    const h = new URL(s).hostname.toLowerCase();
    return h === 'qq.com' || h.endsWith('.qq.com')
      || h === 'tencent.com' || h.endsWith('.tencent.com')
      || h === 'gtimg.com' || h.endsWith('.gtimg.com')
      || h === 'gtimg.cn' || h.endsWith('.gtimg.cn');
  } catch {
    return false;
  }
}

export const SNAPSHOT_STALE_AFTER_MS = 120_000;

export function parseRawQqHealth(raw = {}, {
  fallbackUin = '',
  containerRunning = false,
  botRunning = false,
  qqRunning,
  snapshotAgeMs = -1,
  snapshotStale: explicitStale = false
} = {}) {
  const phase = String(raw.phase || raw.state || '').trim();
  const uin = String(raw.uin || fallbackUin || '').trim();
  const msfStatus = String(raw.msfStatus ?? '').trim();
  const msfLow = msfStatus.toLowerCase();
  const msfDisconnected = ['2', 'disconnected', 'kdisconnected', 'login-disconnected'].includes(msfLow);

  const ssoErrCount = Number(raw.health?.sso?.ticketErrorCount || 0);
  const lastMsfError = String(raw.lastMsfError || '').trim();
  const ssoInvalid = ssoErrCount >= 3 || (ssoErrCount === 0 && lastMsfError === '-10003') || Boolean(raw.ssoTicketInvalid);

  const offlineReason = String(raw.offlineReason || '').trim();
  const offlineMessage = String(raw.offlineMessage || '').trim();
  const termSource = String(raw.terminalEvidence?.source || '').trim();
  const termAt = Number(raw.terminalEvidence?.observedAt || 0);
  const nativeOfflineNotice = phase === 'kicked-offline' && termSource === 'native.lifecycle' && termAt > 0;
  const localTicketStop = (phase === 'token-expired' && termSource === 'local.ticket_rule' && termAt > 0)
    || (Boolean(raw.needsManualLogin) && (phase === 'token-expired' || phase === 'recovering')
      && (offlineReason === 'sso_ticket_revoked_-10003' || offlineReason === 'sso_ticket_revoked_-10004'));
  const quickRecord = String(raw.quickRecord || 'unknown').trim();
  const quickFlag = String(raw.quickFlag || 'unknown').trim();
  const quickStage = String(raw.quickStage || 'idle').trim();
  const quickLoginResultCode = raw.quickLoginResultCode != null ? String(raw.quickLoginResultCode).trim() : '';
  const hasQuickOutcome = Boolean(
    (raw.needsManualLogin && (phase === 'token-expired' || phase === 'waiting-manual-login') && /^-?[0-9]{1,9}$/.test(quickLoginResultCode))
    || (raw.needsManualLogin && phase === 'waiting-manual-login'
      && /^(not_submitted|cancelled|unavailable|channel_timeout|identity_rejected|exception|verification|rejected)$/.test(quickStage))
  );
  const unconfirmedSinceTraffic = Number(raw.unconfirmedSinceTraffic || 0);
  const restoredPrompt = Boolean(raw.restoredPrompt);
  const anomaly = raw.health?.anomaly || {};
  const postWakeSilent = Boolean(anomaly.postWakeSilentSuspected) || offlineReason.startsWith('post_wake_');
  const outboundFailCount = Number(anomaly.outboundFailCount || 0);
  const lastOutboundFailCode = String(anomaly.lastOutboundFailCode || '').trim();
  const msfZeroHeldMs = Number(anomaly.msfZeroHeldMs || 0);
  const anomalyDegraded = Boolean(raw.anomalyDegraded)
    || postWakeSilent
    || unconfirmedSinceTraffic >= 2
    || outboundFailCount >= 2
    || msfZeroHeldMs >= 60_000
    || offlineReason.startsWith('outbound_fail_')
    || offlineReason.startsWith('msf_zero_');

  const confirmedSessionEnd = localTicketStop || (!hasQuickOutcome && ['kicked-offline', 'token-expired'].includes(phase))
    || phase === 'waiting-manual-login';
  const hasQqProcessFlag = typeof qqRunning === 'boolean';
  const qqAlive = hasQqProcessFlag ? qqRunning : true;
  const ageMs = Number.isFinite(Number(snapshotAgeMs)) ? Number(snapshotAgeMs) : -1;
  const snapshotStale = Boolean(explicitStale) || (ageMs > SNAPSHOT_STALE_AFTER_MS);

  const silenceVerdict = String(raw.health?.silence?.lastVerdict || '').trim();
  const onlinePhases = new Set(['onebot-ready', 'agent-started', 'agent-running']);
  const initPhases = new Set(['starting', 'authenticated', 'initializing-session', 'starting-session', 'waiting-session-ready', 'session-ready']);
  const online = qqAlive && !snapshotStale && Boolean(uin) && onlinePhases.has(phase)
    && !msfDisconnected && !ssoInvalid && !anomalyDegraded && !nativeOfflineNotice && !localTicketStop;

  const offlineAlert = ['kicked-offline', 'token-expired', 'waiting-manual-login', 'qr-ready'].includes(phase)
    || localTicketStop || nativeOfflineNotice || hasQuickOutcome
    || (Boolean(raw.needsManualLogin) && !online);

  let quickRecordLabel = '未核验';
  if (quickRecord === 'eligible') {
    quickRecordLabel = (quickStage === 'rejected' && quickLoginResultCode === '140022015')
      ? '有记录，本次快登已被拒绝（140022015）' : '已匹配，可尝试免扫码快登';
  } else if (quickRecord === 'missing') quickRecordLabel = '列表为空';
  else if (quickRecord === 'not_eligible') {
    quickRecordLabel = quickFlag === 'disabled' ? '有记录，快登标志为否'
      : quickFlag === 'absent' ? '有记录，未返回快登标志'
        : quickFlag === 'mixed' ? '多条记录快登标志不一致' : '有记录，未确认可快登';
  } else if (quickRecord === 'mismatch') quickRecordLabel = '未匹配机器人账号';
  else if (quickRecord === 'ambiguous') quickRecordLabel = '无法唯一确认账号';
  else if (quickRecord === 'read_error') quickRecordLabel = '读取快登列表异常';
  else if (quickRecord === 'read_timeout') quickRecordLabel = '读取快登列表超时';
  else if (quickRecord === 'unavailable') quickRecordLabel = '快登列表接口不可用';

  let badge = '未启动';
  let shortBadge = '未启动';
  let tone = 'warn';
  if (localTicketStop) {
    badge = '本地保护停止 · 保留快登入口';
    shortBadge = '本地保护停止';
    tone = 'err';
  } else if (nativeOfflineNotice) {
    badge = '收到 QQ 原生下线通知';
    shortBadge = '原生下线通知';
    tone = 'err';
  } else if (hasQuickOutcome) {
    badge = quickLoginResultCode === '140022015'
      ? '快登被拒绝 (140022015) · 请改扫码'
      : `快登未完成 (${quickStage || quickLoginResultCode})`;
    shortBadge = '快登未完成';
    tone = 'warn';
  } else if (confirmedSessionEnd) {
    if (phase === 'kicked-offline') { badge = '已掉线 · 被踢下线'; shortBadge = '已掉线'; tone = 'err'; }
    else if (phase === 'token-expired') { badge = '已掉线 · 登录已失效'; shortBadge = '已掉线'; tone = 'err'; }
    else { badge = '待人工登录 · 可尝试快登或扫码'; shortBadge = '待人工登录'; tone = 'warn'; }
  } else if (hasQqProcessFlag && !qqRunning) {
    badge = '未启动';
    shortBadge = '未启动';
    tone = 'warn';
  } else if (snapshotStale) {
    badge = '状态已过期 · 未知';
    shortBadge = '状态未知';
    tone = 'warn';
  } else if (containerRunning || botRunning || phase) {
    if (online) { badge = `在线 · ${uin}`; shortBadge = `在线 (${uin})`; tone = 'ok'; }
    else if (initPhases.has(phase)) { badge = '初始化中…'; shortBadge = '初始化中'; tone = 'warn'; }
    else if (phase === 'qr-ready') { badge = '待扫码确认'; shortBadge = '待扫码'; tone = 'warn'; }
    else if (phase === 'scanned') { badge = '已扫码 · 待确认'; shortBadge = '已扫码待确认'; tone = 'warn'; }
    else if (msfDisconnected) { badge = '已掉线 · 长连接断开'; shortBadge = '已掉线'; tone = 'err'; }
    else if (ssoInvalid) { badge = `已掉线 · 票据异常 ${lastMsfError || '-10003'}`; shortBadge = '已掉线'; tone = 'err'; }
    else if (postWakeSilent) { badge = '疑似哑火 · 唤醒后零入站'; shortBadge = '已掉线'; tone = 'err'; }
    else if (outboundFailCount >= 2 || offlineReason.startsWith('outbound_fail_')) {
      badge = `已掉线 · 发送连败 ${lastOutboundFailCode || '1504'}`; shortBadge = '已掉线'; tone = 'err';
    } else if (msfZeroHeldMs >= 60_000 || offlineReason.startsWith('msf_zero_')) {
      badge = '已掉线 · MSF 挂起'; shortBadge = '已掉线'; tone = 'err';
    } else if (phase === 'degraded') { badge = '已掉线 · 降级观测'; shortBadge = '已掉线'; tone = 'err'; }
    else if (phase === 'stopped') { badge = '未启动'; shortBadge = '未启动'; tone = 'warn'; }
    else if (phase) { badge = `初始化中 · ${phase}`; shortBadge = '初始化中'; tone = 'warn'; }
  }

  let silenceAlertBadge = '';
  if (postWakeSilent) silenceAlertBadge = '⚠ 唤醒后零入站';
  else if (outboundFailCount >= 2 || offlineReason.startsWith('outbound_fail_')) {
    silenceAlertBadge = `⚠ 发送连败(${lastOutboundFailCode || '1504'})`;
  } else if (msfZeroHeldMs >= 60_000 || offlineReason.startsWith('msf_zero_')) {
    silenceAlertBadge = '⚠ 长连挂起(MSF=0)';
  } else if (silenceVerdict === 'INBOUND_STALL_SUSPECT') silenceAlertBadge = '⚠ 疑似入站停滞';
  else if (silenceVerdict === 'SILENT_NO_REPLY') silenceAlertBadge = '⚠ 静默无回复';

  const riskRaw = raw.riskDefense && typeof raw.riskDefense === 'object' ? raw.riskDefense : {};
  const riskLevel = String(riskRaw.level || 'green').trim().toLowerCase();
  const riskDefense = {
    level: ['green', 'yellow', 'red'].includes(riskLevel) ? riskLevel : 'green',
    reason: String(riskRaw.reason || '').trim(),
    cooldownUntil: Number(riskRaw.cooldownUntil || 0)
  };
  const warmupRaw = raw.coldStartWarmup && typeof raw.coldStartWarmup === 'object' ? raw.coldStartWarmup : {};
  const coldStartWarmup = {
    active: Boolean(warmupRaw.active),
    ageHours: Number(warmupRaw.ageHours || 0),
    totalHours: Number(warmupRaw.totalHours || 48),
    rateFactor: Number(warmupRaw.rateFactor ?? warmupRaw.rateScale ?? 1)
  };

  return {
    raw, phase, uin, online, offlineAlert, snapshotStale, snapshotAgeMs: ageMs,
    hostname: String(raw.hostname || '').trim(),
    msfStatus, msfDisconnected, ssoInvalid, ssoErrCount, lastMsfError,
    offlineReason, offlineMessage,
    postWakeSilent, outboundFailCount, lastOutboundFailCode, msfZeroHeldMs, anomalyDegraded,
    silenceVerdict, silenceAlertBadge,
    riskDefense, coldStartWarmup,
    canQuickLogin: Boolean(raw.canQuickLogin),
    nativeOfflineNotice, localTicketStop, hasQuickOutcome, restoredPrompt, unconfirmedSinceTraffic,
    quickRecord, quickFlag, quickStage, quickLoginResultCode, quickRecordLabel,
    loginSegmentId: String(raw.loginSegmentId || '').trim(),
    terminalEvidence: raw.terminalEvidence || null,
    qrAt: Number(raw.qrAt || 0),
    lastInboundAt: Number(raw.health?.lastInboundAt || 0),
    lastOutboundOkAt: Number(raw.health?.lastOutboundOkAt || raw.lastOutboundOkAt || 0),
    badge, shortBadge, tone
  };
}

export function parseQqHealth(snapshot) {
  let raw = {};
  try {
    if (snapshot?.botStateJson) raw = JSON.parse(snapshot.botStateJson);
  } catch {}
  let active = null;
  if (snapshot?.bots?.length) {
    active = snapshot.bots.find((b) => b.id === snapshot.activeBotId) || snapshot.bots[0];
    if (!raw || !Object.keys(raw).length) {
      raw = active?.runtime?.qq?.raw || active?.runtime?.qq || {};
    }
  }
  const hasQqRun = typeof active?.runtime?.qq?.running === 'boolean' || typeof snapshot?.botRunning === 'boolean';
  const qqRun = typeof active?.runtime?.qq?.running === 'boolean'
    ? active.runtime.qq.running
    : (typeof snapshot?.botRunning === 'boolean' ? snapshot.botRunning : undefined);
  const ageMs = typeof active?.runtime?.qq?.snapshotAgeMs === 'number'
    ? active.runtime.qq.snapshotAgeMs
    : (typeof snapshot?.botStateAgeMs === 'number' ? snapshot.botStateAgeMs : -1);
  return parseRawQqHealth(raw, {
    fallbackUin: snapshot?.loginUin || '',
    containerRunning: Boolean(snapshot?.containerRunning),
    botRunning: Boolean(snapshot?.botRunning),
    qqRunning: hasQqRun ? qqRun : undefined,
    snapshotAgeMs: ageMs,
    snapshotStale: Boolean(active?.runtime?.qq?.snapshotStale || snapshot?.snapshotStale)
  });
}

export function parseBotQqHealth(bot, snapshot) {
  const bots = Array.isArray(snapshot?.bots) ? snapshot.bots : [];
  const activeId = snapshot?.activeBotId || bots[0]?.id || '';
  const isActive = Boolean(bot?.id && bot.id === activeId);
  const botRaw = bot?.runtime?.qq?.raw || bot?.runtime?.qq;
  if (botRaw && Object.keys(botRaw).length) {
    const hasQqRun = typeof bot?.runtime?.qq?.running === 'boolean' || (isActive && typeof snapshot?.botRunning === 'boolean');
    const qqRun = typeof bot?.runtime?.qq?.running === 'boolean'
      ? bot.runtime.qq.running
      : (isActive && typeof snapshot?.botRunning === 'boolean' ? snapshot.botRunning : undefined);
    const ageMs = typeof bot?.runtime?.qq?.snapshotAgeMs === 'number'
      ? bot.runtime.qq.snapshotAgeMs
      : (isActive && typeof snapshot?.botStateAgeMs === 'number' ? snapshot.botStateAgeMs : -1);
    return parseRawQqHealth(botRaw, {
      fallbackUin: bot?.runtime?.qq?.uin || (isActive ? snapshot?.loginUin : ''),
      containerRunning: Boolean(bot?.runtime?.qq?.running || (isActive && snapshot?.containerRunning)),
      botRunning: Boolean(bot?.runtime?.qq?.running || (isActive && snapshot?.botRunning)),
      qqRunning: hasQqRun ? qqRun : undefined,
      snapshotAgeMs: ageMs,
      snapshotStale: Boolean(bot?.runtime?.qq?.snapshotStale || (isActive && snapshot?.snapshotStale))
    });
  }
  if (isActive && snapshot) return parseQqHealth(snapshot);
  return parseRawQqHealth({}, {});
}
