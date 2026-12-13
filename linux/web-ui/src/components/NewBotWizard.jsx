import React, { useEffect, useMemo, useRef, useState } from 'react';
import { apiJson, callPeerRpc, osBadge } from '../api.js';
import { emitSettingSaved } from '../utils/tabSync.js';
import { ToolQuickInsertBar, insertTextAtCursor } from './ToolsManagePanel.jsx';

const PERSONA_PRESETS = [
  { id: 'warm', label: '元气日常伙伴', roleText: '你是一个自然、真诚、有点小幽默的日常聊天伙伴，说话简短口语化，不端着也不说教。' },
  { id: 'quiet', label: '安静吐槽群友', roleText: '你是群里平时话不多但句句在点上的老朋友，偶尔接茬吐槽，回复精炼自然。' },
  { id: 'study', label: '学习效率助手', roleText: '你是一个清晰务实的学习与编程伙伴，优先直接给可执行结论，不废话。' },
  { id: 'custom', label: '自定义空白人设', roleText: '' }
];

/**
 * 自适应不同设备的「一键部署机器人」向导（对齐 Q2-4 / Q3-2 / Q3-6）：
 * - 按所选目标设备（本机 Windows / 本机 Linux / 本机 WSL2 / 远端 Linux / 远端 Android）自动切换环境检测与前置步骤；
 * - 统一从「本控制台模型库」挑选主对话 LLM 模型（支持一键跳转模型库先配渠道）。
 */
