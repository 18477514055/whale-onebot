import React, { useEffect, useState } from 'react';
import { apiJson, osBadge } from '../api.js';
import { emitSettingSaved } from '../utils/tabSync.js';
import { FONT_CATALOG } from '../utils/appearance.js';

/**
 * 左下角齿轮图标「桌面设置」（严格对齐 Q4-1 / Q2-6）：
 * 5 大分组全收齐：
 * 1. 外观与标签页行为（6 套主题 / 界面缩放 / 启动恢复上次标签页 / 侧栏折叠）
 * 2. 窗口与托盘（关闭最小化到托盘 / 开机自启 / 系统告警通知）
 * 3. 网络与下载镜像（GitHub 镜像 / HF-Mirror & ModelScope / 代理 / P2P 监听端口）
 * 4. 备份与迁移（.whalebackup 跨端导出导入 / 模型库导入导出）
 * 5. 数据与诊断（whale-home 数据目录打开 / 日志导出 / 快捷键一览 / 关于与 AGPL-3.0 许可）
 */
export default function DesktopSettingsPage({
  peers = [],
  allBots = [],
  themes = [],
  themeId,
  onChangeTheme,
  desktopSettings,
  onUpdateDesktopSettings,
  appearance = { background: { hasBackground: false }, customFont: { hasCustomFont: false } },
  onRefreshAppearance,
  bgVideoNotice = '',
  onOpenLlmGateway,
  onOpenExtensions,
  onOpenModels,
  tabId
}) {
  const isElectron = Boolean(window.whaleDesktop?.isElectron);
  const [desktopInfo, setDesktopInfo] = useState(null);
  const [localSettings, setLocalSettings] = useState(desktopSettings || {});
  const [backupPeerId, setBackupPeerId] = useState('local');
  const [backupBotId, setBackupBotId] = useState('');
  const [includeKeysExport, setIncludeKeysExport] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');
  const [diagLog, setDiagLog] = useState('');
  const [gatewaySummary, setGatewaySummary] = useState(null);
  const [qqModeInfo, setQqModeInfo] = useState(null);

  const wslPeer = (peers || []).find((p) => p.peerId === 'local-wsl2');
  const qqModeEndpoint = (desktopInfo?.platform === 'win32' && wslPeer?.connected)
    ? '/api/peers/local-wsl2/host/qq-mode'
    : '/api/host/qq-mode';

  const refreshQqMode = () => {
    apiJson(qqModeEndpoint).then((res) => {
      if (res?.ok) setQqModeInfo(res);
    }).catch(() => {});
  };

  useEffect(() => {
    apiJson('/api/llm-gateway').then((res) => {
      if (res?.gateway) setGatewaySummary(res.gateway);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    refreshQqMode();
  }, [qqModeEndpoint]);

  useEffect(() => {
    setLocalSettings(desktopSettings || {});
  }, [desktopSettings]);

  useEffect(() => {
    if (window.whaleDesktop?.getDesktopInfo) {
      window.whaleDesktop.getDesktopInfo().then(setDesktopInfo).catch(() => {});
    } else {
      apiJson('/api/host/info').then((info) => setDesktopInfo({
        version: info.version || '—',
        platform: info.platform || 'linux',
        arch: info.arch || 'x64',
        whaleHome: info.whaleHome || '',
        daemonUrl: window.location.origin
      })).catch(() => {});
    }
  }, []);

  const notify = (m) => {
    setToast(m);
    setTimeout(() => setToast((cur) => (cur === m ? '' : cur)), 4500);
  };

  const patchSetting = async (patch, label = '更新桌面设置') => {
    const next = { ...localSettings, ...patch };
    setLocalSettings(next);
    try {
      if (onUpdateDesktopSettings) await onUpdateDesktopSettings(patch);
      emitSettingSaved({ scope: 'desktop-settings', peerId: 'local', tabId, summary: label });
      notify(`已保存：${label}`);
    } catch (err) {
      notify(`保存失败：${err.message}`);
    }
  };

  const peerBots = allBots.filter((b) => b.peerId === backupPeerId);
  const effectiveBotId = backupBotId && peerBots.some((b) => b.id === backupBotId)
    ? backupBotId
    : (peerBots[0]?.id || '');

  const handleRestoreBackup = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
      await apiJson(`/api/peers/${encodeURIComponent(backupPeerId)}/backup-restore`, {
        method: 'POST',
        body: JSON.stringify({ base64: btoa(bin), botId: effectiveBotId })
      });
      notify('✅ .whalebackup 备份已恢复完成');
    } catch (err) {
      notify(`恢复失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleExportModelLib = async () => {
    try {
      const res = await apiJson(`/api/model-library/export?peerId=local&includeKeys=${includeKeysExport ? '1' : '0'}`);
      const blob = new Blob([JSON.stringify(res.payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `whale-model-library-${includeKeysExport ? 'with-keys' : 'safe'}-${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      notify('已导出模型库 JSON');
    } catch (err) {
      notify(`导出模型库失败：${err.message}`);
    }
  };

  const handleImportModelLib = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    try {
      const text = await file.text();
      const payload = JSON.parse(text);
      const res = await apiJson('/api/model-library/import?peerId=local', {
        method: 'POST',
        body: JSON.stringify({ payload, mode: 'merge', includeKeys: true })
      });
      emitSettingSaved({ scope: 'model-library', peerId: 'local', tabId, summary: '导入模型库文件' });
      notify(`✅ 已导入模型库：新增 ${res.added} 个、更新 ${res.updated} 个渠道`);
    } catch (err) {
      notify(`导入模型库失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleExportDiag = async () => {
    if (window.whaleDesktop?.exportDesktopLogs) {
      const res = await window.whaleDesktop.exportDesktopLogs();
      setDiagLog(res?.content || '暂无错误日志（运行正常）');
      notify(`已读取桌面诊断日志：${res?.logFile || ''}`);
    } else {
      setDiagLog(`Web 浏览器模式 · Origin: ${window.location.origin}`);
    }
  };

  const handlePickBackground = async (fileFromInput = null) => {
    setBusy(true);
    try {
      if (!fileFromInput && window.whaleDesktop?.pickMediaFile) {
        const picked = await window.whaleDesktop.pickMediaFile({ kind: 'background' });
        if (!picked || picked.canceled) return;
        await apiJson('/api/ui/background', {
          method: 'POST',
          body: JSON.stringify({ filePath: picked.filePath })
        });
      } else if (fileFromInput) {
        const dot = fileFromInput.name.lastIndexOf('.');
        const ext = dot >= 0 ? fileFromInput.name.slice(dot).toLowerCase() : '.png';
        const res = await fetch(`/api/ui/background?ext=${encodeURIComponent(ext)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: fileFromInput
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || !j.ok) throw new Error(j.error || `HTTP ${res.status}`);
      } else {
        document.getElementById('whale-bg-upload-input')?.click();
        return;
      }
      if (onRefreshAppearance) await onRefreshAppearance();
      emitSettingSaved({ scope: 'appearance', summary: '更新自定义背景', tabId });
      notify('✅ 已应用自定义背景');
    } catch (err) {
      notify(`设置背景失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleClearBackground = async () => {
    setBusy(true);
    try {
      await apiJson('/api/ui/background', { method: 'DELETE' });
      if (onRefreshAppearance) await onRefreshAppearance();
      emitSettingSaved({ scope: 'appearance', summary: '恢复默认背景', tabId });
      notify('已恢复默认纯色/主题背景');
    } catch (err) {
      notify(`清除背景失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handlePickCustomFont = async (fileFromInput = null) => {
    setBusy(true);
    try {
      if (!fileFromInput && window.whaleDesktop?.pickMediaFile) {
        const picked = await window.whaleDesktop.pickMediaFile({ kind: 'font' });
        if (!picked || picked.canceled) return;
        await apiJson('/api/ui/font', {
          method: 'POST',
          body: JSON.stringify({ filePath: picked.filePath })
        });
      } else if (fileFromInput) {
        const dot = fileFromInput.name.lastIndexOf('.');
        const ext = dot >= 0 ? fileFromInput.name.slice(dot).toLowerCase() : '.ttf';
        const res = await fetch(`/api/ui/font?ext=${encodeURIComponent(ext)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: fileFromInput
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || !j.ok) throw new Error(j.error || `HTTP ${res.status}`);
      } else {
        document.getElementById('whale-font-upload-input')?.click();
        return;
      }
      await patchSetting({ fontId: 'custom' }, '本地导入自定义字体');
      if (onRefreshAppearance) await onRefreshAppearance();
      emitSettingSaved({ scope: 'appearance', summary: '导入自定义字体', tabId });
    } catch (err) {
      notify(`导入字体失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      <header className="command-bar">
        <div>
          <div className="command-breadcrumb">Whale OneBot 控制台 / 桌面设置</div>
          <h1 className="command-title">⚙️ 桌面设置</h1>
        </div>
        {isElectron && (
          <button className="f-btn danger sm" onClick={() => window.whaleDesktop.quitApp()}>完全退出桌面端</button>
        )}
      </header>

      {toast && <div className="f-card accent-border" style={{ padding: '10px 16px' }} role="status">{toast}</div>}

      <section className="f-card col">
        <h2 className="f-card-title">本机共享库</h2>
        <div className="row" style={{flexWrap:'wrap'}}>
          <button className="f-btn" onClick={onOpenModels}>模型库</button>
          <button className="f-btn" onClick={onOpenExtensions}>扩展库 · 插件、MCP、技能</button>
        </div>
        <div className="caption">先配置这台设备上的可选条目，再到具体机器人选用。扩展凭据和授权不共享。</div>
      </section>

      {/* 1. 外观与标签页行为 */}
      <section className="f-card col">
        <div className="f-card-header">
          <h2 className="f-card-title">🎨 1. 外观与标签页行为</h2>
        </div>
        <div className="f-list-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}>
          <div>
            <strong>外观主题（与 Android 端 6 套色盘同步）</strong>
            <div className="caption">切换后所有标签页实时同步生效</div>
          </div>
          <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
            {(themes.length ? themes : [{ id: 'dawn', name: '晨纸（浅色）' }]).map((th) => (
              <button key={th.id} className={`f-btn sm ${themeId === th.id ? 'primary' : ''}`} onClick={() => onChangeTheme(th.id)}>
                {th.dark ? '🌙' : '☀️'} {th.name}
              </button>
            ))}
          </div>
        </div>

        <div className="f-list-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}>
          <div className="row-between">
            <div>
              <strong>界面字体风格（默认霞鹜文楷 · 圆润飘逸）</strong>
              <div className="caption">内置开源 OFL 字体，支持多风格秒切或导入本地 .ttf / .otf / .woff2</div>
            </div>
            <div className="row" style={{ gap: 6 }}>
              <input
                id="whale-font-upload-input"
                type="file"
                accept=".ttf,.otf,.woff2,.woff"
                style={{ display: 'none' }}
                onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) handlePickCustomFont(f); }}
              />
              <button className="f-btn sm" disabled={busy} onClick={() => handlePickCustomFont(null)}>导入本地字体…</button>
              {appearance?.customFont?.hasCustomFont && (
                <button className="f-btn sm" disabled={busy} onClick={async () => {
                  await apiJson('/api/ui/font', { method: 'DELETE' });
                  if ((localSettings.fontId || 'lxgw-wenkai') === 'custom') await patchSetting({ fontId: 'lxgw-wenkai' }, '切回霞鹜文楷');
                  if (onRefreshAppearance) await onRefreshAppearance();
                }}>清除导入</button>
              )}
            </div>
          </div>
          <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
            {FONT_CATALOG.filter((f) => f.id !== 'custom' || appearance?.customFont?.hasCustomFont).map((f) => (
              <button
                key={f.id}
                className={`f-btn sm ${(localSettings.fontId || 'lxgw-wenkai') === f.id ? 'primary' : ''}`}
                onClick={() => patchSetting({ fontId: f.id }, `字体：${f.name}`)}
                title={f.desc}
              >
                {f.name}
              </button>
            ))}
          </div>
        </div>

        <div className="f-list-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}>
          <div className="row-between">
            <div>
              <strong>自定义背景（支持 JPG / PNG / WebP / GIF / 视频 MP4 · WebM）</strong>
              <div className="caption">
                {appearance?.background?.hasBackground
                  ? `当前已启用：${appearance.background.kind === 'video' ? '视频' : (appearance.background.kind === 'gif' ? '动图 GIF' : '静图')}（${appearance.background.ext} · ${(Number(appearance.background.bytes || 0) / 1048576).toFixed(2)} MB）`
                  : '未设置自定义背景（使用主题默认画布）。视频支持静音循环并在切后台时自动暂停省电。'}
              </div>
            </div>
            <div className="row" style={{ gap: 6 }}>
              <input
                id="whale-bg-upload-input"
                type="file"
                accept="image/*,video/mp4,video/webm,.gif,.webp,.png,.jpg,.jpeg,.mp4,.webm"
                style={{ display: 'none' }}
                onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) handlePickBackground(f); }}
              />
              <button className="f-btn primary sm" disabled={busy} onClick={() => handlePickBackground(null)}>上传 / 选择背景…</button>
              {appearance?.background?.hasBackground && (
                <button className="f-btn sm" disabled={busy} onClick={handleClearBackground}>恢复默认</button>
              )}
            </div>
          </div>
          {bgVideoNotice && (
            <div className="caption" style={{ color: 'var(--statusWarnFg)', padding: '6px 10px', borderRadius: 8, background: 'var(--colorNeutralBackground2)' }}>
              ⚠ {bgVideoNotice}
            </div>
          )}
          {appearance?.background?.hasBackground && (
            <div className="grid-3" style={{ gap: 12 }}>
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">背景遮罩压暗浓度：{localSettings.bgOverlayOpacity ?? 55}%</span>
                <input
                  type="range"
                  min={15}
                  max={92}
                  value={localSettings.bgOverlayOpacity ?? 55}
                  onChange={(e) => patchSetting({ bgOverlayOpacity: Number(e.target.value) }, '调整背景遮罩浓度')}
                />
              </label>
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">卡片毛玻璃不透明度：{localSettings.cardOpacity ?? 82}%</span>
                <input
                  type="range"
                  min={50}
                  max={100}
                  value={localSettings.cardOpacity ?? 82}
                  onChange={(e) => patchSetting({ cardOpacity: Number(e.target.value) }, '调整卡片透明度')}
                />
              </label>
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">背景毛玻璃模糊度：{localSettings.bgBlurPx ?? 6}px</span>
                <input
                  type="range"
                  min={0}
                  max={24}
                  value={localSettings.bgBlurPx ?? 6}
                  onChange={(e) => patchSetting({ bgBlurPx: Number(e.target.value) }, '调整背景模糊度')}
                />
              </label>
            </div>
          )}
          {appearance?.background?.hasBackground && (appearance.background.kind === 'video' || appearance.background.kind === 'gif') && (
            <label className="row" style={{ gap: 8, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={Boolean(localSettings.bgMotionPaused)}
                onChange={(e) => patchSetting({ bgMotionPaused: e.target.checked }, e.target.checked ? '已暂停动态壁纸' : '已恢复动态壁纸')}
              />
              <span className="caption">暂停动态壁纸（切后台/最小化到托盘也会自动暂停省电）</span>
            </label>
          )}
        </div>

        <div className="f-list-row">
          <div>
            <strong>界面缩放比例</strong>
            <div className="caption">适配高分屏或紧凑屏（80% ~ 130%）</div>
          </div>
          <select
            className="f-select"
            style={{ width: 'auto' }}
            value={localSettings.uiScale || 100}
            onChange={(e) => patchSetting({ uiScale: Number(e.target.value) }, `界面缩放 ${e.target.value}%`)}
          >
            {[80, 90, 100, 110, 120, 130].map((v) => <option key={v} value={v}>{v}%</option>)}
          </select>
        </div>

        <div className="f-list-row">
          <div>
            <strong>启动时恢复上次打开的标签页</strong>
            <div className="caption">重新打开桌面端时自动还原顶栏所有控制台标签页</div>
          </div>
          <input
            type="checkbox"
            checked={localSettings.restoreTabsOnStartup !== false}
            onChange={(e) => patchSetting({ restoreTabsOnStartup: e.target.checked }, '标签页启动恢复')}
          />
        </div>
      </section>

      {/* 2. 窗口与托盘（仅 Electron 桌面端展示，浏览器无头模式自动隐藏 D11） */}
      {isElectron && (
        <section className="f-card col">
          <div className="f-card-header">
            <h2 className="f-card-title">🪟 2. 窗口与系统托盘</h2>
            <span className="f-pill">Electron 桌面模式</span>
          </div>
          <div className="f-list-row">
            <div>
              <strong>点击关闭按钮时最小化到系统托盘</strong>
              <div className="caption">开启后关闭主窗口不中断机器人与 P2P 服务；关闭则直接退出应用</div>
            </div>
            <input
              type="checkbox"
              checked={localSettings.closeToTray !== false}
              onChange={(e) => patchSetting({ closeToTray: e.target.checked }, '托盘关闭行为')}
            />
          </div>
          <div className="f-list-row">
            <div>
              <strong>开机自动启动 Whale OneBot</strong>
              <div className="caption">仅对已安装打包版桌面端生效</div>
            </div>
            <input
              type="checkbox"
              checked={Boolean(localSettings.autoLaunch)}
              onChange={(e) => patchSetting({ autoLaunch: e.target.checked }, '开机自启')}
            />
          </div>
          <div className="f-list-row">
            <div>
              <strong>后台掉线 / 哑火桌面系统通知</strong>
              <div className="caption">覆盖本机与全部已连接远端设备，异常时第一时间弹窗提醒</div>
            </div>
            <input
              type="checkbox"
              checked={localSettings.desktopNotifications !== false}
              onChange={(e) => patchSetting({ desktopNotifications: e.target.checked }, '桌面告警通知')}
            />
          </div>
        </section>
      )}

      {/* 3. 网络与下载镜像 */}
      <section className="f-card col">
        <div className="f-card-header">
          <h2 className="f-card-title">🌐 3. 网络、国内加速镜像与 P2P 端口</h2>
        </div>
        <div className="grid-2">
          <div>
            <label className="caption">GitHub 资产加速镜像（更新与远端部署用）</label>
            <select
              className="f-select"
              value={localSettings.mirrorPreset || 'auto'}
              onChange={(e) => patchSetting({ mirrorPreset: e.target.value }, '切换 GitHub 镜像')}
            >
              <option value="auto">自动优选（国内无 VPN 自动路由）</option>
              <option value="direct">GitHub 官方直连</option>
              <option value="hk-gh-proxy">hk.gh-proxy.org</option>
              <option value="cdn-gh-proxy">cdn.gh-proxy.org</option>
              <option value="custom">自定义镜像前缀</option>
            </select>
            {localSettings.mirrorPreset === 'custom' && (
              <input
                className="f-input mono"
                style={{ marginTop: 6 }}
                placeholder="例如 https://ghfast.top/"
                value={localSettings.customMirror || ''}
                onChange={(e) => setLocalSettings({ ...localSettings, customMirror: e.target.value })}
                onBlur={() => patchSetting({ customMirror: localSettings.customMirror }, '更新自定义 GitHub 镜像')}
              />
            )}
          </div>
          <div>
            <label className="caption">轻量向量/重排模型默认下载源</label>
            <input
              className="f-input mono"
              value={localSettings.hfMirror || 'https://hf-mirror.com'}
              onChange={(e) => setLocalSettings({ ...localSettings, hfMirror: e.target.value })}
              onBlur={() => patchSetting({ hfMirror: localSettings.hfMirror }, '更新 HF 镜像源')}
            />
          </div>
          <div>
            <label className="caption">HTTP / SOCKS 代理地址（可选，留空直连）</label>
            <input
              className="f-input mono"
              placeholder="如 http://127.0.0.1:7890"
              value={localSettings.proxyUrl || ''}
              onChange={(e) => setLocalSettings({ ...localSettings, proxyUrl: e.target.value })}
              onBlur={() => patchSetting({ proxyUrl: localSettings.proxyUrl }, '更新代理地址')}
            />
          </div>
          <div>
            <label className="caption">本机 P2P 监听端口（重启桌面端生效）</label>
            <input
              className="f-input mono"
              type="number"
              value={localSettings.p2pPort || 41989}
              onChange={(e) => setLocalSettings({ ...localSettings, p2pPort: Number(e.target.value) })}
              onBlur={() => patchSetting({ p2pPort: Number(localSettings.p2pPort) }, '更新 P2P 端口')}
            />
          </div>
        </div>
      </section>

      {/* 3.5 QQ 运行模式（全局设置，本机所有机器人统一生效） */}
      <section className="f-card col">
        <div className="f-card-header">
          <h2 className="f-card-title">🤖 3.5 QQ 运行模式（全局统一开关）</h2>
          <div className="row" style={{ gap: 8 }}>
            {wslPeer && !wslPeer.connected && (
              <button
                className="f-btn sm primary"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await apiJson('/api/deploy/local-wsl2', { method: 'POST', body: JSON.stringify(wslPeer.distro ? { distro: wslPeer.distro } : {}) });
                    notify('✅ 已启动本机 WSL 2，正在同步官方拟人模式环境…');
                    setTimeout(refreshQqMode, 600);
                  } catch (err) {
                    notify(`启动 WSL 2 失败：${err.message}`);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                ▶ 打开本机 WSL 2
              </button>
            )}
            {wslPeer && wslPeer.connected && (
              <button
                className="f-btn sm danger"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await apiJson('/api/deploy/local-wsl2/stop', { method: 'POST', body: JSON.stringify({ distro: wslPeer.distro || undefined, terminateDistro: false }) });
                    notify('✅ 已关闭本机 WSL 2');
                  } catch (err) {
                    notify(`关闭 WSL 2 失败：${err.message}`);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                ⏹ 关闭本机 WSL 2
              </button>
            )}
            <span className="f-pill">
              {(qqModeInfo?.mode || localSettings.qqRunMode || 'native-wrapper') === 'split-gui'
                ? '当前：双号零篡改 GUI 模式'
                : '当前：轻量原生模式'}
            </span>
          </div>
        </div>
        <div className="caption">
          {qqModeEndpoint.includes('local-wsl2')
            ? '当前全局开关正作用于「本机 WSL 2 Linux 节点」（所有 WSL 2 机器人统一生效，切换后重启机器人即可生效）。'
            : '全局生效，无需为每个机器人单独配置；切换后重启正在运行的 QQ 机器人即可按新模式启动（始终保留「轻量原生模式」不受影响）。'}
        </div>
        <div className="grid-2" style={{ gap: 12 }}>
          {(qqModeInfo?.modes || [
            {
              id: 'native-wrapper',
              name: '轻量原生模式',
              badge: '默认 · 低内存',
              desc: '现有无头直连官方 wrapper.node 引擎，单实例约 150–300 MB 内存，全平台通用。'
            },
            {
              id: 'split-gui',
              name: '双号零篡改 GUI 模式',
              badge: '协议只收 + 原版后台发',
              desc: '双号物理隔离：账号 A（听筒号）强制只读绝不发言高效收消息；账号 B（发言号）在不可见 Xvfb 虚拟屏运行 100% 零篡改原版官方 QQ（不改 package.json、零注入、不抢 Windows 键鼠），纯外部 GUI 串行发送。'
            }
          ]).map((m) => {
            const rawActive = qqModeInfo?.mode || localSettings.qqRunMode || 'native-wrapper';
            const activeMode = rawActive === 'official-electron' ? 'split-gui' : rawActive;
            const isSelected = activeMode === m.id;
            const disabled = m.id === 'split-gui' && qqModeInfo?.env && !qqModeInfo.env.supported;
            return (
              <button
                key={m.id}
                type="button"
                disabled={busy || disabled}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const res = await apiJson(qqModeEndpoint, {
                      method: 'POST',
                      body: JSON.stringify({ mode: m.id })
                    });
                    if (res?.ok) {
                      setQqModeInfo((prev) => ({ ...(prev || {}), mode: res.mode, env: res.env || prev?.env }));
                    }
                    await patchSetting({ qqRunMode: m.id }, `QQ 运行模式：${m.name}（重启机器人后生效）`);
                  } catch (err) {
                    notify(`切换 QQ 运行模式失败：${err.message}`);
                  } finally {
                    setBusy(false);
                  }
                }}
                className={`f-card col ${isSelected ? 'accent-border' : ''}`}
                style={{
                  textAlign: 'left',
                  cursor: disabled ? 'not-allowed' : 'pointer',
                  opacity: disabled ? 0.55 : 1,
                  padding: '12px 14px',
                  gap: 6,
                  background: isSelected ? 'var(--colorBrandBackground2, rgba(41,108,111,0.12))' : undefined
                }}
              >
                <div className="row-between" style={{ width: '100%' }}>
                  <strong>{m.id === 'split-gui' ? '🎭' : '⚡'} {m.name}</strong>
                  <span className="f-pill">{isSelected ? '已启用' : m.badge}</span>
                </div>
                <div className="caption" style={{ lineHeight: 1.5 }}>{m.desc}</div>
              </button>
            );
          })}
        </div>
        {qqModeInfo?.env && (
          <div className="f-list-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
            <div className="caption">
              <strong>本机「双号零篡改 GUI 模式」环境检测：</strong>
              {qqModeInfo.env.ready
                ? `✅ 已就绪（${qqModeInfo.env.qqBinPath || '/opt/QQ/qq'} v${qqModeInfo.env.qqVersion || '?'} · SUID 沙箱=${qqModeInfo.env.sandboxReady ? '已启用' : '降级'} · 主机名=${qqModeInfo.env.hostname || '?'}）`
                : `⚠ ${qqModeInfo.env.reason}`}
            </div>
            {qqModeInfo.env.supported && !qqModeInfo.env.ready && qqModeInfo.env.installHint && (
              <pre className="f-log-box mono" style={{ margin: 0, padding: '8px 10px', fontSize: 12, whiteSpace: 'pre-wrap' }}>
                {qqModeInfo.env.installHint}
              </pre>
            )}
          </div>
        )}
      </section>

      {/* 3.6 本地模型网关已升级为左侧独立导航项，此处仅留一行快捷跳转 */}
      <section className="f-card row-between" style={{ alignItems: 'center', gap: 12 }}>
        <div>
          <strong>🔌 本地模型网关（OpenAI 兼容 Provider）已升级为左侧独立栏目</strong>
          <div className="caption">
            支持全局与按已连接机器人（含远端手机/电脑）独立管理 BaseURL、API Key 与真 SSE 流式转发 · 当前状态：{gatewaySummary?.running ? `监听中 :${gatewaySummary.port}` : '未开启'}
          </div>
        </div>
        {onOpenLlmGateway && (
          <button className="f-btn primary sm" onClick={onOpenLlmGateway}>前往本地模型网关 →</button>
        )}
      </section>

      {/* 4. 备份与迁移（Q2-6 归入齿轮设置页） */}
      <section className="f-card col">
        <div className="f-card-header">
          <h2 className="f-card-title">📦 4. 备份与迁移（.whalebackup & 模型库）</h2>
        </div>
        <div className="f-list-row" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div className="col" style={{ gap: 6, flex: 1, minWidth: 240 }}>
            <strong>跨端机器人备份（.whalebackup 与 Android 100% 互通）</strong>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <select className="f-select" style={{ width: 'auto' }} value={backupPeerId} onChange={(e) => setBackupPeerId(e.target.value)}>
                {peers.filter((p) => p.connected).map((p) => (
                  <option key={p.peerId} value={p.peerId}>{osBadge(p.os).icon} {p.name}</option>
                ))}
              </select>
              <select className="f-select" style={{ width: 'auto' }} value={effectiveBotId} onChange={(e) => setBackupBotId(e.target.value)}>
                {peerBots.map((b) => <option key={b.id} value={b.id}>🤖 {b.name || b.id}</option>)}
                {!peerBots.length && <option value="">默认机器人</option>}
              </select>
            </div>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <a
              className="f-btn sm"
              href={`/api/peers/${encodeURIComponent(backupPeerId)}/backup-export?botId=${encodeURIComponent(effectiveBotId)}`}
              target="_blank"
              rel="noreferrer"
            >
              导出 .whalebackup
            </a>
            <label className="f-btn primary sm" style={{ cursor: 'pointer' }}>
              {busy ? '恢复中…' : '导入恢复 .whalebackup'}
              <input type="file" accept=".whalebackup,.zip" style={{ display: 'none' }} onChange={handleRestoreBackup} />
            </label>
          </div>
        </div>

        <div className="f-list-row" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div>
            <strong>本机模型库导入 / 导出（JSON 迁移）</strong>
            <label className="row caption" style={{ gap: 6, marginTop: 4, cursor: 'pointer' }}>
              <input type="checkbox" checked={includeKeysExport} onChange={(e) => setIncludeKeysExport(e.target.checked)} />
              导出时包含 API Key（默认脱敏不导出密钥，请妥善保管含 Key 文件）
            </label>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button className="f-btn sm" onClick={handleExportModelLib}>导出模型库</button>
            <label className="f-btn sm" style={{ cursor: 'pointer' }}>
              导入模型库
              <input type="file" accept=".json" style={{ display: 'none' }} onChange={handleImportModelLib} />
            </label>
          </div>
        </div>
      </section>

      {/* 5. 数据与诊断、快捷键、关于 */}
      <section className="f-card col">
        <div className="f-card-header">
          <h2 className="f-card-title">🩺 5. 数据目录、诊断、快捷键与关于</h2>
        </div>
        <div className="f-list-row" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div>
            <strong>本机数据目录（whale-home）</strong>
            <div className="caption mono">{desktopInfo?.whaleHome || '初始化中…'}</div>
          </div>
          <div className="row" style={{ gap: 8 }}>
            {isElectron && (
              <button className="f-btn sm" onClick={() => window.whaleDesktop.openDataDir()}>打开数据文件夹</button>
            )}
            <button className="f-btn sm" onClick={handleExportDiag}>查看桌面诊断日志</button>
          </div>
        </div>
        {diagLog && <pre className="f-log-box" style={{ maxHeight: 160 }}>{diagLog}</pre>}

        <div className="f-list-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
          <strong>桌面全局快捷键</strong>
          <div className="row" style={{ flexWrap: 'wrap', gap: 10 }}>
            <span className="caption"><span className="kbd-chip">Ctrl+T</span> 新建标签页</span>
            <span className="caption"><span className="kbd-chip">Ctrl+W</span> 关闭当前标签页</span>
            <span className="caption"><span className="kbd-chip">Ctrl+K</span> 快捷命令面板</span>
            <span className="caption"><span className="kbd-chip">Ctrl+B</span> 折叠/展开侧栏</span>
            <span className="caption"><span className="kbd-chip">Ctrl+1..6</span> 切换侧栏主栏目</span>
            <span className="caption"><span className="kbd-chip">Ctrl+S</span> 保存当前配置</span>
          </div>
        </div>

        <div className="f-list-row">
          <div>
            <strong>关于 Whale OneBot</strong>
            <div className="caption">
              版本：{desktopInfo?.version && desktopInfo.version !== '—' ? `v${desktopInfo.version}` : '—'} · 开源许可：GNU AGPL-3.0-only（内置上游 MIT 衍生部分保留原声明）· 零腾讯二进制分发原则
            </div>
          </div>
          <a className="f-btn sm" href="https://github.com/18477514055/whale-onebot" target="_blank" rel="noreferrer">GitHub 开源仓库 ↗</a>
        </div>
      </section>
    </div>
  );
}
