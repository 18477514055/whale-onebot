import React, { useCallback, useEffect, useState } from 'react';
import { apiJson, callPeerRpc, osBadge } from '../api.js';
import { emitSettingSaved } from '../utils/tabSync.js';

/**
 * 左侧导航独立栏目「本地模型网关」（位于「版本更新中心」上方 · 完整实现 Q3–Q7）：
 * - 左侧选单：🌐 全局网关设置 + 全部已连接机器人（支持本机、WSL2、远端电脑与远端手机）
 * - 全局设置：总开关、监听端口（仅 127.0.0.1）、全局 API Key、工作分区单向隔离与流式默认策略
 * - 单机器人设置：
 *   1. 「跟随全局」开关：开启时单独启停/分区/流式设置不生效，但依然展示专属 BaseURL 并支持随时生成专属 API Key 一键接入 Agent；
 *   2. 关闭「跟随全局」时：该机器人拥有完全独立的启停开关（不受全局总开关关闭影响）；
 *   3. 独立 API Key 强隔离：生成专属 Key 后禁止走全局入口，只能通过专属 BaseURL + 专属 Key 访问；
 *   4. 远端机器人（含手机）优先走 P2P 加密真 SSE 流式通道透传，旧版远端自动平滑降级。
 */
export default function LlmGatewayPage({ peers = [], allBots = [], tabId, onRefreshAllBots }) {
  const [gateway, setGateway] = useState(null);
  const [selectedKey, setSelectedKey] = useState('global'); // 'global' | '<peerId>:<botId>'
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');

  // 全局表单草稿
  const [gwPort, setGwPort] = useState(41929);
  const [gwKeyInput, setGwKeyInput] = useState('');
  const [freshGlobalKey, setFreshGlobalKey] = useState('');

  // 单机器人表单草稿
  const [botSlugInput, setBotSlugInput] = useState('');
  const [botKeyInput, setBotKeyInput] = useState('');
  const [freshBotKeys, setFreshBotKeys] = useState({}); // botKey -> plaintext key (session only)

  const notify = (m) => {
    setToast(m);
    setTimeout(() => setToast((cur) => (cur === m ? '' : cur)), 4500);
  };

  const copyText = (val, label) => {
    if (!val) return;
    navigator.clipboard?.writeText(String(val));
    notify(`已复制${label}`);
  };

  const loadGateway = useCallback(async (refreshRemote = false) => {
    setBusy(true);
    try {
      if (refreshRemote) {
        // 先刷新一次跨设备机器人聚合，确保远端手机/电脑机器人都进 peerBotCache
        await apiJson('/api/bots/all').catch(() => {});
        if (onRefreshAllBots) await onRefreshAllBots().catch(() => {});
      }
      const res = await apiJson('/api/llm-gateway');
      if (res?.gateway) {
        setGateway(res.gateway);
        setGwPort(res.gateway.port || 41929);
      }
    } catch (err) {
      notify(`加载本地模型网关失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  }, [onRefreshAllBots]);

  useEffect(() => {
    loadGateway(true);
  }, [loadGateway]);

  const bots = Array.isArray(gateway?.bots) ? gateway.bots : [];
  const selectedBot = selectedKey === 'global' ? null : bots.find((b) => b.botKey === selectedKey) || null;

  useEffect(() => {
    if (selectedBot) {
      setBotSlugInput(selectedBot.slug || '');
      setBotKeyInput('');
    }
  }, [selectedBot?.botKey, selectedBot?.slug]);

  const updateGateway = async (patch, label) => {
    setBusy(true);
    try {
      const res = await apiJson('/api/llm-gateway', { method: 'POST', body: JSON.stringify(patch) });
      if (res?.gateway) {
        setGateway(res.gateway);
        setGwPort(res.gateway.port || 41929);
        if (res.gateway.generatedApiKey) setFreshGlobalKey(res.gateway.generatedApiKey);
        if (res.gateway.generatedBotKey && res.gateway.generatedBotTarget) {
          setFreshBotKeys((prev) => ({
            ...prev,
            [res.gateway.generatedBotTarget]: res.gateway.generatedBotKey
          }));
        }
      }
      emitSettingSaved({ scope: 'llm-gateway', peerId: 'local', tabId, summary: label });
      notify(`已更新：${label}`);
    } catch (err) {
      notify(`更新失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const updateBot = (botKey, partial, label) =>
    updateGateway({ botAction: { botKey, ...partial } }, label);

  const globalSnippet = gateway ? JSON.stringify({
    baseURL: gateway.baseUrl,
    apiKey: freshGlobalKey || (gateway.hasApiKey ? '<你的全局 API Key>' : 'no-key'),
    model: gateway.models?.[0]?.id || 'whale/<botId>'
  }, null, 2) : '';

  const selectedFreshKey = selectedBot ? freshBotKeys[selectedBot.botKey] || '' : '';
  const botSnippet = selectedBot ? JSON.stringify({
    baseURL: selectedBot.baseUrl,
    apiKey: selectedFreshKey || (selectedBot.hasDedicatedKey ? '<该机器人专属 API Key>' : (gateway?.hasApiKey ? '<全局 API Key>' : 'no-key')),
    model: selectedBot.modelId
  }, null, 2) : '';

  const transportTag = (b) => {
    if (!b) return '';
    if (b.peerId === 'local') return '本机直连 · 真 SSE';
    if (b.peerId === 'local-wsl2') return 'WSL 2 直连 · 真 SSE';
    return '远端 P2P 加密流 · 真 SSE（旧版自动降级）';
  };

  return (
    <div className="col" style={{ gap: 14 }}>
      {/* 顶部标题栏 */}
      <div className="row-between" style={{ flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 20 }}>🔌 本地模型网关（OpenAI 兼容 Provider）</h1>
          <div className="caption">
            将本机及已配对远端机器（含手机）上的机器人统一暴露为本地 OpenAI 模型提供商，供 DSH / Cursor / OpenWebUI 等 Agent 直接接入并享用其人设、知识库与记忆库
          </div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <span className={`f-pill ${gateway?.running ? 'ok' : ''}`}>
            {gateway?.running ? `监听中 · 127.0.0.1:${gateway.port}` : '未监听'}
          </span>
          <button className="f-btn sm" disabled={busy} onClick={() => loadGateway(true)}>
            {busy ? '同步中…' : '↻ 刷新设备与机器人'}
          </button>
        </div>
      </div>

      {toast && <div className="f-card accent-border" style={{ padding: '10px 14px' }}>{toast}</div>}
      {gateway?.lastError && (
        <div className="f-card" style={{ borderColor: 'var(--statusDangerFg)', padding: '10px 14px' }}>
          网关启动异常：{gateway.lastError}
        </div>
      )}

      {/* 双栏主布局：左侧（全局 + 已连接机器人列表） / 右侧（配置详情） */}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(250px, 310px) minmax(0, 1fr)', gap: 14, alignItems: 'start' }}>
        {/* 左侧选择器 */}
        <div className="col" style={{ gap: 10 }}>
          <button
            className={`f-card f-card-interactive ${selectedKey === 'global' ? 'accent-border' : ''}`}
            style={{ textAlign: 'left' }}
            onClick={() => setSelectedKey('global')}
          >
            <div className="row-between">
              <strong>🌐 全局网关设置</strong>
              <span className={`f-pill ${gateway?.enabled ? 'ok' : ''}`}>
                {gateway?.enabled ? '已开启' : '已关闭'}
              </span>
            </div>
            <div className="caption" style={{ marginTop: 4 }}>
              共享监听端口 :{gateway?.port || gwPort} · 全局 BaseURL 与默认策略
            </div>
          </button>

          <section className="f-card col" style={{ gap: 8 }}>
            <div className="row-between">
              <strong style={{ fontSize: 13 }}>🤖 已连接机器人（{bots.length}）</strong>
              <span className="caption">含远端节点</span>
            </div>
            {bots.length === 0 ? (
              <div className="caption">暂未发现本机或远端机器人，请先部署机器人或配对远端设备。</div>
            ) : bots.map((b) => {
              const ob = osBadge(b.peerOs);
              const active = selectedKey === b.botKey;
              return (
                <button
                  key={b.botKey}
                  className={`f-card f-card-interactive ${active ? 'accent-border' : ''}`}
                  style={{ textAlign: 'left', padding: '10px 12px' }}
                  onClick={() => setSelectedKey(b.botKey)}
                >
                  <div className="row-between" style={{ gap: 6 }}>
                    <strong style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {ob.icon} {b.displayName}
                    </strong>
                    <span className={`f-pill ${b.effectiveEnabled ? 'ok' : ''}`}>
                      {b.followGlobal ? (b.effectiveEnabled ? '跟随·开' : '跟随·关') : (b.enabled ? '独立·开' : '独立·关')}
                    </span>
                  </div>
                  <div className="caption" style={{ marginTop: 4 }}>
                    {b.peerName}{!b.peerConnected ? '（离线）' : ''}
                    {b.hasDedicatedKey ? ' · 🔑 独立Key' : ''}
                  </div>
                </button>
              );
            })}
          </section>
        </div>

        {/* 右侧主面板：全局视图 */}
        {selectedKey === 'global' && (
          <div className="col" style={{ gap: 14 }}>
            <section className="f-card col" style={{ gap: 12 }}>
              <div className="f-card-header">
                <div>
                  <h2 className="f-card-title">🌐 全局网关设置（仅绑定 127.0.0.1 回环）</h2>
                  <div className="caption">关闭全局总开关仅停用全局入口与「跟随全局」的机器人；已独立开启的机器人不受影响继续提供服务</div>
                </div>
                <span className={`f-pill ${gateway?.enabled ? 'ok' : ''}`}>
                  {gateway?.enabled ? '全局已开启' : '全局已关闭'}
                </span>
              </div>

              <div className="f-list-row">
                <div>
                  <strong>启用全局本地模型网关入口</strong>
                  <div className="caption">开启后可通过全局 BaseURL 访问所有未设置独立 Key 强隔离的机器人</div>
                </div>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={Boolean(gateway?.enabled)}
                  onChange={(e) => updateGateway({ enabled: e.target.checked, port: Number(gwPort) || 41929 }, e.target.checked ? '开启全局模型网关' : '关闭全局模型网关')}
                />
              </div>

              <div className="grid-2" style={{ gap: 12 }}>
                <div>
                  <label className="caption">共享监听端口（所有机器人的路径隔离入口共用此端口）</label>
                  <div className="row" style={{ gap: 6, marginTop: 4 }}>
                    <input
                      className="f-input mono"
                      type="number"
                      min={1024}
                      max={65535}
                      value={gwPort}
                      onChange={(e) => setGwPort(Number(e.target.value))}
                    />
                    <button
                      className="f-btn sm"
                      disabled={busy}
                      onClick={() => updateGateway({ port: Number(gwPort) || 41929 }, `修改监听端口为 ${gwPort}`)}
                    >
                      应用端口
                    </button>
                  </div>
                </div>

                <div>
                  <label className="caption">全局 API Key（留空免鉴权，建议生成密钥）</label>
                  <div className="row" style={{ gap: 6, marginTop: 4 }}>
                    <input
                      className="f-input mono"
                      type="password"
                      placeholder={gateway?.hasApiKey ? `已配置 (${gateway.apiKeyPreview})` : '留空免鉴权或点击生成'}
                      value={gwKeyInput}
                      onChange={(e) => setGwKeyInput(e.target.value)}
                    />
                    <button
                      className="f-btn sm"
                      disabled={busy}
                      onClick={() => { updateGateway({ apiKey: gwKeyInput }, '保存全局 API Key'); setGwKeyInput(''); }}
                    >
                      保存
                    </button>
                    <button
                      className="f-btn primary sm"
                      disabled={busy}
                      onClick={() => updateGateway({ regenerateKey: true }, '生成新的全局 API Key')}
                    >
                      生成
                    </button>
                  </div>
                </div>
              </div>

              {freshGlobalKey && (
                <div className="f-card accent-border row-between" style={{ padding: '8px 12px', gap: 10 }}>
                  <span className="mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>
                    新生成的全局 API Key（刷新后不再明文展示）：{freshGlobalKey}
                  </span>
                  <button className="f-btn sm" onClick={() => copyText(freshGlobalKey, '全局 API Key')}>复制</button>
                </div>
              )}

              <div className="f-list-row">
                <div>
                  <strong>默认开启「工作分区单向隔离」</strong>
                  <div className="caption">外部 Agent 可读取机器人已有记忆与知识库，但工作对话仅写入独立工作分区，绝不污染 QQ/B站 社交记忆</div>
                </div>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={gateway?.globalOptions?.workPartition !== false}
                  onChange={(e) => updateGateway({ globalOptions: { workPartition: e.target.checked } }, '全局工作分区策略')}
                />
              </div>

              <div className="f-list-row">
                <div>
                  <strong>默认允许 SSE 实时流式输出</strong>
                  <div className="caption">关闭时强制以非流式整包 JSON 返回（适合少数不支持 SSE 的旧客户端）</div>
                </div>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={gateway?.globalOptions?.allowStreaming !== false}
                  onChange={(e) => updateGateway({ globalOptions: { allowStreaming: e.target.checked } }, '全局流式策略')}
                />
              </div>
            </section>

            {/* 全局接入信息卡片 */}
            <section className="f-card col" style={{ gap: 10 }}>
              <div className="row-between">
                <h3 className="f-card-title" style={{ margin: 0 }}>📋 全局入口接入信息</h3>
                <button className="f-btn sm" onClick={() => copyText(globalSnippet, '全局接入 JSON')}>复制配置示例</button>
              </div>
              <div className="f-list-row">
                <span className="caption">全局 Base URL</span>
                <div className="row" style={{ gap: 6 }}>
                  <code className="mono" style={{ fontSize: 12 }}>{gateway?.baseUrl || `http://127.0.0.1:${gwPort}/v1`}</code>
                  <button className="f-btn sm" onClick={() => copyText(gateway?.baseUrl || `http://127.0.0.1:${gwPort}/v1`, '全局 Base URL')}>复制</button>
                </div>
              </div>
              <div className="caption">
                可通过全局入口调用的模型（已配置独立 Key 强隔离的机器人不会出现在此，需点击左侧对应机器人使用专属 BaseURL）：
              </div>
              <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                {(gateway?.models || []).length === 0 ? (
                  <span className="caption">当前暂无通过全局入口暴露的模型</span>
                ) : (gateway.models || []).map((m) => (
                  <button
                    key={m.id}
                    className="f-btn sm"
                    title="点击复制 Model ID"
                    onClick={() => copyText(m.id, `模型 ID ${m.id}`)}
                  >
                    🤖 {m.id}（{m.display_name} · {m.peer_name}）
                  </button>
                ))}
              </div>
            </section>
          </div>
        )}

        {/* 右侧主面板：单机器人专属视图 */}
        {selectedBot && (
          <div className="col" style={{ gap: 14 }}>
            {/* 机器人概览与专属接入凭证（无论是否跟随全局，均常驻可生成 Key 与复制 BaseURL！） */}
            <section className="f-card col" style={{ gap: 12 }}>
              <div className="f-card-header">
                <div>
                  <h2 className="f-card-title">
                    {osBadge(selectedBot.peerOs).icon} {selectedBot.displayName}
                  </h2>
                  <div className="caption">
                    所在设备：{selectedBot.peerName} · 转发链路：{transportTag(selectedBot)}
                  </div>
                </div>
                <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  <span className={`f-pill ${selectedBot.peerConnected ? 'ok' : 'warn'}`}>
                    {selectedBot.peerConnected ? '设备在线' : '设备离线'}
                  </span>
                  <span className={`f-pill ${selectedBot.running ? 'ok' : 'warn'}`}>
                    {selectedBot.running ? '🧠 核心运行中（无需 QQ）' : '🧠 核心未启动'}
                  </span>
                  <span className={`f-pill ${selectedBot.effectiveEnabled ? 'ok' : ''}`}>
                    {selectedBot.effectiveEnabled ? '网关已就绪' : '网关未启用'}
                  </span>
                  {selectedBot.peerConnected && (
                    <button
                      className={`f-btn sm ${selectedBot.running ? '' : 'primary'}`}
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          await callPeerRpc(selectedBot.peerId, selectedBot.running ? 'container.restartAgent' : 'container.start', { botId: selectedBot.botId });
                          notify(selectedBot.running ? '✅ 已重启机器人本体核心' : '✅ 已启动机器人本体核心（无需登录 QQ）');
                          if (onRefreshAllBots) onRefreshAllBots();
                          setTimeout(loadGateway, 900);
                        } catch (err) {
                          notify(`操作机器人核心失败：${err.message}`);
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      {selectedBot.running ? '↻ 重启核心' : '▶ 启动核心'}
                    </button>
                  )}
                </div>
              </div>

              {/* 专属 BaseURL 与 API Key（跟随全局模式下同样完全可用！） */}
              <div className="f-card col" style={{ background: 'var(--colorNeutralBackground2)', gap: 10 }}>
                <div className="row-between">
                  <strong>🔗 该机器人专属接入地址与密钥（直接填入 DSH / Cursor / OpenAI 客户端）</strong>
                  <button className="f-btn sm" onClick={() => copyText(botSnippet, '该机器人接入示例')}>复制配置 JSON</button>
                </div>

                <div className="f-list-row" style={{ padding: '6px 0' }}>
                  <div>
                    <div className="caption">专属 Base URL（路径隔离，免端口冲突，锁定此机器人）</div>
                    <code className="mono" style={{ fontSize: 13 }}>{selectedBot.baseUrl}</code>
                  </div>
                  <button className="f-btn primary sm" onClick={() => copyText(selectedBot.baseUrl, '专属 Base URL')}>复制 BaseURL</button>
                </div>

                <div className="f-list-row" style={{ padding: '6px 0' }}>
                  <div>
                    <div className="caption">推荐 Model ID（走专属 BaseURL 时外部客户端填任意 model 也会路由到此机器人）</div>
                    <code className="mono" style={{ fontSize: 12 }}>{selectedBot.modelId}</code>
                  </div>
                  <button className="f-btn sm" onClick={() => copyText(selectedBot.modelId, 'Model ID')}>复制 Model</button>
                </div>

                <div className="grid-2" style={{ gap: 10 }}>
                  <div>
                    <label className="caption">专属路径别名（slug，用于生成 /bots/&lt;slug&gt;/v1）</label>
                    <div className="row" style={{ gap: 6, marginTop: 4 }}>
                      <input
                        className="f-input mono"
                        value={botSlugInput}
                        onChange={(e) => setBotSlugInput(e.target.value)}
                        placeholder="如 phone-main"
                      />
                      <button
                        className="f-btn sm"
                        disabled={busy}
                        onClick={() => updateBot(selectedBot.botKey, { slug: botSlugInput }, `修改 ${selectedBot.displayName} 路径别名`)}
                      >
                        保存别名
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="caption">
                      API Key 状态：
                      <strong>
                        {selectedBot.keySource === 'dedicated'
                          ? `🔑 独立专属 Key · 强隔离 (${selectedBot.apiKeyPreview})`
                          : (selectedBot.keySource === 'global'
                            ? `继承全局 Key (${selectedBot.apiKeyPreview})`
                            : '未设密钥（仅本机回环免密）')}
                      </strong>
                    </label>
                    <div className="row" style={{ gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
                      <input
                        className="f-input mono"
                        style={{ flex: 1, minWidth: 120 }}
                        type="password"
                        placeholder="输入自定义专属 Key 或点生成"
                        value={botKeyInput}
                        onChange={(e) => setBotKeyInput(e.target.value)}
                      />
                      <button
                        className="f-btn sm"
                        disabled={busy || !botKeyInput.trim()}
                        onClick={() => { updateBot(selectedBot.botKey, { apiKey: botKeyInput }, `保存 ${selectedBot.displayName} 专属 Key`); setBotKeyInput(''); }}
                      >
                        保存
                      </button>
                      <button
                        className="f-btn primary sm"
                        disabled={busy}
                        onClick={() => updateBot(selectedBot.botKey, { regenerateBotKey: true }, `为 ${selectedBot.displayName} 生成专属 API Key`)}
                      >
                        🔑 生成 API Key
                      </button>
                      {selectedBot.hasDedicatedKey && (
                        <button
                          className="f-btn danger sm"
                          disabled={busy}
                          onClick={() => {
                            setFreshBotKeys((prev) => { const n = { ...prev }; delete n[selectedBot.botKey]; return n; });
                            updateBot(selectedBot.botKey, { clearBotKey: true }, `清除 ${selectedBot.displayName} 专属 Key（改回继承全局）`);
                          }}
                        >
                          清除
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {selectedFreshKey && (
                  <div className="f-card accent-border row-between" style={{ padding: '8px 12px', gap: 10 }}>
                    <span className="mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>
                      新生成的专属 API Key（已启用强隔离，拒绝走全局入口）：{selectedFreshKey}
                    </span>
                    <button className="f-btn sm" onClick={() => copyText(selectedFreshKey, '专属 API Key')}>复制</button>
                  </div>
                )}

                {selectedBot.stronglyIsolated && (
                  <div className="caption" style={{ color: 'var(--colorBrandForeground1)' }}>
                    🛡 强隔离已生效：此机器人仅允许通过上方专属 BaseURL + 专属 API Key 调用，外部无法通过全局 `/v1` 入口越权访问。
                  </div>
                )}
              </div>
            </section>

            {/* 跟随全局 vs 单独策略设置 */}
            <section className="f-card col" style={{ gap: 10 }}>
              <div className="f-list-row">
                <div>
                  <strong>跟随全局设置</strong>
                  <div className="caption">
                    开启时：此机器人的启停、工作分区与流式策略完全跟随「全局网关设置」，下方单独设置项不生效（但上方专属 BaseURL 与专属 API Key 仍可正常生成与接入 Agent）
                  </div>
                </div>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={selectedBot.followGlobal}
                  onChange={(e) => updateBot(selectedBot.botKey, { followGlobal: e.target.checked }, e.target.checked ? `${selectedBot.displayName} 切换为跟随全局` : `${selectedBot.displayName} 切换为独立设置`)}
                />
              </div>

              <div
                className="col"
                style={{
                  gap: 8,
                  opacity: selectedBot.followGlobal ? 0.55 : 1,
                  pointerEvents: selectedBot.followGlobal ? 'none' : 'auto',
                  transition: 'opacity 0.15s ease'
                }}
              >
                {selectedBot.followGlobal && (
                  <div className="f-card" style={{ padding: '8px 12px', background: 'var(--colorNeutralBackground2)' }}>
                    <span className="caption">
                      ℹ️ 当前处于「跟随全局」模式，以下单独设置暂不生效（实际生效值：网关{selectedBot.effectiveEnabled ? '开启' : '关闭'} · 工作分区{selectedBot.effectiveWorkPartition ? '开启' : '关闭'} · 流式{selectedBot.effectiveAllowStreaming ? '开启' : '关闭'}）。关闭上方「跟随全局设置」即可独立调整。
                    </span>
                  </div>
                )}

                <div className="f-list-row">
                  <div>
                    <strong>独立启用此机器人的本地模型接入</strong>
                    <div className="caption">独立开启后不受全局总开关关闭影响，即使全局网关关闭也能通过专属 BaseURL 单独运行</div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={busy || selectedBot.followGlobal}
                    checked={selectedBot.enabled}
                    onChange={(e) => updateBot(selectedBot.botKey, { enabled: e.target.checked }, e.target.checked ? `独立开启 ${selectedBot.displayName}` : `独立停用 ${selectedBot.displayName}`)}
                  />
                </div>

                <div className="f-list-row">
                  <div>
                    <strong>独立控制：工作分区单向隔离</strong>
                    <div className="caption">开启时可读取记忆与知识库，新对话仅落入工作分区，绝不污染社交群聊/私聊记忆</div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={busy || selectedBot.followGlobal}
                    checked={selectedBot.workPartition}
                    onChange={(e) => updateBot(selectedBot.botKey, { workPartition: e.target.checked }, `${selectedBot.displayName} 工作分区策略`)}
                  />
                </div>

                <div className="f-list-row">
                  <div>
                    <strong>独立控制：允许 SSE 实时流式输出</strong>
                    <div className="caption">远端手机/电脑通过加密流通道逐字推流；关闭时统一返回完整 JSON</div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={busy || selectedBot.followGlobal}
                    checked={selectedBot.allowStreaming}
                    onChange={(e) => updateBot(selectedBot.botKey, { allowStreaming: e.target.checked }, `${selectedBot.displayName} 流式策略`)}
                  />
                </div>
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