export default function NewBotWizard({ peers = [], defaultTargetPeerId, tabId, onCreated, onOpenDeploy, onOpenModels, onClose }) {
  const selectablePeers = (peers || []).filter((p) => p.connected);
  const initialTarget = selectablePeers.find((p) => p.peerId === defaultTargetPeerId)?.peerId
    || selectablePeers.find((p) => p.peerId === 'local')?.peerId
    || selectablePeers[0]?.peerId
    || 'local';

  const [targetPeerId, setTargetPeerId] = useState(initialTarget);
  const [peerEnv, setPeerEnv] = useState(null);
  const [envLoading, setEnvLoading] = useState(false);
  const [envActionMsg, setEnvActionMsg] = useState('');

  const [library, setLibrary] = useState(null);
  const [selectedModelKey, setSelectedModelKey] = useState(''); // `${channelId}::${modelId}`

  const [name, setName] = useState('小鲸新伙伴');
  const [presetId, setPresetId] = useState('warm');
  const [roleText, setRoleText] = useState(PERSONA_PRESETS[0].roleText);
  const roleTextRef = useRef(null);
  const [behaviorPresets, setBehaviorPresets] = useState([]);
  const [builtinPersonas, setBuiltinPersonas] = useState([]);
  const [behaviorPreset, setBehaviorPreset] = useState('daily-balanced');
  const [allowGroupsText, setAllowGroupsText] = useState('');
  const [platforms, setPlatforms] = useState(['qq']);
  const [creating, setCreating] = useState(false);
  const [createdBot, setCreatedBot] = useState(null);
  const [testMsgStatus, setTestMsgStatus] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    apiJson('/api/host/presets').then((r) => {
      if (Array.isArray(r?.presets)) setBehaviorPresets(r.presets);
      if (Array.isArray(r?.personas) && r.personas.length) setBuiltinPersonas(r.personas);
    }).catch(() => {});
  }, []);

  const selectedPeer = peers.find((p) => p.peerId === targetPeerId) || selectablePeers[0];
  const targetKind = (() => {
    if (!selectedPeer) return 'local-windows';
    if (selectedPeer.peerId === 'local-wsl2') return 'local-wsl2';
    if (selectedPeer.peerId === 'local') return (selectedPeer.os || '').toLowerCase() === 'windows' ? 'local-windows' : 'local-linux';
    if ((selectedPeer.os || '').toLowerCase() === 'android') return 'remote-android';
    return 'remote-linux';
  })();

  // 读取本控制台模型库（Q3-2：从本控制台建的机器人默认采用本控制台储存的模型库）
  useEffect(() => {
    apiJson('/api/model-library?peerId=local').then((res) => {
      setLibrary(res.library || null);
      const llmOpts = [];
      for (const ch of res.library?.channels || []) {
        if (ch.enabled === false) continue;
        for (const m of ch.models || []) {
          if (m.category === 'llm' && m.enabled !== false) {
            llmOpts.push(`${ch.id}::${m.id}`);
          }
        }
      }
      if (llmOpts.length && !selectedModelKey) setSelectedModelKey(llmOpts[0]);
    }).catch(() => {});
  }, []);

  // 按所选目标设备自动做环境体检
  const probeTargetEnv = async (pid) => {
    setEnvLoading(true);
    setEnvActionMsg('');
    try {
      const snap = await callPeerRpc(pid, 'system.snapshot', {});
      const cores = snap?.cores || (() => { try { return JSON.parse(snap?.botsJson || '{}')?.coreInstances || []; } catch { return []; } })();
      const freeCores = cores.filter((c) => !c.ownerId).length;
      setPeerEnv({
        ok: true,
        envReady: Boolean(snap?.setupEnv !== false),
        qqReady: Boolean(snap?.setupQq || snap?.qqClient?.ready),
        qqVersion: snap?.qqClientVersion || snap?.qqClient?.version || '',
        freeCores,
        totalCores: cores.length
      });
    } catch (err) {
      setPeerEnv({ ok: false, error: err.message });
    } finally {
      setEnvLoading(false);
    }
  };

  useEffect(() => {
    if (targetPeerId) probeTargetEnv(targetPeerId);
  }, [targetPeerId]);

  const llmChoices = useMemo(() => {
    const out = [];
    for (const ch of library?.channels || []) {
      if (ch.enabled === false) continue;
      for (const m of ch.models || []) {
        if (m.category === 'llm' && m.enabled !== false) {
          out.push({
            key: `${ch.id}::${m.id}`,
            channelId: ch.id,
            channelName: ch.name,
            kind: ch.kind,
            isLoopback: ch.isLoopback,
            modelId: m.id,
            tags: m.tags || []
          });
        }
      }
    }
    return out;
  }, [library]);

  const activeChoice = llmChoices.find((x) => x.key === selectedModelKey) || null;
  const loopbackWarn = activeChoice?.isLoopback && targetPeerId !== 'local';

  // Q4 拍板：允许 0 平台纯本体机器人（专供本地模型网关 / 未来 App 内直聊）
  const togglePlatform = (p) => {
    setPlatforms((cur) => (cur.includes(p) ? cur.filter((x) => x !== p) : [...cur, p]));
  };

  const runEnvPrep = async (label, fn) => {
    setEnvLoading(true);
    setEnvActionMsg(`正在${label}…`);
    try {
      await fn();
      setEnvActionMsg(`✅ ${label}已完成`);
      await probeTargetEnv(targetPeerId);
    } catch (err) {
      setEnvActionMsg(`❌ ${label}失败：${err.message}`);
    } finally {
      setEnvLoading(false);
    }
  };

  const handleCreate = async () => {
    if (!name.trim()) {
      setError('请填写机器人名称');
      return;
    }
    setCreating(true);
    setError('');
    try {
      const allowGroups = allowGroupsText.split(/[,，\s;；]+/).map((s) => s.trim()).filter((s) => /^\d{5,15}$/.test(s));
      const res = await apiJson('/api/wizard/create-bot', {
        method: 'POST',
        body: JSON.stringify({
          targetPeerId,
          name: name.trim(),
          personaId: presetId,
          roleText,
          behaviorPreset,
          allowGroups,
          modelChannelId: activeChoice?.channelId || '',
          modelId: activeChoice?.modelId || '',
          platforms,
          autoStartAgent: true,
          autoStartProtocol: platforms.includes('qq')
        })
      });
      emitSettingSaved({ scope: 'bots', peerId: targetPeerId, botId: res.bot?.id || '', tabId, summary: `新建机器人「${name.trim()}」` });
      setCreatedBot({ bot: res.bot, txId: res.txId || '', allowGroups, warning: res.warning || '' });
    } catch (err) {
      setError(err.message);
    } finally {
      setCreating(false);
    }
  };

  const handleRollbackCreated = async () => {
    if (!createdBot?.bot?.id) return;
    try {
      await apiJson('/api/wizard/rollback', {
        method: 'POST',
        body: JSON.stringify({ botId: createdBot.bot.id })
      });
      setCreatedBot(null);
      setTestMsgStatus('');
    } catch (err) {
      setError(`回滚失败：${err.message}`);
    }
  };

  const deviceGuideText = {
    'local-windows': '本机 Windows 原生流程：检测 M2 原生扩展与本机 QQNT → 分配本机独立端口与数据目录 → 直接拉起 Agent 运行核心。',
    'local-linux': '本机 Linux 流程：检测本机自包含核心与官方 QQ (.deb) → 分配独立槽位 → 拉起 Agent 运行核心。',
    'local-wsl2': '本机 WSL 2 流程：通过免配对回环桥接写入 WSL ext4 实例目录并拉起 Linux 运行核心。',
    'remote-linux': '远端 Linux P2P 流程：通过端到端加密通道在远端主机建机、下发所选模型库渠道配置并启动远端核心。',
    'remote-android': '远端 Android 手机流程：检查手机端内置环境与空闲核心槽位（缺失时可一键铺开环境 / 下载核心）→ 建机并下发配置。'
  }[targetKind];

  return (
    <div className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      <header className="command-bar">
        <div>
          <div className="command-breadcrumb">全部机器人 / 一键部署机器人（设备自适应）</div>
          <h1 className="command-title">✨ 一键部署机器人</h1>
        </div>
        <div className="row">
          {onOpenDeploy && <button className="f-btn" onClick={onOpenDeploy}>🚀 部署更多设备</button>}
          {onClose && <button className="f-btn" onClick={onClose}>← 返回</button>}
        </div>
      </header>

      {/* 步骤 1：选择目标设备 + 设备自适应环境准备 */}
      <section className="f-card col">
        <div className="f-card-header">
          <h2 className="f-card-title">1. 选择部署目标设备（自动适配该端部署流程）</h2>
          <span className="f-pill">{targetKind}</span>
        </div>
        <div className="grid-2" style={{ alignItems: 'center' }}>
          <div>
            <label className="caption">目标运行设备</label>
            <select className="f-select" value={targetPeerId} onChange={(e) => setTargetPeerId(e.target.value)}>
              {selectablePeers.map((p) => (
                <option key={p.peerId} value={p.peerId}>
                  {osBadge(p.os).icon} {p.name} · {p.controlMode === 'local' ? '本机直控' : '远程 P2P'}
                </option>
              ))}
            </select>
            <div className="caption" style={{ marginTop: 6 }}>{deviceGuideText}</div>
          </div>

          <div className="col" style={{ gap: 8, padding: 12, borderRadius: 12, background: 'var(--colorNeutralBackground2)' }}>
            <div className="row-between">
              <strong style={{ fontSize: 13 }}>目标设备前置状态</strong>
              <button className="f-btn sm" disabled={envLoading} onClick={() => probeTargetEnv(targetPeerId)}>↻ 复检</button>
            </div>
            {envLoading && !peerEnv ? (
              <span className="caption">正在检测目标设备运行环境…</span>
            ) : peerEnv?.ok ? (
              <div className="col" style={{ gap: 6 }}>
                <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                  <span className={`f-pill ${peerEnv.envReady ? 'ok' : 'warn'}`}>运行环境：{peerEnv.envReady ? '就绪' : '待铺开'}</span>
                  {platforms.includes('qq') && (
                    <span className={`f-pill ${peerEnv.qqReady ? 'ok' : 'warn'}`}>QQ 客户端：{peerEnv.qqReady ? `就绪 ${peerEnv.qqVersion}` : '未安装'}</span>
                  )}
                  {targetKind === 'remote-android' && (
                    <span className={`f-pill ${peerEnv.freeCores > 0 ? 'ok' : 'warn'}`}>空闲核心：{peerEnv.freeCores} / {peerEnv.totalCores}</span>
                  )}
                </div>
                <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                  {targetKind === 'remote-android' && !peerEnv.envReady && (
                    <button className="f-btn sm primary" disabled={envLoading} onClick={() => runEnvPrep('铺开手机内置环境', () => callPeerRpc(targetPeerId, 'env.ensureBundled', {}))}>
                      一键铺开手机环境
                    </button>
                  )}
                  {targetKind === 'remote-android' && peerEnv.freeCores === 0 && (
                    <button className="f-btn sm primary" disabled={envLoading} onClick={() => runEnvPrep('为手机下载 1 份核心', () => callPeerRpc(targetPeerId, 'cores.download', { version: '', count: 1 }))}>
                      下载 1 份空闲核心
                    </button>
                  )}
                  {!peerEnv.qqReady && platforms.includes('qq') && (
                    <button
                      className="f-btn sm"
                      disabled={envLoading}
                      onClick={() => runEnvPrep('安装官方 QQ 客户端', () => targetPeerId === 'local'
                        ? apiJson('/api/host/qq-client/install', { method: 'POST', body: '{}' })
                        : callPeerRpc(targetPeerId, 'env.downloadQqOfficial', {}))}
                    >
                      一键安装官方 QQ
                    </button>
                  )}
                </div>
                {envActionMsg && <span className="caption">{envActionMsg}</span>}
              </div>
            ) : (
              <span className="caption">检测未完成（{peerEnv?.error || '节点忙'}），可直接尝试创建或检查设备连接。</span>
            )}
          </div>
        </div>
      </section>

      <div className="grid-2">
        {/* 步骤 2：基础信息与人设 */}
        <section className="f-card col">
          <div className="f-card-header"><h2 className="f-card-title">2. 机器人名称与人设</h2></div>
          <div>
            <label className="caption">机器人名称 *</label>
            <input className="f-input" required value={name} onChange={(e) => setName(e.target.value)} placeholder="如：小鲸助手" />
          </div>
          <div>
            <label className="caption">行为场景预设（决定回复节奏、防风控与记忆深度，自动切为 active 立即可用）</label>
            <div className="row" style={{ marginTop: 4, flexWrap: 'wrap', gap: 6 }}>
              {(behaviorPresets.length ? behaviorPresets : [
                { id: 'starter-safe', name: '新手体验（最保守）', summary: '新号首日 5/分 60/时，仅被 @ 回复' },
                { id: 'quiet-tool', name: '安静工具人', summary: '工作/学习群仅 @ 回复、零随机插话' },
                { id: 'daily-balanced', name: '日常群友（默认）', summary: '平时潜水、@ 立刻回复、5% 顺嘴搭话' },
                { id: 'companion-rich', name: '活跃群宠', summary: '15% 积极搭话与表情包互动' },
                { id: 'multi-group-pro', name: '多群运营（2000人大群）', summary: '15/分 360/时 + 自主节奏防刷屏' }
              ]).map((bp) => (
                <button
                  key={bp.id}
                  className={`f-btn sm ${behaviorPreset === bp.id ? 'primary' : 'subtle'}`}
                  title={bp.summary}
                  onClick={() => setBehaviorPreset(bp.id)}
                >
                  {bp.name}
                </button>
              ))}
            </div>
          </div>
          <div>
            <label className="caption">内置高质量人设模板（支持 9 套开箱即用角色卡）</label>
            <div className="row" style={{ marginTop: 4, flexWrap: 'wrap', gap: 6 }}>
              {(builtinPersonas.length ? builtinPersonas.map((p) => ({ id: p.id, label: p.name, roleText: p.roleText })) : PERSONA_PRESETS).map((pr) => (
                <button
                  key={pr.id}
                  className={`f-btn sm ${presetId === pr.id ? 'primary' : 'subtle'}`}
                  onClick={() => { setPresetId(pr.id); setRoleText(pr.roleText || ''); }}
                >
                  {pr.label}
                </button>
              ))}
            </div>
          </div>
          <div className="col" style={{ gap: 6 }}>
            <label className="caption">跨平台人格描述（后续可在机器人详情页随时微调）</label>
            <ToolQuickInsertBar
              onPickTool={(toolId) => insertTextAtCursor(roleTextRef.current, roleText, toolId, setRoleText)}
            />
            <textarea ref={roleTextRef} className="f-textarea" rows={4} value={roleText} onChange={(e) => setRoleText(e.target.value)} />
          </div>
          <div>
            <label className="caption">首批允许回复的 QQ 群号（选填，逗号/换行分隔；建完后也可从实时群列表勾选）</label>
            <input className="f-input" value={allowGroupsText} onChange={(e) => setAllowGroupsText(e.target.value)} placeholder="如：123456789, 987654321" />
          </div>
        </section>

        {/* 步骤 3：从模型库挑选主对话模型 + 勾选平台 */}
        <section className="f-card col">
          <div className="f-card-header">
            <h2 className="f-card-title">3. 从模型库挑选主模型 & 启用平台</h2>
            {onOpenModels && (
              <button className="f-btn sm" onClick={onOpenModels}>🧩 管理模型库 →</button>
            )}
          </div>

          {llmChoices.length > 0 ? (
            <div className="col" style={{ gap: 8 }}>
              <label className="caption">主对话 LLM（统一从本控制台模型库点选）</label>
              <select className="f-select" value={selectedModelKey} onChange={(e) => setSelectedModelKey(e.target.value)}>
                {llmChoices.map((c) => (
                  <option key={c.key} value={c.key}>
                    [{c.channelName}] {c.modelId}{c.tags.length ? ` (${c.tags.join('/')})` : ''}
                  </option>
                ))}
              </select>
              {loopbackWarn && (
                <div className="f-pill warn" style={{ whiteSpace: 'normal' }}>
                  ⚠ 所选渠道使用 127.0.0.1 本地地址，部署到远端设备时请先在「模型库」为该渠道填写局域网/Tailscale 可达地址。
                </div>
              )}
              <span className="caption">语音、生图、生视频、向量与重排模型可在建好后进入「机器人详情页 → 模型分配」统一从模型库挑选。</span>
            </div>
          ) : (
            <div className="col" style={{ gap: 8, padding: 12, borderRadius: 12, border: '1px dashed var(--colorNeutralStroke1)' }}>
              <div style={{ fontWeight: 600 }}>模型库还没有配置 LLM 模型</div>
              <div className="caption">按统一模型库规范，请先在「模型库」添加云端供应商、本机模型或本地云端账号池并拉取模型列表；也可以先创建空模型机器人再回来分配。</div>
              {onOpenModels && (
                <div><button className="f-btn primary sm" onClick={onOpenModels}>🧩 前往模型库配置模型</button></div>
              )}
            </div>
          )}

          <div className="f-divider" />
          <div>
            <label className="caption">初始连接平台（建完后在机器人详情页随时增删平台并进入专属启动页登录）</label>
            <div className="row" style={{ marginTop: 8, flexWrap: 'wrap', gap: 8 }}>
              {[
                { id: 'qq', label: '💬 QQ 协议端' },
                { id: 'bili', label: '📺 bilibili' },
                { id: 'douyin', label: '🎵 抖音（测试版）' }
              ].map((pl) => (
                <button
                  key={pl.id}
                  className={`f-btn sm ${platforms.includes(pl.id) ? 'primary' : ''}`}
                  onClick={() => togglePlatform(pl.id)}
                >
                  {platforms.includes(pl.id) ? '✓ ' : ''}{pl.label}
                </button>
              ))}
            </div>
          </div>
        </section>
      </div>

      {error && (
        <div className="f-card" style={{ borderColor: 'var(--statusErrFg)', color: 'var(--statusErrFg)' }}>
          创建失败：{error}
        </div>
      )}

      {createdBot ? (
        <section className="f-card col" style={{ gap: 10, borderColor: 'var(--statusOkFg, #107c10)' }}>
          <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <div>
              <h2 className="f-card-title" style={{ margin: 0 }}>✅ 机器人「{createdBot.bot?.name || name}」已创建并启动核心</h2>
              <div className="caption">
                {createdBot.warning ? `⚠ ${createdBot.warning}` : '你可以直接进入机器人详情页扫码登录 QQ 并测试首条消息；如果刚才填错了也可一键回滚清理。'}
              </div>
            </div>
            <div className="row" style={{ gap: 8 }}>
              {targetPeerId === 'local' && createdBot.bot?.id && (
                <button className="f-btn sm" onClick={handleRollbackCreated}>↩ 放弃并回滚清理</button>
              )}
              <button className="f-btn primary" onClick={() => onCreated && onCreated(targetPeerId, createdBot.bot)}>
                🚀 进入机器人详情（扫码 / 首条消息验证）→
              </button>
            </div>
          </div>
          {testMsgStatus && <div className="caption">{testMsgStatus}</div>}
        </section>
      ) : (
        <footer className="f-card row-between">
          <span className="caption">将在「{selectedPeer?.name || targetPeerId}」的独立实例槽位创建机器人，并应用所选 5 档行为预设。</span>
          <button className="f-btn primary" disabled={creating} onClick={handleCreate}>
            {creating ? '正在部署并启动…' : '✨ 一键部署并启动核心'}
          </button>
        </footer>
      )}
    </div>
  );
}
