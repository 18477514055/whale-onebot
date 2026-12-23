// Android sends the compact HealthArchiveEngine v2 report. Linux can send both
// formats in one reply: never replace its richer v3 evidence with the projection.
const rows = value => Array.isArray(value) ? value.filter(v => v && typeof v === 'object' && !Array.isArray(v)) : [];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const text = value => typeof value === 'string' ? value : '';

function expandCompact(doc) {
  const segments = rows(doc.segments).filter(s => count(s.startAt) && (!s.startCode || s.startCode === 'LOGIN_OK'));
  const quickLoginHistory = [];
  const loginRuns = segments.map((s, i) => {
    // `active` means that the file ended before a terminal record was seen.
    // It is not a live connection signal. The compact archive has a span, not
    // verifyTracks' wall/mono sample coverage or timestamps for individual points.
    const closed = s.status === 'closed' && count(s.endAt) >= s.startAt;
    const pathType = !closed ? (s.status === 'pending' ? 'unclosed' : 'other')
      : s.endSource === 'local.ticket_rule' ? 'local_ticket_rule'
        : s.endSource === 'native.lifecycle' ? 'native_lifecycle' : 'other';
    const base = { botName: text(s.botName) || '手机归档', loginSegmentId: text(s.loginSegmentId) };
    const run = segments.length - i;
    const flags = Array.isArray(s.points) ? s.points.slice(0, 6).map(text) : [];
    if (count(s.quickAt) || flags.some(Boolean)) {
      quickLoginHistory.push({ ...base, run, at: count(s.quickAt) || null, code: '快登列表观测',
        points: flags, stage: text(s.quickStage), sourceCode: /^-?\d{1,9}$/.test(s.quickCode) ? String(s.quickCode) : '',
        nativeElapsedMs: count(s.nativeMs) });
    }
    return { ...base, run, startAt: s.startAt, pathType, stopAt: closed ? s.endAt : null,
      stop: closed ? '结束来源待核' : '终点待核', spanMs: count(s.mainDurationMs),
      samples: count(s.sampleCount), terminalWindowErrors: count(s.terminalWindowErrors) };
  });
  const events = rows(doc.incidents).map(it => ({
    id: text(it.incidentKey), title: text(it.titleZh), detail: text(it.summaryDetail), advice: text(it.adviceZh),
    code: text(it.code), at: count(it.lastAt) || count(it.firstAt), severity: it.severity === 'fatal' ? 'critical' : text(it.severity),
    category: it.isOffline ? 'offline' : it.isError ? 'error' : 'diagnostic',
    platform: it.code?.startsWith?.('BILI') ? 'bilibili' : it.code?.startsWith?.('DOUYIN') ? 'douyin' : 'qq'
  }));
  return { loginRuns, quickLoginHistory, events, archiveVersion: 2,
    reportedOffline: count(doc.summary?.totalOffline), partial: !!doc.summary?.partial };
}

export function normalizeHealthArchive(reply) {
  if (!reply || reply.ok === false) return null;
  const doc = reply.archive ?? reply;
  if (Array.isArray(doc.loginRuns) && (doc.schemaVersion === 3 || doc.incidentBreakdown)) return doc;
  if (doc.archiveVersion === 2) return expandCompact(doc);
  if (typeof reply.archiveJson === 'string') {
    try {
      const compact = JSON.parse(reply.archiveJson);
      if (compact?.archiveVersion === 2) return expandCompact(compact);
    } catch { /* No evidence is not a zero-incident report. */ }
  }
  return Array.isArray(doc.events) ? { events: rows(doc.events) } : null;
}

const types = { local_ticket_rule: 'localTicketRule', native_lifecycle: 'nativeLifecycle',
  local_lifecycle: 'localLifecycle', unclosed: 'unclosed', other: 'other' };

