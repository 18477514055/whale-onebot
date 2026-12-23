/**
 * [layer: shell-desktop] 单窗口多标签页状态与「最新写入为准」跨标签页冲突广播工具（Q1-5 / Q1-6）。
 */

const SYNC_CHANNEL_NAME = 'whale-console-sync-v1';
const STORAGE_FALLBACK_KEY = 'whale_console_sync_event';
const TABS_STORAGE_KEY = 'whale_console_tabs_v2';

const localListeners = new Set();
let broadcastCh = null;

function ensureChannel() {
  if (typeof window === 'undefined') return null;
  if (!broadcastCh && typeof BroadcastChannel !== 'undefined') {
    try {
      broadcastCh = new BroadcastChannel(SYNC_CHANNEL_NAME);
      broadcastCh.onmessage = (ev) => {
        if (ev?.data) dispatchLocal(ev.data);
      };
    } catch {
      broadcastCh = null;
    }
  }
  return broadcastCh;
}

function dispatchLocal(payload) {
  for (const fn of localListeners) {
    try { fn(payload); } catch {}
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (ev) => {
    if (ev.key === STORAGE_FALLBACK_KEY && ev.newValue) {
      try {
        dispatchLocal(JSON.parse(ev.newValue));
      } catch {}
    }
  });
}

/** 广播某份设置/模型库/机器人配置已被最新保存（同窗口其他标签页 + 其他浏览器标签页都会即时收到）。 */
export function emitSettingSaved({ scope, peerId = 'local', botId = '', tabId = '', summary = '', updatedAt = Date.now() }) {
  const payload = {
    type: 'setting-saved',
    scope,
    peerId,
    botId,
    tabId,
    summary,
    updatedAt,
    nonce: Math.random().toString(36).slice(2, 8)
  };
  dispatchLocal(payload);
  const ch = ensureChannel();
  if (ch) {
    try { ch.postMessage(payload); } catch {}
  }
  try {
    window.localStorage.setItem(STORAGE_FALLBACK_KEY, JSON.stringify(payload));
  } catch {}
  return payload;
}

export function subscribeSettingSaved(listener) {
  ensureChannel();
  localListeners.add(listener);
  return () => {
    localListeners.delete(listener);
  };
}

export function makeTab(route = { page: 'home' }, customTitle = '') {
  const meta = describeRoute(route);
  return {
    id: `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    title: customTitle || meta.title,
    icon: meta.icon,
    route
  };
}

export function describeRoute(route = { page: 'home' }) {
  switch (route.page) {
    case 'home':
      return { title: '首页 · 设备管理', icon: '🏠' };
    case 'device-detail':
      return { title: route.peerName ? `${route.peerName}` : '机器详情', icon: '🖥️' };
    case 'deploy':
      return { title: '一键部署设备', icon: '🚀' };
    case 'monitor':
      return { title: '监测中心', icon: '🩺' };
    case 'bots':
      return { title: '全部机器人', icon: '🤖' };
    case 'new-bot':
      return { title: '一键部署机器人', icon: '✨' };
    case 'bot-detail':
      return { title: route.botName ? `${route.botName}` : '机器人工作台', icon: '🤖' };
    case 'platform-detail': {
      const pMap = { qq: 'QQ', bilibili: 'bilibili', douyin: '抖音' };
      const pLabel = pMap[route.platform] || route.platform || '平台';
      return { title: `${route.botName || '机器人'} · ${pLabel}`, icon: route.platform === 'bilibili' ? '📺' : (route.platform === 'douyin' ? '🎵' : '💬') };
    }
    case 'models':
      return { title: '模型库', icon: '🧩' };
    case 'extensions':
      return { title: '扩展库', icon: '📦' };
    case 'split-gui-screen':
      return { title: route.botName ? `${route.botName} · 模拟屏` : '模拟屏', icon: '🖥️' };
    case 'llm-gateway':
      return { title: '本地模型网关', icon: '🔌' };
    case 'updates':
      return { title: '版本更新中心', icon: '⬆️' };
    case 'desktop-settings':
      return { title: '桌面设置', icon: '⚙️' };
    default:
      return { title: '首页 · 设备管理', icon: '🏠' };
  }
}

export function loadSavedTabs() {
  try {
    const raw = window.localStorage.getItem(TABS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.tabs) && parsed.tabs.length > 0) {
      return parsed;
    }
  } catch {}
  return null;
}

export function persistTabs(tabs, activeTabId) {
  try {
    window.localStorage.setItem(TABS_STORAGE_KEY, JSON.stringify({
      tabs: tabs.slice(0, 20),
      activeTabId,
      savedAt: Date.now()
    }));
  } catch {}
}
