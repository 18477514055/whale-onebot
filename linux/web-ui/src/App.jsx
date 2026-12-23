import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiJson, callPeerRpc, osBadge } from './api.js';
import HomeDevicesPage from './components/HomeDevicesPage.jsx';
import DeviceDetailPage from './components/DeviceDetailPage.jsx';
import MonitorCenterPage from './components/MonitorCenterPage.jsx';
import AllBotsPage from './components/AllBotsPage.jsx';
import BotDetailPage from './components/BotDetailPage.jsx';
import PlatformDetailPage from './components/PlatformDetailPage.jsx';
import ModelLibraryPage from './components/ModelLibraryPage.jsx';
import ExtensionLibraryPage from './components/ExtensionLibraryPage.jsx';
import LlmGatewayPage from './components/LlmGatewayPage.jsx';
import VersionCenterPage from './components/VersionCenterPage.jsx';
import DesktopSettingsPage from './components/DesktopSettingsPage.jsx';
import SplitGuiScreenPage from './components/SplitGuiScreenPage.jsx';
import DeployCenter from './components/DeployCenter.jsx';
import NewBotWizard from './components/NewBotWizard.jsx';
import CommandPalette from './components/CommandPalette.jsx';
import QrCodeBlock from './components/QrCodeBlock.jsx';
import { parseQqHealth } from './utils/qqHealth.js';
import { applyBackgroundVars, applyFontAppearance } from './utils/appearance.js';
import {
  describeRoute,
  loadSavedTabs,
  makeTab,
  persistTabs,
  subscribeSettingSaved
} from './utils/tabSync.js';

// 模型库与扩展库同级；两者也可由桌面设置进入。
const SIDEBAR_ITEMS = [
  { id: 'home', label: '首页 · 设备管理', icon: '🏠' },
  { id: 'monitor', label: '监测中心', icon: '🩺' },
  { id: 'bots', label: '全部机器人', icon: '🤖' },
  { id: 'models', label: '模型库', icon: '🧩' },
  { id: 'extensions', label: '扩展库', icon: '📦' },
  { id: 'llm-gateway', label: '本地模型网关', icon: '🔌' },
  { id: 'updates', label: '版本更新中心', icon: '⬆️' }
];

function syncHtmlTheme(themeId, themes) {
  const th = themes.find((t) => t.id === themeId);
  const isDark = th ? Boolean(th.dark) : themeId !== 'dawn';
  document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-accent', th?.id || themeId || 'dawn');
}

function sidebarKeyOfRoute(route) {
  const p = route?.page || 'home';
  if (p === 'home' || p === 'device-detail' || p === 'deploy') return 'home';
  if (p === 'monitor') return 'monitor';
  if (p === 'bots' || p === 'new-bot') return 'bots';
  if (p === 'bot-detail' || p === 'platform-detail') return route?.origin === 'device' ? 'home' : 'bots';
  if (p === 'split-gui-screen') return 'split-gui-screen';
  if (p === 'models') return 'models';
  if (p === 'extensions') return 'extensions';
  if (p === 'llm-gateway') return 'llm-gateway';
  if (p === 'updates') return 'updates';
  if (p === 'desktop-settings') return 'desktop-settings';
  return 'home';
}

