import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiJson, callPeerRpc, osBadge } from '../api.js';
import { parseQqHealth } from '../utils/qqHealth.js';

/**
 * 侧栏第 2 项「监测中心」（原登录健康与系统保活中心，全局跨设备聚合视图，对齐 Q2-3）：
 * - 默认汇总本机 + 全部已连接远端设备的机器人与平台健康状态、保活模式、whale doctor 自检、双轨在线率与故障时间线；
 * - 顶部支持按设备 / 按平台筛选，点击「进入上线页 →」直达对应机器人的平台专属页。
 */
export default function MonitorCenterPage({ peers = [], onOpenPlatform, onOpenDevice }) {
  const [filterPeerId, setFilterPeerId] = useState('all');
  const [filterPlatform, setFilterPlatform] = useState('all');
  const [rows, setRows] = useState([]); // per peer telemetry
  const [loading, setLoading] = useState(false);
  const peersRef = useRef(peers);
  useEffect(() => { peersRef.current = peers; }, [peers]);
  const peersKey = useMemo(
    () => (peers || []).map((p) => `${p.peerId}:${p.connected ? 1 : 0}`).sort().join(','),
    [peers]
  );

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

          const [docRes, archRes, biliRes, dyRes] = await Promise.allSettled([
            isLocal ? apiJson(`${prefix}/doctor`) : ((peer.os || '').toLowerCase() === 'linux' ? callPeerRpc(peer.peerId, 'host.doctor', {}) : Promise.resolve(snap?.doctor || null)),
            isLocal ? apiJson(`${prefix}/health-archive`) : callPeerRpc(peer.peerId, 'health.archive', { rangeDays: 7 }),
            activeBot ? callPeerRpc(peer.peerId, 'bili.status', { botId: activeBot.id, bindingId: 'initial-bilibili' }) : Promise.resolve(null),
            activeBot ? callPeerRpc(peer.peerId, 'douyin.summary', { botId: activeBot.id }) : Promise.resolve(null)
          ]);
          const archRaw = archRes.status === 'fulfilled' ? archRes.value : null;
          let archive = archRaw?.archive || archRaw;
          if (archRaw?.archiveJson) {
            try { archive = JSON.parse(archRaw.archiveJson); } catch { archive = null; }
          }

          return {
            peer,
            connected: true,
            snapshot: snap,
            bots,
            activeBot,
            qqHealth: parseQqHealth(snap),
            doctor: docRes.status === 'fulfilled' ? docRes.value : null,
            archive,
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
    const t = setInterval(loadAll, 8000);
    return () => clearInterval(t);
  }, [loadAll]);

  const filtered = useMemo(() => {
    return rows.filter((r) => filterPeerId === 'all' || r.peer.peerId === filterPeerId);
  }, [rows, filterPeerId]);

  const summary = useMemo(() => {
    const onlinePeers = filtered.filter((r) => r.connected).length;
    let alertCount = 0;
    let protoSum = 0;
    let aiSum = 0;
    let statCount = 0;
    let kaSum = 0;
    for (const r of filtered) {
      if (!r.connected) continue;
      if (r.qqHealth && (r.qqHealth.offlineAlert || r.qqHealth.ssoInvalid || r.qqHealth.anomalyDegraded || r.qqHealth.silenceAlertBadge)) {
        alertCount++;
      }
      kaSum += Number(r.snapshot?.keepAliveScore ?? 100);
      protoSum += Number(r.archive?.dualTrackStats?.protocolUptimePct ?? 100);
      aiSum += Number(r.archive?.dualTrackStats?.aiUptimePct ?? 100);
      statCount++;
    }
    return {
      onlinePeers,
      totalPeers: filtered.length,
      alertCount,
      avgKa: statCount ? Math.round(kaSum / statCount) : 100,
      avgProtoUptime: statCount ? Math.round(protoSum / statCount) : 100,
      avgAiUptime: statCount ? Math.round(aiSum / statCount) : 100
    };
  }, [filtered]);

  const timelineEvents = useMemo(() => {
    const all = [];
    for (const r of filtered) {
      const evs = r.archive?.events || r.archive?.incidents || [];
      for (const ev of evs) {
        all.push({ ...ev, peerName: r.peer.name, peerId: r.peer.peerId });
      }
    }
    return all.sort((a, b) => Number(b.at || b.tsWall || 0) - Number(a.at || a.tsWall || 0)).slice(0, 20);
  }, [filtered]);

  return (
    <div className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      <header className="command-bar">
        <div>
          <div className="command-breadcrumb">Whale OneBot 控制台 / 监测中心</div>
          <h1 className="command-title">🩺 监测中心（跨设备全局健康与保活）</h1>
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
          <button className="f-btn primary sm" disabled={loading} onClick={loadAll}>{loading ? '刷新中…' : '↻ 刷新全网'}</button>
        </div>
      </header>

      {/* 顶层全局指标卡 */}
      <div className="grid-4">
        <section className="f-card">
          <div className="caption">在线设备</div>
          <div className="metric-val">{summary.onlinePeers} / {summary.totalPeers}</div>
        </section>
        <section className="f-card">
          <div className="caption">活跃告警</div>
          <div className="metric-val" style={{ color: summary.alertCount > 0 ? 'var(--statusErrFg)' : 'var(--statusOkFg)' }}>{summary.alertCount}</div>
        </section>
        <section className="f-card">
          <div className="caption">协议端双轨在线率</div>
          <div className="metric-val">{summary.avgProtoUptime}%</div>
        </section>
        <section className="f-card">
          <div className="caption">AI 完整响应率 / 保活分</div>
          <div className="metric-val">{summary.avgAiUptime}% · {summary.avgKa}分</div>
        </section>
      </div>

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
                {item.connected && <span className="f-pill">保活 {item.snapshot?.keepAliveScore ?? 100} 分 · {item.snapshot?.keepAliveMode || 'limited'}</span>}
              </div>
              <button className="f-btn sm" onClick={() => onOpenDevice(item.peer)}>查看机器详情 →</button>
            </div>

            {!item.connected ? (
              <div className="muted">设备当前离线或不可达{item.error ? `（${item.error}）` : ''}。</div>
            ) : (
              <div>
                {(filterPlatform === 'all' || filterPlatform === 'qq') && qh && (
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
                {(filterPlatform === 'all' || filterPlatform === 'bilibili') && (
                  <div className="f-list-row">
                    <div>
                      <strong>📺 bilibili 宿主（{botName}）</strong>
                      <div className="caption">状态：{biliText}</div>
                    </div>
                    <div className="row" style={{ gap: 8 }}>
                      <span className={`f-pill ${biliText === 'verified' ? 'ok' : 'warn'}`}>{biliText}</span>
                      <button className="f-btn sm" onClick={() => onOpenPlatform({ peerId: item.peer.peerId, peerName: item.peer.name, botId, botName, platform: 'bilibili', origin: 'monitor' })}>
                        进入上线页 →
                      </button>
                    </div>
                  </div>
                )}
                {(filterPlatform === 'all' || filterPlatform === 'douyin') && (
                  <div className="f-list-row">
                    <div>
                      <strong>🎵 抖音互动（{botName}）</strong>
                      <div className="caption">凭证：{dyText}</div>
                    </div>
                    <div className="row" style={{ gap: 8 }}>
                      <span className={`f-pill ${item.douyin?.verified ? 'ok' : 'warn'}`}>{dyText}</span>
                      <button className="f-btn sm" onClick={() => onOpenPlatform({ peerId: item.peer.peerId, peerName: item.peer.name, botId, botName, platform: 'douyin', origin: 'monitor' })}>
                        进入上线页 →
                      </button>
                    </div>
                  </div>
                )}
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

      {/* 跨设备故障与静默事件时间线 */}
      <section className="f-card">
        <div className="f-card-header">
          <h2 className="f-card-title">📜 跨设备故障与静默事件时间线（4 类归因）</h2>
          <span className="caption">最近 {timelineEvents.length} 条</span>
        </div>
        {!timelineEvents.length ? (
          <div className="muted">全网近期运行平稳，暂无故障事件记录。</div>
        ) : (
          <div>
            {timelineEvents.map((ev, idx) => (
              <div key={ev.id || idx} className="f-list-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                <div className="row-between">
                  <strong>[{ev.peerName}] [{ev.code}] {ev.title || ev.detail}</strong>
                  <span className="caption">{new Date(ev.at || ev.tsWall || Date.now()).toLocaleString()}</span>
                </div>
                <div className="caption">{ev.advice || ev.detail}</div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