export function aggregateHealthArchives(filtered, filterPlatform = 'all') {
  const shortcuts = [], runs = [], resourceAlerts = [], quickHistory = [], forensics = [], warnings = [], workloads = [];
  const breakdown = { localTicketRule: 0, nativeLifecycle: 0, localLifecycle: 0, unclosed: 0, other: 0 };
  for (const { connected, peer, archive } of filtered) {
    if (!connected) continue;
    const arch = archive ?? {};
    const tag = row => ({ ...row, peerId: peer.peerId, peerName: peer.name });
    for (const sc of rows(arch.platformShortcuts)) {
      const platform = sc.platform === 'bili' ? 'bilibili' : sc.platform;
      if (filterPlatform === 'all' || filterPlatform === platform) shortcuts.push(tag({ ...sc, platform }));
    }
    if (filterPlatform !== 'all' && filterPlatform !== 'qq') continue;
    const valid = rows(arch.loginRuns).filter(r => count(r.startAt) && r.stop !== 'invalid_start');
    const visible = { localTicketRule: 0, nativeLifecycle: 0, localLifecycle: 0, unclosed: 0, other: 0 };
    for (const run of valid) {
      runs.push(tag(run));
      visible[Object.hasOwn(types, run.pathType) ? types[run.pathType] : 'other']++;
    }
    for (const k of Object.keys(breakdown)) {
      if (valid.length) breakdown[k] += Math.max(visible[k], count(arch.incidentBreakdown?.[k]) ?? 0);
    }
    const reasons = [];
    if (!valid.length) reasons.push('无可核对的登录段');
    if (arch.partial || arch.dataQuality?.partial || arch.dataQuality?.eventLoss) reasons.push('部分记录缺失或已截断');
    if (arch.reportedOffline > visible.localTicketRule + visible.nativeLifecycle) {
      reasons.push(`手机汇总 ${arch.reportedOffline} 次下线，未全部分型`);
    }
    if (arch.archiveVersion === 2) reasons.push('手机紧凑档案不含完整分钟轨、快登列表数与动作回放');
    for (const bot of rows(arch.botTrackSummaries)) {
      if (bot.listenerOnly) reasons.push(`${bot.botName || bot.botId}：仅显示听筒号记录，不计入单账号稳登`);
      else if (count(bot.completeWindows) && count(bot.selectedRun)) {
        // Do not add together distinct groups across quarters, or mix partial counters with full windows.
        const total = key => bot.totals?.[key]?.n === bot.completeWindows ? count(bot.totals[key].sum) : null;
        const median = n => Number.isFinite(n) && n >= 0 ? n : null;
        workloads.push(tag({botId:bot.botId,botName:bot.botName,run:bot.selectedRun,hours:bot.hours,
          windows:bot.completeWindows,groups:median(bot.medianGroups),effective:median(bot.medianEffective),
          groupIn:total('groupIn'),valid:total('effective'),submitted:total('submit'),receipts:total('messageId')}));
      }
      if (!bot.completeWindows) reasons.push(`${bot.botName || bot.botId}：${bot.totalWindows ? '无完整刻钟窗' : '刻钟负载未采集'}`);
    }
    if (reasons.length) warnings.push(`${peer.name}：${reasons.join('；')}`);
    resourceAlerts.push(...rows(arch.passiveResourceAlerts).map(tag));
    quickHistory.push(...rows(arch.quickLoginHistory).map(tag));
    forensics.push(...rows(arch.preOfflineForensics).map(tag));
  }
  runs.sort((a, b) => b.startAt - a.startAt);
  quickHistory.sort((a, b) => (b.at || 0) - (a.at || 0));
  forensics.sort((a, b) => b.at - a.at);
  return { actionShortcuts: shortcuts.filter(s => s.action), warnings, workloads,
    breakdown: runs.length ? breakdown : null, runs: runs.slice(0, 20), resourceAlerts: resourceAlerts.slice(0, 20),
    quickHistory: quickHistory.slice(0, 24), forensics: forensics.slice(0, 8) };
}

export function quickReceiptText(reply) {
  if (reply?.busy || reply?.status === 'busy') return '登录通道正忙，本次请求未受理';
  if (reply?.ok === false || reply?.accepted === false) return '本次快登请求未受理';
  if (reply?.ok !== true && reply?.accepted !== true) return '未收到明确的快登回执，请核对设备状态';
  return '快登请求已受理，登录是否成功请查看设备回调';
}
