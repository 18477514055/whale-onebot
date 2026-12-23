import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiJson, callPeerConsole, callPeerRpc, osBadge } from '../api.js';
import { parseQqHealth } from '../utils/qqHealth.js';
import { aggregateHealthArchives, normalizeHealthArchive, quickReceiptText } from '../utils/healthArchive.js';
import BotDashboardPanel from './BotDashboardPanel.jsx';

/**
 * 侧栏第 2 项「监测中心」（跨设备全局健康 + 上游机器人完整运行看板合并视图，对齐 Q2-3 & Q4）：
 * - 设备/平台双轨健康与保活视图（本机 + 全部已配对远端设备）
 * - 完整接入上游机器人核心看板 API（通过 P2P console_http 或本机代理）：
 *   1) 实时运行状态、缓存命中与预算 (/api/status + /api/metrics)
 *   2) 异常分组聚合与一键批量确认/已解决 (/api/incidents/grouped + /api/incidents/bulk-action)
 *   3) 近 7 天模型用量与费用明细 (/api/usage/breakdown)
 *   4) 最近模型调用流水 (/api/sessions)
 *   5) 一键深度健康体检 (POST /api/health/check)
 */
export default function MonitorCenterPage({ peers = [], onOpenPlatform, onOpenDevice }) {
  const [filterPeerId, setFilterPeerId] = useState('all');
  const [filterPlatform, setFilterPlatform] = useState('all');
  const [eventCat, setEventCat] = useState('all'); // 'all' | 'offline' | 'error' | 'risk' | 'network' | 'diagnostic'
  const [eventSearch, setEventSearch] = useState('');
  const [expandedEvId, setExpandedEvId] = useState('');
  const [expandedConsistencyKey, setExpandedConsistencyKey] = useState('');
  const [rows, setRows] = useState([]); // per peer telemetry
  const [loading, setLoading] = useState(false);

  // 上游机器人运行看板状态（选中某台在线设备上的机器人进行深度观测）
  const [dashPeerId, setDashPeerId] = useState('local');
  const [dashBotId, setDashBotId] = useState('');
  const [dashTab, setDashTab] = useState('full'); // 'full' | 'incidents' | 'usage' | 'sessions' | 'metrics'
  const [dashLoading, setDashLoading] = useState(false);
  const [dashStatus, setDashStatus] = useState(null);
  const [dashIncidents, setDashIncidents] = useState(null);
  const [quickPending, setQuickPending] = useState(false);
  const [dashUsage, setDashUsage] = useState(null);
  const [dashSessions, setDashSessions] = useState([]);
  const [dashMetrics, setDashMetrics] = useState(null);
  const [dashToast, setDashToast] = useState('');

  const peersRef = useRef(peers);
  useEffect(() => { peersRef.current = peers; }, [peers]);
  const peersKey = useMemo(
    () => (peers || []).map((p) => `${p.peerId}:${p.connected ? 1 : 0}`).sort().join(','),
    [peers]
  );

  const notify = (m) => {
    setDashToast(m);
    setTimeout(() => setDashToast((cur) => (cur === m ? '' : cur)), 4500);
  };

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const results = await Promise.all((peersRef.current || []).map(async (peer) => {
        if (!peer.connected) {
          return { peer, connected: false, qqHealth: null, doctor: null, archive: null, bili: null, douyin: null, bots: [], snapshot: null };
        }
        try {
          const snap = await callPeerRpc(peer.peerId, 'system.snapshot', {});
          const isLocal = peer.peerId === 'local' || peer.peerId === 'local-wsl2';
          const prefix = peer.peerId === 'local-wsl2' ? '/api/peers/local-wsl2/host' : '/api/host';
          const bots = Array.isArray(snap?.bots) && snap.bots.length
            ? snap.bots
            : (() => { try { return JSON.parse(snap?.botsJson || '{}')?.bots || []; } catch { return []; } })();
          const activeBot = bots.find((b) => b.id === snap?.activeBotId) || bots[0];

          const [docRes, archRes, telRes, biliRes, dyRes] = await Promise.allSettled([
            isLocal ? apiJson(`${prefix}/doctor`) : ((peer.os || '').toLowerCase() === 'linux' ? callPeerRpc(peer.peerId, 'host.doctor', {}) : Promise.resolve(snap?.doctor || null)),
            isLocal ? apiJson(`${prefix}/health-archive`) : callPeerRpc(peer.peerId, 'health.archive', { rangeDays: 7 }),
            isLocal ? apiJson(`${prefix}/monitor/telemetry?limit=120`) : callPeerRpc(peer.peerId, 'monitor.telemetry', { limit: 100 }).catch(() => null),
            activeBot ? callPeerRpc(peer.peerId, 'bili.status', { botId: activeBot.id, bindingId: activeBot.runtime?.bili?.bindingId || 'initial-bilibili' }) : Promise.resolve(null),
            activeBot ? callPeerRpc(peer.peerId, 'douyin.summary', { botId: activeBot.id }) : Promise.resolve(null)
          ]);
          const archRaw = archRes.status === 'fulfilled' ? archRes.value : null;
          const archive = normalizeHealthArchive(archRaw);
          const telemetry = telRes.status === 'fulfilled' && telRes.value?.ok ? telRes.value : null;

          return {
            peer,
            connected: true,
            snapshot: snap,
            bots,
            activeBot,
            qqHealth: parseQqHealth(snap),
            doctor: docRes.status === 'fulfilled' ? docRes.value : null,
            archive,
            telemetry,
            bili: biliRes.status === 'fulfilled' ? biliRes.value : null,
            douyin: dyRes.status === 'fulfilled' ? dyRes.value : null
          };
        } catch (err) {
          return { peer, connected: false, error: err.message, qqHealth: null, doctor: null, archive: null, bots: [] };
        }
      }));
      setRows(results);
    } finally {
      setLoading(false);
    }
  }, [peersKey]);

  useEffect(() => {
    loadAll();
    const t = setInterval(loadAll, 10000);
    return () => clearInterval(t);
  }, [loadAll]);

  // 自动选择一台在线设备 + 机器人用于上游核心看板
  const onlineRows = useMemo(() => rows.filter((r) => r.connected), [rows]);
  useEffect(() => {
    if (!onlineRows.length) return;
    const hit = onlineRows.find((r) => r.peer.peerId === dashPeerId) || onlineRows[0];
    if (hit.peer.peerId !== dashPeerId) setDashPeerId(hit.peer.peerId);
    const botHit = (hit.bots || []).find((b) => b.id === dashBotId) || hit.activeBot || hit.bots?.[0];
    if (botHit && botHit.id !== dashBotId) setDashBotId(botHit.id);
  }, [onlineRows, dashPeerId, dashBotId]);

  const loadBotDashboard = useCallback(async () => {
    if (!dashPeerId) return;
    setDashLoading(true);
    const q = dashBotId ? `?botId=${encodeURIComponent(dashBotId)}` : '';
    const qAnd = (extra) => (q ? `${q}&${extra}` : `?${extra}`);
    const platParam = filterPlatform && filterPlatform !== 'all' ? `&platform=${encodeURIComponent(filterPlatform)}` : '';
    try {
      const [stRes, incRes, usgRes, sesRes, metRes] = await Promise.allSettled([
        callPeerConsole(dashPeerId, `api/status${q}`),
        callPeerConsole(dashPeerId, `api/incidents/grouped${qAnd(`state=open&limit=30${platParam}`)}`),
        callPeerConsole(dashPeerId, `api/usage/breakdown${qAnd('range=7')}`),
        callPeerConsole(dashPeerId, `api/sessions${qAnd(`limit=20${platParam}`)}`),
        callPeerConsole(dashPeerId, `api/metrics${q}`)
      ]);
      setDashStatus(stRes.status === 'fulfilled' ? stRes.value : null);
      const g = incRes.status === 'fulfilled' && incRes.value?.ok !== false
        ? incRes.value?.groups ?? incRes.value?.incidents ?? incRes.value?.items : null;
      setDashIncidents(Array.isArray(g) ? g : null);
      if (usgRes.status === 'fulfilled') setDashUsage(usgRes.value);
      if (sesRes.status === 'fulfilled') {
        const s = sesRes.value?.sessions || sesRes.value?.items || (Array.isArray(sesRes.value) ? sesRes.value : []);
        setDashSessions(s);
      }
      if (metRes.status === 'fulfilled') setDashMetrics(metRes.value);
    } finally {
      setDashLoading(false);
    }
  }, [dashPeerId, dashBotId, filterPlatform]);

  useEffect(() => {
    loadBotDashboard();
  }, [loadBotDashboard]);

  const bulkIncidentAction = async (group, action) => {
    const q = dashBotId ? `?botId=${encodeURIComponent(dashBotId)}` : '';
    try {
      const ids = Array.isArray(group.incidentIds) ? group.incidentIds : (group.id ? [group.id] : []);
      await callPeerConsole(dashPeerId, `api/incidents/bulk-transition${q}`, {
        method: 'POST',
        body: JSON.stringify({
          action,
          ids,
          semanticCode: group.semanticCode || undefined,
          fromState: 'open',
          resolution: action === 'resolve' ? '监测中心批量处置' : '监测中心确认归档'
        })
      });
      notify(action === 'resolve' ? '已批量标记解决' : '已批量确认');
      await loadBotDashboard();
    } catch (err) {
      notify(`异常处置失败：${err.message}`);
    }
  };

  const runDeepHealthCheck = async () => {
    const q = dashBotId ? `?botId=${encodeURIComponent(dashBotId)}` : '';
    try {
      notify('正在执行机器人核心深度体检…');
      const res = await callPeerConsole(dashPeerId, `api/health/check${q}`, {
        method: 'POST',
        body: '{}'
      });
      notify(res?.healthy ? '✅ 深度体检通过（全部检查项正常）' : `⚠️ 深度体检发现异常项（${(res?.checks || []).filter((c) => !c.ok).map((c) => c.name).join('、') || '见详情'}）`);
      await loadBotDashboard();
    } catch (err) {
      notify(`深度体检失败：${err.message}`);
    }
  };

  const filtered = useMemo(() => {
    return rows.filter((r) => filterPeerId === 'all' || r.peer.peerId === filterPeerId);
  }, [rows, filterPeerId]);

  const summary = useMemo(() => {
    const onlinePeers = filtered.filter((r) => r.connected).length;
    let alertCount = 0;
    const protocols = [], responses = [], keepAlive = [];
    const average = values => values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null;
    for (const r of filtered) {
      if (!r.connected) continue;
      const activePlats = Array.isArray(r.activeBot?.platforms) && r.activeBot.platforms.length ? r.activeBot.platforms : ['qq'];
      if ((filterPlatform === 'all' || filterPlatform === 'qq') && activePlats.includes('qq')
        && r.qqHealth && (r.qqHealth.offlineAlert || r.qqHealth.ssoInvalid || r.qqHealth.anomalyDegraded || r.qqHealth.silenceAlertBadge)) {
        alertCount++;
      }
      if ((filterPlatform === 'all' || filterPlatform === 'bilibili') && (activePlats.includes('bilibili') || activePlats.includes('bili'))
        && ['expired','reauth_required','authorization_failed','error'].includes(r.bili?.state)) {
        alertCount++;
      }
      if ((filterPlatform === 'all' || filterPlatform === 'douyin') && activePlats.includes('douyin')
        && r.douyin?.state === 'expired') {
        alertCount++;
      }
      if (Number.isFinite(r.snapshot?.keepAliveScore)) keepAlive.push(r.snapshot.keepAliveScore);
      const stats = r.archive?.dualTrackStats;
      if (stats?.totalMs > 0 && Number.isFinite(stats.protocolUptimePct)) protocols.push(stats.protocolUptimePct);
      if (stats?.totalMs > 0 && Number.isFinite(stats.aiUptimePct)) responses.push(stats.aiUptimePct);
    }
    return {
      onlinePeers,
      totalPeers: filtered.length,
      alertCount,
      avgKa: average(keepAlive),
      avgProtoUptime: average(protocols),
      avgAiUptime: average(responses)
    };
  }, [filtered, filterPlatform]);

  const telemetryBots = useMemo(() => {
    const out = [];
    for (const r of filtered) {
      if (!r.connected || !Array.isArray(r.telemetry?.bots)) continue;
      for (const b of r.telemetry.bots) {
        out.push({ ...b, peerName: r.peer.name, peerId: r.peer.peerId });
      }
    }
    return out;
  }, [filtered]);

  const timelineEvents = useMemo(() => {
    const all = [];
    const seenIds = new Set();
    for (const r of filtered) {
      // 优先合入新版人话监测遥测事件（含下线、踢号、报错、限流、字段自洽、出口 IP、回调观测）
      const tEvs = Array.isArray(r.telemetry?.events) ? r.telemetry.events : [];
      for (const ev of tEvs) {
        const evPlat = String(ev.platform || 'qq').toLowerCase();
        const normPlat = evPlat === 'bili' ? 'bilibili' : evPlat;
        if (filterPlatform !== 'all' && normPlat !== filterPlatform && normPlat !== 'agent') continue;
        const uid = `${r.peer.peerId}:${ev.id || `${ev.at}:${ev.code}`}`;
        if (seenIds.has(uid)) continue;
        seenIds.add(uid);
        all.push({ ...ev, _uid: uid, peerName: r.peer.name, peerId: r.peer.peerId });
      }
      // 兜底合入旧版 archive 事件（如远端手机尚未升级 monitor.telemetry RPC）
      if (tEvs.length === 0) {
        const evs = r.archive?.events || r.archive?.incidents || [];
        for (const ev of evs) {
          const evPlat = String(ev.platform || 'qq').toLowerCase();
          const normPlat = evPlat === 'bili' ? 'bilibili' : evPlat;
          if (filterPlatform !== 'all' && normPlat !== filterPlatform && normPlat !== 'agent') continue;
          const uid = `${r.peer.peerId}:arch:${ev.id || `${ev.at || ev.tsWall}:${ev.code}`}`;
          if (seenIds.has(uid)) continue;
          seenIds.add(uid);
          all.push({
            ...ev,
            _uid: uid,
            category: ev.category || (String(ev.code || '').match(/1006501|-10004|-10003|KICK|LOGOUT|OFFLINE/i) ? 'offline' : 'error'),
            explain: ev.explain || ev.detail || '',
            peerName: r.peer.name,
            peerId: r.peer.peerId
          });
        }
      }
    }
    return all.sort((a, b) => Number(b.at || b.tsWall || 0) - Number(a.at || a.tsWall || 0)).slice(0, 120);
  }, [filtered, filterPlatform]);

  const eventCategoryCounts = useMemo(() => {
    const c = { all: timelineEvents.length, offline: 0, error: 0, risk: 0, network: 0, diagnostic: 0 };
    for (const ev of timelineEvents) {
      if (c[ev.category] !== undefined) c[ev.category] += 1;
    }
    return c;
  }, [timelineEvents]);

  const visibleTimelineEvents = useMemo(() => {
    const q = eventSearch.trim().toLowerCase();
    return timelineEvents.filter((ev) => {
      if (eventCat !== 'all' && ev.category !== eventCat) return false;
      if (!q) return true;
      return [ev.title, ev.explain, ev.advice, ev.detail, ev.code, ev.botName, ev.peerName]
        .filter(Boolean)
        .some((s) => String(s).toLowerCase().includes(q));
    }).slice(0, 60);
  }, [timelineEvents, eventCat, eventSearch]);

  const currentDashRow = onlineRows.find((r) => r.peer.peerId === dashPeerId);
  const currentDashBots = currentDashRow?.bots || [];

  const unifiedIntel = useMemo(() => aggregateHealthArchives(filtered, filterPlatform), [filtered, filterPlatform]);

  const exportPeerBundle = async (peerId, peerName) => {
    try {
      notify(`正在为 ${peerName} 导出脱敏全栈诊断包…`);
      const res = await callPeerRpc(peerId, 'health.exportBundle', { rangeDays: 7 });
      const text = res?.bundleText || JSON.stringify(res || {}, null, 2);
      const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `whale-diag-${peerId}-${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      notify(`✅ 已导出 ${peerName} 脱敏诊断包`);
    } catch (err) {
      notify(`导出失败：${err.message}`);
    }
  };

  return (
    <div className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      <header className="command-bar">
        <div>
          <div className="command-breadcrumb">Whale OneBot 控制台 / 监测中心</div>
          <h1 className="command-title">🩺 监测中心（跨设备保活 · 上游核心运行看板）</h1>
        </div>
        <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          <select className="f-select" style={{ width: 'auto' }} value={filterPeerId} onChange={(e) => setFilterPeerId(e.target.value)} aria-label="按设备筛选">
            <option value="all">全部设备（{peers.length} 台）</option>
            {peers.map((p) => (
              <option key={p.peerId} value={p.peerId}>{osBadge(p.os).icon} {p.name}</option>
            ))}
          </select>
          <select className="f-select" style={{ width: 'auto' }} value={filterPlatform} onChange={(e) => setFilterPlatform(e.target.value)} aria-label="按平台筛选">
            <option value="all">全部平台</option>
            <option value="qq">仅看 QQ</option>
            <option value="bilibili">仅看 bilibili</option>
            <option value="douyin">仅看抖音</option>
          </select>
          <a className="f-btn sm" href="/api/host/health-archive/export" target="_blank" rel="noreferrer">导出本机诊断包</a>
          <button className="f-btn primary sm" disabled={loading} onClick={() => { loadAll(); loadBotDashboard(); }}>{loading ? '刷新中…' : '↻ 刷新全网'}</button>
        </div>
      </header>

      {/* 顶层全局指标卡 */}
      <div className="grid-4">
        <section className="f-card">
          <div className="caption">在线设备</div>
          <div className="metric-val">{summary.onlinePeers} / {summary.totalPeers}</div>
        </section>
        <section className="f-card">
          <div className="caption">快照中的告警</div>
          <div className="metric-val" style={{ color: summary.alertCount > 0 ? 'var(--statusErrFg)' : undefined }}>{summary.alertCount || '未见记录'}</div>
        </section>
        <section className="f-card">
          <div className="caption">协议端双轨在线率</div>
          <div className="metric-val">{summary.avgProtoUptime == null ? '未采集' : `${summary.avgProtoUptime}%`}</div>
        </section>
        <section className="f-card">
          <div className="caption">AI 完整响应率 / 保活分</div>
          <div className="metric-val">{summary.avgAiUptime == null ? '未采集' : `${summary.avgAiUptime}%`} · {summary.avgKa == null ? '—' : `${summary.avgKa}分`}</div>
        </section>
      </div>

      {/* 1.3.31~1.3.32 全平台异常登录直达区（对齐 Android LoginShortcutPolicy） */}
      {unifiedIntel.actionShortcuts.length > 0 && (
        <section className="f-card col" style={{ gap: 10, borderColor: 'var(--statusErrFg)' }}>
          <div className="f-card-header">
            <div>
              <h2 className="f-card-title">🚨 平台登录异常直达（{unifiedIntel.actionShortcuts.length} 项待处理）</h2>
              <div className="caption">按账号精确直达对应平台上线/重授权页，避免操作错号；不因网络暂错删除已保存凭据。</div>
            </div>
          </div>
          <div className="col" style={{ gap: 6 }}>
            {unifiedIntel.actionShortcuts.map((sc, i) => (
              <div key={`${sc.peerId}-${sc.botId}-${sc.platform}-${i}`} className="f-list-row">
                <div>
                  <strong>{sc.platform.toUpperCase()} · {sc.botName}</strong>
                  <span className="caption"> [{sc.peerName}]</span>
                  <div className="caption">
                    状态：{sc.label}
                    {sc.quickRecordLabel && sc.quickRecord !== 'unknown' ? ` · 快登：${sc.quickRecordLabel}` : ''}
                    {sc.detail ? ` · ${sc.detail}` : ''}
                  </div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <span className="f-pill err">{sc.label}</span>
                  {sc.platform === 'qq' && String(sc.quickLoginResultCode) !== '140022015' && (
                    <button className="f-btn sm" disabled={quickPending} onClick={async () => {
                      setQuickPending(true);
                      try {
                        const receipt = await callPeerRpc(sc.peerId, 'login.quickLogin', { botId: sc.botId });
                        notify(`${sc.peerName}/${sc.botName}：${quickReceiptText(receipt)}`);
                      } catch (e) { notify(`快登请求未确认：${e.message}`); }
                      finally { setQuickPending(false); }
                    }}>⚡ 快登</button>
                  )}
                  <button className="f-btn sm primary" onClick={() => onOpenPlatform({ peerId: sc.peerId, peerName: sc.peerName, botId: sc.botId, botName: sc.botName, platform: sc.platform, bindingId:sc.bindingId, origin: 'monitor' })}>
                    直达登录页 →
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 1.3.31 终止路径分型 + 登录段 + 被动资源告警 + 快登六时点证据 */}
      {(filterPlatform === 'all' || filterPlatform === 'qq') && <section className="f-card col" style={{ gap: 12 }}>
        <div className="f-card-header" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h2 className="f-card-title">🔬 事故分型 · QQ 登录段与快登取证</h2>
            <div className="caption">严格区分「本地票据规则保护停止 (local.ticket_rule)」与「QQ 原生明确下线通知 (native.lifecycle)」，不把退出 42、快登拒绝和清理回调计为新掉线。</div>
          </div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            {unifiedIntel.breakdown ? <>
              {unifiedIntel.breakdown.localTicketRule > 0 && <span className="f-pill warn">本地票据规则：{unifiedIntel.breakdown.localTicketRule} 段</span>}
              {unifiedIntel.breakdown.nativeLifecycle > 0 && <span className="f-pill err">原生下线通知：{unifiedIntel.breakdown.nativeLifecycle} 段</span>}
              {unifiedIntel.breakdown.unclosed > 0 && <span className="f-pill">未闭合：{unifiedIntel.breakdown.unclosed} 段，在线状态待核</span>}
            </> : <span className="f-pill">登录段证据不足，暂不能分型</span>}
            {onlineRows.filter((r) => r.peer.peerId !== 'local').map((r) => (
              <button key={r.peer.peerId} className="f-btn sm subtle" onClick={() => exportPeerBundle(r.peer.peerId, r.peer.name)}>
                导出 {r.peer.name} 诊断包
              </button>
            ))}
          </div>
        </div>

        {unifiedIntel.warnings.map((warning, i) => <div className="caption" key={i}>{warning}</div>)}
        {unifiedIntel.workloads.length > 0 && <div className="col" style={{gap:6}}>
          <strong>最近登录段 · 群聊负载与收发</strong>
          <div className="caption">只统计同段完整的 15 分钟窗。消息号回执不代表对端可见；缺项显示「—」。</div>
          {unifiedIntel.workloads.map(w => <div className="f-list-row" key={JSON.stringify([w.peerId,w.botId])}>
            <div>
              <strong>{w.peerName} / {w.botName || w.botId} · 第 {w.run} 段</strong>
              <div>每刻钟中位数：有效入站 {w.effective ?? '—'} 条，活跃群 {w.groups ?? '—'} 个</div>
              <div className="caption">{w.hours ? `前 ${w.hours} 小时内` : ''}共 {w.windows} 窗 · 群入站 {w.groupIn ?? '—'} · 有效 {w.valid ?? '—'} · 提交 {w.submitted ?? '—'} · 消息号回执 {w.receipts ?? '—'}</div>
            </div>
          </div>)}
        </div>}
        {unifiedIntel.resourceAlerts.length > 0 && (
          <div className="col" style={{ gap: 6 }}>
            <strong style={{ fontSize: 13 }}>⚠️ 被动资源与落盘预警（{unifiedIntel.resourceAlerts.length}）</strong>
            {unifiedIntel.resourceAlerts.map((al, i) => (
              <div key={`${al.peerId}-${al.botId}-${al.code}-${i}`} className="f-list-row">
                <div>
                  <strong>{al.title}</strong>
                  <span className="caption"> [{al.peerName} · {al.botId} · {al.track}]</span>
                  <div className="caption">{al.detail}</div>
                </div>
                <span className={`f-pill ${al.severity === 'critical' ? 'err' : 'warn'}`}>{al.code}</span>
              </div>
            ))}
          </div>
        )}

        {unifiedIntel.runs.length > 0 && (
          <div className="col" style={{ gap: 6 }}>
            <strong style={{ fontSize: 13 }}>📈 最近 QQ 登录段复算（{unifiedIntel.runs.length} 段）</strong>
            {unifiedIntel.runs.slice(0, 8).map((run, i) => (
              <div key={`${run.peerId}-${run.botId}-${run.startAt}-${i}`} className="f-list-row">
                <div>
                  <strong>#{run.run} {run.botName}</strong>
                  <span className="caption"> [{run.peerName}] · {new Date(run.startAt).toLocaleString()} → {run.stopAt ? new Date(run.stopAt).toLocaleString() : '终点待核'}</span>
                  <div className="caption">
                    {run.coveredMs != null ? `采样覆盖 ${(run.coveredMs / 3600000).toFixed(2)}h` : run.spanMs != null ? `记录跨度 ${(run.spanMs / 3600000).toFixed(2)}h` : '跨度待核'} · 采样 {run.samples ?? '—'} 次
                    {run.terminalWindowErrors ? ` · 收尾期另有 ${run.terminalWindowErrors} 次票据错（不计先兆）` : ''}
                  </div>
                </div>
                <span className={`f-pill ${run.pathType === 'native_lifecycle' ? 'err' : 'warn'}`}>
                  {run.pathType === 'local_ticket_rule' ? '本地票据规则'
                    : run.pathType === 'native_lifecycle' ? '原生下线通知'
                      : run.pathType === 'unclosed' ? '未闭合，在线待核' : (run.stop || '终点待核')}
                </span>
              </div>
            ))}
          </div>
        )}

        {unifiedIntel.quickHistory.length > 0 && (
          <div className="col" style={{ gap: 6 }}>
            <strong style={{ fontSize: 13 }}>⚡ 快登六时点（T0~T5）与原生拒绝记录（{unifiedIntel.quickHistory.length}）</strong>
            {unifiedIntel.quickHistory.slice(0, 8).map((qh, i) => (
              <div key={`${qh.peerId}-${qh.at}-${i}`} className="f-list-row">
                <div>
                  <strong>{qh.point ? `[${qh.point}] ` : ''}{qh.stage || qh.code}</strong>
                  <span className="caption"> [{qh.peerName} · {qh.botName}] · {qh.at ? new Date(qh.at).toLocaleString() : ''}</span>
                  <div className="caption">
                    记录：{qh.record || '—'}{qh.flag ? ` (${qh.flag})` : ''}
                    {qh.points?.map((flag, n) => flag ? ` · T${n} ${flag}` : '')}
                    {qh.linkedRun || qh.run ? ` · 登录段 #${qh.linkedRun || qh.run}` : ' · 未关联登录段'}
                    {qh.listCount != null ? ` · 列表 ${qh.listCount}` : ''}
                    {qh.sourceCode ? ` · 原生码 ${qh.sourceCode}` : ''}
                    {(qh.nativeElapsedMs ?? qh.elapsedMs) != null ? ` · 原生耗时 ${qh.nativeElapsedMs ?? qh.elapsedMs}ms` : ''}
                    {qh.clickElapsedMs != null ? ` · 点击后 ${qh.clickElapsedMs}ms` : ''}
                  </div>
                </div>
                <span className={`f-pill ${String(qh.sourceCode) === '140022015' ? 'err' : 'warn'}`}>{qh.sourceCode || qh.stage || '记录'}</span>
              </div>
            ))}
          </div>
        )}

        {unifiedIntel.forensics.length > 0 && (
          <div className="col" style={{ gap: 6 }}>
            <strong style={{ fontSize: 13 }}>🎞️ 动作回放快照（{unifiedIntel.forensics.length}，快照本身不证明掉线）</strong>
            {unifiedIntel.forensics.slice(0, 4).map((fo, i) => (
              <details key={`${fo.peerId}-${fo.at}-${i}`} className="f-list-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
                  {fo.botName} [{fo.peerName}] · {fo.reason} · {fo.at ? new Date(fo.at).toLocaleString() : ''}
                </summary>
                <pre className="f-log-box mono" style={{ fontSize: 11, maxHeight: 160, overflow: 'auto', marginTop: 6 }}>
                  {JSON.stringify(fo.summary, null, 2)}
                </pre>
              </details>
            ))}
          </div>
        )}
      </section>}

      {/* 上游机器人核心完整看板（已与监测中心深度合并，Q4） */}
      <section className="f-card col" style={{ gap: 12 }}>
        <div className="f-card-header" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h2 className="f-card-title">📊 机器人核心深度看板（异常分组 · 7 天费用 · 调用流水 · 实时指标）</h2>
            <div className="caption">已直连上游机器人核心全套只读观测与处置接口，同时支持本机与 P2P 远端手机/服务器</div>
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <select className="f-select" style={{ width: 'auto' }} value={dashPeerId} onChange={(e) => setDashPeerId(e.target.value)}>
              {onlineRows.map((r) => (
                <option key={r.peer.peerId} value={r.peer.peerId}>{osBadge(r.peer.os).icon} {r.peer.name}</option>
              ))}
            </select>
            {currentDashBots.length > 0 && (
              <select className="f-select" style={{ width: 'auto' }} value={dashBotId} onChange={(e) => setDashBotId(e.target.value)}>
                {currentDashBots.map((b) => (
                  <option key={b.id} value={b.id}>🤖 {b.name || b.id}</option>
                ))}
              </select>
            )}
            <button className="f-btn sm" disabled={dashLoading} onClick={runDeepHealthCheck}>🧪 立即深度体检</button>
            <button className="f-btn sm" disabled={dashLoading} onClick={loadBotDashboard}>{dashLoading ? '读取中…' : '↻ 刷新看板'}</button>
          </div>
        </div>

        {dashToast && <div className="f-card accent-border" style={{ padding: '8px 12px' }}>{dashToast}</div>}

        {dashStatus && (
          <div className="grid-4" style={{ gap: 10 }}>
            <div className="f-card" style={{ padding: 10 }}>
              <div className="caption">{(filterPlatform === 'all' || filterPlatform === 'qq') ? '核心版本 / OneBot' : '核心版本 / 运行态'}</div>
              <div style={{ fontWeight: 700, marginTop: 4 }}>
                v{dashStatus.version || '—'} · {(filterPlatform === 'qq')
                  ? (dashStatus.onebot?.connected
                    ? ((dashStatus.onebot?.self?.userId || dashStatus.onebot?.self?.user_id) ? '🟢 QQ 在线' : '🟡 已连未验身')
                    : '⚪ 核心运行中 · QQ 未登录')
                  : (dashStatus.paused ? '🟡 核心已暂停' : '🟢 核心运行中')}
              </div>
            </div>
            <div className="f-card" style={{ padding: 10 }}>
              <div className="caption">今日 Token / 估算费用</div>
              <div style={{ fontWeight: 700, marginTop: 4 }}>
                {Math.round((Number(dashStatus.usage?.totalTokens ?? dashStatus.usage?.todayTokens ?? 0)) / 1000)}k · ¥{Number(dashStatus.usage?.estimatedYuan ?? dashStatus.usage?.todayYuan ?? 0).toFixed(2)}
              </div>
            </div>
            <div className="f-card" style={{ padding: 10 }}>
              <div className="caption">活跃会话 / 并发</div>
              <div style={{ fontWeight: 700, marginTop: 4 }}>
                {dashStatus.orchestrator?.activeSessions ?? 0} / {dashStatus.orchestrator?.maxConcurrentRuns ?? '—'}
              </div>
            </div>
            <div className="f-card" style={{ padding: 10 }}>
              <div className="caption">未处置异常</div>
              <div style={{ fontWeight: 700, marginTop: 4, color: dashIncidents?.length > 0 ? 'var(--statusErrFg)' : undefined }}>
                {dashIncidents ? `${dashIncidents.length} 组` : '未读取'}
              </div>
            </div>
          </div>
        )}

        <div className="segmented" role="tablist" style={{ alignSelf: 'flex-start' }}>
          <button role="tab" aria-selected={dashTab === 'full'} className={`segmented-btn ${dashTab === 'full' ? 'active' : ''}`} onClick={() => setDashTab('full')}>
            🧭 完整 8 项运行看板
          </button>
          <button role="tab" aria-selected={dashTab === 'incidents'} className={`segmented-btn ${dashTab === 'incidents' ? 'active' : ''}`} onClick={() => setDashTab('incidents')}>
            🚨 异常分组 ({dashIncidents?.length ?? '—'})
          </button>
          <button role="tab" aria-selected={dashTab === 'usage'} className={`segmented-btn ${dashTab === 'usage' ? 'active' : ''}`} onClick={() => setDashTab('usage')}>
            💰 7 天用量与费用
          </button>
          <button role="tab" aria-selected={dashTab === 'sessions'} className={`segmented-btn ${dashTab === 'sessions' ? 'active' : ''}`} onClick={() => setDashTab('sessions')}>
            🧾 调用明细 ({dashSessions.length})
          </button>
          <button role="tab" aria-selected={dashTab === 'metrics'} className={`segmented-btn ${dashTab === 'metrics' ? 'active' : ''}`} onClick={() => setDashTab('metrics')}>
            📈 实时指标
          </button>
        </div>

        {dashTab === 'full' && (
          <BotDashboardPanel peerId={dashPeerId} botId={dashBotId} platform={filterPlatform} />
        )}

        {dashTab === 'incidents' && (
          !dashIncidents ? <div className="muted">未读取到异常记录，请核对设备连接。</div> : dashIncidents.length === 0 ? (
            <div className="muted">当前机器人暂无未处置异常（异常私聊已默认静默，全部收敛于此）。</div>
          ) : (
            <div className="col" style={{ gap: 8 }}>
              {dashIncidents.map((g, idx) => (
                <div key={g.semanticCode || g.id || idx} className="f-list-row row-between" style={{ alignItems: 'flex-start' }}>
                  <div className="col" style={{ gap: 3 }}>
                    <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <span className={`f-pill ${g.severity === 'critical' || g.severity === 'error' ? 'err' : 'warn'}`}>{g.severity || 'warning'}</span>
                      <strong>{g.title || g.semanticCode || g.source}</strong>
                      <span className="f-pill">×{g.totalCount ?? g.count ?? 1}</span>
                    </div>
                    <div className="caption">{g.latestMessage || g.message || ''}</div>
                    {g.advice && <div className="caption">建议：{g.advice}</div>}
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    <button className="f-btn sm" onClick={() => bulkIncidentAction(g, 'acknowledge')}>确认</button>
                    <button className="f-btn primary sm" onClick={() => bulkIncidentAction(g, 'resolve')}>已解决</button>
                  </div>
                </div>
              ))}
            </div>
          )
        )}

        {dashTab === 'usage' && (
          !dashUsage ? (
            <div className="muted">暂未读取到用量统计（请确认核心正在运行）。</div>
          ) : (
            <div className="col" style={{ gap: 8 }}>
              <div className="caption">
                近 7 天总计：{Number(dashUsage.totals?.runs || dashUsage.runs || 0)} 次调用 ·
                估算费用 ¥{Number(dashUsage.totals?.cost ?? dashUsage.totals?.yuan ?? dashUsage.yuan ?? 0).toFixed(2)}
              </div>
              {(dashUsage.rows || dashUsage.byModel || dashUsage.models || []).map((m, idx) => (
                <div key={m.key || m.model || idx} className="f-list-row row-between">
                  <strong>{m.key || m.model || m.label || '未知模型'}</strong>
                  <span className="caption">
                    {m.runs ?? 0} 次 · 输入 {Math.round(Number(m.promptTokens || 0) / 1000)}k · 输出 {Math.round(Number(m.completionTokens || 0) / 1000)}k · ¥{Number(m.cost ?? m.yuan ?? 0).toFixed(3)}
                  </span>
                </div>
              ))}
            </div>
          )
        )}

        {dashTab === 'sessions' && (
          dashSessions.length === 0 ? (
            <div className="muted">暂无最近模型调用记录。</div>
          ) : (
            <div className="col" style={{ gap: 6 }}>
              {dashSessions.slice(0, 15).map((s, idx) => (
                <div key={s.id || s.sessionId || idx} className="f-list-row row-between">
                  <div>
                    <strong>{s.chatKey || s.chat || '会话'}</strong> <span className="f-pill">{s.status || 'done'}</span>
                    <div className="caption">
                      模型：{s.model || '—'} · 耗时 {(() => {
                        const d = Number(s.durationMs) || (s.endedAt && s.startedAt ? Math.max(0, Number(s.endedAt) - Number(s.startedAt)) : 0);
                        return d > 0 ? `${(d / 1000).toFixed(1)}s` : '—';
                      })()}
                    </div>
                  </div>
                  <span className="caption">{s.startedAt ? new Date(s.startedAt).toLocaleTimeString() : ''}</span>
                </div>
              ))}
            </div>
          )
        )}

        {dashTab === 'metrics' && (
          !dashMetrics ? (
            <div className="muted">暂未读取到 /api/metrics 实时指标。</div>
          ) : (
            <pre style={{ margin: 0, maxHeight: 240, overflow: 'auto', fontSize: 12, padding: 10, borderRadius: 8, background: 'var(--colorNeutralBackground2)' }}>
              {typeof dashMetrics === 'string' ? dashMetrics : JSON.stringify(dashMetrics, null, 2)}
            </pre>
          )
        )}
      </section>

      {/* 各设备与各平台账号健康明细 */}
      {filtered.map((item) => {
        const b = osBadge(item.peer.os);
        const qh = item.qqHealth;
        const botId = item.activeBot?.id || item.bots?.[0]?.id || '';
        const botName = item.activeBot?.name || item.bots?.[0]?.name || '默认机器人';
        const biliText = item.bili?.state || '未启动';
        const dyText = (item.douyin?.saved || item.douyin?.configured)
          ? (item.douyin.verified ? `已验证 (${item.douyin.uid || 'OK'})` : '已配置待探测')
          : '未登录';
        return (
          <section key={item.peer.peerId} className="f-card col">
            <div className="f-card-header">
              <div className="row" style={{ gap: 8 }}>
                <h2 className="f-card-title">{b.icon} {item.peer.name}</h2>
                <span className={`f-pill ${item.connected ? 'ok' : 'err'}`}>{item.connected ? '在线' : '离线'}</span>
                {item.connected && <span className="f-pill">保活 {item.snapshot?.keepAliveScore ?? '—'} 分 · {item.snapshot?.keepAliveMode || '未采集'}</span>}
              </div>
              <button className="f-btn sm" onClick={() => onOpenDevice(item.peer)}>查看机器详情 →</button>
            </div>

            {!item.connected ? (
              <div className="muted">设备当前离线或不可达{item.error ? `（${item.error}）` : ''}。</div>
            ) : (
              <div>
                {(() => {
                  const plats = Array.isArray(item.activeBot?.platforms) && item.activeBot.platforms.length
                    ? item.activeBot.platforms.map((p) => (p === 'bili' ? 'bilibili' : p))
                    : ['qq'];
                  return (
                    <>
                      {(filterPlatform === 'all' || filterPlatform === 'qq') && plats.includes('qq') && qh && (
                        <div className="f-list-row">
                          <div>
                            <strong>💬 QQ 协议端（{botName}）</strong>
                            <div className="caption">{qh.offlineMessage || qh.badge}{qh.silenceAlertBadge ? ` · ${qh.silenceAlertBadge}` : ''}</div>
                          </div>
                          <div className="row" style={{ gap: 8 }}>
                            <span className={`f-pill ${qh.tone}`}>{qh.badge}</span>
                            <button className="f-btn sm" onClick={() => onOpenPlatform({ peerId: item.peer.peerId, peerName: item.peer.name, botId, botName, platform: 'qq', origin: 'monitor' })}>
                              进入上线页 →
                            </button>
                          </div>
                        </div>
                      )}
                      {(filterPlatform === 'all' || filterPlatform === 'bilibili') && plats.includes('bilibili') && (
                        <div className="f-list-row">
                          <div>
                            <strong>📺 bilibili 宿主（{botName}）</strong>
                            <div className="caption">状态：{biliText}</div>
                          </div>
                          <div className="row" style={{ gap: 8 }}>
                            <span className={`f-pill ${biliText === 'verified' ? 'ok' : (biliText === 'expired' ? 'err' : 'warn')}`}>{biliText}</span>
                            <button className="f-btn sm" onClick={() => onOpenPlatform({ peerId: item.peer.peerId, peerName: item.peer.name, botId, botName, platform: 'bilibili', bindingId:item.bili?.bindingId, origin: 'monitor' })}>
                              进入上线页 →
                            </button>
                          </div>
                        </div>
                      )}
                      {(filterPlatform === 'all' || filterPlatform === 'douyin') && plats.includes('douyin') && (
                        <div className="f-list-row">
                          <div>
                            <strong>🎵 抖音互动（{botName}）</strong>
                            <div className="caption">凭证：{dyText}</div>
                          </div>
                          <div className="row" style={{ gap: 8 }}>
                            <span className={`f-pill ${item.douyin?.verified ? 'ok' : (item.douyin?.state === 'expired' ? 'err' : 'warn')}`}>{dyText}</span>
                            <button className="f-btn sm" onClick={() => onOpenPlatform({ peerId: item.peer.peerId, peerName: item.peer.name, botId, botName, platform: 'douyin', origin: 'monitor' })}>
                              进入上线页 →
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  );
                })()}
                {item.doctor?.checks?.length > 0 && (
                  <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
                    <span className="caption">自检 (doctor)：</span>
                    {item.doctor.checks.map((c) => (
                      <span key={c.id} className={`f-pill ${c.status === 'ok' ? 'ok' : c.status === 'error' ? 'err' : 'warn'}`}>
                        {c.name}: {c.status}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        );
      })}

      {/* 跨设备人话监测台：下线 · 踢号 · 报错 · 风控档案 · 出口 IP · 自洽体检（不干扰使用，全部透明呈现） */}
      <section className="f-card col" style={{ gap: 12 }}>
        <div className="f-card-header" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h2 className="f-card-title">📜 协议与账号全链路事件观测台（用户易懂版）</h2>
            <div className="caption">
              集中记录下线原因、安全踢号、报错限流、上报字段自洽体检、公网出口 IP 变动与风控档案（仅记录与解释，绝不强锁干扰正常使用）。
            </div>
          </div>
          <input
            className="f-input"
            style={{ width: 220, padding: '4px 10px', fontSize: 12 }}
            placeholder="搜索报错码 / 关键词 / 机器人…"
            value={eventSearch}
            onChange={(e) => setEventSearch(e.target.value)}
          />
        </div>

        {/* 各机器人 4 联静默体检摘要条（风险档案 / 自洽体检 / 出口 IP / 原生回调观测） */}
        {telemetryBots.length > 0 && (
          <div className="col" style={{ gap: 8 }}>
            {telemetryBots.map((tb) => {
              const cKey = `${tb.peerId}:${tb.botId}`;
              const cbCount = tb.callbackStats?.counts
                ? Object.entries(tb.callbackStats.counts).filter(([k]) => k !== 'Engine.onLog').reduce((s, [, v]) => s + Number(v || 0), 0)
                : 0;
              return (
                <div key={cKey} className="f-list-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                  <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                    <strong>🤖 {tb.botName}（{tb.peerName}）</strong>
                    <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      {tb.riskProfile && (
                        <span className={`f-pill ${tb.riskProfile.recentKicks72h > 0 ? 'err' : (tb.riskProfile.recentKicks30d >= 3 ? 'warn' : 'ok')}`}>
                          风险档案：72h 被踢 {tb.riskProfile.recentKicks72h} 次 · 30天 {tb.riskProfile.recentKicks30d} 次 · 累计在线 {tb.riskProfile.totalOnlineHours}h
                        </span>
                      )}
                      {tb.consistency && (
                        <button
                          type="button"
                          className={`f-pill ${tb.consistency.ok ? 'ok' : 'warn'}`}
                          style={{ cursor: 'pointer', border: 'none' }}
                          onClick={() => setExpandedConsistencyKey((cur) => (cur === cKey ? '' : cKey))}
                          title="点击展开查看 8 项上报字段自洽明细"
                        >
                          字段自洽：{tb.consistency.ok ? `${tb.consistency.totalChecks}/${tb.consistency.totalChecks} 通过` : `${tb.consistency.mismatchCount} 项不一致（点此展开）`}
                        </button>
                      )}
                      {tb.egress?.currentIp && (
                        <span className={`f-pill ${tb.egress.changedSinceLogin ? 'warn' : 'ok'}`}>
                          出口 IP：{tb.egress.currentIp}{tb.egress.changedSinceLogin ? `（登录时为 ${tb.egress.loginIp}）` : ''}{tb.egress.proxyConfigured ? ' · 代理' : ''}
                        </span>
                      )}
                      {cbCount > 0 && (
                        <span className="f-pill">原生回调观测：{cbCount} 次</span>
                      )}
                      {tb.forensics && (
                        <span
                          className={`f-pill ${(tb.forensics.topRejects60m?.length || 0) > 0 ? 'warn' : 'ok'}`}
                          title="按 60 分钟窗口统计的接口频次、原生报错与进程 FD/memfd 采样"
                        >
                          行为体检：60m拒绝 {(tb.forensics.topRejects60m || []).reduce((s, r) => s + Number(r.count || 0), 0)} 次
                          {tb.forensics.fdCount != null ? ` · FD ${tb.forensics.fdCount}(memfd ${tb.forensics.memfdCount ?? 0})` : ''}
                        </span>
                      )}
                    </div>
                  </div>
                  {tb.forensics && ((tb.forensics.topActions60m?.length || 0) > 0 || (tb.forensics.topRejects60m?.length || 0) > 0) && (
                    <div className="caption" style={{ lineHeight: 1.55 }}>
                      {tb.forensics.topActions60m?.length > 0 && (
                        <span>
                          60m高频接口：{tb.forensics.topActions60m.slice(0, 6).map((a) => `${a.action}×${a.count}`).join(' · ')}
                        </span>
                      )}
                      {tb.forensics.topRejects60m?.length > 0 && (
                        <span style={{ marginLeft: 10, color: '#fbbf24' }}>
                          原生拒绝：{tb.forensics.topRejects60m.slice(0, 5).map((r) => `${r.key}×${r.count}`).join(' · ')}
                        </span>
                      )}
                    </div>
                  )}
                  {expandedConsistencyKey === cKey && tb.consistency?.checks?.length > 0 && (
                    <div className="f-log-box" style={{ fontSize: 12, padding: '8px 10px' }}>
                      {tb.consistency.checks.map((ck) => (
                        <div key={ck.id} style={{ color: ck.ok ? undefined : '#fbbf24' }}>
                          {ck.ok ? '✅' : '⚠️'} {ck.name}：当前「{ck.actual}」{!ck.ok ? `（预期：${ck.expected}；建议：${ck.advice}）` : ''}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* 6 档通俗分类筛选 */}
        <div className="segmented" role="tablist" style={{ alignSelf: 'flex-start', flexWrap: 'wrap' }}>
          {[
            { id: 'all', label: `全部 (${eventCategoryCounts.all})` },
            { id: 'offline', label: `🔴 下线与踢号 (${eventCategoryCounts.offline})` },
            { id: 'error', label: `⚠️ 报错与拦截 (${eventCategoryCounts.error})` },
            { id: 'risk', label: `🛡️ 风控与档案 (${eventCategoryCounts.risk})` },
            { id: 'network', label: `🌐 网络出口 (${eventCategoryCounts.network})` },
            { id: 'diagnostic', label: `🩺 自洽与诊断 (${eventCategoryCounts.diagnostic})` }
          ].map((tab) => (
            <button
              key={tab.id}
              role="tab"
              aria-selected={eventCat === tab.id}
              className={`segmented-btn ${eventCat === tab.id ? 'active' : ''}`}
              onClick={() => setEventCat(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {!visibleTimelineEvents.length ? (
          <div className="muted">当前筛选条件下暂无可见记录。请核对设备连接、采集范围和筛选条件。</div>
        ) : (
          <div className="col" style={{ gap: 8 }}>
            {visibleTimelineEvents.map((ev) => {
              const sevClass = ev.severity === 'critical' || ev.severity === 'error'
                ? 'err'
                : (ev.severity === 'warn' ? 'warn' : 'ok');
              const isOpen = expandedEvId === ev._uid;
              return (
                <div key={ev._uid} className="f-list-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 5 }}>
                  <div className="row-between" style={{ flexWrap: 'wrap', gap: 6 }}>
                    <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                      <span className={`f-pill ${sevClass}`}>{ev.code || 'INFO'}</span>
                      <strong>{ev.title || ev.detail}</strong>
                      <span className="caption">[{ev.peerName}{ev.botName ? ` · ${ev.botName}` : ''}]</span>
                    </div>
                    <span className="caption">{new Date(ev.at || ev.tsWall || Date.now()).toLocaleString()}</span>
                  </div>
                  {ev.explain && (
                    <div style={{ fontSize: 13 }}>
                      <strong>原因说明：</strong>{ev.explain}
                    </div>
                  )}
                  {ev.advice && (
                    <div className="caption" style={{ color: 'var(--colorBrandForeground1)' }}>
                      💡 建议处理：{ev.advice}
                    </div>
                  )}
                  {ev.detail && (
                    <div>
                      <button
                        type="button"
                        className="crumb-link"
                        style={{ fontSize: 12 }}
                        onClick={() => setExpandedEvId((cur) => (cur === ev._uid ? '' : ev._uid))}
                      >
                        {isOpen ? '收起原始技术详情 ▲' : '查看原始技术详情 ▼'}
                      </button>
                      {isOpen && (
                        <div className="f-log-box mono" style={{ fontSize: 11, marginTop: 4, padding: '6px 8px', maxHeight: 120 }}>
                          {ev.detail}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
