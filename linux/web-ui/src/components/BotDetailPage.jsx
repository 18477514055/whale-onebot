import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiJson, callPeerConsole, callPeerRpc, osBadge } from '../api.js';
import ConfigEditor from './ConfigEditor.jsx';
import MarketPage from './MarketPage.jsx';
import BotCoreDashboardPanel from './BotCoreDashboardPanel.jsx';
import DesktopChat from './DesktopChat.jsx';
import ToolsManagePanel, { ToolQuickInsertBar, insertTextAtCursor } from './ToolsManagePanel.jsx';
import { parseQqHealth } from '../utils/qqHealth.js';
import { emitSettingSaved, subscribeSettingSaved } from '../utils/tabSync.js';

import { readBotConfig } from '../utils/configIndex.js';

const ALL_PLATFORMS = [
  { id: 'qq', label: 'QQ', icon: '💬', desc: '原生 NTQQ 协议与扫码 / 本机免扫码快登', soon: false },
  { id: 'bilibili', label: 'bilibili', icon: '📺', desc: 'B 站私信、推送与视频互动', soon: false },
  { id: 'douyin', label: '抖音', icon: '🎵', desc: '短视频互动工作台（测试版）', soon: false }
];

const MODEL_SLOTS = [
  { slot: 'chat', label: '主对话模型 (LLM)', category: 'llm', desc: '日常回复、工具调用与核心对话' },
  { slot: 'memory', label: '记忆整理模型 (LLM)', category: 'llm', desc: '长期记忆提炼与画像整理（不选则复用主模型）' },
  { slot: 'vision', label: '视觉理解模型 (LLM)', category: 'llm', desc: '图片、表情包与视频关键帧识别' },
  { slot: 'asr', label: '语音转文字 (ASR)', category: 'audio', subtype: 'asr', desc: '收到的语音消息自动转写' },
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
  initialSection = 'overview',
  initialQuery = '',
  schema,
  tabId,
  onBack,
  onOpenPlatform,
  onOpenModels,
  onOpenExtensions,
  onDeleted
}) {
  const peerId = peer?.peerId || 'local';
  const badge = osBadge(peer?.os);

  const [snapshot, setSnapshot] = useState(null);
  const [consoleStatus, setConsoleStatus] = useState(null);
  const [biliInfo, setBiliInfo] = useState(null);
  const [douyinInfo, setDouyinInfo] = useState(null);
  const [config, setConfig] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [dirty, setDirty] = useState(false);
  const [conflictNotice, setConflictNotice] = useState(null);
  const [sectionTab, setSectionTab] = useState(initialSection);
  const [stopCoreModalOpen, setStopCoreModalOpen] = useState(false);
  const roleTextRef = useRef(null);
  const customRulesRef = useRef(null);
  const activePromptRef = useRef('roleText');
  // 管理员与报错分流 / 固定回复编辑草稿状态
  const [newAdmin, setNewAdmin] = useState({ platform: 'qq', accountId: '', label: '', primary: true });
  const [newRule, setNewRule] = useState({
    name: '', platform: 'qq', triggers: '', replies: '',
    exactMatch: false, requireAt: true, allowPrivate: false, onlyAdmin: false, maskInMemory: false,
    dynamic: '', chatCooldownSec: 120
  });
  const [testInput, setTestInput] = useState({ text: '', platform: 'qq', kind: 'group', mentionsSelf: true, senderId: '' });
  const [testResult, setTestResult] = useState(null);

  // 按 Q3-2：远程设备已有机器人默认使用该设备自己的模型库，也支持切换选用本机模型库
  const [modelLibSource, setModelLibSource] = useState(peerId);
  const [modelLibrary, setModelLibrary] = useState(null);

  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState(botName || '');
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');
  const [builtinPersonas, setBuiltinPersonas] = useState([]);

  useEffect(() => {
    apiJson('/api/host/presets').then((r) => {
      if (Array.isArray(r?.personas)) setBuiltinPersonas(r.personas);
    }).catch(() => {});
  }, []);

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
      setLoadError('');
      const snap = await callPeerRpc(peerId, 'system.snapshot', { botId });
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
        setConfig(readBotConfig(cfgRes));
        if (forceReloadConfig) {
          setDirty(false);
          setConflictNotice(null);
        }
      }
    } catch (err) {
      setLoadError(`加载机器人工作台失败：${err.message}`);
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
  const bot = botsList.find((b) => b.id === botId);
  const localBuiltin = peer?.peerId === 'local' && peer.isLocal === true && peer.controlMode === 'local'
    && peer.transport === 'local' && peer.connected === true && bot?.id === botId
    && (bot?.coreMode === undefined || bot.coreMode === 'builtin');
  const pairedBuiltin = peer?.controlMode === 'remote-p2p' && peer.connected === true && peerId !== 'local'
    && peerId !== 'local-wsl2' && bot?.id === botId && (!bot.coreMode || bot.coreMode === 'builtin');
  const openPlatform = (platform, subTab = 'config') => {
    if (dirty && !window.confirm('当前工作台有未保存的配置，放弃草稿并进入平台专页？')) return;
    onOpenPlatform({ peerId, peerName: peer?.name || peerId, botId, botName: bot.name || botId,
      platform, subTab, origin, originPeerId: peerId });
  };
  const navigateSetting = (page) => {
    if (!page.platform) return setSectionTab(page.id);
    if (connectedPlatforms.includes(page.id)) return openPlatform(page.id);
    setSectionTab('overview');
    notify(`尚未添加 ${page.title}，请在下方选择「添加平台」。`);
  };
  const connectedPlatforms = [...new Set([...(bot?.platforms || []), ...(bot?.bindings || []).map((x) => x.platform)].map(normPlatform))];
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
      const result = await callPeerRpc(peerId, 'config.save', {
        botId,
        config: cfgToSave,
        json: JSON.stringify(cfgToSave, null, 2)
      });
      if (result?.ok === false) throw new Error(result.error || '运行端未接受配置');
      setConfig(cfgToSave);
      setDirty(false);
      setConflictNotice(null);
      emitSettingSaved({ scope: 'bot-config', peerId, botId: bot.id, tabId, summary, updatedAt: Date.now() });
      notify(`已保存：${summary}${result?.reloaded === false ? '（未热重载）' : ''}`);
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
        if (k === 'providers' && Array.isArray(v)) {
          // 按 provider.id 合并而不是整数组覆写，避免分配一个模型抹掉其他已配置渠道
          const curArr = Array.isArray(next.providers) ? [...next.providers] : [];
          for (const item of v) {
            if (!item?.id) continue;
            const idx = curArr.findIndex((x) => x?.id === item.id);
            if (idx >= 0) curArr[idx] = { ...curArr[idx], ...item };
            else curArr.push(item);
          }
          next.providers = curArr;
        } else if (v && typeof v === 'object' && !Array.isArray(v)) {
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

  if (!bot || !config || loadError) {
    return <div className="f-card row-between" role="status">
      {loadError || (snapshot && !bot ? `当前设备没有机器人「${botName || botId}」` : '正在加载机器人工作台…')}
      <button className="f-btn" onClick={onBack}>返回</button>
      <button className="f-btn" onClick={() => refresh(false)}>重试</button>
    </div>;
  }

  return (
    <div className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      {/* 面包屑与顶部操作栏 */}
      <header className="command-bar">
        <div>
          <div className="command-breadcrumb">
            <button className="crumb-link" onClick={onBack}>{originLabel}</button> / 机器人工作台 / {bot.name || bot.id}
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

      {/* 子视图切换：总览与平台卡片 / 模型分配 / 管理员与报错分流 / 固定回复 / 工作分区 / 跨平台全局配置 */}
      <div className="segmented" role="tablist" style={{ alignSelf: 'flex-start', flexWrap: 'wrap' }}>
        <button role="tab" aria-selected={sectionTab === 'overview'} className={`segmented-btn ${sectionTab === 'overview' ? 'active' : ''}`} onClick={() => setSectionTab('overview')}>
          📊 工作台总览
        </button>
        <button role="tab" aria-selected={sectionTab === 'global-config'} className={`segmented-btn ${sectionTab === 'global-config' ? 'active' : ''}`} onClick={() => setSectionTab('global-config')}>
          全部配置
        </button>
        <button role="tab" aria-selected={sectionTab === 'core-settings'} className={`segmented-btn ${sectionTab === 'core-settings' ? 'active' : ''}`} onClick={() => setSectionTab('core-settings')}>
          本体设置
        </button>
        {ALL_PLATFORMS.filter(pl => connectedPlatforms.includes(pl.id)).map(pl => (
          <button key={pl.id} className="segmented-btn" onClick={() => openPlatform(pl.id)}>{pl.label} 设置</button>
        ))}
        <button role="tab" aria-selected={sectionTab === 'core-dashboard'} className={`segmented-btn ${sectionTab === 'core-dashboard' ? 'active' : ''}`} onClick={() => setSectionTab('core-dashboard')}>
          🧠 本体运行看板
        </button>
        <button role="tab" aria-selected={sectionTab === 'chat'} className={`segmented-btn ${sectionTab === 'chat' ? 'active' : ''}`} onClick={() => setSectionTab('chat')}>
          本体聊天
        </button>
        <button role="tab" aria-selected={sectionTab === 'models'} className={`segmented-btn ${sectionTab === 'models' ? 'active' : ''}`} onClick={() => setSectionTab('models')}>
          🧩 模型分配与预算
        </button>
        <button role="tab" aria-selected={sectionTab === 'personas'} className={`segmented-btn ${sectionTab === 'personas' ? 'active' : ''}`} onClick={() => setSectionTab('personas')}>
          🎭 人设管理
        </button>
        <button role="tab" aria-selected={sectionTab === 'web-search'} className={`segmented-btn ${sectionTab === 'web-search' ? 'active' : ''}`} onClick={() => setSectionTab('web-search')}>
          🌐 联网搜索
        </button>
        <button role="tab" aria-selected={sectionTab === 'admin'} className={`segmented-btn ${sectionTab === 'admin' ? 'active' : ''}`} onClick={() => setSectionTab('admin')}>
          🛡️ 管理员与报错
        </button>
        <button role="tab" aria-selected={sectionTab === 'canned'} className={`segmented-btn ${sectionTab === 'canned' ? 'active' : ''}`} onClick={() => setSectionTab('canned')}>
          ⚡ 固定回复
        </button>
        <button role="tab" aria-selected={sectionTab === 'work-partition'} className={`segmented-btn ${sectionTab === 'work-partition' ? 'active' : ''}`} onClick={() => setSectionTab('work-partition')}>
          💼 工作分区
        </button>
        <button role="tab" aria-selected={sectionTab === 'market'} className={`segmented-btn ${sectionTab === 'market' ? 'active' : ''}`} onClick={() => setSectionTab('market')}>
          📦 选用与管理扩展
        </button>
        <button role="tab" aria-selected={sectionTab === 'tools'} className={`segmented-btn ${sectionTab === 'tools' ? 'active' : ''}`} onClick={() => setSectionTab('tools')}>
          🧰 工具列表与开关
        </button>
      </div>

      {/* 子视图 1：跨平台汇总数据 + 已连接平台卡片网格 */}
      {sectionTab === 'overview' && (
        <>
          <div className="grid-4">
            <section className="f-card">
              <div className="caption">已添加平台</div>
              <div className="metric-val">{connectedPlatforms.length} 个</div>
            </section>
            <section className="f-card">
              <div className="caption">主对话模型</div>
              <div style={{ fontWeight: 700, fontSize: 15, marginTop: 6, wordBreak: 'break-all' }}>
                {config?.modelAssignments?.chat?.modelId || config?.api?.model || config?.llm?.model || '未分配'}
              </div>
            </section>
            <section className="f-card">
              <div className="caption">运行状态 / 活跃会话</div>
              <div className="metric-val">
                {consoleStatus
                  ? `${consoleStatus.orchestrator?.activeSessions ?? consoleStatus.sessions?.active ?? 0} 活跃`
                  : '待机'}
              </div>
              {consoleStatus && (
                <div className="caption" style={{ marginTop: 4 }}>
                  {connectedPlatforms.includes('qq') && consoleStatus.onebot
                    ? `OneBot：${consoleStatus.onebot.connected
                      ? ((consoleStatus.onebot.self?.userId || consoleStatus.onebot.self?.user_id)
                        ? `在线 (${consoleStatus.onebot.self.userId || consoleStatus.onebot.self.user_id})`
                        : '⚠️ 已连未验身/鉴权异常')
                      : '离线'}`
                    : (consoleStatus.paused ? '核心已暂停' : '核心运行中')}
                  {consoleStatus.incidents?.open ? ` · 未处置异常 ${consoleStatus.incidents.open}` : ''}
                </div>
              )}
            </section>
            <section className="f-card">
              <div className="caption">今日用量 / 预算</div>
              <div className="metric-val">
                {consoleStatus?.usage
                  ? `${Math.round((Number(consoleStatus.usage.totalTokens ?? consoleStatus.usage.todayTokens ?? consoleStatus.usage.tokens ?? 0)) / 1000)}k tok`
                  : '—'}
              </div>
              {(consoleStatus?.usage?.estimatedYuan != null || consoleStatus?.usage?.todayYuan != null) && (
                <div className="caption" style={{ marginTop: 4 }}>
                  今日估算 ¥{Number(consoleStatus.usage.estimatedYuan ?? consoleStatus.usage.todayYuan ?? 0).toFixed(2)}
                </div>
              )}
            </section>
          </div>

          <section className="f-card col">
            <div className="f-card-header">
              <h2 className="f-card-title">平台账号</h2>
              <span className="caption">本体可独立运行。各平台分别登录、设置权限和查看日志。</span>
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
                    onClick={() => openPlatform(pl.id, 'start')}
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
                <span className="caption">添加平台：</span>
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

          <div className="f-divider" />
          <div className="col" style={{ gap: 10 }}>
            <h3 className="f-card-title" style={{ margin: 0 }}>💰 每日费用预算与兜底模型</h3>
            <div className="grid-3" style={{ gap: 10 }}>
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={Boolean(config?.api?.budget?.enabled)}
                  onChange={(e) => {
                    const next = { ...config, api: { ...(config?.api || {}), budget: { ...(config?.api?.budget || {}), enabled: e.target.checked } } };
                    setConfig(next);
                    setDirty(true);
                  }}
                />
                <span>开启每日预算护栏</span>
              </label>
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">每日花费上限（元）</span>
                <input
                  className="f-input"
                  type="number"
                  step="0.5"
                  value={config?.api?.budget?.dailyYuan ?? 10}
                  onChange={(e) => {
                    const next = { ...config, api: { ...(config?.api || {}), budget: { ...(config?.api?.budget || {}), dailyYuan: Number(e.target.value) || 0 } } };
                    setConfig(next);
                    setDirty(true);
                  }}
                />
              </label>
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">超额动作</span>
                <select
                  className="f-select"
                  value={config?.api?.budget?.onExceed || 'degrade'}
                  onChange={(e) => {
                    const next = { ...config, api: { ...(config?.api || {}), budget: { ...(config?.api?.budget || {}), onExceed: e.target.value } } };
                    setConfig(next);
                    setDirty(true);
                  }}
                >
                  <option value="degrade">降级省流</option>
                  <option value="fallback">切换兜底模型</option>
                  <option value="block">当日暂停回复</option>
                </select>
              </label>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <input
                className="f-input"
                style={{ flex: 1 }}
                placeholder="主模型故障时的兜底模型名（可选，如 deepseek-chat）"
                value={config?.api?.fallbackModel || ''}
                onChange={(e) => {
                  const next = { ...config, api: { ...(config?.api || {}), fallbackModel: e.target.value } };
                  setConfig(next);
                  setDirty(true);
                }}
              />
              <button className="f-btn primary sm" disabled={busy} onClick={() => handleSaveConfig(config, '更新模型预算与兜底配置')}>保存预算与兜底</button>
            </div>
          </div>
        </section>
      )}

      {/* 子视图 2b：人设管理（9 套内置人设库 + 自定义人设正文） */}
      {sectionTab === 'personas' && (
        <section className="f-card col" style={{ gap: 12 }}>
          <div className="f-card-header">
            <div>
              <h2 className="f-card-title">🎭 人设管理与 9 套内置角色模板库</h2>
              <div className="caption">一键切换内置高质量角色卡，或直接精调本机器人的跨平台角色提示词</div>
            </div>
            <button className="f-btn primary sm" disabled={busy} onClick={() => handleSaveConfig(config, '保存人设配置')}>保存人设</button>
          </div>
          {builtinPersonas.length > 0 && (
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              {builtinPersonas.map((p) => (
                <button
                  key={p.id}
                  className={`f-btn sm ${(config?.persona?.templateId === p.id) ? 'primary' : 'subtle'}`}
                  onClick={() => {
                    const next = {
                      ...config,
                      persona: { ...(config?.persona || {}), templateId: p.id, botName: p.name, roleText: p.roleText || '' }
                    };
                    setConfig(next);
                    setDirty(true);
                    notify(`已套用内置人设「${p.name}」，点保存生效`);
                  }}
                >
                  {p.name}
                </button>
              ))}
            </div>
          )}
          <div className="grid-2" style={{ gap: 10 }}>
            <label className="col" style={{ gap: 4 }}>
              <span className="caption">角色对外称呼（botName）</span>
              <input
                className="f-input"
                value={config?.persona?.botName || ''}
                onChange={(e) => {
                  setConfig({ ...config, persona: { ...(config?.persona || {}), botName: e.target.value } });
                  setDirty(true);
                }}
              />
            </label>
            <label className="col" style={{ gap: 4 }}>
              <span className="caption">当前模板标识</span>
              <input className="f-input" readOnly value={config?.persona?.templateId || '自定义'} />
            </label>
          </div>
          <ToolQuickInsertBar
            peerId={peerId}
            botId={botId}
            config={config}
            onPickTool={(toolId) => {
              const targetField = activePromptRef.current === 'customRules' ? 'customRules' : 'roleText';
              const el = targetField === 'customRules' ? customRulesRef.current : roleTextRef.current;
              const cur = config?.persona?.[targetField] || '';
              insertTextAtCursor(el, cur, toolId, (nextText) => {
                setConfig((prev) => ({
                  ...prev,
                  persona: {
                    ...(prev?.persona || {}),
                    ...(targetField === 'roleText' ? { templateId: '' } : {}),
                    [targetField]: nextText
                  }
                }));
                setDirty(true);
              });
            }}
          />
          <label className="col" style={{ gap: 4 }}>
            <span className="caption">角色设定正文（roleText）</span>
            <textarea
              ref={roleTextRef}
              className="f-textarea"
              rows={10}
              value={config?.persona?.roleText || ''}
              onFocus={() => { activePromptRef.current = 'roleText'; }}
              onChange={(e) => {
                setConfig({ ...config, persona: { ...(config?.persona || {}), roleText: e.target.value } });
                setDirty(true);
              }}
              placeholder="在此编写或微调角色性格、说话风格与边界；需要引用工具时点击上方工具按钮即可直接插入光标处…"
            />
          </label>
          <label className="col" style={{ gap: 4 }}>
            <span className="caption">管理员附加规则（customRules，优先级高于普通人设）</span>
            <textarea
              ref={customRulesRef}
              className="f-textarea"
              rows={4}
              value={config?.persona?.customRules || ''}
              onFocus={() => { activePromptRef.current = 'customRules'; }}
              onChange={(e) => {
                setConfig({ ...config, persona: { ...(config?.persona || {}), customRules: e.target.value } });
                setDirty(true);
              }}
              placeholder="可选：全局生效的硬性约束，例如遇到特定场景必须调用某个工具…"
            />
          </label>
        </section>
      )}

      {/* 独立子视图：工具列表与自由开关（内置工具 + MCP 单个工具 + 插件单个工具，与 MCP/插件配置分离） */}
      {sectionTab === 'tools' && (
        <ToolsManagePanel
          mode="toggle"
          peerId={peerId}
          botId={botId}
          config={config}
          onSaveDisabled={async (nextDisabled, { persisted = false } = {}) => {
            const nextCfg = { ...config, tools: { ...(config?.tools || {}), disabled: nextDisabled } };
            setConfig(nextCfg);
            if (persisted) emitSettingSaved({ scope: 'bot-config', peerId, botId, tabId, summary: '更新工具开关', updatedAt: Date.now() });
            else await handleSaveConfig(nextCfg, '更新工具开关');
          }}
        />
      )}

      {/* 子视图 2c：联网搜索（默认免密免费搜索 + 付费引擎切换） */}
      {sectionTab === 'web-search' && (() => {
        const ws = config?.webSearch || { enabled: true, provider: 'free' };
        const updateWs = (patch) => {
          setConfig({ ...config, webSearch: { ...ws, ...patch } });
          setDirty(true);
        };
        return (
          <section className="f-card col" style={{ gap: 12 }}>
            <div className="f-card-header">
              <div>
                <h2 className="f-card-title">🌐 联网搜索（默认内置免密免费搜索）</h2>
                <div className="caption">开箱即用无需 API Key；如需更高质量的深度检索可按需切换 Tavily / Brave / 秘塔等付费引擎</div>
              </div>
              <button className="f-btn primary sm" disabled={busy} onClick={() => handleSaveConfig(config, '保存联网搜索配置')}>保存联网搜索</button>
            </div>
            <label className="row" style={{ gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={ws.enabled !== false} onChange={(e) => updateWs({ enabled: e.target.checked })} />
              <span>启用联网搜索能力</span>
            </label>
            <div className="grid-2" style={{ gap: 10 }}>
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">搜索引擎</span>
                <select className="f-select" value={ws.provider || 'free'} onChange={(e) => updateWs({ provider: e.target.value })}>
                  <option value="free">免密免费搜索（默认 · 无需 API Key）</option>
                  <option value="tavily">Tavily Search（需 Key）</option>
                  <option value="bocha">博查 Bocha（中文优化 · 需 Key）</option>
                  <option value="metaso">秘塔搜索 Metaso（需 Key）</option>
                  <option value="brave">Brave Search（需 Key）</option>
                  <option value="serper">Serper Google（需 Key）</option>
                  <option value="exa">Exa AI（需 Key）</option>
                  <option value="searxng">自建 SearXNG</option>
                </select>
              </label>
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">单次最多返回条数</span>
                <input className="f-input" type="number" min={1} max={10} value={ws.maxResults ?? 5} onChange={(e) => updateWs({ maxResults: Number(e.target.value) || 5 })} />
              </label>
            </div>
            {ws.provider && ws.provider !== 'free' && (
              <div className="grid-2" style={{ gap: 10 }}>
                <label className="col" style={{ gap: 4 }}>
                  <span className="caption">搜索引擎 API Key（仅写不回显）</span>
                  <input className="f-input" type="password" placeholder="留空保持已保存的 Key" value={ws.apiKey || ''} onChange={(e) => updateWs({ apiKey: e.target.value })} />
                </label>
                <label className="col" style={{ gap: 4 }}>
                  <span className="caption">自定义接口地址（可选 / SearXNG 必填）</span>
                  <input className="f-input" placeholder="如 https://searx.example.com" value={ws.baseUrl || ''} onChange={(e) => updateWs({ baseUrl: e.target.value })} />
                </label>
              </div>
            )}
          </section>
        );
      })()}

      {/* 子视图 3：跨平台管理员账号库与报错分流（Q10 / Q11） */}
      {sectionTab === 'admin' && (() => {
        const adminCfg = config?.admin || {};
        const accounts = Array.isArray(adminCfg.accounts) && adminCfg.accounts.length
          ? adminCfg.accounts
          : (adminCfg.ownerUin ? [{ id: `adm_qq_${adminCfg.ownerUin}`, platform: 'qq', accountId: adminCfg.ownerUin, label: '主管理员', primary: true }] : []);
        const sendErrorsToAdmin = adminCfg.sendErrorsToAdmin === true;
        const receiver = adminCfg.errorReceiver || { platform: 'qq', accountId: '' };

        const saveAdmin = (nextAdmin, msg) => {
          const qqPrimary = (nextAdmin.accounts || []).find((a) => a.platform === 'qq' && a.primary)
            || (nextAdmin.accounts || []).find((a) => a.platform === 'qq');
          const next = {
            ...config,
            admin: {
              ...adminCfg,
              ...nextAdmin,
              ownerUin: qqPrimary?.accountId || ''
            }
          };
          setConfig(next);
          handleSaveConfig(next, msg);
        };

        return (
          <div className="col" style={{ gap: 14 }}>
            <section className="f-card col">
              <div className="f-card-header">
                <div>
                  <h2 className="f-card-title">🛡️ 跨平台管理员账号库（归属机器人本体）</h2>
                  <div className="caption">登记管理员在 QQ / B站 / 抖音等各平台的账号，机器人在所有平台聊天与权限判定中统一识别</div>
                </div>
              </div>
              {accounts.length === 0 ? (
                <div className="caption">尚未登记管理员账号。</div>
              ) : (
                <div className="col" style={{ gap: 8 }}>
                  {accounts.map((acc, idx) => (
                    <div key={acc.id || `${acc.platform}:${acc.accountId}`} className="f-list-row row-between">
                      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
                        <span className="f-pill">{acc.platform === 'bilibili' ? 'B站' : acc.platform === 'douyin' ? '抖音' : acc.platform === 'qq' ? 'QQ' : '其他'}</span>
                        <strong>{acc.accountId}</strong>
                        {acc.label && <span className="caption">备注：{acc.label}</span>}
                        {acc.primary && <span className="f-pill ok">主账号</span>}
                      </div>
                      <button
                        className="f-btn danger sm"
                        disabled={busy}
                        onClick={() => {
                          const nextAccs = accounts.filter((_, i) => i !== idx);
                          saveAdmin({ accounts: nextAccs }, '删除管理员账号');
                        }}
                      >删除</button>
                    </div>
                  ))}
                </div>
              )}

              <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                <select className="f-select" style={{ width: 120 }} value={newAdmin.platform} onChange={(e) => setNewAdmin({ ...newAdmin, platform: e.target.value })}>
                  <option value="qq">QQ</option>
                  <option value="bilibili">B站</option>
                  <option value="douyin">抖音</option>
                  <option value="other">其他</option>
                </select>
                <input
                  className="f-input"
                  style={{ width: 200 }}
                  placeholder="账号 ID（QQ号 / B站UID 等）"
                  value={newAdmin.accountId}
                  onChange={(e) => setNewAdmin({ ...newAdmin, accountId: e.target.value })}
                />
                <input
                  className="f-input"
                  style={{ width: 160 }}
                  placeholder="备注（可选）"
                  value={newAdmin.label}
                  onChange={(e) => setNewAdmin({ ...newAdmin, label: e.target.value })}
                />
                <button
                  className="f-btn primary sm"
                  disabled={busy}
                  onClick={() => {
                    const aid = newAdmin.accountId.trim();
                    if (!aid) return notify('请填写账号 ID');
                    if (newAdmin.platform === 'qq' && !/^\d{5,15}$/.test(aid)) return notify('QQ 号必须为 5-15 位数字');
                    const nextAccs = [
                      ...accounts.filter((a) => !(a.platform === newAdmin.platform && a.accountId === aid)),
                      { id: `adm_${newAdmin.platform}_${aid}`, platform: newAdmin.platform, accountId: aid, label: newAdmin.label.trim(), primary: true }
                    ];
                    setNewAdmin({ platform: 'qq', accountId: '', label: '', primary: true });
                    saveAdmin({ accounts: nextAccs }, `添加管理员 ${newAdmin.platform}:${aid}`);
                  }}
                >+ 添加管理员</button>
              </div>
            </section>

            <section className="f-card col">
              <div className="f-card-header">
                <div>
                  <h2 className="f-card-title">🔕 报错私聊分流设置（默认静默，不打扰私聊）</h2>
                  <div className="caption">关闭「向管理员发送报错」且独立接收账号留空时，所有技术报错仅落监测中心，不再往私聊刷屏</div>
                </div>
              </div>
              <label className="row" style={{ gap: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={sendErrorsToAdmin}
                  disabled={busy}
                  onChange={(e) => saveAdmin({ sendErrorsToAdmin: e.target.checked }, e.target.checked ? '开启向管理员发送报错' : '关闭向管理员发送报错')}
                />
                <span>向管理员账号私聊发送技术报错（默认关闭）</span>
              </label>

              <div className="col" style={{ gap: 6, marginTop: 10 }}>
                <div className="caption">独立报错接收账号（可选 · 支持跨平台汇总，例如指定一个 QQ 或 B站号集中接收全部平台报错）：</div>
                <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <select
                    className="f-select"
                    style={{ width: 130 }}
                    value={receiver.platform || 'qq'}
                    onChange={(e) => {
                      const next = { ...config, admin: { ...adminCfg, errorReceiver: { ...receiver, platform: e.target.value } } };
                      setConfig(next);
                      setDirty(true);
                    }}
                  >
                    <option value="qq">QQ</option>
                    <option value="bilibili">B站</option>
                    <option value="douyin">抖音</option>
                    <option value="other">其他</option>
                  </select>
                  <input
                    className="f-input"
                    style={{ width: 240 }}
                    placeholder="接收报错的账号 ID（留空则静默）"
                    value={receiver.accountId || ''}
                    onChange={(e) => {
                      const next = { ...config, admin: { ...adminCfg, errorReceiver: { ...receiver, accountId: e.target.value } } };
                      setConfig(next);
                      setDirty(true);
                    }}
                  />
                  <button
                    className="f-btn primary sm"
                    disabled={busy}
                    onClick={() => saveAdmin({ errorReceiver: { platform: receiver.platform || 'qq', accountId: (receiver.accountId || '').trim() } }, '保存报错接收账号')}
                  >保存接收账号</button>
                  {receiver.accountId && (
                    <button
                      className="f-btn sm"
                      disabled={busy}
                      onClick={() => saveAdmin({ errorReceiver: { platform: 'qq', accountId: '' } }, '清空报错接收账号（静默）')}
                    >清空（完全静默）</button>
                  )}
                </div>
              </div>
            </section>
          </div>
        );
      })()}

      {/* 子视图 4：固定回复规则管理（Q12 / Q13） */}
      {sectionTab === 'canned' && (() => {
        const cannedCfg = config?.cannedReplies || { enabled: true, rules: [] };
        const rules = Array.isArray(cannedCfg.rules) ? cannedCfg.rules : [];

        const saveCanned = (nextCanned, msg) => {
          const next = { ...config, cannedReplies: { ...cannedCfg, ...nextCanned } };
          setConfig(next);
          handleSaveConfig(next, msg);
        };

        const runDryTest = async () => {
          try {
            const res = await callPeerConsole(peerId, `api/canned-replies/test?botId=${encodeURIComponent(bot.id)}`, {
              method: 'POST',
              body: testInput
            });
            setTestResult(res);
          } catch (err) {
            setTestResult({ ok: false, error: err.message });
          }
        };

        return (
          <div className="col" style={{ gap: 14 }}>
            <section className="f-card col">
              <div className="f-card-header">
                <div>
                  <h2 className="f-card-title">⚡ 自动固定回复机（零同步模型唤醒 + 双库落盘）</h2>
                  <div className="caption">命中触发词后直接由自动回复机发出，不消耗模型 Token；同时写入消息库与长期记忆库，后续聊起时机器人可见</div>
                </div>
                <label className="row" style={{ gap: 6, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={cannedCfg.enabled !== false}
                    disabled={busy}
                    onChange={(e) => saveCanned({ enabled: e.target.checked }, e.target.checked ? '启用固定回复' : '停用固定回复')}
                  />
                  <span>启用总开关</span>
                </label>
              </div>

              {rules.length === 0 ? (
                <div className="caption">暂无固定回复规则，可在下方新增。</div>
              ) : (
                <div className="col" style={{ gap: 8 }}>
                  {rules.map((r, idx) => (
                    <div key={r.id || idx} className="f-list-row row-between" style={{ alignItems: 'flex-start' }}>
                      <div className="col" style={{ gap: 4 }}>
                        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                          <strong>{r.name || `规则 #${idx + 1}`}</strong>
                          <span className="f-pill">{r.platform || 'qq'}</span>
                          <span className="f-pill">{r.exactMatch ? '精确匹配' : '包含匹配'}</span>
                          {r.requireAt !== false && <span className="f-pill">群需@</span>}
                          {r.allowPrivate && <span className="f-pill">含私聊</span>}
                          {r.onlyAdmin && <span className="f-pill warn">仅管理员</span>}
                          {r.maskInMemory && <span className="f-pill">记忆脱敏</span>}
                        </div>
                        <div className="caption">触发词：{(r.triggers || []).join(' / ')}</div>
                        <div className="caption" style={{ whiteSpace: 'pre-wrap' }}>回复：{(r.replies || []).join('\n')}</div>
                      </div>
                      <button
                        className="f-btn danger sm"
                        disabled={busy}
                        onClick={() => saveCanned({ rules: rules.filter((_, i) => i !== idx) }, `删除规则「${r.name || idx + 1}」`)}
                      >删除</button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="f-card col">
              <h3 className="f-card-title">+ 新增固定回复规则</h3>
              <div className="grid-2" style={{ gap: 10 }}>
                <input className="f-input" placeholder="规则名称（如 群规 / 指令清单）" value={newRule.name} onChange={(e) => setNewRule({ ...newRule, name: e.target.value })} />
                <select className="f-select" value={newRule.platform} onChange={(e) => setNewRule({ ...newRule, platform: e.target.value })}>
                  <option value="qq">适用平台：QQ（默认）</option>
                  <option value="all">适用平台：全部平台</option>
                  <option value="bilibili">适用平台：B站</option>
                  <option value="douyin">适用平台：抖音</option>
                </select>
                <input className="f-input" placeholder="触发词（逗号分隔，如 指令,菜单,help）" value={newRule.triggers} onChange={(e) => setNewRule({ ...newRule, triggers: e.target.value })} />
                <select className="f-select" value={newRule.dynamic} onChange={(e) => setNewRule({ ...newRule, dynamic: e.target.value })}>
                  <option value="">静态固定文本</option>
                  <option value="commands">动态模板：指令清单 ({'{commands}'})</option>
                  <option value="intimacy">动态模板：查亲密度 ({'{score}/{tier}'})</option>
                </select>
              </div>
              <textarea
                className="f-input"
                rows={3}
                placeholder="固定回复正文（每行将按一条消息依次发出）"
                value={newRule.replies}
                onChange={(e) => setNewRule({ ...newRule, replies: e.target.value })}
              />
              <div className="row" style={{ gap: 14, flexWrap: 'wrap' }}>
                <label className="row" style={{ gap: 4 }}><input type="checkbox" checked={newRule.exactMatch} onChange={(e) => setNewRule({ ...newRule, exactMatch: e.target.checked })} /> 精确匹配</label>
                <label className="row" style={{ gap: 4 }}><input type="checkbox" checked={newRule.requireAt} onChange={(e) => setNewRule({ ...newRule, requireAt: e.target.checked })} /> 群聊需 @</label>
                <label className="row" style={{ gap: 4 }}><input type="checkbox" checked={newRule.allowPrivate} onChange={(e) => setNewRule({ ...newRule, allowPrivate: e.target.checked })} /> 允许私聊</label>
                <label className="row" style={{ gap: 4 }}><input type="checkbox" checked={newRule.onlyAdmin} onChange={(e) => setNewRule({ ...newRule, onlyAdmin: e.target.checked })} /> 仅管理员</label>
                <label className="row" style={{ gap: 4 }}><input type="checkbox" checked={newRule.maskInMemory} onChange={(e) => setNewRule({ ...newRule, maskInMemory: e.target.checked })} /> 记忆中脱敏占位</label>
                <button
                  className="f-btn primary sm"
                  disabled={busy}
                  onClick={() => {
                    const triggers = newRule.triggers.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
                    const replies = newRule.replies.split('\n').map((s) => s.trim()).filter(Boolean);
                    if (!triggers.length || !replies.length) return notify('触发词与回复正文均不能为空');
                    const item = {
                      id: `rule-${Date.now()}`,
                      name: newRule.name.trim() || triggers[0],
                      enabled: true,
                      platform: newRule.platform,
                      triggers,
                      replies,
                      exactMatch: newRule.exactMatch,
                      requireAt: newRule.requireAt,
                      allowPrivate: newRule.allowPrivate,
                      onlyAdmin: newRule.onlyAdmin,
                      maskInMemory: newRule.maskInMemory,
                      chatCooldownMs: Math.max(0, Number(newRule.chatCooldownSec) || 0) * 1000,
                      ...(newRule.dynamic ? { dynamic: newRule.dynamic } : {})
                    };
                    setNewRule({ name: '', platform: 'qq', triggers: '', replies: '', exactMatch: false, requireAt: true, allowPrivate: false, onlyAdmin: false, maskInMemory: false, dynamic: '', chatCooldownSec: 120 });
                    saveCanned({ rules: [...rules, item] }, `新增固定回复「${item.name}」`);
                  }}
                >保存规则</button>
              </div>
            </section>

            <section className="f-card col">
              <h3 className="f-card-title">🧪 在线触发试跑（不发消息、不写库）</h3>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <select className="f-select" style={{ width: 110 }} value={testInput.platform || 'qq'} onChange={(e) => setTestInput({ ...testInput, platform: e.target.value })}>
                  <option value="qq">QQ</option>
                  <option value="bilibili">bilibili</option>
                  <option value="douyin">抖音</option>
                </select>
                <input className="f-input" style={{ flex: 1, minWidth: 200 }} placeholder="模拟收到的消息内容，如：指令" value={testInput.text} onChange={(e) => setTestInput({ ...testInput, text: e.target.value })} />
                <select className="f-select" style={{ width: 110 }} value={testInput.kind} onChange={(e) => setTestInput({ ...testInput, kind: e.target.value })}>
                  <option value="group">群聊 / 公开</option>
                  <option value="private">私聊</option>
                </select>
                <label className="row" style={{ gap: 4 }}><input type="checkbox" checked={testInput.mentionsSelf} onChange={(e) => setTestInput({ ...testInput, mentionsSelf: e.target.checked })} /> 已 @ 机器人</label>
                <button className="f-btn sm" onClick={runDryTest}>试跑匹配</button>
              </div>
              {testResult && (
                <div className="caption" style={{ marginTop: 6 }}>
                  {testResult.error
                    ? `试跑失败（请确认机器人核心已启动）：${testResult.error}`
                    : testResult.matched
                      ? `✅ 命中规则「${testResult.ruleName}」，将自动回复：${(testResult.replies || []).join(' | ')}`
                      : '⚪ 未命中任何固定回复规则（将交给模型正常处理）'}
                </div>
              )}
            </section>
          </div>
        );
      })()}

      {/* 子视图 5：桌面工作助手隔离分区设置（Q16） */}
      {sectionTab === 'work-partition' && (() => {
        const wp = config?.workPartition || { enabled: false, memoryWriteEnabled: false, kbWriteEnabled: false, retentionDays: 90 };
        const enabled = wp.enabled === true;
        const saveWp = (patch, msg) => {
          const nextWp = { ...wp, ...patch };
          if (!nextWp.enabled) {
            nextWp.memoryWriteEnabled = false;
            nextWp.kbWriteEnabled = false;
          }
          const next = { ...config, workPartition: nextWp };
          setConfig(next);
          handleSaveConfig(next, msg);
        };
        return (
          <section className="f-card col" style={{ gap: 14 }}>
            <div className="f-card-header">
              <div>
                <h2 className="f-card-title">💼 桌面工作助手隔离分区（单向严格隔离）</h2>
                <div className="caption">为本地 OpenAI 模型网关（DSH / Cursor 等外部 Agent）提供独立的工作记忆与工作知识库分区</div>
              </div>
              <label className="row" style={{ gap: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={enabled}
                  disabled={busy}
                  onChange={(e) => saveWp({ enabled: e.target.checked, memoryWriteEnabled: e.target.checked ? true : false }, e.target.checked ? '开启工作助手隔离分区' : '关闭工作助手隔离分区')}
                />
                <strong>{enabled ? '已开启工作分区' : '已关闭（锁定状态）'}</strong>
              </label>
            </div>

            <div className="f-card" style={{ background: 'var(--colorNeutralBackground2)' }}>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>🔒 严格单向可见性规则</div>
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, lineHeight: 1.7 }}>
                <li><strong>桌面工作助手网关</strong>：可读机器人全部通用知识库 + 群/私聊记忆 + 工作分区；新产生的工作记忆仅写入本隔离分区。</li>
                <li><strong>所有群聊 &amp; 非管理员私聊</strong>：<strong>绝对不可见</strong>工作分区中的任何记忆或知识库条目，杜绝工作信息泄露到群里。</li>
                <li><strong>跨平台管理员私聊（特例放行）</strong>：在「管理员与报错分流」登记的任一平台管理员与机器人私聊时，<strong>允许读取</strong>工作分区记忆与工作知识库。</li>
              </ul>
            </div>

            <div className="col" style={{ gap: 10, opacity: enabled ? 1 : 0.55 }}>
              <label className="row" style={{ gap: 8 }}>
                <input
                  type="checkbox"
                  disabled={!enabled || busy}
                  checked={enabled && wp.memoryWriteEnabled === true}
                  onChange={(e) => saveWp({ memoryWriteEnabled: e.target.checked }, '更新工作记忆写入开关')}
                />
                <span>允许桌面工作助手将对话写入工作记忆分区（自动过滤工具调用 JSON 噪音）</span>
              </label>
              <label className="row" style={{ gap: 8 }}>
                <input
                  type="checkbox"
                  disabled={!enabled || busy}
                  checked={enabled && wp.kbWriteEnabled === true}
                  onChange={(e) => saveWp({ kbWriteEnabled: e.target.checked }, '更新工作知识库开关')}
                />
                <span>启用工作专属知识库分区（可在知识库中为资料勾选「工作分区」）</span>
              </label>
              <div className="row" style={{ gap: 8 }}>
                <span className="caption">工作记忆保留天数（0 = 永久保留）：</span>
                <input
                  className="f-input"
                  type="number"
                  min={0}
                  max={3650}
                  style={{ width: 110 }}
                  disabled={!enabled || busy}
                  value={wp.retentionDays ?? 90}
                  onChange={(e) => {
                    setConfig({ ...config, workPartition: { ...wp, retentionDays: Math.max(0, Number(e.target.value) || 0) } });
                    setDirty(true);
                  }}
                />
                <button className="f-btn sm" disabled={!enabled || busy} onClick={() => saveWp({ retentionDays: wp.retentionDays ?? 90 }, '保存工作分区保留天数')}>保存天数</button>
              </div>
            </div>
          </section>
        );
      })()}

      {/* 子视图 6：插件 / 技能 / MCP 市场（Q17 / Q18） */}
      {sectionTab === 'market' && (
        <MarketPage peerId={peerId} botId={bot.id} botName={bot.name || bot.id} hasDraft={dirty}
          libraryCoreId={localBuiltin || pairedBuiltin ? bot.coreId : ''} onOpenExtensions={onOpenExtensions} tabId={tabId} onChanged={() => {
          emitSettingSaved({ scope: 'bot-config', peerId, botId, tabId, summary: '更新扩展', updatedAt: Date.now() });
          return refresh(false);
        }} />
      )}

      {/* 子视图 1.5：机器人本体 6 卡独立运行看板（零 QQ 登录依赖，Q9） */}
      {sectionTab === 'chat' && (localBuiltin ? (
        <DesktopChat key={JSON.stringify([botId, bot.coreId, bot.runtime?.agent?.pid])} botId={botId} name={bot.name || botId} />
      ) : <div className="f-card" role="status">请切回本机的内置机器人。远控配对、WSL 转发和外部核心不提供本机主人聊天权限。</div>)}

      {sectionTab === 'core-dashboard' && (
        <BotCoreDashboardPanel
          peerId={peerId}
          botId={bot.id}
          botName={bot.name || bot.id}
          onJumpTab={(t) => setSectionTab(t === 'persona' ? 'personas' : (t === 'work' ? 'work-partition' : t))}
          onStartCore={() => runAction('启动机器人本体核心', () => callPeerRpc(peerId, 'container.start', { botId: bot.id }))}
          onNotify={notify}
        />
      )}

      {sectionTab === 'global-config' && <ConfigEditor
        schema={schema} config={config} peerId={peerId} botId={botId}
        title="全部配置" initialQuery={initialQuery} onNavigate={navigateSetting}
        subtitle="按分组浏览，或按 Ctrl+F 跨组查找。平台账号、模型和知识库在各自专页管理。"
        onChange={(next) => { setConfig(next); setDirty(true); }}
        saving={busy}
        onSave={() => handleSaveConfig(config, '保存机器人配置')}
      />}

      {sectionTab === 'core-settings' && (() => {
        const coreRt = config?.core?.runtime || config?.runtime || {};
        const rtMode = coreRt.mode || config?.runtime?.mode || 'active';
        const autoStartCore = coreRt.autoStart !== false;
        const incCfg = config?.core?.incidents || config?.incidentPilot || {};
        const incEnabled = incCfg.enabled !== false;
        const coreRunningNow = Boolean(consoleStatus || bot?.runtime?.agent?.running);
        const saveCorePatch = (patch, label) => handleSaveConfig({ ...config, ...patch }, label);
        return (
        <div className="col" style={{ gap: 12 }}>
          {/* 全局设置第一项（Q3 + Q10 拍板）：机器人本体运行开关、核心设置与本体看板入口 */}
          <section className="f-card col accent-border" style={{ gap: 12 }}>
            <div className="f-card-header" style={{ flexWrap: 'wrap', gap: 8 }}>
              <div>
                <h2 className="f-card-title">🧠 机器人本体运行开关与核心设置</h2>
                <div className="caption">
                  本体可独立运行，无需登录任何平台。启动后可查看心情、记忆和知识库，使用本地模型网关。
                </div>
              </div>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                <span className={`f-pill ${coreRunningNow ? 'ok' : 'warn'}`}>
                  {coreRunningNow ? '🟢 核心运行中' : '⚪ 核心未启动'}
                </span>
                <button className="f-btn sm" onClick={() => setSectionTab('core-dashboard')}>📊 打开本体运行看板 →</button>
              </div>
            </div>

            <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              {!coreRunningNow ? (
                <button
                  className="f-btn primary"
                  disabled={busy}
                  onClick={() => runAction('启动机器人本体核心', () => callPeerRpc(peerId, 'container.start', { botId: bot.id }))}
                >
                  ▶ 启动机器人核心（不拉起 QQ）
                </button>
              ) : (
                <>
                  <button
                    className="f-btn sm"
                    disabled={busy}
                    onClick={() => runAction('重启机器人本体核心', () => callPeerRpc(peerId, 'container.restartAgent', { botId: bot.id }))}
                  >
                    ↻ 重启核心
                  </button>
                  <button
                    className="f-btn danger sm"
                    disabled={busy}
                    onClick={() => setStopCoreModalOpen(true)}
                  >
                    ⏹ 停止机器人核心
                  </button>
                </>
              )}
              <label className="row" style={{ gap: 6, alignItems: 'center', marginLeft: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={autoStartCore}
                  disabled={busy}
                  onChange={(e) => {
                    const v = e.target.checked;
                    const nextRt = { ...coreRt, autoStart: v };
                    saveCorePatch({ core: { ...(config?.core || {}), runtime: nextRt }, runtime: { ...(config?.runtime || {}), ...nextRt } }, v ? '开启随软件自启核心' : '关闭随软件自启核心');
                  }}
                />
                <span style={{ fontSize: 13 }}>随软件启动自动拉起核心（不自动登录 QQ）</span>
              </label>
            </div>

            <div className="grid-2" style={{ gap: 10 }}>
              <div className="f-list-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                <strong style={{ fontSize: 13 }}>全局运行模式（runtime.mode）</strong>
                <div className="row" style={{ gap: 6 }}>
                  <button
                    className={`f-btn sm ${rtMode === 'active' ? 'primary' : ''}`}
                    disabled={busy}
                    onClick={() => {
                      const nextRt = { ...coreRt, mode: 'active' };
                      saveCorePatch({ core: { ...(config?.core || {}), runtime: nextRt }, runtime: { ...(config?.runtime || {}), mode: 'active' } }, '切换为主动回复模式');
                    }}
                  >
                    主动模式 (active)
                  </button>
                  <button
                    className={`f-btn sm ${rtMode === 'observe' ? 'primary' : ''}`}
                    disabled={busy}
                    onClick={() => {
                      const nextRt = { ...coreRt, mode: 'observe' };
                      saveCorePatch({ core: { ...(config?.core || {}), runtime: nextRt }, runtime: { ...(config?.runtime || {}), mode: 'observe' } }, '切换为只看静默模式');
                    }}
                  >
                    仅观察模式 (observe)
                  </button>
                </div>
                <div className="caption">主动模式正常回复与互动；仅观察模式照常记录上下文与心情，但绝不对外发言。</div>
              </div>

              <div className="f-list-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                <strong style={{ fontSize: 13 }}>异常事件报告（incidentPilot · 已移回本体）</strong>
                <label className="row" style={{ gap: 8, alignItems: 'center', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={incEnabled}
                    disabled={busy}
                    onChange={(e) => {
                      const nextInc = { ...incCfg, enabled: e.target.checked };
                      saveCorePatch({ core: { ...(config?.core || {}), incidents: nextInc }, incidentPilot: nextInc }, e.target.checked ? '启用异常事件报告' : '关闭异常事件报告');
                    }}
                  />
                  <span style={{ fontSize: 13 }}>记录全栈异常（核心 / LLM / 记忆 / 多平台）至监测中心</span>
                </label>
                <div className="caption">仅收敛在监测中心与本体看板中展示，绝不私聊刷屏打扰管理员。</div>
              </div>
            </div>
          </section>

          <section className="f-card row-between" style={{ padding: '12px 16px' }}>
            <div>
              <strong>一键恢复推荐默认行为与防风控基线</strong>
              <div className="caption">仅重置发信保护、防风控节拍、拟人化、情绪、记忆与主动发言为推荐默认值，绝不清除你的模型 Key、白名单、人设与管理员账号库。</div>
            </div>
            <button
              className="f-btn sm"
              disabled={busy}
              onClick={async () => {
                if (!window.confirm('确认将当前机器人的行为与防风控参数恢复为推荐默认值？（模型 Key、白名单、人设与管理员库会完整保留）')) return;
                setBusy(true);
                try {
                  await callPeerConsole(peerId, `api/config/reset-defaults?botId=${encodeURIComponent(botId)}`, {
                    method: 'POST',
                    body: { scope: 'behavior' }
                  });
                  await refresh(true);
                  notify('已恢复推荐默认行为设置（已完整保留模型 Key / 白名单 / 人设 / 管理员库）');
                } catch (err) {
                  notify(`恢复默认失败：${err.message}`);
                } finally {
                  setBusy(false);
                }
              }}
            >
              ↺ 一键恢复默认设置
            </button>
          </section>
        </div>
        );
      })()}

      {/* 关闭机器人核心时的二选一联动弹窗（Q10 拍板） */}
      {stopCoreModalOpen && (
        <div className="f-backdrop" onClick={() => setStopCoreModalOpen(false)} role="dialog" aria-modal="true" aria-label="停止机器人核心">
          <div className="f-dialog" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
            <div className="f-card-header">
              <h2 className="f-card-title">⏹ 停止机器人核心</h2>
              <button className="f-btn sm" onClick={() => setStopCoreModalOpen(false)}>取消</button>
            </div>
            <div className="caption" style={{ marginBottom: 14, lineHeight: 1.6 }}>
              停止核心后，已在线的社交平台将暂时失去 AI 回复能力。请选择操作方式：
            </div>
            <div className="col" style={{ gap: 8 }}>
              <button
                className="f-btn primary"
                disabled={busy}
                onClick={async () => {
                  setStopCoreModalOpen(false);
                  await runAction('仅停止机器人核心（平台保持挂机）', () => callPeerRpc(peerId, 'container.stopAgent', { botId: bot.id }));
                }}
              >
                仅停核心（QQ / B 站等平台保持在线挂机）
              </button>
              <button
                className="f-btn danger"
                disabled={busy}
                onClick={async () => {
                  setStopCoreModalOpen(false);
                  await handleStopAll();
                }}
              >
                核心与已运行平台全部停止
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