export default function App() {
  const isElectron = Boolean(window.whaleDesktop?.isElectron);

  // 初始化单窗口多标签页状态（默认首页设备管理，可恢复上次标签页）
  const initialTabState = useMemo(() => {
    const saved = loadSavedTabs();
    if (saved?.tabs?.length) return saved;
    const first = makeTab({ page: 'home' });
    return { tabs: [first], activeTabId: first.id };
  }, []);

  const [tabs, setTabs] = useState(initialTabState.tabs);
  const [activeTabId, setActiveTabId] = useState(initialTabState.activeTabId);
  const [dragTabId, setDragTabId] = useState('');
  const [railCollapsed, setRailCollapsed] = useState(() => window.matchMedia('(max-width: 640px)').matches);
  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 640px)');
    const adapt = () => setRailCollapsed(narrow.matches);
    narrow.addEventListener('change', adapt);
    return () => narrow.removeEventListener('change', adapt);
  }, []);
  const [cmdOpen, setCmdOpen] = useState(false);

  const [peers, setPeers] = useState([
    { peerId: 'local', name: '本机', os: 'windows', connected: true, rttMs: 0, transport: 'local', isLocal: true, controlMode: 'local' }
  ]);
  const [allBots, setAllBots] = useState([]);
  const [schema, setSchema] = useState({ groups: [], groupCount: 0, totalItems: 0 });
  const [themes, setThemes] = useState([]);
  const [themeId, setThemeId] = useState(() => window.localStorage.getItem('whale_theme') || 'dawn');
  const [desktopSettings, setDesktopSettings] = useState({
    closeToTray: true,
    autoLaunch: false,
    desktopNotifications: true,
    restoreTabsOnStartup: true,
    uiScale: 100,
    fontId: window.localStorage.getItem('whale_font') || 'lxgw-wenkai',
    bgOverlayOpacity: 55,
    cardOpacity: 82,
    bgBlurPx: 6,
    bgMotionPaused: false
  });
  const [appearance, setAppearance] = useState({
    background: { hasBackground: false },
    customFont: { hasCustomFont: false }
  });
  const [bgVideoNotice, setBgVideoNotice] = useState('');
  const bgVideoRef = useRef(null);
  const bgTranscodeTriedRef = useRef(0);

  // 全局 P2P 加密配对弹窗
  const [showPairModal, setShowPairModal] = useState(false);
  const [pairUriInput, setPairUriInput] = useState('');
  const [hostPairTicket, setHostPairTicket] = useState(null);
  const [pairMsg, setPairMsg] = useState('');
  const [globalAlertBanner, setGlobalAlertBanner] = useState('');
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authTokenInput, setAuthTokenInput] = useState('');
  const [qqInstallAlert, setQqInstallAlert] = useState('');
  const [hostQqMode, setHostQqMode] = useState('');
  const [wsl2QqMode, setWsl2QqMode] = useState('');
  const notifiedSigsRef = useRef(new Map());

  // 监听全局 401 鉴权弹窗事件（Docker / 远程 Web 控制台首登 Token 输入）+ 检测 Docker 首启 QQ 安装异常
  useEffect(() => {
    const onAuthReq = () => setAuthModalOpen(true);
    window.addEventListener('whale-auth-required', onAuthReq);
    apiJson('/api/qq-install-status').then((r) => {
      if (r?.hasError && r?.error?.message) setQqInstallAlert(r.error.message);
    }).catch(() => {});
    return () => window.removeEventListener('whale-auth-required', onAuthReq);
  }, []);

  const activeTab = tabs.find((t) => t.id === activeTabId) || tabs[0];

  // 持久化标签页（遵循桌面设置 restoreTabsOnStartup；关闭时清空旧存储避免下次仍恢复）
  useEffect(() => {
    if (desktopSettings.restoreTabsOnStartup !== false) {
      persistTabs(tabs, activeTabId);
    } else {
      try { window.localStorage.removeItem('whale_open_tabs_v1'); } catch {}
    }
  }, [tabs, activeTabId, desktopSettings.restoreTabsOnStartup]);

  const navigateActiveTab = useCallback((nextRoute, customTitle = '') => {
    const meta = describeRoute(nextRoute);
    setTabs((cur) => cur.map((t) => (
      t.id === activeTabId
        ? { ...t, route: nextRoute, title: customTitle || meta.title, icon: meta.icon }
        : t
    )));
  }, [activeTabId]);

  const openNewTab = useCallback((route = { page: 'home' }, customTitle = '') => {
    const nt = makeTab(route, customTitle);
    setTabs((cur) => [...cur, nt]);
    setActiveTabId(nt.id);
    return nt.id;
  }, []);

  const closeTab = useCallback((id) => {
    setTabs((cur) => {
      if (cur.length <= 1) {
        const fresh = makeTab({ page: 'home' });
        setActiveTabId(fresh.id);
        return [fresh];
      }
      const idx = cur.findIndex((t) => t.id === id);
      const next = cur.filter((t) => t.id !== id);
      if (id === activeTabId) {
        const fallback = next[Math.max(0, idx - 1)] || next[0];
        setActiveTabId(fallback.id);
      }
      return next;
    });
  }, [activeTabId]);

  const reorderTabs = useCallback((sourceId, targetId) => {
    if (!sourceId || !targetId || sourceId === targetId) return;
    setTabs((cur) => {
      const fromIdx = cur.findIndex((t) => t.id === sourceId);
      const toIdx = cur.findIndex((t) => t.id === targetId);
      if (fromIdx < 0 || toIdx < 0) return cur;
      const copy = [...cur];
      const [moved] = copy.splice(fromIdx, 1);
      copy.splice(toIdx, 0, moved);
      return copy;
    });
  }, []);

  const loadPeersAndBots = useCallback(async () => {
    try {
      const [pRes, bRes] = await Promise.allSettled([
        apiJson('/api/peers'),
        apiJson('/api/bots/all')
      ]);
      if (pRes.status === 'fulfilled' && Array.isArray(pRes.value?.peers) && pRes.value.peers.length) {
        setPeers(pRes.value.peers);
      }
      if (bRes.status === 'fulfilled' && Array.isArray(bRes.value?.bots)) {
        setAllBots(bRes.value.bots);
      }
    } catch {}
  }, []);

  useEffect(() => {
    apiJson('/api/host/schema').then((res) => {
      if (res.schema) setSchema(res.schema);
      if (res.themes?.themes) {
        setThemes(res.themes.themes);
        syncHtmlTheme(themeId, res.themes.themes);
      }
    }).catch(() => syncHtmlTheme(themeId, []));

    if (window.whaleDesktop?.getDesktopSettings) {
      window.whaleDesktop.getDesktopSettings().then((s) => {
        if (s && typeof s === 'object') setDesktopSettings((cur) => ({ ...cur, ...s }));
      }).catch(() => {});
    } else {
      apiJson('/api/desktop/settings').then((res) => {
        if (res?.settings && typeof res.settings === 'object') {
          setDesktopSettings((cur) => ({ ...cur, ...res.settings }));
        }
      }).catch(() => {});
    }

    apiJson('/api/ui/appearance').then((res) => {
      if (res?.ok) setAppearance({ background: res.background || { hasBackground: false }, customFont: res.customFont || { hasCustomFont: false } });
    }).catch(() => {});

    loadPeersAndBots();
    apiJson('/api/host/qq-mode').then((res) => {
      if (res?.ok && res.mode) setHostQqMode(res.mode);
    }).catch(() => {});
    const timer = setInterval(loadPeersAndBots, 6000);
    return () => clearInterval(timer);
  }, [loadPeersAndBots, themeId]);

  // Windows 桌面端连上本机 WSL 2 时，同步探测 WSL 2 是否处于双号零篡改 GUI 模式
  const wsl2Connected = useMemo(
    () => (peers || []).some((p) => p.peerId === 'local-wsl2' && p.connected),
    [peers]
  );
  useEffect(() => {
    if (!wsl2Connected) {
      setWsl2QqMode('');
      return;
    }
    apiJson('/api/peers/local-wsl2/host/qq-mode').then((res) => {
      if (res?.ok && res.mode) setWsl2QqMode(res.mode);
    }).catch(() => {});
  }, [wsl2Connected, desktopSettings.qqRunMode]);

  const splitGuiModeEnabled = useMemo(() => {
    const norm = (m) => (m === 'official-electron' ? 'split-gui' : m);
    if (desktopSettings.qqRunMode) {
      if (norm(desktopSettings.qqRunMode) === 'split-gui') return true;
      // 显式切回轻量原生模式时，仅当仍有运行中的 split-gui 实例才保留入口
      return (allBots || []).some((b) => (
        b.runtime?.qq?.running && (b.runtime?.qq?.raw?.qqRunMode === 'split-gui' || Boolean(b.runtime?.qq?.raw?.splitGui))
      ));
    }
    if (norm(hostQqMode) === 'split-gui' || norm(wsl2QqMode) === 'split-gui') return true;
    return (allBots || []).some((b) => (
      b.runtime?.qq?.raw?.qqRunMode === 'split-gui' || Boolean(b.runtime?.qq?.raw?.splitGui)
    ));
  }, [desktopSettings.qqRunMode, hostQqMode, wsl2QqMode, allBots]);

  // 仅在双号零篡改 GUI 模式下展示左侧独立「模拟屏」整页入口，不影响默认轻量原生模式
  const sidebarItems = useMemo(() => {
    if (!splitGuiModeEnabled) return SIDEBAR_ITEMS;
    const out = [];
    for (const item of SIDEBAR_ITEMS) {
      out.push(item);
      if (item.id === 'bots') {
        out.push({ id: 'split-gui-screen', label: '模拟屏', icon: '🖥️' });
      }
    }
    return out;
  }, [splitGuiModeEnabled]);

  // 监听 Electron 托盘菜单无刷新导航事件
  useEffect(() => {
    if (!window.whaleDesktop?.onNavigate) return undefined;
    return window.whaleDesktop.onNavigate((payload) => {
      if (!payload?.page) return;
      if (payload.newTab) openNewTab({ page: payload.page });
      else navigateActiveTab({ page: payload.page });
    });
  }, [navigateActiveTab, openNewTab]);

  const refreshAppearance = useCallback(async () => {
    try {
      const res = await apiJson('/api/ui/appearance');
      if (res?.ok) {
        setAppearance({
          background: res.background || { hasBackground: false },
          customFont: res.customFont || { hasCustomFont: false }
        });
        setBgVideoNotice('');
      }
    } catch {}
  }, []);

  // 应用字体与背景 CSS 变量（随设置/背景实时生效）
  useEffect(() => {
    const fid = desktopSettings.fontId || 'lxgw-wenkai';
    window.localStorage.setItem('whale_font', fid);
    applyFontAppearance(fid, appearance.customFont?.hasCustomFont ? appearance.customFont.updatedAt : 0);
  }, [desktopSettings.fontId, appearance.customFont?.hasCustomFont, appearance.customFont?.updatedAt]);

  useEffect(() => {
    applyBackgroundVars({
      hasBackground: Boolean(appearance.background?.hasBackground),
      bgOverlayOpacity: desktopSettings.bgOverlayOpacity,
      cardOpacity: desktopSettings.cardOpacity,
      bgBlurPx: desktopSettings.bgBlurPx
    });
  }, [appearance.background?.hasBackground, desktopSettings.bgOverlayOpacity, desktopSettings.cardOpacity, desktopSettings.bgBlurPx]);

  // 切后台/最小化或手动暂停动态壁纸时自动暂停视频省电
  useEffect(() => {
    const syncPlay = () => {
      const v = bgVideoRef.current;
      if (!v) return;
      if (document.hidden || desktopSettings.bgMotionPaused) {
        try { v.pause(); } catch {}
      } else {
        v.play().catch(() => {});
      }
    };
    syncPlay();
    document.addEventListener('visibilitychange', syncPlay);
    return () => document.removeEventListener('visibilitychange', syncPlay);
  }, [desktopSettings.bgMotionPaused, appearance.background?.updatedAt, appearance.background?.kind]);

  const handleBgVideoError = useCallback(async () => {
    const bg = appearance.background;
    if (!bg?.hasBackground || bg.kind !== 'video') return;
    if (bg.ext !== '.webm' && bgTranscodeTriedRef.current !== bg.updatedAt) {
      bgTranscodeTriedRef.current = bg.updatedAt;
      setBgVideoNotice('当前视频编码（如 H.264）暂不受 Electron 内置解码器支持，正在尝试调用本机 FFmpeg 无感转码为 WebM…');
      try {
        const res = await apiJson('/api/ui/background/transcode-webm', { method: 'POST', body: '{}' });
        if (res?.ok && res.background) {
          setAppearance((cur) => ({ ...cur, background: res.background }));
          setBgVideoNotice('');
          return;
        }
      } catch (err) {
        setBgVideoNotice(err?.message || '视频无法播放：建议将视频转为 WebM 格式，或安装 FFmpeg 后重新上传。');
        return;
      }
    }
    setBgVideoNotice('背景视频解码失败，建议转换为 WebM（VP8/VP9/AV1）格式或改用 GIF/图片。');
  }, [appearance.background]);

  // 监听跨标签页保存事件（机器人增删、主题切换、桌面设置同步）
  useEffect(() => {
    return subscribeSettingSaved((ev) => {
      if (ev.scope === 'bots' || ev.scope === 'device') {
        loadPeersAndBots();
      } else if (ev.scope === 'theme' && ev.summary) {
        setThemeId(ev.summary);
        syncHtmlTheme(ev.summary, themes);
      } else if (ev.scope === 'appearance') {
        refreshAppearance();
      }
    });
  }, [loadPeersAndBots, themes, refreshAppearance]);

  // 后台掉线 / 哑火桌面系统告警通知（通过 peersRef + connectedKey 避免每 6 秒 setPeers 引发全网轮询风暴）
  const peersRef = useRef(peers);
  useEffect(() => { peersRef.current = peers; }, [peers]);
  const connectedPeerKey = useMemo(
    () => (peers || []).filter((p) => p.connected).map((p) => p.peerId).sort().join(','),
    [peers]
  );

  useEffect(() => {
    if (desktopSettings.desktopNotifications === false) {
      setGlobalAlertBanner('');
      return undefined;
    }
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
    const probeAlerts = async () => {
      const connectedPeers = (peersRef.current || []).filter((p) => p.connected);
      const banners = [];
      for (const p of connectedPeers) {
        try {
          const snap = await callPeerRpc(p.peerId, 'system.snapshot', {});
          const snapBots = Array.isArray(snap?.bots) ? snap.bots : [];
          const hasAnyQq = snapBots.length === 0 || snapBots.some((b) => !Array.isArray(b.platforms) || b.platforms.includes('qq'));
          const qh = hasAnyQq ? parseQqHealth(snap) : null;
          const peerAlerts = [];
          const sigParts = [];
          if (qh) {
            const needsAlert = !qh.online && (qh.offlineAlert || qh.ssoInvalid || qh.anomalyDegraded || qh.msfDisconnected);
            if (needsAlert || qh.silenceAlertBadge) {
              peerAlerts.push(`QQ ${qh.silenceAlertBadge || qh.badge}`);
              sigParts.push(`qq:${qh.phase}|${qh.offlineReason}|${qh.silenceAlertBadge}`);
            }
          }
          const activeId = snap?.activeBotId || snapBots[0]?.id || 'default';
          const activeBot = snapBots.find((b) => b.id === activeId);
          const activePlats = activeBot?.platforms || [];
          if (activePlats.includes('bilibili') || activePlats.includes('bili')) {
            try {
              const bindingId = activeBot.runtime?.bili?.bindingId || 'initial-bilibili';
              const bs = await callPeerRpc(p.peerId, 'bili.status', { botId: activeId, bindingId });
              if (['expired','reauth_required','authorization_failed','error'].includes(bs?.state)) {
                peerAlerts.push('B 站授权状态需核对');
                sigParts.push(`bili:${bindingId}:${bs.state}`);
              }
            } catch {}
          }
          if (activePlats.includes('douyin')) {
            try {
              const ds = await callPeerRpc(p.peerId, 'douyin.summary', { botId: activeId });
              if (ds?.state === 'expired') {
                peerAlerts.push('抖音凭证失效');
                sigParts.push(`dy:${ds.state}`);
              }
            } catch {}
          }
          if (peerAlerts.length > 0) {
            const msg = peerAlerts.join(' · ');
            const sig = sigParts.join('|');
            banners.push(`「${p.name}」${msg}`);
            if (notifiedSigsRef.current.get(p.peerId) !== sig) {
              notifiedSigsRef.current.set(p.peerId, sig);
              if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
                new Notification(`Whale OneBot 告警 · ${p.name}`, {
                  body: qh?.offlineMessage || msg,
                  icon: '/app-icon.png'
                });
              }
            }
          } else {
            notifiedSigsRef.current.delete(p.peerId);
          }
        } catch {}
      }
      setGlobalAlertBanner(banners.join('  |  '));
    };
    probeAlerts();
    const t = setInterval(probeAlerts, 15000);
    return () => clearInterval(t);
  }, [connectedPeerKey, desktopSettings.desktopNotifications]);

  const changeTheme = useCallback((id) => {
    setThemeId(id);
    window.localStorage.setItem('whale_theme', id);
    syncHtmlTheme(id, themes);
    emitSettingSaved({ scope: 'theme', summary: id, updatedAt: Date.now() });
  }, [themes]);

  const updateDesktopSettings = useCallback(async (patch) => {
    setDesktopSettings((cur) => ({ ...cur, ...patch }));
    if (window.whaleDesktop?.setDesktopSettings) {
      const updated = await window.whaleDesktop.setDesktopSettings(patch);
      if (updated) setDesktopSettings(updated);
    } else {
      if (patch.uiScale) document.documentElement.style.zoom = `${patch.uiScale}%`;
      try {
        const res = await apiJson('/api/desktop/settings', { method: 'POST', body: JSON.stringify(patch) });
        if (res?.settings) setDesktopSettings((cur) => ({ ...cur, ...res.settings }));
      } catch {}
    }
  }, []);

  // 全局键盘快捷键（Ctrl+T / Ctrl+W / Ctrl+K / Ctrl+B / Ctrl+1..8 / Esc）
  useEffect(() => {
    const onKeyDown = (e) => {
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && k === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
      } else if (mod && k === 't') {
        e.preventDefault();
        openNewTab({ page: 'home' });
      } else if (mod && k === 'w') {
        e.preventDefault();
        if (activeTab?.id) closeTab(activeTab.id);
      } else if (mod && k === 'b') {
        e.preventDefault();
        setRailCollapsed((v) => !v);
      } else if (mod && /^[1-9]$/.test(e.key) && Number(e.key) <= sidebarItems.length) {
        e.preventDefault();
        const item = sidebarItems[Number(e.key) - 1];
        if (item) navigateActiveTab({ page: item.id });
      } else if (e.key === 'Escape' && showPairModal) {
        setShowPairModal(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [openNewTab, closeTab, activeTab, navigateActiveTab, showPairModal, sidebarItems]);

  const handleCreateTicket = async () => {
    setPairMsg('');
    try {
      const res = await apiJson('/api/peers/pair-info', { method: 'POST', body: '{}' });
      setHostPairTicket(res);
    } catch (err) {
      setPairMsg(`生成失败：${err.message}`);
    }
  };

  const openPairModal = () => {
    setShowPairModal(true);
    handleCreateTicket();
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
      await loadPeersAndBots();
      if (res.peer?.peerId) {
        setShowPairModal(false);
        navigateActiveTab({ page: 'device-detail', peerId: res.peer.peerId, peerName: res.peer.name });
      }
    } catch (err) {
      setPairMsg(`配对失败：${err.message}`);
    }
  };

  const cmdActions = useMemo(() => [
    { id: 'new-tab', icon: '➕', label: '新建控制台标签页（首页）', category: '标签页', shortcut: 'Ctrl+T', run: () => openNewTab({ page: 'home' }) },
    { id: 'deploy', icon: '🚀', label: '打开：一键部署设备', category: '部署', run: () => navigateActiveTab({ page: 'deploy' }) },
    { id: 'newbot', icon: '✨', label: '打开：一键部署机器人', category: '部署', run: () => navigateActiveTab({ page: 'new-bot', defaultPeerId: 'local' }) },
    { id: 'pair', icon: '🔗', label: 'P2P 加密配对 / 显示本机配对码', category: '连接', run: openPairModal },
    { id: 'desktop-settings', icon: '⚙️', label: '打开：桌面设置', category: '设置', run: () => navigateActiveTab({ page: 'desktop-settings' }) },
    ...sidebarItems.map((item, i) => ({
      id: `nav-${item.id}`,
      icon: item.icon,
      label: `切换到：${item.label}`,
      category: '主导航',
      shortcut: `Ctrl+${i + 1}`,
      run: () => navigateActiveTab({ page: item.id })
    })),
    ...peers.map((p) => ({
      id: `peer-${p.peerId}`,
      icon: osBadge(p.os).icon,
      label: `机器详情：${p.name}`,
      category: p.controlMode === 'local' ? '本机' : '远程 P2P',
      run: () => navigateActiveTab({ page: 'device-detail', peerId: p.peerId, peerName: p.name })
    })),
    ...allBots.map((b) => ({
      id: `bot-${b.peerId}-${b.id}`,
      icon: '🤖',
      label: `机器人工作台：${b.name || b.id} (${b.peerName})`,
      category: '机器人',
      run: () => navigateActiveTab({ page: 'bot-detail', peerId: b.peerId, peerName: b.peerName, botId: b.id, botName: b.name || b.id, origin: 'bots' })
    }))
  ], [peers, allBots, navigateActiveTab, openNewTab, sidebarItems]);

  const activeNavKey = sidebarKeyOfRoute(activeTab?.route);

  const renderTabContent = (tab) => {
    const r = tab.route || { page: 'home' };
    const findPeer = (pid) => peers.find((p) => p.peerId === (pid || 'local'));
    if (['bot-detail', 'platform-detail', 'device-detail'].includes(r.page) &&
        (!findPeer(r.peerId) || (r.page !== 'device-detail' && (!r.peerId || !r.botId)))) {
      return <div className="f-card row-between" role="status">目标设备或机器人暂不可用，请检查连接。
        <button className="f-btn" onClick={loadPeersAndBots}>重新加载</button></div>;
    }

    switch (r.page) {
      case 'home':
        return (
          <HomeDevicesPage
            peers={peers}
            allBots={allBots}
            onRefresh={loadPeersAndBots}
            onOpenPairModal={openPairModal}
            onOpenDeploy={(focusPeerId) => navigateActiveTab({ page: 'deploy', focusPeerId })}
            onOpenDevice={(peer) => navigateActiveTab({ page: 'device-detail', peerId: peer.peerId, peerName: peer.name })}
          />
        );
      case 'device-detail': {
        const peer = findPeer(r.peerId);
        return (
          <DeviceDetailPage
            peer={peer}
            tabId={tab.id}
            onBackHome={() => navigateActiveTab({ page: 'home' })}
            onOpenDeploy={(pid) => navigateActiveTab({ page: 'deploy', focusPeerId: pid })}
            onOpenNewBot={(pid) => navigateActiveTab({ page: 'new-bot', defaultPeerId: pid })}
            onOpenUpdates={() => navigateActiveTab({ page: 'updates' })}
            onOpenBotDetail={(info) => navigateActiveTab({ page: 'bot-detail', ...info })}
          />
        );
      }
      case 'deploy':
        return (
          <DeployCenter
            peers={peers}
            focusPeerId={r.focusPeerId || ''}
            onDeployed={async (targetPeerId) => {
              await loadPeersAndBots();
              if (targetPeerId) {
                const p = peers.find((x) => x.peerId === targetPeerId);
                navigateActiveTab({ page: 'device-detail', peerId: targetPeerId, peerName: p?.name || targetPeerId });
              }
            }}
            onOpenNewBot={(targetId) => navigateActiveTab({ page: 'new-bot', defaultPeerId: typeof targetId === 'string' ? targetId : 'local' })}
            onOpenPairModal={openPairModal}
            onClose={() => navigateActiveTab({ page: 'home' })}
          />
        );
      case 'monitor':
        return (
          <MonitorCenterPage
            peers={peers}
            onOpenDevice={(peer) => navigateActiveTab({ page: 'device-detail', peerId: peer.peerId, peerName: peer.name })}
            onOpenPlatform={(info) => navigateActiveTab({ page: 'platform-detail', ...info, subTab: 'start' })}
          />
        );
      case 'bots':
        return (
          <AllBotsPage
            peers={peers}
            allBots={allBots}
            onRefresh={loadPeersAndBots}
            onOpenNewBot={(defaultPeerId) => navigateActiveTab({ page: 'new-bot', defaultPeerId })}
            onOpenBotDetail={(info) => navigateActiveTab({ page: 'bot-detail', ...info })}
          />
        );
      case 'new-bot':
        return (
          <NewBotWizard
            peers={peers}
            defaultTargetPeerId={r.defaultPeerId || 'local'}
            tabId={tab.id}
            onOpenDeploy={() => navigateActiveTab({ page: 'deploy' })}
            onOpenModels={() => navigateActiveTab({ page: 'models', libraryPeerId: 'local' })}
            onClose={() => navigateActiveTab({ page: 'bots' })}
            onCreated={async (targetPeerId, createdBot) => {
              await loadPeersAndBots();
              const p = peers.find((x) => x.peerId === targetPeerId);
              if (createdBot?.id) {
                navigateActiveTab({
                  page: 'bot-detail',
                  peerId: targetPeerId,
                  peerName: p?.name || targetPeerId,
                  botId: createdBot.id,
                  botName: createdBot.name || createdBot.id,
                  origin: 'bots'
                });
              } else {
                navigateActiveTab({ page: 'bots' });
              }
            }}
          />
        );
      case 'bot-detail': {
        const peer = findPeer(r.peerId);
        return (
          <BotDetailPage
            key={JSON.stringify([r.peerId, r.botId])}
            initialSection={r.section}
            initialQuery={r.configQuery}
            peer={peer}
            botId={r.botId}
            botName={r.botName}
            origin={r.origin || 'bots'}
            schema={schema}
            tabId={tab.id}
            onBack={() => {
              if (r.origin === 'device') {
                navigateActiveTab({ page: 'device-detail', peerId: r.originPeerId || r.peerId, peerName: peer?.name || r.peerId });
              } else {
                navigateActiveTab({ page: 'bots' });
              }
            }}
            onOpenPlatform={(info) => navigateActiveTab({ page: 'platform-detail', ...info })}
            onOpenModels={(libPeerId) => navigateActiveTab({ page: 'models', libraryPeerId: libPeerId || 'local' })}
            onOpenExtensions={() => openNewTab({page:'extensions',libraryPeerId:r.peerId})}
            onDeleted={() => {
              loadPeersAndBots();
              navigateActiveTab(r.origin === 'device'
                ? { page: 'device-detail', peerId: r.originPeerId || r.peerId, peerName: peer?.name || r.peerId }
                : { page: 'bots' });
            }}
          />
        );
      }
      case 'platform-detail': {
        const peer = findPeer(r.peerId);
        return (
          <PlatformDetailPage
            key={JSON.stringify([r.peerId, r.botId, r.platform, r.bindingId])}
            initialBindingId={r.bindingId}
            peer={peer}
            botId={r.botId}
            botName={r.botName}
            platform={r.platform || 'qq'}
            initialSubTab={r.subTab || 'start'}
            origin={r.origin || 'bots'}
            schema={schema}
            tabId={tab.id}
            onBackToBot={(destination) => navigateActiveTab({
              page: 'bot-detail',
              section: destination?.id,
              configQuery: destination?.query,
              peerId: r.peerId,
              peerName: peer?.name || r.peerId,
              botId: r.botId,
              botName: r.botName,
              origin: r.origin || 'bots',
              originPeerId: r.originPeerId || r.peerId
            })}
            onBackToOrigin={() => {
              if (r.origin === 'device') {
                navigateActiveTab({ page: 'device-detail', peerId: r.originPeerId || r.peerId, peerName: peer?.name || r.peerId });
              } else if (r.origin === 'monitor') {
                navigateActiveTab({ page: 'monitor' });
              } else {
                navigateActiveTab({ page: 'bots' });
              }
            }}
            onOpenSplitGuiScreen={({ peerId: pid, botId: bid, botName: bname, newTab }) => {
              const targetRoute = { page: 'split-gui-screen', peerId: pid, botId: bid, botName: bname };
              if (newTab) openNewTab(targetRoute);
              else navigateActiveTab(targetRoute);
            }}
          />
        );
      }
      case 'split-gui-screen':
        return (
          <SplitGuiScreenPage
            peers={peers}
            allBots={allBots}
            initialPeerId={r.peerId || ''}
            initialBotId={r.botId || ''}
            onRefreshBots={loadPeersAndBots}
            onOpenPlatformDetail={(info) => navigateActiveTab({ page: 'platform-detail', ...info })}
          />
        );
      case 'models':
        return (
          <ModelLibraryPage
            peers={peers}
            initialPeerId={r.libraryPeerId || 'local'}
            tabId={tab.id}
          />
        );
      case 'extensions':
        return <ExtensionLibraryPage peerId={r.peerId != null && r.peerId !== 'local' ? r.peerId : r.libraryPeerId ?? 'local'} peers={peers} allBots={allBots} tabId={tab.id}
          onChooseBot={b=>navigateActiveTab({page:'bot-detail',section:'market',peerId:b.peerId,botId:b.id,botName:b.name,origin:'bots'})} />;
      case 'llm-gateway':
        return (
          <LlmGatewayPage
            peers={peers}
            allBots={allBots}
            tabId={tab.id}
            onRefreshAllBots={loadPeersAndBots}
          />
        );
      case 'updates':
        return (
          <VersionCenterPage
            onOpenDesktopSettings={() => navigateActiveTab({ page: 'desktop-settings' })}
          />
        );
      case 'desktop-settings':
        return (
          <DesktopSettingsPage
            peers={peers}
            allBots={allBots}
            themes={themes}
            themeId={themeId}
            onChangeTheme={changeTheme}
            desktopSettings={desktopSettings}
            onUpdateDesktopSettings={updateDesktopSettings}
            appearance={appearance}
            onRefreshAppearance={refreshAppearance}
            bgVideoNotice={bgVideoNotice}
            onOpenLlmGateway={() => navigateActiveTab({ page: 'llm-gateway' })}
            onOpenExtensions={() => navigateActiveTab({page:'extensions',libraryPeerId:'local'})}
            onOpenModels={() => navigateActiveTab({page:'models',libraryPeerId:'local'})}
            tabId={tab.id}
          />
        );
      default:
        return (
          <HomeDevicesPage
            peers={peers}
            allBots={allBots}
            onRefresh={loadPeersAndBots}
            onOpenPairModal={openPairModal}
            onOpenDeploy={() => navigateActiveTab({ page: 'deploy' })}
            onOpenDevice={(peer) => navigateActiveTab({ page: 'device-detail', peerId: peer.peerId, peerName: peer.name })}
          />
        );
    }
  };

  const bgMediaUrl = appearance.background?.hasBackground
    ? `/api/ui/background/media?v=${appearance.background.updatedAt || 1}`
    : '';

  return (
    <div className="desktop-shell">
      {/* 0. 自定义背景媒体层（静图 / GIF / 静音循环视频） */}
      {appearance.background?.hasBackground && (
        <div className="app-bg-layer" aria-hidden="true">
          {appearance.background.kind === 'video' ? (
            <video
              ref={bgVideoRef}
              key={bgMediaUrl}
              className="app-bg-media"
              src={bgMediaUrl}
              muted
              autoPlay={!desktopSettings.bgMotionPaused}
              loop
              playsInline
              disablePictureInPicture
              onError={handleBgVideoError}
            />
          ) : (
            <img
              key={bgMediaUrl}
              className="app-bg-media"
              src={bgMediaUrl}
              alt=""
              style={desktopSettings.bgMotionPaused && appearance.background.kind === 'gif' ? { opacity: 0.25 } : undefined}
            />
          )}
          <div className="app-bg-scrim" />
        </div>
      )}

      {/* 1. 顶栏：单窗口浏览器式多标签页（每个标签页独立控制台，支持新建/关闭/拖拽排序） */}
      <header className="desktop-titlebar">
        <button className="brand-lockup" onClick={() => navigateActiveTab({ page: 'home' })} title="回到首页设备管理">
          <img className="brand-app-icon" src="/app-icon.png" alt="Whale OneBot 图标" />
          <span className="brand-name">Whale OneBot</span>
          {isElectron && <span className="f-pill">桌面端</span>}
        </button>

        <div className="browser-tabbar" role="tablist" aria-label="控制台多标签页">
          {tabs.map((tab) => {
            const active = tab.id === activeTab?.id;
            return (
              <div
                key={tab.id}
                role="tab"
                tabIndex={0}
                draggable
                aria-selected={active}
                className={`browser-tab ${active ? 'active' : ''} ${dragTabId === tab.id ? 'dragging' : ''}`}
                onClick={() => setActiveTabId(tab.id)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setActiveTabId(tab.id); } }}
                onDragStart={() => setDragTabId(tab.id)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={() => { reorderTabs(dragTabId, tab.id); setDragTabId(''); }}
                onDragEnd={() => setDragTabId('')}
                title={tab.title}
              >
                <span className="browser-tab-icon">{tab.icon}</span>
                <span className="browser-tab-title">{tab.title}</span>
                <button
                  className="browser-tab-close"
                  aria-label={`关闭标签页 ${tab.title}`}
                  title="关闭标签页 (Ctrl+W)"
                  onClick={(e) => { e.stopPropagation(); closeTab(tab.id); }}
                >
                  ×
                </button>
              </div>
            );
          })}
          <button
            className="browser-tab-add"
            onClick={() => openNewTab({ page: 'home' })}
            title="新建独立控制台标签页 (Ctrl+T)"
            aria-label="新建标签页"
          >
            +
          </button>
        </div>

        <div className="titlebar-tools">
          <button className="kbd-trigger" onClick={() => setCmdOpen(true)} title="快捷命令面板 (Ctrl+K)">
            <span>跳转或搜索…</span>
            <span className="kbd-chip">Ctrl+K</span>
          </button>
        </div>
      </header>

      {/* 2. 主体：5 大主栏目 Left Rail + 左下角齿轮桌面设置 + 独立标签页画布 */}
      <div className="desktop-body">
        <aside className={`left-rail ${railCollapsed ? 'collapsed' : ''}`} aria-label="主导航">
          <div className="rail-group">
            <div className="rail-section-label">主控台</div>
            {sidebarItems.map((item, idx) => (
              <button
                key={item.id}
                className={`rail-item ${activeNavKey === item.id ? 'active' : ''}`}
                aria-label={item.label}
                onClick={() => navigateActiveTab({ page: item.id })}
                title={`${item.label} (Ctrl+${idx + 1})`}
              >
                <span className="rail-icon">{item.icon}</span>
                <span className="rail-text">{item.label}</span>
                {item.id === 'home' && <span className="rail-badge">{peers.length}</span>}
                {item.id === 'bots' && <span className="rail-badge">{allBots.length}</span>}
                {item.id === 'split-gui-screen' && <span className="rail-badge">GUI</span>}
              </button>
            ))}
          </div>

          <div className="rail-footer">
            <div className="rail-footer-card">
              <div style={{ fontWeight: 600, fontSize: 12, marginBottom: 4 }}>
                在线设备 {peers.filter((p) => p.connected).length} / {peers.length}
              </div>
              <div className="caption">
                共纳管 {allBots.length} 台机器人 · {tabs.length} 个标签页
              </div>
            </div>
            <button
              className="rail-item"
              onClick={() => setRailCollapsed((v) => !v)}
              title="折叠 / 展开侧栏 (Ctrl+B)"
              aria-label={railCollapsed ? '展开侧栏' : '折叠侧栏'}
            >
              <span className="rail-icon">{railCollapsed ? '⇥' : '⇤'}</span>
              <span className="rail-text">折叠侧栏 (Ctrl+B)</span>
            </button>
            {/* 桌面端左下角齿轮图标：点击进入桌面设置 */}
            <button
              className={`rail-item rail-gear-btn ${activeNavKey === 'desktop-settings' ? 'active' : ''}`}
              onClick={() => navigateActiveTab({ page: 'desktop-settings' })}
              title="桌面设置（外观/托盘/镜像/备份迁移/诊断）"
              aria-label="桌面设置"
            >
              <span className="rail-icon">⚙️</span>
              <span className="rail-text">桌面设置</span>
            </button>
          </div>
        </aside>

        <main className={`workspace-scroll ${activeTab?.route?.page === 'split-gui-screen' ? 'fullbleed' : ''}`}>
          {qqInstallAlert && activeTab?.route?.page !== 'split-gui-screen' && (
            <div className="workspace-inner" style={{ paddingBottom: 0 }}>
              <div className="f-card" style={{ borderColor: 'var(--statusWarnFg, #d97706)', padding: '10px 16px', marginBottom: 8 }}>
                <div className="row-between">
                  <span style={{ fontWeight: 600 }}>⚠ 容器 QQ 运行时提示：{qqInstallAlert}</span>
                  <button className="f-btn sm" onClick={() => setQqInstallAlert('')}>知道了</button>
                </div>
              </div>
            </div>
          )}

          {globalAlertBanner && activeTab?.route?.page !== 'split-gui-screen' && (
            <div className="workspace-inner" style={{ paddingBottom: 0 }}>
              <div className="f-card" style={{ borderColor: 'var(--statusErrFg)', padding: '10px 16px', marginBottom: 8 }}>
                <div className="row-between">
                  <span style={{ fontWeight: 600, color: 'var(--statusErrFg)' }}>⚠ 运行告警：{globalAlertBanner}</span>
                  <div className="row" style={{ gap: 6 }}>
                    <button className="f-btn sm primary" onClick={() => navigateActiveTab({ page: 'monitor' })}>前往监测中心</button>
                    <button className="f-btn sm" onClick={() => setGlobalAlertBanner('')}>暂时隐藏</button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* 挂载每个打开的标签页（切换标签页保留各自状态，真正单窗口多独立控制台） */}
          {tabs.map((tab) => {
            const isFullBleedTab = tab.route?.page === 'split-gui-screen';
            return (
              <div
                key={tab.id}
                className={`workspace-inner ${isFullBleedTab ? 'fullbleed' : ''}`}
                style={{ display: tab.id === activeTab?.id ? 'flex' : 'none', flexDirection: 'column' }}
              >
                {renderTabContent(tab)}
              </div>
            );
          })}
        </main>
      </div>

      {/* 命令面板 Ctrl+K */}
      <CommandPalette open={cmdOpen} onClose={() => setCmdOpen(false)} actions={cmdActions} />

      {/* Docker / 远程 Web 控制台 401 访问令牌弹窗 */}
      {authModalOpen && (
        <div className="f-backdrop" role="dialog" aria-modal="true" aria-label="输入控制台访问令牌">
          <div className="f-dialog" style={{ maxWidth: 480 }}>
            <div className="f-card-header">
              <h2 className="f-card-title">🔐 请输入控制台访问令牌（Daemon Token）</h2>
              <button className="f-btn sm" onClick={() => setAuthModalOpen(false)}>关闭</button>
            </div>
            <div className="caption" style={{ marginBottom: 10 }}>
              Docker / 远程主机默认开启访问令牌保护。可在宿主机或容器内执行 <code>whale auth-url</code> 获取带令牌直达链接，或粘贴令牌到下方：
            </div>
            <div className="row" style={{ gap: 8 }}>
              <input
                className="f-input"
                type="password"
                style={{ flex: 1 }}
                placeholder="粘贴 daemon:token…"
                value={authTokenInput}
                onChange={(e) => setAuthTokenInput(e.target.value)}
              />
              <button
                className="f-btn primary"
                disabled={!authTokenInput.trim()}
                onClick={() => {
                  window.localStorage.setItem('whale_daemon_token', authTokenInput.trim());
                  setAuthModalOpen(false);
                  window.location.reload();
                }}
              >
                保存并重连
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 双向加密配对弹窗 */}
      {showPairModal && (
        <div className="f-backdrop" onClick={() => setShowPairModal(false)} role="dialog" aria-modal="true" aria-label="P2P 设备配对">
          <div className="f-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="f-card-header">
              <h2 className="f-card-title">🔗 多端 P2P 双向加密配对（Android / Linux / Windows）</h2>
              <button className="f-btn sm" onClick={() => setShowPairModal(false)}>关闭 (Esc)</button>
            </div>
            <div className="caption" style={{ marginBottom: 8 }}>
              ① 粘贴手机或其他电脑生成的 <span className="mono">whale-pair://v1?...</span> 配对码，即可加入「首页 · 设备管理」：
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
