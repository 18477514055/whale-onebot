import React, { useCallback, useEffect, useState } from 'react';
import { callPeerConsole } from '../api.js';
import { isSkillTarget, marketAction } from '../utils/marketActions.js';
import ExtensionLibraryPage from './ExtensionLibraryPage.jsx';

/**
 * 机器人级扩展与市场中心（Q17 / Q18）：
 * - 插件索引、已装管理与待批批准/拒绝
 * - 技能市场（Whale OneBot 自有技能目录 + 已装启停/重载）
 * - MCP 市场与官方 Registry（15 款精选：手机友好 HTTP/SSE + 桌面推荐 stdio；在线检索 registry.modelcontextprotocol.io）
 */
export default function MarketPage({ peerId, botId, botName = '', onChanged, hasDraft = false, localCoreId, onOpenExtensions, tabId }) {
  const [tab, setTab] = useState(localCoreId ? 'library' : 'plugins');
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');
  const [loadError, setLoadError] = useState('');

  // Plugins state
  const [pluginsData, setPluginsData] = useState(null);
  const [pluginCatalog, setPluginCatalog] = useState([]);
  const [pendingApprovals, setPendingApprovals] = useState([]);

  // Skills state
  const [skillsData, setSkillsData] = useState(null);
  const [skillsMarket, setSkillsMarket] = useState([]);

  // MCP state
  const [mcpData, setMcpData] = useState(null);
  const [mcpMarket, setMcpMarket] = useState([]);
  const [registryQuery, setRegistryQuery] = useState('');
  const [registryResults, setRegistryResults] = useState([]);
  const [searchingRegistry, setSearchingRegistry] = useState(false);
  const [editingMcp, setEditingMcp] = useState(null); // { id, transport, url, command, argsText, authHeader, envText, enabled }

  const notify = (m) => {
    setToast(m);
    setTimeout(() => setToast((cur) => (cur === m ? '' : cur)), 4500);
  };

  const q = botId ? `?botId=${encodeURIComponent(botId)}` : '';
  const joinQ = (p, extra = '') => {
    if (!extra) return `${p}${q}`;
    return `${p}${q ? `${q}&${extra}` : `?${extra}`}`;
  };

  const loadAll = useCallback(async () => {
    if (!peerId || !botId || tab === 'library') return;
    setBusy(true);
    setLoadError('');
    const report = (...results) => {
      if (results.some(result => result.status === 'rejected' || result.value?.ok === false)) {
        setLoadError('部分数据未能加载，请检查机器人核心和市场索引后刷新。');
      }
    };
    try {
      if (tab === 'plugins') {
        const [pRes, cRes, pendRes] = await Promise.allSettled([
          callPeerConsole(peerId, `api/plugins${q}`),
          callPeerConsole(peerId, `api/plugins/index${q}`),
          callPeerConsole(peerId, `api/plugins/pending${q}`)
        ]);
        report(pRes, cRes, pendRes);
        setPluginsData(pRes.value || null);
        setPluginCatalog([]);
        setPendingApprovals([]);
        if (cRes.status === 'fulfilled') {
          const list = cRes.value?.plugins || cRes.value?.items || cRes.value?.catalog || [];
          setPluginCatalog(Array.isArray(list) ? list : []);
        }
        if (pendRes.status === 'fulfilled') {
          setPendingApprovals(Array.isArray(pendRes.value?.pending) ? pendRes.value.pending : []);
        }
      } else if (tab === 'skills') {
        const [sRes, mRes] = await Promise.allSettled([
          callPeerConsole(peerId, `api/skills${q}`),
          callPeerConsole(peerId, `api/skills/market${q}`)
        ]);
        report(sRes, mRes);
        setSkillsData(isSkillTarget(sRes.value, botId) ? sRes.value : null);
        setSkillsMarket([]);
        if (!isSkillTarget(sRes.value, botId) || (mRes.status === 'fulfilled' &&
            (sRes.value.scopeId !== mRes.value?.scopeId || !isSkillTarget(mRes.value, botId)))) {
          setLoadError('技能目录与机器人实例不匹配，请刷新重试。');
          return;
        }
        if (mRes.status === 'fulfilled') {
          const list = mRes.value?.skills || mRes.value?.items || mRes.value?.results || [];
          setSkillsMarket(Array.isArray(list) ? list.filter(sk => !sk.localOnly) : []);
        }
      } else {
        const [mRes, cRes] = await Promise.allSettled([
          callPeerConsole(peerId, `api/mcp${q}`),
          callPeerConsole(peerId, `api/mcp/presets${q}`)
        ]);
        report(mRes, cRes);
        setMcpData(mRes.value || null);
        setMcpMarket([]);
        if (cRes.status === 'fulfilled') {
          const list = cRes.value?.results || cRes.value?.presets || cRes.value?.servers || [];
          setMcpMarket(Array.isArray(list) ? list : []);
        }
      }
    } catch (err) {
      notify(`加载市场失败（请确认机器人核心已运行）：${err.message}`);
    } finally {
      setBusy(false);
    }
  }, [peerId, botId, tab]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const confirmWrite = (label, detail = '') => {
    if (!botId || !peerId || hasDraft) {
      notify('请先在工作台保存当前机器人配置，再操作市场。');
      return false;
    }
    return window.confirm(`确认${label}？\n机器人：${botName || botId}（${peerId} / ${botId}）${detail ? `\n${detail}` : ''}`);
  };

  const refreshAfterWrite = async () => {
    await Promise.all([loadAll(), onChanged?.()]);
  };

  const act = async (label, path, body, detail = '') => {
    setBusy(true);
    try {
      const done = await marketAction({ path, data: body, detail, skills: skillsData, botId,
        request: (url, options) => callPeerConsole(peerId, url, options),
        confirm: message => confirmWrite(label, message) });
      if (!done) return;
      notify(`${label}已完成`);
      await refreshAfterWrite();
    } catch (err) {
      notify(`${label}失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const searchOfficialRegistry = async () => {
    setSearchingRegistry(true);
    try {
      const res = await callPeerConsole(peerId, joinQ('api/mcp/registry', `q=${encodeURIComponent(registryQuery.trim())}&limit=20`));
      setRegistryResults(Array.isArray(res?.results) ? res.results : []);
      if (!res?.results?.length) notify('官方 MCP Registry 暂未匹配到结果');
    } catch (err) {
      notify(`查询官方 Registry 失败：${err.message}`);
    } finally {
      setSearchingRegistry(false);
    }
  };

  const importMcpServer = async (srv, title) => {
    if (!confirmWrite(`部署并启用 MCP「${title || srv.id}」`, `服务 ${srv.id}（${srv.transport || 'stdio'}）将打开 MCP 总开关。同名项不覆盖。`)) return;
    setBusy(true);
    try {
      const cfgRes = await callPeerConsole(peerId, `api/config${q}`);
      const curMcp = cfgRes?.mcp || { enabled: true, servers: [] };
      if (!Array.isArray(curMcp.servers) || !srv.id) throw new Error('没有有效的服务列表或标识');
      if (curMcp.servers.some(s => s.id?.toLowerCase() === srv.id.toLowerCase())) throw new Error('已有同名服务，请在已配置列表管理');
      const list = [...curMcp.servers];
      list.push({ ...srv, enabled: true });
      await callPeerConsole(peerId, `api/config${q}`, {
        method: 'POST',
        body: { mcp: { ...curMcp, enabled: true, servers: list } }
      });
      notify(`已部署并启用 MCP「${title || srv.id}」`);
      await refreshAfterWrite();
    } catch (err) {
      notify(`部署 MCP 失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const toggleMcpGlobal = async (enabled) => {
    if (!confirmWrite(`${enabled ? '启用' : '停用'} MCP 总开关`)) return;
    setBusy(true);
    try {
      const cfgRes = await callPeerConsole(peerId, `api/config${q}`);
      const curMcp = cfgRes?.mcp || { enabled: false, servers: [] };
      await callPeerConsole(peerId, `api/config${q}`, {
        method: 'POST',
        body: { mcp: { ...curMcp, enabled } }
      });
      notify(enabled ? '已开启 MCP 外部工具' : '已关闭 MCP 外部工具');
      await refreshAfterWrite();
    } catch (err) {
      notify(`切换 MCP 总开关失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const toggleMcpServer = async (id, enabled) => {
    if (!confirmWrite(`${enabled ? '启用' : '停用'} MCP「${id}」`, enabled ? '同时打开 MCP 总开关。' : '')) return;
    setBusy(true);
    try {
      const cfgRes = await callPeerConsole(peerId, `api/config${q}`);
      const curMcp = cfgRes?.mcp || { enabled: true, servers: [] };
      const list = (Array.isArray(curMcp.servers) ? curMcp.servers : []).map((s) =>
        s.id === id ? { ...s, enabled } : s
      );
      await callPeerConsole(peerId, `api/config${q}`, {
        method: 'POST',
        body: { mcp: { ...curMcp, enabled: enabled ? true : curMcp.enabled, servers: list } }
      });
      notify(`${enabled ? '已启用' : '已停用'} MCP「${id}」`);
      await refreshAfterWrite();
    } catch (err) {
      notify(`切换 MCP 失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const openEditMcp = async (id) => {
    try {
      const cfgRes = await callPeerConsole(peerId, `api/config${q}`);
      const found = (cfgRes?.mcp?.servers || []).find((s) => s.id === id);
      if (!found) { notify('未找到该 MCP 配置'); return; }
      const isRemote = found.transport === 'http' || found.transport === 'sse' || (!found.command && found.url);
      const envLines = Object.entries(found.env || {}).map(([k, v]) => `${k}=${v}`).join('\n');
      const headerLines = Object.entries(found.headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n');
      setEditingMcp({
        id: found.id,
        transport: isRemote ? (found.transport === 'sse' ? 'sse' : 'http') : 'stdio',
        url: found.url || '',
        command: found.command || '',
        argsText: Array.isArray(found.args) ? found.args.join(' ') : '',
        headersText: headerLines,
        envText: envLines,
        enabled: found.enabled !== false,
      });
    } catch (err) {
      notify(`读取 MCP 配置失败：${err.message}`);
    }
  };

  const saveEditingMcp = async () => {
    if (!editingMcp || !confirmWrite(`保存 MCP「${editingMcp.id}」`, editingMcp.enabled ? '服务和 MCP 总开关将启用。' : '')) return;
    setBusy(true);
    try {
      const cfgRes = await callPeerConsole(peerId, `api/config${q}`);
      const curMcp = cfgRes?.mcp || { enabled: true, servers: [] };
      const headers = {};
      for (const line of String(editingMcp.headersText || '').split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx > 0) {
          const k = line.slice(0, idx).trim();
          const v = line.slice(idx + 1).trim();
          if (k && v) headers[k] = v;
        }
      }
      const env = {};
      for (const line of String(editingMcp.envText || '').split(/\r?\n/)) {
        const idx = line.indexOf('=');
        if (idx > 0) {
          const k = line.slice(0, idx).trim();
          const v = line.slice(idx + 1).trim();
          if (k) env[k] = v;
        }
      }
      const args = String(editingMcp.argsText || '').trim() ? String(editingMcp.argsText).trim().split(/\s+/) : [];
      const list = (Array.isArray(curMcp.servers) ? curMcp.servers : []).map((s) => {
        if (s.id !== editingMcp.id) return s;
        if (editingMcp.transport === 'stdio') {
          return { ...s, transport: 'stdio', command: editingMcp.command.trim(), args, env, enabled: editingMcp.enabled };
        }
        return { ...s, transport: editingMcp.transport, url: editingMcp.url.trim(), headers, enabled: editingMcp.enabled };
      });
      await callPeerConsole(peerId, `api/config${q}`, {
        method: 'POST',
        body: { mcp: { ...curMcp, enabled: editingMcp.enabled ? true : curMcp.enabled, servers: list } }
      });
      setEditingMcp(null);
      notify(`已保存 MCP「${editingMcp.id}」并重载`);
      await refreshAfterWrite();
    } catch (err) {
      notify(`保存 MCP 失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const testMcpServer = async (id) => {
    if (!confirmWrite(`连接测试 MCP「${id}」`, '测试会连接远程服务或启动本地服务进程。')) return;
    setBusy(true);
    try {
      const cfgRes = await callPeerConsole(peerId, `api/config${q}`);
      const found = (cfgRes?.mcp?.servers || []).find((s) => s.id === id);
      if (!found) throw new Error('未找到该 MCP 配置');
      const res = await callPeerConsole(peerId, `api/mcp/test${q}`, {
        method: 'POST',
        body: { server: found }
      });
      if (res?.ok) notify(`MCP「${id}」连通正常（${(res.tools || []).length} 个工具）`);
      else notify(`MCP「${id}」测通失败：${res?.error || '连接异常'}`);
    } catch (err) {
      notify(`测通失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const removeMcpServer = async (id) => {
    if (!confirmWrite(`移除 MCP「${id}」`)) return;
    setBusy(true);
    try {
      const cfgRes = await callPeerConsole(peerId, `api/config${q}`);
      const curMcp = cfgRes?.mcp || { enabled: true, servers: [] };
      const list = Array.isArray(curMcp.servers) ? curMcp.servers.filter((s) => s.id !== id) : [];
      await callPeerConsole(peerId, `api/config${q}`, {
        method: 'POST',
        body: { mcp: { ...curMcp, servers: list } }
      });
      notify(`已移除 MCP「${id}」`);
      await refreshAfterWrite();
    } catch (err) {
      notify(`移除 MCP 失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const installedPlugins = Array.isArray(pluginsData?.plugins) ? pluginsData.plugins.filter(p => p.installed !== false) : [];
  const installedSkills = Array.isArray(skillsData?.skills) ? skillsData.skills : [];
  const installedMcp = Array.isArray(mcpData?.status) ? mcpData.status : [];

  if (!peerId || !botId) return <div role="alert">请先选择目标机器人。</div>;
  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div className="segmented" role="tablist" style={{ flexWrap: 'wrap' }}>
          <button role="tab" disabled={busy} aria-selected={tab === 'library'} className={`segmented-btn ${tab === 'library' ? 'active' : ''}`} onClick={() => setTab('library')}>
            从扩展库选用
          </button>
          <button role="tab" disabled={busy} aria-selected={tab === 'plugins'} className={`segmented-btn ${tab === 'plugins' ? 'active' : ''}`} onClick={() => setTab('plugins')}>
            🔌 插件管理与审批 {pendingApprovals.length > 0 ? `(${pendingApprovals.length})` : ''}
          </button>
          <button role="tab" disabled={busy} aria-selected={tab === 'skills'} className={`segmented-btn ${tab === 'skills' ? 'active' : ''}`} onClick={() => setTab('skills')}>
            技能管理
          </button>
          <button role="tab" disabled={busy} aria-selected={tab === 'mcp'} className={`segmented-btn ${tab === 'mcp' ? 'active' : ''}`} onClick={() => setTab('mcp')}>
            🧰 MCP 管理
          </button>
        </div>
        {tab !== 'library' && <button className="f-btn sm" disabled={busy} onClick={loadAll}>{busy ? '刷新中…' : '↻ 刷新'}</button>}
      </div>

      {tab === 'library' && (localCoreId && peerId === 'local' ?
        <ExtensionLibraryPage key={JSON.stringify([peerId,botId,localCoreId])} peerId={peerId} tabId={tabId}
          target={{botId,coreId:localCoreId,name:botName}} onManage={onOpenExtensions} onApplied={onChanged} hasDraft={hasDraft} /> :
        <div role="status">此设备不支持直接选用本机扩展库。可继续管理当前机器人的已装项目，不会写入本机。</div>)}
      {tab !== 'library' && loadError && <div role="alert">{loadError}</div>}
      {hasDraft && <div role="status">工作台有未保存的配置，保存后才可修改扩展。</div>}
      {toast && <div className="f-card accent-border" role="status" style={{ padding: '10px 14px' }}>{toast}</div>}

      {/* 插件市场与审批 */}
      {tab === 'plugins' && (
        <div className="col" style={{ gap: 14 }}>
          {pendingApprovals.length > 0 && (
            <section className="f-card col" style={{ borderColor: 'var(--statusWarnFg)' }}>
              <h3 className="f-card-title">⏳ 待审批插件写操作（{pendingApprovals.length}）</h3>
              {pendingApprovals.map((p) => (
                <div key={p.id} className="f-list-row row-between" style={{ alignItems: 'flex-start' }}>
                  <div className="col" style={{ gap: 3 }}>
                    <strong>{p.pluginName || p.pluginId} · {p.label || p.action}</strong>
                    {p.target && <div className="caption">目标：{p.target}</div>}
                    {p.preview && <div className="caption">预览：{p.preview}</div>}
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    <button className="f-btn primary sm" disabled={busy} onClick={() => act('批准插件操作', `api/plugins/approval${q}`, { id: p.pluginId, pluginId: p.pluginId, pendingId: p.id, decision: 'approve' }, `${p.label || p.action}：${p.target || p.id}`)}>批准</button>
                    <button className="f-btn danger sm" disabled={busy} onClick={() => act('拒绝插件操作', `api/plugins/approval${q}`, { id: p.pluginId, pluginId: p.pluginId, pendingId: p.id, decision: 'reject' }, `${p.label || p.action}：${p.target || p.id}`)}>拒绝</button>
                  </div>
                </div>
              ))}
            </section>
          )}

          <section className="f-card col">
            <h3 className="f-card-title">📦 已安装插件（{installedPlugins.length}）</h3>
            {installedPlugins.length === 0 ? (
              <div className="caption">{pluginsData ? '尚未安装插件，可从下方索引选择。' : '未取得已装插件列表。'}</div>
            ) : installedPlugins.map((pl) => (
              <div key={pl.id} className="f-list-row row-between">
                <div>
                  <strong>{pl.name || pl.id}</strong> <span className="f-pill">v{pl.version || '1.0.0'}</span>
                  <span className={`f-pill ${pl.enabled ? 'ok' : ''}`} style={{ marginLeft: 6 }}>{pl.enabled ? '已启用' : '未启用'}</span>
                  <div className="caption">{pl.description || pl.manifest?.description || ''}</div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <button className="f-btn sm" disabled={busy} onClick={() => act(pl.enabled ? '停用插件' : '启用插件', `api/plugins/toggle${q}`, { id: pl.id, enabled: !pl.enabled })}>
                    {pl.enabled ? '停用' : '启用'}
                  </button>
                  <button className="f-btn danger sm" disabled={busy} onClick={() => act('卸载插件', `api/plugins/uninstall${q}`, { id: pl.id })}>卸载</button>
                </div>
              </div>
            ))}
          </section>

          <details className="f-card ext-single">
            <summary>单独管理此机器人的插件索引（不使用扩展库）</summary>
            <div className="f-card-header">
              <div>
                <h3 className="f-card-title">插件索引（{pluginCatalog.length}）</h3>
                <div className="caption">由当前机器人按索引 ID 下载并校验，安装后需手动启用。</div>
              </div>
            </div>
            {pluginCatalog.length === 0 ? (
              <div className="caption">暂未拉取到插件索引（请确认机器人核心运行中或检查网络）。</div>
            ) : (
              <div className="grid-2" style={{ gap: 10 }}>
                {pluginCatalog.map((item) => (
                  <div key={item.id} className="f-list-row col" style={{ alignItems: 'stretch' }}>
                    <div className="row-between">
                      <strong>{item.name || item.id}</strong>
                      {item.version && <span className="f-pill">v{item.version}</span>}
                    </div>
                    <div className="caption">{item.description}</div>
                    <div className="row-between" style={{ marginTop: 4 }}>
                      <span className="caption">{item.compatible === false ? item.reason || '版本不兼容' : `来源：${item.source || '当前索引'}`}</span>
                      <button className="f-btn primary sm" disabled={busy || !item.id || item.compatible === false} onClick={() => act(`安装插件 ${item.name || item.id}`, `api/plugins/install${q}`, { id: item.id }, `来源：${item.source || '当前索引'}；版本：${item.version || '未标注'}`)}>
                        安装插件
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </details>
        </div>
      )}

      {/* 技能市场 */}
      {tab === 'skills' && (
        <div className="col" style={{ gap: 14 }}>
          <section className="f-card col">
            <div className="f-card-header">
              <h3 className="f-card-title">已加载技能（{installedSkills.length}）</h3>
              {skillsData?.scopeId && <button className="f-btn sm" disabled={busy} onClick={() => act(
                skillsData.enabled ? '关闭技能总开关' : '开启技能总开关', `api/skills/state${q}`, { enabled: !skillsData.enabled })}>
                {skillsData.enabled ? '关闭技能总开关' : '开启技能总开关'}
              </button>}
              <button className="f-btn sm" disabled={busy || !skillsData} onClick={() => act('重载技能', `api/skills/reload${q}`, {})}>热重载</button>
            </div>
            {installedSkills.length === 0 ? (
              <div className="caption">{skillsData ? '尚未安装技能。' : '未取得已装技能列表。'}</div>
            ) : installedSkills.map((sk) => (
              <div key={sk.id || sk.name} className="f-list-row row-between">
                <div>
                  <strong>{sk.title || sk.name || sk.id}</strong>
                  <span className="f-pill">{sk.source === 'builtin' ? '内置' : sk.source === 'user' ? '用户安装' : '来源未知'}</span>
                  {sk.quarantined && <span className="f-pill warn">已隔离</span>}
                  <div className="caption">{sk.description}</div>
                </div>
                <div className="row">
                  {skillsData.scopeId && !sk.quarantined && Array.isArray(skillsData.enabledIds) && <button className="f-btn sm" disabled={busy} onClick={() => act(
                    `${sk.enabled ? '停用' : '启用'}技能「${sk.id}」`, `api/skills/state${q}`,
                    { enabledIds: sk.enabled ? skillsData.enabledIds.filter(id => id !== sk.id) : [...skillsData.enabledIds, sk.id] },
                    '修改默认名单，不改变会话覆盖或总开关。')}>{sk.enabled ? '停用' : '启用'}</button>}
                  {sk.source === 'user' && sk.id && <button className="f-btn danger sm" disabled={busy} onClick={() => act('卸载技能', `api/skills/market/uninstall${q}`, { id: sk.id })}>卸载</button>}
                </div>
              </div>
            ))}
          </section>

          <details className="f-card ext-single">
            <summary>单独管理此机器人的技能市场（不使用扩展库）</summary>
            <h3 className="f-card-title">🛒 Whale OneBot 技能市场（{skillsMarket.length}）</h3>
            {skillsMarket.length === 0 ? (
              <div className="caption">暂无技能目录项。</div>
            ) : (
              <div className="grid-2" style={{ gap: 10 }}>
                {skillsMarket.map((sk) => (
                  <div key={sk.id || sk.name} className="f-list-row col" style={{ alignItems: 'stretch' }}>
                    <strong>{sk.title || sk.name || sk.id}</strong>
                    <div className="caption">{sk.description}</div>
                    <button className="f-btn primary sm" style={{ alignSelf: 'flex-end' }}
                      disabled={busy || !skillsData || !sk.id || sk.builtin || sk.installedSource === 'builtin' || installedSkills.some(s => s.id === sk.id && s.source !== 'user')}
                      onClick={() => act(`安装技能 ${sk.title || sk.name || sk.id}`, `api/skills/market/install${q}`, { id: sk.id })}>
                      {sk.builtin || sk.installedSource === 'builtin' ? '内置技能' : sk.installed ? '预览并更新' : '预览并安装'}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </details>
        </div>
      )}

      {/* MCP 市场与官方 Registry */}
      {tab === 'mcp' && (
        <div className="col" style={{ gap: 14 }}>
          <section className="f-card col">
            <div className="f-card-header">
              <div>
                <h3 className="f-card-title">🧰 已配置 MCP 服务（{installedMcp.length}）</h3>
                <div className="caption">远程 HTTP/SSE 推荐优先使用（手机/桌面均免装依赖即连）；本机 stdio（npx/uvx/node）首次运行需联网下载依赖</div>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <button
                  className={`f-btn sm ${mcpData?.enabled ? '' : 'primary'}`}
                  disabled={busy}
                  onClick={() => toggleMcpGlobal(!mcpData?.enabled)}
                >
                  {mcpData?.enabled ? '停用总开关' : '开启总开关'}
                </button>
                <button className="f-btn sm" disabled={busy} onClick={() => act('热重载 MCP', `api/mcp/reload${q}`, {})}>热重载</button>
              </div>
            </div>
            {installedMcp.length === 0 ? (
              <div className="caption">当前机器人尚未配置 MCP，可从下方精选目录或官方 Registry 一键部署。</div>
            ) : installedMcp.map((srv) => {
              const srvOn = srv.serverEnabled !== undefined ? srv.serverEnabled : srv.enabled;
              return (
                <div key={srv.id} className="f-list-row row-between" style={{ gap: 10 }}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <strong>{srv.id}</strong>{' '}
                    <span className="f-pill">{srv.transport === 'sse' ? '远程 SSE' : (srv.transport === 'http' ? '远程 HTTP' : '本机 stdio')}</span>{' '}
                    <span className={`f-pill ${srv.ready ? 'ok' : (srvOn ? 'warn' : '')}`}>
                      {srv.ready ? `就绪 · ${(srv.tools || []).length} 工具` : (srvOn ? '未就绪' : '已停用')}
                    </span>
                    <div className="caption">{srv.url || srv.command || ''}{srv.error ? ` · ${srv.error}` : ''}</div>
                  </div>
                  <div className="row" style={{ gap: 6, flexShrink: 0 }}>
                    <button className={`f-btn sm ${srvOn ? '' : 'primary'}`} disabled={busy} onClick={() => toggleMcpServer(srv.id, !srvOn)}>
                      {srvOn ? '停用' : '启用'}
                    </button>
                    <button className="f-btn sm" disabled={busy} onClick={() => openEditMcp(srv.id)}>编辑</button>
                    <button className="f-btn sm" disabled={busy} onClick={() => testMcpServer(srv.id)}>测通</button>
                    <button className="f-btn danger sm" disabled={busy} onClick={() => removeMcpServer(srv.id)}>移除</button>
                  </div>
                </div>
              );
            })}
            {editingMcp && (
              <div className="f-card col" style={{ gap: 10, marginTop: 10, borderColor: 'var(--accent)' }}>
                <div className="row-between">
                  <strong>✏️ 编辑 MCP「{editingMcp.id}」</strong>
                  <button className="f-btn sm" onClick={() => setEditingMcp(null)}>关闭</button>
                </div>
                {editingMcp.transport !== 'stdio' ? (
                  <>
                    <div className="row" style={{ gap: 8 }}>
                      <select
                        className="f-input"
                        style={{ width: 150 }}
                        value={editingMcp.transport}
                        onChange={(e) => setEditingMcp({ ...editingMcp, transport: e.target.value })}
                      >
                        <option value="http">Streamable HTTP</option>
                        <option value="sse">标准 SSE</option>
                      </select>
                      <input
                        className="f-input"
                        style={{ flex: 1 }}
                        placeholder="https://..."
                        value={editingMcp.url}
                        onChange={(e) => setEditingMcp({ ...editingMcp, url: e.target.value })}
                      />
                    </div>
                    <label className="caption">请求头（每行一项 `Header-Name: Value`，原有密钥保持 `******` 不变）</label>
                    <textarea
                      className="f-input"
                      rows={3}
                      placeholder={'Authorization: Bearer sk-...\nx-api-key: ...'}
                      value={editingMcp.headersText}
                      onChange={(e) => setEditingMcp({ ...editingMcp, headersText: e.target.value })}
                    />
                  </>
                ) : (
                  <>
                    <div className="row" style={{ gap: 8 }}>
                      <input
                        className="f-input"
                        style={{ width: 160 }}
                        placeholder="npx / uvx / node"
                        value={editingMcp.command}
                        onChange={(e) => setEditingMcp({ ...editingMcp, command: e.target.value })}
                      />
                      <input
                        className="f-input"
                        style={{ flex: 1 }}
                        placeholder="参数（空格分隔）"
                        value={editingMcp.argsText}
                        onChange={(e) => setEditingMcp({ ...editingMcp, argsText: e.target.value })}
                      />
                    </div>
                    <label className="caption">环境变量（每行 `KEY=VALUE`，原有密钥保持 `******` 不变）</label>
                    <textarea
                      className="f-input"
                      rows={3}
                      placeholder="API_KEY=..."
                      value={editingMcp.envText}
                      onChange={(e) => setEditingMcp({ ...editingMcp, envText: e.target.value })}
                    />
                  </>
                )}
                <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
                  <button className="f-btn sm" onClick={() => setEditingMcp(null)}>取消</button>
                  <button className="f-btn primary sm" disabled={busy} onClick={saveEditingMcp}>保存并重载</button>
                </div>
              </div>
            )}
          </section>

          <details className="f-card ext-single">
            <summary>为此机器人单独搜索官方 MCP Registry（不使用扩展库）</summary>
            <div className="f-card-header">
              <div>
                <h3 className="f-card-title">🌐 官方 MCP Registry 在线检索（支持远程 HTTP/SSE 与 npm/oci stdio）</h3>
                <div className="caption">直连 registry.modelcontextprotocol.io/v0/servers，按关键词搜索全球 MCP 工具并一键部署给当前机器人</div>
              </div>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <input
                className="f-input"
                style={{ flex: 1 }}
                placeholder="输入关键词（如 github / search / wiki / notion / fetch）"
                value={registryQuery}
                onChange={(e) => setRegistryQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') searchOfficialRegistry(); }}
              />
              <button className="f-btn primary sm" disabled={searchingRegistry} onClick={searchOfficialRegistry}>
                {searchingRegistry ? '搜索中…' : '搜索官方 Registry'}
              </button>
            </div>
            {registryResults.length > 0 && (
              <div className="grid-2" style={{ gap: 10, marginTop: 8 }}>
                {registryResults.map((item) => (
                  <div key={item.id || item.name} className="f-card col" style={{ gap: 6 }}>
                    <div className="row-between">
                      <strong>{item.title || item.name}</strong>
                      <span className={`f-pill ${item.mobileFriendly ? 'ok' : ''}`}>
                        {item.unsupported ? '暂不支持' : (item.transport === 'http' ? '远程 HTTP · 全端可用' : 'stdio · 桌面推荐')}
                      </span>
                    </div>
                    <div className="caption">{item.description || item.reason || ''}</div>
                    <button
                      className="f-btn primary sm"
                      style={{ alignSelf: 'flex-end' }}
                      disabled={busy || item.unsupported || !item.config}
                      onClick={() => importMcpServer(item.config, item.title || item.name)}
                    >
                      {item.unsupported ? '不可用' : '一键部署'}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </details>

          <details className="f-card ext-single">
            <summary>为此机器人单独部署 MCP 预设（不使用扩展库）</summary>
            <div className="f-card-header">
              <div>
                <h3 className="f-card-title">⭐ Whale OneBot 精选常用 MCP 目录（{mcpMarket.length} 款）</h3>
                <div className="caption">清晰标注「手机/全端友好（远程 HTTP/SSE）」与「桌面推荐（stdio / npx）」</div>
              </div>
            </div>
            <div className="grid-2" style={{ gap: 10 }}>
              {mcpMarket.map((item) => (
                <div key={item.id} className="f-card col" style={{ gap: 6 }}>
                  <div className="row-between">
                    <strong>{item.title || item.id}</strong>
                    <span className={`f-pill ${item.mobileFriendly ? 'ok' : ''}`}>
                      {item.mobileFriendly ? '📱 全端友好' : '🖥️ 桌面推荐'}
                    </span>
                  </div>
                  <div className="caption">{item.description}</div>
                  <div className="row-between" style={{ marginTop: 4 }}>
                    <span className="caption">{item.category || '通用'} · {item.transport || 'http'}</span>
                    <button className="f-btn primary sm" disabled={busy || !item.config} onClick={() => importMcpServer(item.config, item.title || item.id)}>
                      一键部署
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </details>
        </div>
      )}
    </div>
  );
}
