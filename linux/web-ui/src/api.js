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
  if (['login.quickLogin','login.requestQr','login.forceRelogin'].includes(method) && res?.result?.ok !== true) {
    throw new Error(res?.result?.error || res?.result?.msg || '未收到登录请求回执，请检查目标设备版本和状态');
  }
  return res.result;
}

// Never route through a peer console or forward a browser session on redirect.
export async function callDesktopChat(body, signal) {
  const response = await fetch('/api/desktop-chat', {
    method:'POST', mode:'same-origin', credentials:'same-origin', cache:'no-store', redirect:'error', signal,
    headers:{...getAuthHeaders(), 'X-Whale-Chat':'desktop'}, body:JSON.stringify(body)
  });
  if (!response.ok) throw Object.assign(new Error('Chat request failed'), {status:response.status});
  return response.json();
}

export async function deviceExtensions(peerId, change, signal) {
  if (peerId !== 'local' || (change && change.peerId !== peerId)) throw new Error('仅支持本机扩展库');
  return apiJson('/api/extension-library?peerId=local', {
    method:change ? 'POST' : 'GET', mode:'same-origin', redirect:'error', cache:'no-store', signal,
    headers:{'X-Whale-Library':'desktop'}, ...(change ? {body:JSON.stringify(change)} : {})
  });
}

/** 显式通过 P2P RPC 读写已配对远端设备自己的扩展库（绝不回退到本机扩展库）。 */
export async function remoteDeviceExtensions(peerId, change, signal) {
  if (!peerId || peerId === 'local' || peerId === 'local-wsl2') throw new Error('请选择已配对的目标设备');
  const result = await apiJson(`/api/peers/${encodeURIComponent(peerId)}/extension-library`, {
    method: change ? 'POST' : 'GET',
    headers: {'X-Whale-Library':'desktop'},
    mode: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal,
    ...(change ? { body: JSON.stringify(change) } : {})
  });
  if (result?.ok !== true || result.peerId !== peerId) throw new Error('扩展库回执与目标设备不符，请刷新');
  return result;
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
