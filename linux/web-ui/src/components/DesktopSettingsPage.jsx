import React, { useEffect, useState } from 'react';
import { apiJson, osBadge } from '../api.js';
import { emitSettingSaved } from '../utils/tabSync.js';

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
  const [gateway, setGateway] = useState(null);
  const [gwPort, setGwPort] = useState(41919);
  const [gwKeyInput, setGwKeyInput] = useState('');
  const [freshKey, setFreshKey] = useState('');

  const loadGateway = async () => {
    try {
      const res = await apiJson('/api/llm-gateway');
      if (res?.gateway) {
        setGateway(res.gateway);
        setGwPort(res.gateway.port || 41919);
      }
    } catch {}
  };

  useEffect(() => {
    loadGateway();
  }, []);

  const updateGateway = async (patch, label) => {
    setBusy(true);
    try {
      const res = await apiJson('/api/llm-gateway', { method: 'POST', body: JSON.stringify(patch) });
      if (res?.gateway) {
        setGateway(res.gateway);
        setGwPort(res.gateway.port || 41919);
        if (res.gateway.generatedApiKey) setFreshKey(res.gateway.generatedApiKey);
      }
      notify(`已更新：${label}`);
    } catch (err) {
      notify(`网关设置失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    setLocalSettings(desktopSettings || {});
  }, [desktopSettings]);

  useEffect(() => {
    if (window.whaleDesktop?.getDesktopInfo) {
      window.whaleDesktop.getDesktopInfo().then(setDesktopInfo).catch(() => {});
    } else {
      apiJson('/api/host/info').then((info) => setDesktopInfo({
        version: info.version || '1.3.0',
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

      {/* 2. 窗口与托盘 */}
      <section className="f-card col">
        <div className="f-card-header">
          <h2 className="f-card-title">🪟 2. 窗口与系统托盘</h2>
          <span className="f-pill">{isElectron ? 'Electron 桌面模式' : '浏览器模式'}</span>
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
            disabled={!isElectron}
            checked={Boolean(localSettings.autoLaunch)}
            onChange={(e) => patchSetting({ autoLaunch: e.target.checked }, '开机自启')}
          />
        </div>
        <div className="f-list-row">
          <div>
            <strong>后台掉线 / 哑火 / 安全滑块桌面系统通知</strong>
            <div className="caption">覆盖本机与全部已连接远端设备，异常时第一时间弹窗提醒</div>
          </div>
          <input
            type="checkbox"
            checked={localSettings.desktopNotifications !== false}
            onChange={(e) => patchSetting({ desktopNotifications: e.target.checked }, '桌面告警通知')}
          />
        </div>
      </section>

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

      {/* 3.5 桌面本地模型提供商网关（OpenAI 兼容，接入 DSH / Cursor / 外部 Agent，Q14-Q16） */}
      <section className="f-card col">
        <div className="f-card-header">
          <div>
            <h2 className="f-card-title">🤖 3.5 本地模型提供商网关（OpenAI 兼容 · 仅监听 127.0.0.1）</h2>
            <div className="caption">将本机每个机器人映射为标准 OpenAI 模型（whale/&lt;botId&gt;），接入 DSH / Cursor / OpenWebUI 时自动享用该机器人的完整人设、知识库与记忆库</div>
          </div>
          <span className={`f-pill ${gateway?.running ? 'ok' : ''}`}>{gateway?.running ? `运行中 · :${gateway.port}` : '未开启'}</span>
        </div>

        <div className="f-list-row">
          <div>
            <strong>启用桌面本地 OpenAI 模型提供商服务</strong>
            <div className="caption">支持真实 SSE 流式响应与外部 Agent tool_calls 透明透传；新对话写入隔离工作分区需在机器人「工作分区」页单独开启</div>
          </div>
          <input
            type="checkbox"
            disabled={busy}
            checked={Boolean(gateway?.enabled)}
            onChange={(e) => updateGateway({ enabled: e.target.checked, port: Number(gwPort) || 41919 }, e.target.checked ? '开启本地模型网关' : '关闭本地模型网关')}
          />
        </div>

        <div className="grid-2" style={{ gap: 10 }}>
          <div>
            <label className="caption">固定监听端口（仅 127.0.0.1）</label>
            <div className="row" style={{ gap: 6 }}>
              <input className="f-input mono" type="number" min={1024} max={65535} value={gwPort} onChange={(e) => setGwPort(Number(e.target.value))} />
              <button className="f-btn sm" disabled={busy} onClick={() => updateGateway({ port: Number(gwPort) || 41919 }, `切换端口为 ${gwPort}`)}>应用端口</button>
            </div>
          </div>
          <div>
            <label className="caption">自定义网关 API Key（留空免鉴权，建议生成密钥）</label>
            <div className="row" style={{ gap: 6 }}>
              <input className="f-input mono" type="password" placeholder={gateway?.hasApiKey ? `已配置 (${gateway.apiKeyPreview})` : '输入自定义密钥或点右侧生成'} value={gwKeyInput} onChange={(e) => setGwKeyInput(e.target.value)} />
              <button className="f-btn sm" disabled={busy} onClick={() => { updateGateway({ apiKey: gwKeyInput }, '保存自定义网关 API Key'); setGwKeyInput(''); }}>保存</button>
              <button className="f-btn primary sm" disabled={busy} onClick={() => updateGateway({ regenerateKey: true }, '随机生成新 API Key')}>生成</button>
            </div>
          </div>
        </div>

        {freshKey && (
          <div className="f-card accent-border row-between" style={{ padding: '8px 12px' }}>
            <span className="mono" style={{ fontSize: 12 }}>新生成的 API Key（请立即复制，刷新后不再明文显示）：{freshKey}</span>
            <button className="f-btn sm" onClick={() => { navigator.clipboard?.writeText(freshKey); notify('已复制新 API Key'); }}>复制</button>
          </div>
        )}

        <div className="f-card col" style={{ background: 'var(--colorNeutralBackground2)', gap: 6 }}>
          <div className="row-between">
            <span className="caption">OpenAI Base URL：</span>
            <div className="row" style={{ gap: 6 }}>
              <code className="mono" style={{ fontSize: 12 }}>{gateway?.baseUrl || `http://127.0.0.1:${gwPort}/v1`}</code>
              <button className="f-btn sm" onClick={() => { navigator.clipboard?.writeText(gateway?.baseUrl || `http://127.0.0.1:${gwPort}/v1`); notify('已复制 Base URL'); }}>复制</button>
            </div>
          </div>
          <div className="caption">可用机器人模型 ID（接入 DSH 等外部 Agent 时直接填此模型名）：</div>
          <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
            {(gateway?.models || []).length === 0 ? (
              <span className="caption">暂无本机机器人</span>
            ) : (gateway.models || []).map((m) => (
              <button
                key={m.id}
                className="f-btn sm"
                title="点击复制模型 ID"
                onClick={() => { navigator.clipboard?.writeText(m.id); notify(`已复制模型 ID：${m.id}`); }}
              >
                🤖 {m.id}（{m.display_name}）
              </button>
            ))}
          </div>
        </div>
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
            <span className="caption"><span className="kbd-chip">Ctrl+1..5</span> 切换侧栏主栏目</span>
            <span className="caption"><span className="kbd-chip">Ctrl+S</span> 保存当前配置</span>
          </div>
        </div>

        <div className="f-list-row">
          <div>
            <strong>关于 Whale OneBot</strong>
            <div className="caption">
              版本：v{desktopInfo?.version || '1.3.0'} · 开源许可：GNU AGPL-3.0-only（内置上游 MIT 衍生部分保留原声明）· 零腾讯二进制分发原则
            </div>
          </div>
          <a className="f-btn sm" href="https://github.com/18477514055/whale-onebot" target="_blank" rel="noreferrer">GitHub 开源仓库 ↗</a>
        </div>
      </section>
    </div>
  );
}
