/**
 * Unified QQ health & silence/anomaly parser shared by Desktop DeviceWorkspace & App notification watcher.
 * Mirrors Android QqAuthState.java rules (2026-12-02 conservative anomaly detection).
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

export function parseQqHealth(snapshot) {
  let raw = {};
  try {
    if (snapshot?.botStateJson) raw = JSON.parse(snapshot.botStateJson);
  } catch {}
  if ((!raw || !Object.keys(raw).length) && snapshot?.bots?.length) {
    const active = snapshot.bots.find((b) => b.id === snapshot.activeBotId) || snapshot.bots[0];
    raw = active?.runtime?.qq?.raw || active?.runtime?.qq || {};
  }

  const phase = String(raw.phase || raw.state || '').trim();
  const uin = String(raw.uin || snapshot?.loginUin || '').trim();
  const msfStatus = String(raw.msfStatus ?? '').trim();
  const msfLow = msfStatus.toLowerCase();
  const msfDisconnected = ['2', 'disconnected', 'kdisconnected', 'login-disconnected'].includes(msfLow);

  const ssoErrCount = Number(raw.health?.sso?.ticketErrorCount || 0);
  const lastMsfError = String(raw.lastMsfError || '').trim();
  const ssoInvalid = ssoErrCount >= 3 || (ssoErrCount === 0 && lastMsfError === '-10003');

  const offlineReason = String(raw.offlineReason || '').trim();
  const offlineMessage = String(raw.offlineMessage || '').trim();
  const anomaly = raw.health?.anomaly || {};
  const postWakeSilent = Boolean(anomaly.postWakeSilentSuspected) || offlineReason.startsWith('post_wake_');
  const outboundFailCount = Number(anomaly.outboundFailCount || 0);
  const lastOutboundFailCode = String(anomaly.lastOutboundFailCode || '').trim();
  const msfZeroHeldMs = Number(anomaly.msfZeroHeldMs || 0);
  const anomalyDegraded = postWakeSilent
    || outboundFailCount >= 2
    || msfZeroHeldMs >= 60_000
    || offlineReason.startsWith('outbound_fail_')
    || offlineReason.startsWith('msf_zero_');

  const silenceVerdict = String(raw.health?.silence?.lastVerdict || '').trim();
  const onlinePhases = new Set([
    'authenticated', 'initializing-session', 'starting-session',
    'waiting-session-ready', 'session-ready', 'onebot-ready',
    'agent-started', 'agent-running'
  ]);
  const online = Boolean(uin) && onlinePhases.has(phase) && !msfDisconnected && !ssoInvalid && !anomalyDegraded;

  const offlineAlert = ['kicked-offline', 'token-expired', 'waiting-manual-login', 'verify-required', 'qr-ready'].includes(phase)
    || (Boolean(raw.needsManualLogin) && !online);

  let badge = '未启动';
  let tone = 'warn';
  if (snapshot?.containerRunning || snapshot?.botRunning || phase) {
    if (online) { badge = `在线 · ${uin}`; tone = 'ok'; }
    else if (phase === 'kicked-offline') { badge = '已掉线 · 被踢下线'; tone = 'err'; }
    else if (phase === 'token-expired') { badge = '已掉线 · 票据过期'; tone = 'err'; }
    else if (phase === 'verify-required') { badge = '待安全滑块验证'; tone = 'err'; }
    else if (phase === 'qr-ready') { badge = '待扫码确认'; tone = 'warn'; }
    else if (phase === 'scanned') { badge = '已扫码 · 待确认'; tone = 'warn'; }
    else if (phase === 'pwd-logging-in') { badge = '账密登录中…'; tone = 'warn'; }
    else if (phase === 'waiting-manual-login') { badge = '已掉线 · 待重新上线'; tone = 'err'; }
    else if (msfDisconnected) { badge = '长连接断开 · 重连中'; tone = 'warn'; }
    else if (ssoInvalid) { badge = `票据异常 · ${lastMsfError || '-10003'}`; tone = 'err'; }
    else if (postWakeSilent) { badge = '疑似哑火 · 唤醒后零入站'; tone = 'err'; }
    else if (outboundFailCount >= 2 || offlineReason.startsWith('outbound_fail_')) {
      badge = `发送连败 · ${lastOutboundFailCode || '1504'}`; tone = 'err';
    } else if (msfZeroHeldMs >= 60_000 || offlineReason.startsWith('msf_zero_')) {
      badge = '长连挂起 · MSF=0'; tone = 'err';
    } else if (phase === 'degraded') { badge = '连接波动 · 降级观测'; tone = 'warn'; }
    else if (phase) { badge = `状态 · ${phase}`; tone = 'warn'; }
  }

  let silenceAlertBadge = '';
  if (postWakeSilent) silenceAlertBadge = '⚠ 唤醒后零入站';
  else if (outboundFailCount >= 2 || offlineReason.startsWith('outbound_fail_')) {
    silenceAlertBadge = `⚠ 发送连败(${lastOutboundFailCode || '1504'})`;
  } else if (msfZeroHeldMs >= 60_000 || offlineReason.startsWith('msf_zero_')) {
    silenceAlertBadge = '⚠ 长连挂起(MSF=0)';
  } else if (silenceVerdict === 'INBOUND_STALL_SUSPECT') silenceAlertBadge = '⚠ 疑似入站停滞';
  else if (silenceVerdict === 'SILENT_NO_REPLY') silenceAlertBadge = '⚠ 静默无回复';

  const verifyUrl = isSafeTencentUrl(raw.verifyUrl) ? raw.verifyUrl : '';
  return {
    phase,
    uin,
    msfStatus,
    msfDisconnected,
    ssoInvalid,
    anomalyDegraded,
    online,
    offlineAlert,
    offlineReason,
    offlineMessage,
    badge,
    tone,
    silenceVerdict,
    silenceAlertBadge,
    verifyUrl,
    canQuickLogin: Boolean(raw.canQuickLogin),
    pwdLoginStatus: raw.pwdLoginStatus || null,
    lastInboundAt: Number(raw.health?.lastInboundAt || 0),
    lastOutboundOkAt: Number(raw.health?.lastOutboundOkAt || raw.lastOutboundOkAt || 0)
  };
}
