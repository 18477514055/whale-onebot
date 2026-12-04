import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { apiJson, callPeerConsole, callPeerRpc, osBadge } from '../api.js';
import ConfigEditor from './ConfigEditor.jsx';
import { parseQqHealth } from '../utils/qqHealth.js';
import { emitSettingSaved, subscribeSettingSaved } from '../utils/tabSync.js';

const CROSS_PLATFORM_GROUPS = [
  'group-1', 'group-6', 'group-7', 'group-8', 'group-9',
  'group-11', 'group-12', 'group-15', 'group-16', 'group-18', 'group-19', 'group-20'
];

const ALL_PLATFORMS = [
  { id: 'qq', label: 'QQ', icon: '💬', desc: '原生 NTQQ 协议与扫码/账密多通道上线', soon: false },
  { id: 'bilibili', label: 'bilibili', icon: '📺', desc: 'B 站私信、推送与视频互动', soon: false },
  { id: 'douyin', label: '抖音', icon: '🎵', desc: '短视频互动工作台（测试版）', soon: false },
  { id: 'xiaoheihe', label: '小黑盒', icon: '📦', desc: '游戏社区与战绩（敬请期待）', soon: true }
];

const MODEL_SLOTS = [
  { slot: 'chat', label: '主对话模型 (LLM)', category: 'llm', desc: '日常回复、工具调用与核心对话' },
  { slot: 'memory', label: '记忆整理模型 (LLM)', category: 'llm', desc: '长期记忆提炼与画像整理（不选则复用主模型）' },
  { slot: 'vision', label: '视觉理解模型 (LLM)', category: 'llm', desc: '图片、表情包与视频关键帧识别' },
  { slot: 'asr', label: '语音转文字 (ASR)', category: 'audio', subtype: 'asr', desc: '收到的 QQ 语音消息自动转写' },
  { slot: 'tts', label: '语音合成 (TTS)', category: 'audio', subtype: 'tts', desc: '机器人主动发送语音回复' },
  { slot: 'image', label: '图像生成', category: 'image', desc: '聊天调用 generate_image 创作配图/表情' },
  { slot: 'video', label: '视频生成', category: 'video', desc: '聊天调用 generate_video 创作短视频（含每小时防刷爆限流）' },
  { slot: 'embedding', label: '语义向量 (Embedding)', category: 'embedding', desc: '记忆库与知识库向量检索（支持云端或本地 ONNX）' },
  { slot: 'rerank', label: '检索重排 (Rerank)', category: 'rerank', desc: '多路召回结果精排打分（支持云端或本地 ONNX）' }
];

function normPlatform(p) {
  return p === 'bili' ? 'bilibili' : String(p || '').toLowerCase();
}

/**
 * 统一的「机器人详情页」（跨平台层，对齐 Q2-5 / Q3-2 / Q3-6 / Q4-4）：
 * - 从「机器详情页」与「全部机器人」点进来均进入本组件，面包屑严格记住来路；
 * - 顶部动作：一键启停全部平台 / 重启核心 / 就地改名 / +添加平台 / 删除机器人；
 * - 跨平台详细数据汇总 + 已连接平台卡片网格（点击进入该平台专属页：启动/配置/看板）；
 * - 跨平台全局设置：统一从模型库挑选全部 9 个能力槽位 + 跨平台高级配置组 + 多标签页冲突提示条。
 */
