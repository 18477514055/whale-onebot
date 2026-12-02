import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiJson, callPeerRpc, osBadge } from './api.js';
import DeviceWorkspace, { WORKSPACE_TABS } from './components/DeviceWorkspace.jsx';
import DeployCenter from './components/DeployCenter.jsx';
import NewBotWizard from './components/NewBotWizard.jsx';
import CommandPalette from './components/CommandPalette.jsx';
import QrCodeBlock from './components/QrCodeBlock.jsx';
import { parseQqHealth } from './utils/qqHealth.js';

function syncHtmlTheme(themeId, themes) {
  const th = themes.find((t) => t.id === themeId);
  const isDark = th ? Boolean(th.dark) : themeId !== 'dawn';
  document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-accent', th?.id || themeId || 'dawn');
}

export default function App() {
  const urlParams = new URLSearchParams(window.location.search);
  const explicitPeer = urlParams.get('peer');
  const explicitView = urlParams.get('view');
  const initialView = explicitView || 'console';

  const [peers, setPeers] = useState([{ peerId: 'local', name: '本机', os: 'windows', connected: true, rttMs: 0, transport: 'local', isLocal: true, controlMode: 'local' }]);
  const [view, setView] = useState(initialView); // 'console' | 'deploy' | 'new-bot'
  const [workspaceTab, setWorkspaceTab] = useState('home');
  const [leftPeerId, setLeftPeerId] = useState(explicitPeer || 'local');
  const [rightPeerId, setRightPeerId] = useState('local');
  const [splitMode, setSplitMode] = useState(urlParams.get('split') === '1');
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);

  const [schema, setSchema] = useState({ groups: [], groupCount: 0, totalItems: 0 });
  const [themes, setThemes] = useState([]);
  const [themeId, setThemeId] = useState(() => window.localStorage.getItem('whale_theme') || 'dawn');
  const [showPairModal, setShowPairModal] = useState(false);
  const [pairUriInput, setPairUriInput] = useState('');
  const [hostPairTicket, setHostPairTicket] = useState(null);
  const [pairMsg, setPairMsg] = useState('');
  const [checkedOnboarding, setCheckedOnboarding] = useState(Boolean(explicitPeer || explicitView));
  const [globalAlertBanner, setGlobalAlertBanner] = useState('');
  const notifiedSigsRef = useRef(new Map());

  const isElectron = Boolean(window.whaleDesktop?.isElectron);

  const loadPeers = useCallback(async () => {
    try {
      const res = await apiJson('/api/peers');
      if (Array.isArray(res.peers) && res.peers.length) {
        setPeers(res.peers);
        if (!explicitPeer && leftPeerId === 'local') {
          const wsl = res.peers.find((p) => p.peerId === 'local-wsl2' && p.connected);
          if (wsl) setLeftPeerId('local-wsl2');
        }
        if (res.peers.length > 1 && rightPeerId === 'local') {
          const alt = res.peers.find((p) => p.peerId !== leftPeerId);
          if (alt) setRightPeerId(alt.peerId);
        }
      }
    } catch {}
  }, [explicitPeer, leftPeerId, rightPeerId]);

  useEffect(() => {
    apiJson('/api/host/schema').then((res) => {
      if (res.schema) setSchema(res.schema);
      if (res.themes?.themes) {
        setThemes(res.themes.themes);
        syncHtmlTheme(themeId, res.themes.themes);
      }
    }).catch(() => syncHtmlTheme(themeId, []));

    if (!checkedOnboarding) {
      apiJson('/api/deploy/catalog').then((cat) => {
        setCheckedOnboarding(true);
        if (cat?.ok && cat.onboarded === false && (cat.targets || []).length > 0) {
          setView('deploy');
        }
      }).catch(() => setCheckedOnboarding(true));
    }

    loadPeers();
    const timer = setInterval(loadPeers, 6000);
    return () => clearInterval(timer);
  }, [loadPeers, themeId, checkedOnboarding]);

  // 后台掉线 / 哑火 / 安全滑块桌面系统通知监听（覆盖本机与所有已配对远端设备）
  useEffect(() => {
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
    const probeAlerts = async () => {
      const connectedPeers = (peers || []).filter((p) => p.connected);
      const banners = [];
      for (const p of connectedPeers) {
        try {
          const snap = await callPeerRpc(p.peerId, 'system.snapshot', {});
          const qh = parseQqHealth(snap);
          const needsAlert = !qh.online && (qh.offlineAlert || qh.ssoInvalid || qh.anomalyDegraded || qh.msfDisconnected);
          const sig = `${qh.phase}|${qh.offlineReason}|${qh.silenceAlertBadge}`;
          if (needsAlert || qh.silenceAlertBadge) {
            const label = `「${p.name}」${qh.silenceAlertBadge || qh.badge}`;
            banners.push({ peerId: p.peerId, text: label });
            const prev = notifiedSigsRef.current.get(p.peerId);
            if (prev !== sig) {
              notifiedSigsRef.current.set(p.peerId, sig);
              if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
                new Notification(`Whale OneBot 告警 · ${p.name}`, {
                  body: qh.offlineMessage || `${qh.badge}${qh.silenceAlertBadge ? ' · ' + qh.silenceAlertBadge : ''}`,
                  icon: '/app-icon.png'
                });
              }
            }
          } else {
            notifiedSigsRef.current.delete(p.peerId);
          }
        } catch {}
      }
      setGlobalAlertBanner(banners.map((b) => b.text).join('  |  '));
    };
    probeAlerts();
    const t = setInterval(probeAlerts, 15000);
    return () => clearInterval(t);
  }, [peers]);

  const changeTheme = useCallback((id) => {
    setThemeId(id);
    window.localStorage.setItem('whale_theme', id);
    syncHtmlTheme(id, themes);
  }, [themes]);

  const openInSeparateWindow = (peer) => {
    if (window.whaleDesktop?.openDeviceWindow) {
      window.whaleDesktop.openDeviceWindow(peer.peerId, peer.name);
      return;
    }
    const u = new URL(window.location.href);
    u.searchParams.set('peer', peer.peerId);
    u.searchParams.delete('split');
    window.open(u.toString(), '_blank');
  };

  // 全局桌面快捷键（Ctrl+K / Ctrl+B / Ctrl+N / Ctrl+D / Ctrl+1..5 / Esc）
  useEffect(() => {
    const onKeyDown = (e) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
      } else if (mod && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setRailCollapsed((v) => !v);
      } else if (mod && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        setView('new-bot');
      } else if (mod && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        setView('deploy');
      } else if (mod && ['1', '2', '3', '4', '5', '6'].includes(e.key)) {
        e.preventDefault();
        const tab = WORKSPACE_TABS[Number(e.key) - 1];
        if (tab) { setView('console'); setWorkspaceTab(tab.id); }
      } else if (e.key === 'Escape' && showPairModal) {
        setShowPairModal(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showPairModal]);

  const handleCreateTicket = async () => {
    setPairMsg('');
    try {
      const res = await apiJson('/api/peers/pair-info', { method: 'POST', body: '{}' });
      setHostPairTicket(res);
    } catch (err) {
      setPairMsg(`生成失败：${err.message}`);
    }
  };

  const handlePairOutbound = async () => {
    setPairMsg('正在执行 EC P-256 双向加密握手…');
    try {
      const res = await apiJson('/api/peers/pair', {
        method: 'POST',
        body: JSON.stringify({ uri: pairUriInput.trim() })
      });
      setPairMsg(`已成功配对并直连：${res.peer?.name}`);
      setPairUriInput('');
      await loadPeers();
      if (res.peer?.peerId) {
        setLeftPeerId(res.peer.peerId);
        setView('console');
      }
    } catch (err) {
      setPairMsg(`配对失败：${err.message}`);
    }
  };

  const leftPeer = peers.find((p) => p.peerId === leftPeerId) || peers[0];
  const rightPeer = peers.find((p) => p.peerId === rightPeerId) || peers[0];

  const cmdActions = useMemo(() => [
    { id: 'deploy', icon: '🚀', label: '打开：一键部署机器 / 运行节点', category: '部署', shortcut: 'Ctrl+D', run: () => setView('deploy') },
    { id: 'newbot', icon: '✨', label: '打开：一键新建机器人', category: '向导', shortcut: 'Ctrl+N', run: () => setView('new-bot') },
    { id: 'split', icon: '⊞', label: splitMode ? '关闭双栏分屏并控' : '开启双栏分屏并控', category: '窗口', run: () => { setView('console'); setSplitMode((v) => !v); } },
    { id: 'rail', icon: '◧', label: railCollapsed ? '展开左侧导航栏' : '折叠左侧导航栏', category: '视图', shortcut: 'Ctrl+B', run: () => setRailCollapsed((v) => !v) },
    { id: 'pair', icon: '🔗', label: '远端 P2P 加密配对 / 显示本机配对码', category: '连接', run: () => { setShowPairModal(true); handleCreateTicket(); } },
    ...WORKSPACE_TABS.map((t, i) => ({
      id: `tab-${t.id}`,
      icon: t.icon,
      label: `切换到：${t.label}`,
      category: '控制台',
      shortcut: `Ctrl+${i + 1}`,
      run: () => { setView('console'); setWorkspaceTab(t.id); }
    })),
    ...peers.map((p) => ({
      id: `peer-${p.peerId}`,
      icon: osBadge(p.os).icon,
      label: `操控节点：${p.name}`,
      category: p.controlMode === 'local' ? '本机' : 'P2P 远程',
      run: () => { setLeftPeerId(p.peerId); setView('console'); }
    })),
    ...(themes || []).map((th) => ({
      id: `theme-${th.id}`,
      icon: th.dark ? '🌙' : '☀️',
      label: `切换主题：${th.name}`,
      category: '外观',
      run: () => changeTheme(th.id)
    }))
  ], [peers, themes, splitMode, railCollapsed, changeTheme]);

  return (
    <div className="desktop-shell">
      {/* 1. 顶部多设备并发 TitleBar（图标直接复用手机 APP 真源 app-icon.png） */}
      <header className="desktop-titlebar">
        <button className="brand-lockup" onClick={() => setView('console')} title="返回主控制台">
          <img className="brand-app-icon" src="/app-icon.png" alt="Whale OneBot 图标" />
          <span className="brand-name">Whale OneBot</span>
          {isElectron && <span className="f-pill">桌面端</span>}
        </button>

        <div className="device-strip" role="tablist" aria-label="多设备并发标签栏">
          {peers.map((p) => {
            const b = osBadge(p.os);
            const active = view === 'console' && leftPeer?.peerId === p.peerId;
            return (
              <div
                key={p.peerId}
                role="tab"
                tabIndex={0}
                aria-selected={active}
                className={`device-tab ${active ? 'active' : ''}`}
                onClick={() => { setLeftPeerId(p.peerId); setView('console'); }}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setLeftPeerId(p.peerId); setView('console'); } }}
                title={`${b.label} · ${p.controlMode === 'local' ? '本机免配对' : '远程 P2P'} · ${p.transport}`}
              >
                <span className={`status-led ${p.connected ? 'ok' : 'off'}`} />
                <span>{b.icon} {p.name}</span>
                {p.connected && <span className="caption">{p.rttMs ?? 0}ms</span>}
                <button
                  className="device-tab-popout"
                  aria-label={`在独立窗口打开 ${p.name}`}
                  title={isElectron ? '弹出独立原生桌面窗口操控' : '在独立浏览器标签页打开'}
                  onClick={(e) => { e.stopPropagation(); openInSeparateWindow(p); }}
                >
                  ↗
                </button>
              </div>
            );
          })}
        </div>

        <div className="titlebar-tools">
          <button className="kbd-trigger" onClick={() => setCmdOpen(true)} title="快捷命令面板 (Ctrl+K)">
            <span>搜索或跳转…</span>
            <span className="kbd-chip">Ctrl+K</span>
          </button>
          <button className={`f-btn sm ${splitMode && view === 'console' ? 'primary' : ''}`} onClick={() => { setView('console'); setSplitMode((v) => !v); }}>
            {splitMode ? '退出分屏' : '⊞ 分屏并控'}
          </button>
          <button className="f-btn sm" onClick={() => { setShowPairModal(true); handleCreateTicket(); }}>
            + 配对
          </button>
          <select className="f-select" style={{ width: 'auto', minHeight: 28, padding: '2px 8px' }} aria-label="选择外观主题" value={themeId} onChange={(e) => changeTheme(e.target.value)}>
            {(themes.length ? themes : [{ id: 'dawn', name: '晨纸（浅色）' }]).map((t) => (
              <option key={t.id} value={t.id}>{t.name}</option>
            ))}
          </select>
        </div>
      </header>

      {/* 2. 主体：Fluent Left Rail + Workspace */}
      <div className="desktop-body">
        <aside className={`left-rail ${railCollapsed ? 'collapsed' : ''}`} aria-label="主导航">
          <div className="rail-group">
            <div className="rail-section-label">当前节点：{leftPeer?.name}</div>
            {WORKSPACE_TABS.map((t, idx) => (
              <button
                key={t.id}
                className={`rail-item ${view === 'console' && workspaceTab === t.id ? 'active' : ''}`}
                onClick={() => { setView('console'); setWorkspaceTab(t.id); }}
                title={`${t.label} (Ctrl+${idx + 1})`}
              >
                <span className="rail-icon">{t.icon}</span>
                <span className="rail-text">{t.label}</span>
                {t.id === 'config' && schema?.totalItems > 0 && (
                  <span className="rail-badge">{schema.totalItems}</span>
                )}
              </button>
            ))}
          </div>

          <div className="rail-group">
            <div className="rail-section-label">扩机与开箱（常驻）</div>
            <button
              className={`rail-item ${view === 'deploy' ? 'active' : ''}`}
              onClick={() => setView('deploy')}
              title="一键部署机器 / 运行节点 (Ctrl+D)"
            >
              <span className="rail-icon">🚀</span>
              <span className="rail-text">部署机器</span>
            </button>
            <button
              className={`rail-item ${view === 'new-bot' ? 'active' : ''}`}
              onClick={() => setView('new-bot')}
              title="一键新建机器人 (Ctrl+N)"
            >
              <span className="rail-icon">✨</span>
              <span className="rail-text">新建机器人</span>
            </button>
          </div>

          <div className="rail-footer">
            <div className="rail-footer-card">
              <div style={{ fontWeight: 600, fontSize: 12, marginBottom: 4 }}>
                {osBadge(leftPeer?.os).icon} {leftPeer?.name}
              </div>
              <div className="caption">
                通道：{leftPeer?.controlMode === 'local' ? '本机免配对' : '远程加密 P2P'}<br />
                共接入 {peers.length} 台设备
              </div>
            </div>
            <button
              className="rail-item"
              onClick={() => setRailCollapsed((v) => !v)}
              title="折叠 / 展开侧栏 (Ctrl+B)"
            >
              <span className="rail-icon">{railCollapsed ? '⇥' : '⇤'}</span>
              <span className="rail-text">折叠导航 (Ctrl+B)</span>
            </button>
          </div>
        </aside>

        <main className="workspace-scroll">
          {globalAlertBanner && (
            <div className="workspace-inner" style={{ paddingBottom: 0 }}>
              <div className="f-card" style={{ borderColor: 'var(--statusErrFg)', padding: '10px 16px', marginBottom: 8 }}>
                <div className="row-between">
                  <span style={{ fontWeight: 600, color: 'var(--statusErrFg)' }}>⚠ 运行告警：{globalAlertBanner}</span>
                  <button className="f-btn sm" onClick={() => setGlobalAlertBanner('')}>暂时隐藏</button>
                </div>
              </div>
            </div>
          )}
          {view === 'deploy' && (
            <div className="workspace-inner">
              <DeployCenter
                peers={peers}
                onDeployed={async (targetPeerId) => {
                  await loadPeers();
                  if (targetPeerId) setLeftPeerId(targetPeerId);
                }}
                onOpenNewBot={(targetId) => {
                  if (typeof targetId === 'string' && targetId) setLeftPeerId(targetId);
                  setView('new-bot');
                }}
                onOpenPairModal={() => { setShowPairModal(true); handleCreateTicket(); }}
                onClose={async () => {
                  try { await apiJson('/api/deploy/onboarded', { method: 'POST', body: '{}' }); } catch {}
                  setView('console');
                }}
              />
            </div>
          )}

          {view === 'new-bot' && (
            <div className="workspace-inner">
              <NewBotWizard
                peers={peers}
                defaultTargetPeerId={leftPeerId}
                onCreated={async (targetPeerId) => {
                  await loadPeers();
                  if (targetPeerId) setLeftPeerId(targetPeerId);
                  setView('console');
                }}
                onOpenDeploy={() => setView('deploy')}
                onClose={() => setView('console')}
              />
            </div>
          )}

          {view === 'console' && (
            <div className={`workspace-inner ${splitMode ? 'split' : ''}`}>
              <DeviceWorkspace
                peer={leftPeer}
                peers={peers}
                schema={schema}
                themes={themes}
                themeId={themeId}
                onChangeTheme={changeTheme}
                activeTab={workspaceTab}
                onTabChange={setWorkspaceTab}
                isSplit={splitMode}
                onSelectPeer={setLeftPeerId}
                onOpenPairModal={() => { setShowPairModal(true); handleCreateTicket(); }}
                onOpenNewBot={() => setView('new-bot')}
                onOpenDeploy={() => setView('deploy')}
              />
              {splitMode && (
                <DeviceWorkspace
                  peer={rightPeer}
                  peers={peers}
                  schema={schema}
                  themes={themes}
                  themeId={themeId}
                  onChangeTheme={changeTheme}
                  activeTab={workspaceTab}
                  onTabChange={setWorkspaceTab}
                  isSplit={true}
                  onSelectPeer={setRightPeerId}
                  onOpenPairModal={() => { setShowPairModal(true); handleCreateTicket(); }}
                  onOpenNewBot={() => setView('new-bot')}
                  onOpenDeploy={() => setView('deploy')}
                />
              )}
            </div>
          )}
        </main>
      </div>

      {/* 命令面板 Ctrl+K */}
      <CommandPalette open={cmdOpen} onClose={() => setCmdOpen(false)} actions={cmdActions} />

      {/* 双向加密配对弹窗 */}
      {showPairModal && (
        <div className="f-backdrop" onClick={() => setShowPairModal(false)} role="dialog" aria-modal="true" aria-label="P2P 设备配对">
          <div className="f-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="f-card-header">
              <h2 className="f-card-title">多端 P2P 双向加密配对（Android / Linux / Windows）</h2>
              <button className="f-btn sm" onClick={() => setShowPairModal(false)}>关闭 (Esc)</button>
            </div>
            <div className="caption" style={{ marginBottom: 8 }}>
              ① 粘贴手机或其他电脑生成的 <span className="mono">whale-pair://v1?...</span> 配对码，即可加入顶部标签并行操控：
            </div>
            <div className="row" style={{ marginBottom: 12 }}>
              <input
                className="f-input"
                style={{ flex: 1 }}
                placeholder="whale-pair://v1?pkc=..."
                value={pairUriInput}
                onChange={(e) => setPairUriInput(e.target.value)}
              />
              <button className="f-btn primary" disabled={!pairUriInput.trim()} onClick={handlePairOutbound}>
                配对并直连
              </button>
            </div>
            {pairMsg && <div className="caption" style={{ marginBottom: 10, color: 'var(--colorBrandForeground1)' }}>{pairMsg}</div>}
            <div className="f-divider" />
            <div className="row-between" style={{ marginBottom: 6 }}>
              <span className="caption">② 让手机 / 其他电脑扫描二维码或复制口令控制本机（60 秒单次有效）：</span>
              <button className="f-btn sm" onClick={handleCreateTicket}>刷新 60s 票据</button>
            </div>
            {hostPairTicket?.uri && (
              <div className="row" style={{ gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
                <QrCodeBlock text={hostPairTicket.uri} size={156} label="手机 App 扫一扫配对" />
                <div className="f-log-box" style={{ flex: 1, minWidth: 200, maxHeight: 140 }}>{hostPairTicket.uri}</div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
