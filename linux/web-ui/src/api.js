/**
 * [layer: shell-linux] Web SPA 统一 API 客户端（无缝透明支持本机 Linux + 远端 Android/Linux/Windows 并发多节点）。
 */

// 启动时自动吸收 URL 中的 ?token= 参数（供 whale auth-url / Docker 免密直达使用），随即从地址栏抹去防截屏泄露
(() => {
  try {
    const u = new URL(window.location.href);
    const urlTok = u.searchParams.get('token');
    if (urlTok && urlTok.trim()) {
      window.localStorage.setItem('whale_daemon_token', urlTok.trim());
      u.searchParams.delete('token');
      window.history.replaceState({}, '', `${u.pathname}${u.search}${u.hash}`);
    }
  } catch {}
})();

function getAuthHeaders() {
  const token = window.localStorage.getItem('whale_daemon_token') || '';
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

export async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { ...getAuthHeaders(), ...(options.headers || {}) }
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (res.status === 401) {
    try { window.dispatchEvent(new CustomEvent('whale-auth-required', { detail: { url } })); } catch {}
  }
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}

export async function callPeerRpc(peerId, method, params = {}) {
  const res = await apiJson(`/api/peers/${encodeURIComponent(peerId)}/rpc`, {
    method: 'POST',
    body: JSON.stringify({ method, params })
  });
  return res.result;
}

export async function callPeerConsole(peerId, consolePath, { method = 'GET', body } = {}) {
  const clean = consolePath.startsWith('/') ? consolePath.slice(1) : consolePath;
  return await apiJson(`/api/peers/${encodeURIComponent(peerId)}/console/${clean}`, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
}

export function osBadge(osTag) {
  const s = String(osTag || '').toLowerCase();
  if (s === 'android') return { icon: '📱', label: 'Android' };
  if (s === 'windows' || s === 'win32') return { icon: '🪟', label: 'Windows' };
  if (s === 'linux') return { icon: '🐧', label: 'Linux' };
  return { icon: '💻', label: osTag || 'Node' };
}