export default function BotDetailPage({
  peer,
  botId,
  botName,
  origin = 'bots',
  schema,
  tabId,
  onBack,
  onOpenPlatform,
  onOpenModels,
  onDeleted
}) {
  const peerId = peer?.peerId || 'local';
  const badge = osBadge(peer?.os);

  const [snapshot, setSnapshot] = useState(null);
  const [consoleStatus, setConsoleStatus] = useState(null);
  const [biliInfo, setBiliInfo] = useState(null);
  const [douyinInfo, setDouyinInfo] = useState(null);
  const [config, setConfig] = useState({});
  const [dirty, setDirty] = useState(false);
  const [conflictNotice, setConflictNotice] = useState(null);
  const [sectionTab, setSectionTab] = useState('overview'); // 'overview' | 'models' | 'global-config'

  // 按 Q3-2：远程设备已有机器人默认使用该设备自己的模型库，也支持切换选用本机模型库
  const [modelLibSource, setModelLibSource] = useState(peerId);
  const [modelLibrary, setModelLibrary] = useState(null);

  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState(botName || '');
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');

  const notify = (m) => {
    setToast(m);
    setTimeout(() => setToast((cur) => (cur === m ? '' : cur)), 4500);
  };

  const loadModelLib = useCallback(async (srcPeerId) => {
    try {
      const res = await apiJson(`/api/model-library?peerId=${encodeURIComponent(srcPeerId)}`);
      setModelLibrary(res.library || null);
    } catch {
      if (srcPeerId !== 'local') {
        // 若远端（如 Android 手机）尚未实现 modelLibrary RPC，自动回退读取本控制台模型库
        try {
          const fallback = await apiJson('/api/model-library?peerId=local');
          setModelLibrary(fallback.library || null);
          setModelLibSource('local');
        } catch {}
      }
    }
  }, []);

  const refresh = useCallback(async (forceReloadConfig = false) => {
    try {
      const snap = await callPeerRpc(peerId, 'system.snapshot', {});
      setSnapshot(snap);
      const [bRes, dRes, stRes] = await Promise.allSettled([
        callPeerRpc(peerId, 'bili.status', { botId, bindingId: 'initial-bilibili' }),
        callPeerRpc(peerId, 'douyin.summary', { botId }),
        callPeerConsole(peerId, `api/status?botId=${encodeURIComponent(botId)}`)
      ]);
      if (bRes.status === 'fulfilled') setBiliInfo(bRes.value);
      if (dRes.status === 'fulfilled') setDouyinInfo(dRes.value);
      if (stRes.status === 'fulfilled') setConsoleStatus(stRes.value);

      if (!dirty || forceReloadConfig) {
        const cfgRes = await callPeerRpc(peerId, 'config.load', { botId });
        const loaded = cfgRes?.config || (cfgRes?.json ? JSON.parse(cfgRes.json) : {});
        setConfig(loaded);
        if (forceReloadConfig) {
          setDirty(false);
          setConflictNotice(null);
        }
      }
    } catch (err) {
      notify(`加载机器人详情失败：${err.message}`);
    }
  }, [peerId, botId, dirty]);

  useEffect(() => {
    setModelLibSource(peerId);
    refresh(true);
    loadModelLib(peerId);
  }, [peerId, botId]);

  useEffect(() => {
    loadModelLib(modelLibSource);
  }, [modelLibSource, loadModelLib]);

  // 多标签页冲突监听（Q1-6：以最新写入为准，其他标签页若无草稿则静默刷新，有未保存草稿则弹非阻塞提示条）
  useEffect(() => {
    return subscribeSettingSaved((ev) => {
      if (ev.tabId === tabId) return;
      if (ev.scope === 'model-library') {
        loadModelLib(modelLibSource);
        return;
      }
      if (ev.scope === 'bot-config' && ev.peerId === peerId && (!ev.botId || ev.botId === botId)) {
        if (dirty) {
          setConflictNotice({
            at: new Date(ev.updatedAt || Date.now()).toLocaleTimeString(),
            summary: ev.summary || '其他标签页已保存最新配置'
          });
        } else {
          refresh(true);
        }
      }
    });
  }, [tabId, peerId, botId, dirty, modelLibSource, loadModelLib, refresh]);

  const parsedDoc = (() => { try { return JSON.parse(snapshot?.botsJson || '{}') || {}; } catch { return {}; } })();
  const botsList = Array.isArray(snapshot?.bots) && snapshot.bots.length ? snapshot.bots : (parsedDoc.bots || []);
  const bot = botsList.find((b) => b.id === botId) || botsList[0] || { id: botId, name: botName || botId, platforms: ['qq'] };
  const connectedPlatforms = [...new Set([...(bot.platforms || []), ...(bot.bindings || []).map((x) => x.platform)].map(normPlatform))];
  const qqHealth = parseQqHealth(snapshot);

  const runAction = async (label, fn) => {
    setBusy(true);
    try {
      await fn();
      notify(`${label}已完成`);
      await refresh(false);
    } catch (err) {
      notify(`${label}失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveConfig = async (cfgToSave = config, summary = '更新跨平台全局配置') => {
    setBusy(true);
    try {
      await callPeerRpc(peerId, 'config.save', {
        botId: bot.id,
        config: cfgToSave,
        json: JSON.stringify(cfgToSave, null, 2)
      });
      setDirty(false);
      setConflictNotice(null);
      emitSettingSaved({ scope: 'bot-config', peerId, botId: bot.id, tabId, summary, updatedAt: Date.now() });
      notify(`已保存：${summary}`);
    } catch (err) {
      notify(`保存失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleAssignModel = async (slot, value) => {
    if (!value) return;
    const [channelId, modelId] = value.split('::');
    try {
      const res = await apiJson(`/api/model-library/resolve-patch?peerId=${encodeURIComponent(modelLibSource)}`, {
        method: 'POST',
        body: JSON.stringify({ slot, channelId, modelId })
      });
      if (!res?.patch) return;
      const next = structuredClone(config || {});
      for (const [k, v] of Object.entries(res.patch)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          next[k] = { ...(next[k] || {}), ...v };
        } else {
          next[k] = v;
        }
      }
      setConfig(next);
      setDirty(true);
      await handleSaveConfig(next, `分配模型 [${slot}] -> ${modelId}`);
    } catch (err) {
      notify(`分配模型失败：${err.message}`);
    }
  };

  const handleMigrateLegacy = async () => {
    await runAction('从该机器人旧配置归集渠道到模型库', () => apiJson(`/api/model-library/migrate-from-bot?peerId=${encodeURIComponent(peerId)}`, {
      method: 'POST',
      body: JSON.stringify({ botId: bot.id })
    }).then(() => loadModelLib(peerId)));
  };

  const handleRenameSave = async () => {
    if (!renameText.trim()) return;
    await runAction('修改机器人名称', async () => {
      await callPeerRpc(peerId, 'bots.update', { botId: bot.id, name: renameText.trim() });
      setRenaming(false);
      emitSettingSaved({ scope: 'bots', peerId, botId: bot.id, tabId, summary: `改名为 ${renameText.trim()}` });
    });
  };

  const handleAddPlatform = async (plId) => {
    const rawId = plId === 'bilibili' ? 'bili' : plId;
    const nextPlats = [...new Set([...(bot.platforms || []), rawId])];
    await runAction(`添加 ${plId} 平台`, () => callPeerRpc(peerId, 'bots.update', { botId: bot.id, platforms: nextPlats }));
  };

  const handleDeleteBot = async () => {
    if (!window.confirm(`确定要从「${peer?.name || peerId}」删除机器人「${bot.name || bot.id}」吗？此操作将停止其进程并移除注册记录。`)) return;
    setBusy(true);
    try {
      await callPeerRpc(peerId, 'bots.delete', { botId: bot.id });
      emitSettingSaved({ scope: 'bots', peerId, botId: bot.id, tabId, summary: `删除机器人 ${bot.name}` });
      if (onDeleted) onDeleted();
    } catch (err) {
      notify(`删除失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleStartAll = () => runAction('一键启动全部平台与核心', async () => {
    await callPeerRpc(peerId, 'container.start', { botId: bot.id });
    if (connectedPlatforms.includes('qq')) await callPeerRpc(peerId, 'container.startQq', { botId: bot.id });
    if (connectedPlatforms.includes('bilibili')) {
      try { await callPeerRpc(peerId, 'bili.start', { botId: bot.id, bindingId: 'initial-bilibili' }); } catch {}
    }
  });

  const handleStopAll = () => runAction('一键停止全部平台与核心', async () => {
    await callPeerRpc(peerId, 'container.stop', { botId: bot.id });
    if (connectedPlatforms.includes('bilibili')) {
      try { await callPeerRpc(peerId, 'bili.stop', { botId: bot.id, bindingId: 'initial-bilibili' }); } catch {}
    }
  });

  const modelsBySlot = useMemo(() => {
    const channels = modelLibrary?.channels || [];
    const map = {};
    for (const s of MODEL_SLOTS) {
      const opts = [];
      for (const ch of channels) {
        if (ch.enabled === false) continue;
        for (const m of ch.models || []) {
          if (m.enabled === false) continue;
          if (m.category !== s.category) continue;
          if (s.subtype && m.subtype && m.subtype !== s.subtype) continue;
          opts.push({
            value: `${ch.id}::${m.id}`,
            label: `[${ch.name}] ${m.id}${m.localPath ? ' (本机 ONNX)' : ''}`
          });
        }
      }
      map[s.slot] = opts;
    }
    return map;
  }, [modelLibrary]);

  const originLabel = origin === 'device' ? `机器详情 (${peer?.name || peerId})` : '全部机器人';

  return (
    <div className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      {/* 面包屑与顶部操作栏 */}
      <header className="command-bar">
        <div>
          <div className="command-breadcrumb">
            <button className="crumb-link" onClick={onBack}>{originLabel}</button> / 机器人详情 / {bot.name || bot.id}
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {renaming ? (
              <div className="row" style={{ gap: 6 }}>
                <input className="f-input" style={{ width: 220 }} value={renameText} onChange={(e) => setRenameText(e.target.value)} />
                <button className="f-btn primary sm" disabled={busy} onClick={handleRenameSave}>保存名称</button>
                <button className="f-btn sm" onClick={() => setRenaming(false)}>取消</button>
              </div>
            ) : (
              <>
                <h1 className="command-title">🤖 {bot.name || bot.id}</h1>
                <button className="f-btn sm subtle" onClick={() => { setRenameText(bot.name || ''); setRenaming(true); }}>✎ 改名</button>
              </>
            )}
            <span className="f-pill">{badge.icon} {peer?.name || peerId}</span>
            <span className={`f-pill ${consoleStatus ? 'ok' : 'warn'}`}>{consoleStatus ? '核心运行中' : '核心未启动'}</span>
          </div>
        </div>
        <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
          <button className="f-btn" onClick={onBack}>← 返回{origin === 'device' ? '机器详情' : '全部机器人'}</button>
          <button className="f-btn primary sm" disabled={busy} onClick={handleStartAll}>▶ 启动全部平台</button>
          <button className="f-btn sm" disabled={busy} onClick={handleStopAll}>⏹ 停止全部</button>
          <button className="f-btn sm" disabled={busy} onClick={() => runAction('重启核心', () => callPeerRpc(peerId, 'container.restartAgent', { botId: bot.id }))}>↻ 重启核心</button>
          <button className="f-btn danger sm" disabled={busy} onClick={handleDeleteBot}>删除</button>
        </div>
      </header>

      {/* 多标签页最新写入冲突提示条（Q1-6） */}
      {conflictNotice && (
        <div className="f-card accent-border row-between" style={{ borderColor: 'var(--statusWarnFg)', padding: '10px 16px' }}>
          <span>⚠ 检测到其他标签页已于 {conflictNotice.at} 保存最新配置（{conflictNotice.summary}），本页存在未保存草稿。</span>
          <div className="row" style={{ gap: 6 }}>
            <button className="f-btn primary sm" onClick={() => refresh(true)}>拉取最新并放弃草稿</button>
            <button className="f-btn sm" onClick={() => setConflictNotice(null)}>保留本页草稿（下次保存将覆盖）</button>
          </div>
        </div>
      )}

      {toast && <div className="f-card accent-border" style={{ padding: '10px 16px' }} role="status">{toast}</div>}

      {/* 子视图切换：总览与平台卡片 / 模型分配 / 跨平台全局配置 */}
      <div className="segmented" role="tablist" style={{ alignSelf: 'flex-start' }}>
        <button role="tab" aria-selected={sectionTab === 'overview'} className={`segmented-btn ${sectionTab === 'overview' ? 'active' : ''}`} onClick={() => setSectionTab('overview')}>
          📊 总览与已连接平台
        </button>
        <button role="tab" aria-selected={sectionTab === 'models'} className={`segmented-btn ${sectionTab === 'models' ? 'active' : ''}`} onClick={() => setSectionTab('models')}>
          🧩 模型分配（从模型库挑）
        </button>
        <button role="tab" aria-selected={sectionTab === 'global-config'} className={`segmented-btn ${sectionTab === 'global-config' ? 'active' : ''}`} onClick={() => setSectionTab('global-config')}>
          ⚙️ 跨平台全局设置（人设/记忆/知识库/插件）
        </button>
      </div>

      {/* 子视图 1：跨平台汇总数据 + 已连接平台卡片网格 */}
      {sectionTab === 'overview' && (
        <>
          <div className="grid-4">
            <section className="f-card">
              <div className="caption">已连接平台</div>
              <div className="metric-val">{connectedPlatforms.length} 个</div>
            </section>
            <section className="f-card">
              <div className="caption">主对话模型</div>
              <div style={{ fontWeight: 700, fontSize: 15, marginTop: 6, wordBreak: 'break-all' }}>
                {config?.modelAssignments?.chat?.modelId || config?.api?.model || config?.llm?.model || '未分配'}
              </div>
            </section>
            <section className="f-card">
              <div className="caption">运行状态 / 会话数</div>
              <div className="metric-val">{consoleStatus?.sessionsCount ?? consoleStatus?.chats ?? (consoleStatus ? '在线' : '待机')}</div>
            </section>
            <section className="f-card">
              <div className="caption">记忆 / 知识库条目</div>
              <div className="metric-val">{consoleStatus?.memoryCount ?? consoleStatus?.memories ?? '—'}</div>
            </section>
          </div>

          <section className="f-card col">
            <div className="f-card-header">
              <h2 className="f-card-title">🌐 已连接平台卡片（点击进入该平台专属「启动 / 配置 / 看板」）</h2>
              <span className="caption">跨平台共享人设与记忆，各平台独立上线、权限与日志</span>
            </div>
            <div className="grid-2 f-stagger">
              {ALL_PLATFORMS.filter((pl) => connectedPlatforms.includes(pl.id)).map((pl) => {
                const statusPill = pl.id === 'qq'
                  ? { tone: qqHealth.tone, text: qqHealth.badge }
                  : pl.id === 'bilibili'
                    ? { tone: biliInfo?.state === 'verified' ? 'ok' : 'warn', text: biliInfo?.state || '未启动' }
                    : { tone: douyinInfo?.verified ? 'ok' : 'warn', text: douyinInfo?.verified ? `已验证 (${douyinInfo.uid || 'OK'})` : '未登录' };
                return (
                  <button
                    key={pl.id}
                    className="f-card f-card-interactive"
                    style={{ textAlign: 'left' }}
                    onClick={() => onOpenPlatform({
                      peerId,
                      peerName: peer?.name || peerId,
                      botId: bot.id,
                      botName: bot.name || bot.id,
                      platform: pl.id,
                      subTab: 'start',
                      origin,
                      originPeerId: peerId
                    })}
                  >
                    <div className="row-between" style={{ marginBottom: 8 }}>
                      <div className="row" style={{ gap: 12 }}>
                        <div className="platform-tile">{pl.icon}</div>
                        <div className="col" style={{ gap: 3 }}>
                          <strong style={{ fontSize: 16 }}>{pl.label}</strong>
                          <span className="caption">{pl.desc}</span>
                        </div>
                      </div>
                      <span className={`f-pill ${statusPill.tone}`}>{statusPill.text}</span>
                    </div>
                    <div className="row-between">
                      <span className="caption">包含：启动与上线 · 平台专属配置 · 看板与日志</span>
                      <span className="caption" style={{ color: 'var(--colorBrandForeground1)', fontWeight: 600 }}>进入专属页 →</span>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* 未连接的可添加平台 */}
            {ALL_PLATFORMS.some((pl) => !connectedPlatforms.includes(pl.id)) && (
              <div className="row" style={{ flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                <span className="caption">+ 添加更多平台：</span>
                {ALL_PLATFORMS.filter((pl) => !connectedPlatforms.includes(pl.id)).map((pl) => (
                  <button
                    key={pl.id}
                    className="f-btn sm"
                    disabled={busy || pl.soon}
                    onClick={() => handleAddPlatform(pl.id)}
                  >
                    {pl.icon} {pl.label}{pl.soon ? '（敬请期待）' : ''}
                  </button>
                ))}
              </div>
            )}
          </section>

          {/* 快捷单机器人备份 */}
          <section className="f-card row-between">
            <div>
              <strong>📦 该机器人单机备份（.whalebackup）</strong>
              <div className="caption">导出本机器人的记忆、人设与配置（自动剔除登录态与密钥，跨 Android/PC 互通）</div>
            </div>
            <a
              className="f-btn sm"
              href={`/api/peers/${encodeURIComponent(peerId)}/backup-export?botId=${encodeURIComponent(bot.id)}&coreId=${encodeURIComponent(bot.coreId || bot.coreInstanceId || '')}`}
              target="_blank"
              rel="noreferrer"
            >
              导出 .whalebackup
            </a>
          </section>
        </>
      )}

      {/* 子视图 2：统一从模型库挑选全部模型槽位（Q3-1 / Q3-2 / Q3-6） */}
      {sectionTab === 'models' && (
        <section className="f-card col">
          <div className="f-card-header">
            <div>
              <h2 className="f-card-title">🧩 机器人模型分配（全部从模型库挑选）</h2>
              <div className="caption">选中后自动同步写回兼容字段（api / asr / tts / imageGen / videoGen / embedding / rerank），不影响 Android 端读写</div>
            </div>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <select className="f-select" style={{ width: 'auto' }} value={modelLibSource} onChange={(e) => setModelLibSource(e.target.value)} aria-label="选择模型库来源">
                <option value="local">来源：本控制台模型库</option>
                {peerId !== 'local' && <option value={peerId}>来源：{peer?.name || peerId} 的模型库</option>}
              </select>
              <button className="f-btn sm" disabled={busy} onClick={handleMigrateLegacy}>归集旧配置入模型库</button>
              {onOpenModels && <button className="f-btn primary sm" onClick={() => onOpenModels(modelLibSource)}>去模型库配置 →</button>}
            </div>
          </div>

          <div>
            {MODEL_SLOTS.map((s) => {
              const assigned = config?.modelAssignments?.[s.slot];
              const currentVal = assigned?.channelId && assigned?.modelId ? `${assigned.channelId}::${assigned.modelId}` : '';
              const opts = modelsBySlot[s.slot] || [];
              return (
                <div key={s.slot} className="f-list-row" style={{ display: 'grid', gridTemplateColumns: 'minmax(220px, 1fr) minmax(260px, 1.2fr)', gap: 12 }}>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{s.label}</div>
                    <div className="caption">{s.desc}</div>
                  </div>
                  <div className="row" style={{ gap: 8 }}>
                    <select
                      className="f-select"
                      style={{ flex: 1 }}
                      value={currentVal}
                      disabled={busy}
                      onChange={(e) => handleAssignModel(s.slot, e.target.value)}
                    >
                      <option value="">{opts.length ? '— 请从模型库选择 —' : '（模型库中尚无该类模型，请先去模型库添加）'}</option>
                      {opts.map((o) => (
                        <option key={o.value} value={o.value}>{o.label}</option>
                      ))}
                    </select>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 子视图 3：跨平台全局设置（影响该机器人所有平台） */}
      {sectionTab === 'global-config' && (
        <ConfigEditor
          schema={schema}
          config={config}
          groupFilter={CROSS_PLATFORM_GROUPS}
          title="跨平台全局设置（作用于该机器人所有已连接平台）"
          subtitle="包含人格与角色、记忆、知识库、亲密度、插件与 MCP、内容审核、日报动态、语音行为与 Web 搜索（按 Ctrl+S 保存并广播同步）"
          onChange={(next) => { setConfig(next); setDirty(true); }}
          saving={busy}
          onSave={() => handleSaveConfig(config, '保存跨平台全局设置')}
        />
      )}
    </div>
  );
}
