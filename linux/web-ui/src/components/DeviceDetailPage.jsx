import React, { useCallback, useEffect, useState } from 'react';
import { apiJson, callPeerRpc, osBadge } from '../api.js';
import { parseQqHealth, parseBotQqHealth } from '../utils/qqHealth.js';
import { emitSettingSaved } from '../utils/tabSync.js';

function normPlatform(p) {
  return p === 'bili' ? 'bilibili' : String(p || '').toLowerCase();
}

/**
 * 「机器详情页」（严格区分于机器人详情页，对齐 Q2-1 / Q2-2）：
 * - 展示该机器上的全部机器人卡片（点击进入统一的「机器人详情页」，记住来路 origin='device'）；
 * - 提供「🚀 一键部署设备」补齐该机运行环境（QQ客户端/内置环境/核心库存）与「✨ 在此机新建机器人」；
 * - 展示设备级运维：设备保活模式、systemd、宿主机 5 项自检(doctor)、该机版本概览与连接状态。
 */
export default function DeviceDetailPage({
  peer,
  tabId,
  onBackHome,
  onOpenBotDetail,
  onOpenNewBot,
  onOpenDeploy,
  onOpenUpdates
}) {
  const peerId = peer?.peerId || 'local';
  const isLocal = peerId === 'local' || peerId === 'local-wsl2';
  const isAndroid = (peer?.os || '').toLowerCase() === 'android';
  const hostApiPrefix = peerId === 'local-wsl2' ? '/api/peers/local-wsl2/host' : '/api/host';
  const badge = osBadge(peer?.os);

  const [snapshot, setSnapshot] = useState(null);
  const [doctor, setDoctor] = useState(null);
  const [qqClient, setQqClient] = useState(null);
  const [updateInfo, setUpdateInfo] = useState(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');
  const [coresExpanded, setCoresExpanded] = useState(false);

  const notify = (m) => {
    setToast(m);
    setTimeout(() => setToast((cur) => (cur === m ? '' : cur)), 4500);
  };

  const refresh = useCallback(async () => {
    if (!peer?.connected && !isLocal) return;
    try {
      const snap = await callPeerRpc(peerId, 'system.snapshot', {});
      setSnapshot(snap);
      if (isLocal) {
        const [docRes, qqRes, updRes] = await Promise.allSettled([
          apiJson(`${hostApiPrefix}/doctor`),
          apiJson(`${hostApiPrefix}/qq-client`),
          apiJson(`${hostApiPrefix}/update/check`)
        ]);
        if (docRes.status === 'fulfilled') setDoctor(docRes.value);
        if (qqRes.status === 'fulfilled') setQqClient(qqRes.value.qq);
        if (updRes.status === 'fulfilled') setUpdateInfo(updRes.value);
      } else {
        if (snap?.doctor) setDoctor(snap.doctor);
        else if (!isAndroid) {
          try { setDoctor(await callPeerRpc(peerId, 'host.doctor', {})); } catch {}
        }
        if (snap?.qqClient) setQqClient(snap.qqClient);
        else if (snap?.qqClientVersion) setQqClient({ installed: true, ready: true, version: snap.qqClientVersion });
        try { setUpdateInfo(await callPeerRpc(peerId, 'version.status', {})); } catch {}
      }
    } catch (err) {
      notify(`读取设备状态失败：${err.message}`);
    }
  }, [peerId, peer?.connected, isLocal, isAndroid, hostApiPrefix]);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 6000);
    return () => clearInterval(t);
  }, [refresh]);

  const runAction = async (label, fn) => {
    setBusy(true);
    try {
      await fn();
      notify(`${label}已完成`);
      emitSettingSaved({ scope: 'device', peerId, tabId, summary: `${peer?.name || peerId}：${label}` });
      await refresh();
    } catch (err) {
      notify(`${label}失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const parsedDoc = (() => { try { return JSON.parse(snapshot?.botsJson || '{}') || {}; } catch { return {}; } })();
  const bots = Array.isArray(snapshot?.bots) && snapshot.bots.length ? snapshot.bots : (parsedDoc.bots || []);
  const cores = snapshot?.cores || parsedDoc.coreInstances || [];
  const qqHealth = parseQqHealth(snapshot);

  return (
    <div className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      <header className="command-bar">
        <div>
          <div className="command-breadcrumb">
            <button className="crumb-link" onClick={onBackHome}>首页 · 设备管理</button> / 机器详情 / {peer?.name || peerId}
          </div>
          <div className="row" style={{ gap: 10 }}>
            <h1 className="command-title">{badge.icon} {peer?.name || peerId}</h1>
            <span className={`f-pill ${peer?.connected ? 'ok' : 'err'}`}>
              {peer?.connected ? (peer?.controlMode === 'local' ? '本机直控' : `P2P 在线 · ${peer?.rttMs ?? 0}ms`) : '离线'}
            </span>
          </div>
        </div>
        <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          <button className="f-btn" onClick={onBackHome}>← 返回首页</button>
          <button className="f-btn" onClick={refresh}>↻ 刷新</button>
          {peerId === 'local-wsl2' && !peer?.connected && (
            <button
              className="f-btn primary"
              disabled={busy}
              onClick={() => runAction('打开本机 WSL 2', () => apiJson('/api/deploy/local-wsl2', { method: 'POST', body: JSON.stringify(peer?.distro ? { distro: peer.distro } : {}) }))}
            >
              ▶ 打开 WSL 2
            </button>
          )}
          {peerId === 'local-wsl2' && peer?.connected && (
            <button
              className="f-btn danger"
              disabled={busy}
              onClick={() => runAction('关闭本机 WSL 2', () => apiJson('/api/deploy/local-wsl2/stop', { method: 'POST', body: JSON.stringify({ distro: peer?.distro || undefined, terminateDistro: false }) }))}
            >
              ⏹ 关闭 WSL 2
            </button>
          )}
          <button className="f-btn" onClick={() => onOpenDeploy(peerId)}>🚀 一键部署设备</button>
          <button className="f-btn primary" onClick={() => onOpenNewBot(peerId)}>✨ 在此机新建机器人</button>
        </div>
      </header>

      {toast && <div className="f-card accent-border" style={{ padding: '10px 16px' }} role="status">{toast}</div>}

      {/* 1. 该机器上的全部机器人卡片 */}
      <section className="f-card col">
        <div className="f-card-header">
          <h2 className="f-card-title">🤖 该机器的机器人（{bots.length} 台）</h2>
          <span className="caption">点击机器人卡片进入「机器人详情页」管理跨平台设置与各平台专属页</span>
        </div>
        {!bots.length ? (
          <div className="row-between" style={{ padding: '12px 4px' }}>
            <span className="muted">这台设备还没有机器人，可点击右侧按钮一键部署。</span>
            <button className="f-btn primary sm" onClick={() => onOpenNewBot(peerId)}>✨ 在此机新建机器人</button>
          </div>
        ) : (
          <div className="grid-2 f-stagger">
            {bots.map((b) => {
              const plats = [...new Set([...(b.platforms || []), ...(b.bindings || []).map((x) => x.platform)].map(normPlatform))];
              const activeId = snapshot?.activeBotId || bots[0]?.id || '';
              const isActive = b.id === activeId;
              const botQq = parseBotQqHealth(b, snapshot);
              return (
                <button
                  key={b.id}
                  className="f-card f-card-interactive"
                  style={{ textAlign: 'left' }}
                  onClick={() => onOpenBotDetail({ peerId, peerName: peer?.name || peerId, botId: b.id, botName: b.name || b.id, origin: 'device', originPeerId: peerId })}
                >
                  <div className="row-between" style={{ marginBottom: 8 }}>
                    <div className="row" style={{ gap: 8 }}>
                      <strong style={{ fontSize: 15 }}>🤖 {b.name || b.id}</strong>
                      {isActive && <span className="f-pill ok">当前活跃</span>}
                    </div>
                    <span className="caption" style={{ color: 'var(--colorBrandForeground1)' }}>进入详情 →</span>
                  </div>
                  <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
                    {(() => {
                      const coreUp = Boolean(b.agentRunning || b.runtime?.agent?.running);
                      return (
                        <span className={`f-pill ${coreUp ? 'ok' : ''}`}>
                          🧠 核心：{coreUp ? (plats.length === 0 ? '运行中（纯本体）' : '运行中') : '未启动'}
                        </span>
                      );
                    })()}
                    {plats.map((pl) => {
                      if (pl === 'qq') {
                        const tone = botQq.online ? 'ok' : (botQq.tone === 'err' ? 'err' : 'warn');
                        return <span key={pl} className={`f-pill ${tone}`}>💬 QQ：{botQq.shortBadge}</span>;
                      }
                      if (pl === 'bilibili') {
                        const on = Boolean(b.biliRunning || b.runtime?.bili?.running);
                        return <span key={pl} className={`f-pill ${on ? 'ok' : ''}`}>📺 B站：{b.biliBadge || (on ? '运行中' : '待启动')}</span>;
                      }
                      if (pl === 'douyin') {
                        return <span key={pl} className={`f-pill ${b.douyinVerified ? 'ok' : ''}`}>🎵 抖音：{b.douyinBadge || '待核验'}</span>;
                      }
                      return <span key={pl} className="f-pill">{pl}</span>;
                    })}
                  </div>
                  <div className="caption mono">ID: {b.id} · 核心: {b.coreId || b.coreInstanceId || 'default'}</div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* 2. 设备级运行环境补齐（一键部署此设备环境 + 核心库存） */}
      <div className="grid-2">
        <section className="f-card col">
          <div className="f-card-header">
            <h2 className="f-card-title">🛠️ 设备运行环境与平台依赖</h2>
            <span className={`f-pill ${qqClient?.ready || snapshot?.setupQq ? 'ok' : 'warn'}`}>
              {qqClient?.ready || snapshot?.setupQq ? `QQ ${qqClient?.version || snapshot?.qqClientVersion || '已就绪'}` : 'QQ 未安装（仅 QQ 平台需要）'}
            </span>
          </div>
          <div className="caption">
            设备系统：{badge.label} · 核心库存：{cores.length} 份（空闲 {cores.filter((c) => !c.ownerId).length} 份）
          </div>
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            <button
              className="f-btn primary sm"
              disabled={busy}
              onClick={() => runAction('一键安装/更新官方 QQ', () => isLocal
                ? apiJson(`${hostApiPrefix}/qq-client/install`, { method: 'POST', body: '{}' })
                : callPeerRpc(peerId, 'env.downloadQqOfficial', {}))}
            >
              一键拉取并安装官方 QQ
            </button>
            {isAndroid && (
              <>
                <button className="f-btn sm" disabled={busy} onClick={() => runAction('铺开手机内置环境', () => callPeerRpc(peerId, 'env.ensureBundled', {}))}>
                  铺开手机内置环境
                </button>
                <button className="f-btn sm" disabled={busy} onClick={() => runAction('为手机下载新核心', () => callPeerRpc(peerId, 'cores.download', { version: '', count: 1 }))}>
                  下载 1 份核心
                </button>
              </>
            )}
            <button className="f-btn sm" onClick={() => setCoresExpanded((v) => !v)}>
              {coresExpanded ? '收起核心库存' : `查看核心库存 (${cores.length})`}
            </button>
          </div>
          {coresExpanded && (
            <div style={{ marginTop: 6 }}>
              {cores.length ? cores.map((c) => (
                <div key={c.id} className="f-list-row">
                  <div>
                    <strong>{c.id}</strong>
                    <div className="caption">版本：{c.version || '—'} · 归属：{c.ownerId || '空闲可分配'}</div>
                  </div>
                  <span className={`f-pill ${c.ownerId ? '' : 'ok'}`}>{c.ownerId ? '已占用' : '空闲'}</span>
                </div>
              )) : <div className="caption">暂无独立核心槽位记录。</div>}
            </div>
          )}
        </section>

        {/* 3. 设备级保活、systemd 与版本概览 */}
        <section className="f-card col">
          <div className="f-card-header">
            <h2 className="f-card-title">⚡ 设备保活与版本状态</h2>
            {onOpenUpdates && <button className="f-btn sm" onClick={onOpenUpdates}>版本更新中心 →</button>}
          </div>
          <div className="caption">
            当前核心版本：<strong>{updateInfo?.currentVersion || snapshot?.appVersionName || '—'}</strong>
            {updateInfo?.coreUpdateAvailable ? `（发现新版 ${updateInfo.latestCoreVersion}）` : ' · 已是最新'}
          </div>
          <div>
            <div className="caption" style={{ marginBottom: 6 }}>设备保活模式</div>
            <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
              {[
                { id: 'off', label: '关闭（只观测）' },
                { id: 'limited', label: '有限（默认推荐）' },
                { id: 'full', label: '全面' }
              ].map((m) => (
                <button
                  key={m.id}
                  className={`f-btn sm ${(snapshot?.keepAliveMode || 'limited') === m.id ? 'primary' : ''}`}
                  disabled={busy}
                  onClick={() => runAction(`切换保活模式为 ${m.label}`, () => callPeerRpc(peerId, 'health.setConfig', {
                    mode: m.id,
                    configJson: JSON.stringify({ mode: m.id, keepaliveMode: m.id, selfHealEnabled: m.id !== 'off' })
                  }))}
                >
                  {m.label}
                </button>
              ))}
            </div>
            <div className="caption" style={{ marginTop: 6 }}>
              三档都不自动登录 QQ。有限只恢复已退出的独立组件；全面再处理有确证的独立组件挂起。旧配置里的「标准保活」按有限执行。
            </div>
          </div>
          {isLocal && (peer?.os || '').toLowerCase() === 'linux' && (
            <div className="row" style={{ gap: 8 }}>
              <button className="f-btn sm" disabled={busy} onClick={() => runAction('安装 systemd --user 常驻服务', () => apiJson(`${hostApiPrefix}/systemd/install`, { method: 'POST', body: '{}' }))}>
                安装 systemd 常驻服务
              </button>
            </div>
          )}
        </section>
      </div>

      {/* 4. 宿主机 5 项开机自检（whale doctor） */}
      {doctor && (
        <section className="f-card">
          <div className="f-card-header">
            <h2 className="f-card-title">🩺 宿主机 5 项开机自检（whale doctor）</h2>
            <span className={`f-pill ${doctor.overall === 'ok' ? 'ok' : doctor.overall === 'error' ? 'err' : 'warn'}`}>
              总评：{String(doctor.overall || 'ok').toUpperCase()}
            </span>
          </div>
          <div>
            {(doctor.checks || []).map((c) => (
              <div key={c.id} className="f-list-row">
                <div>
                  <div style={{ fontWeight: 600 }}>{c.name}</div>
                  <div className="caption">{c.detail}</div>
                </div>
                <span className={`f-pill ${c.status === 'ok' ? 'ok' : c.status === 'error' ? 'err' : 'warn'}`}>{c.status}</span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
