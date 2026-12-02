import React, { useEffect, useState } from 'react';
import { apiJson, osBadge } from '../api.js';

const PERSONA_PRESETS = [
  { id: 'warm', label: '元气日常伙伴', roleText: '你是一个自然、真诚、有点小幽默的日常聊天伙伴，说话简短口语化，不端着也不说教。' },
  { id: 'quiet', label: '安静吐槽群友', roleText: '你是群里平时话不多但句句在点上的老朋友，偶尔接茬吐槽，回复精炼自然。' },
  { id: 'study', label: '学习效率助手', roleText: '你是一个清晰务实的学习与编程伙伴，优先直接给可执行结论，不废话。' },
  { id: 'custom', label: '自定义空白人设', roleText: '' }
];

export default function NewBotWizard({ peers, defaultTargetPeerId, onCreated, onOpenDeploy, onClose }) {
  const selectablePeers = (peers || []).filter((p) => p.connected);
  const initialTarget = selectablePeers.find((p) => p.peerId === defaultTargetPeerId)?.peerId
    || selectablePeers.find((p) => p.peerId === 'local-wsl2')?.peerId
    || selectablePeers[0]?.peerId
    || 'local';

  const [targetPeerId, setTargetPeerId] = useState(initialTarget);
  useEffect(() => {
    if (defaultTargetPeerId && selectablePeers.some((p) => p.peerId === defaultTargetPeerId)) {
      setTargetPeerId(defaultTargetPeerId);
    } else if (!selectablePeers.some((p) => p.peerId === targetPeerId) && selectablePeers.length > 0) {
      setTargetPeerId(initialTarget);
    }
  }, [defaultTargetPeerId, peers]);
  const [name, setName] = useState('小鲸测试号');
  const [presetId, setPresetId] = useState('warm');
  const [roleText, setRoleText] = useState(PERSONA_PRESETS[0].roleText);
  const [baseUrl, setBaseUrl] = useState('https://api.openai.com/v1');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('gpt-4o-mini');
  const [platforms, setPlatforms] = useState(['qq']);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');

  const togglePlatform = (p) => {
    setPlatforms((cur) => (cur.includes(p) ? (cur.length > 1 ? cur.filter((x) => x !== p) : cur) : [...cur, p]));
  };

  const handleTestLlm = async () => {
    setTesting(true);
    setTestResult('正在探测模型接口连通性…');
    try {
      const res = await apiJson('/api/wizard/test-llm', {
        method: 'POST',
        body: JSON.stringify({ baseUrl, apiKey, model })
      });
      setTestResult(res.ok ? `✅ ${res.message}` : `❌ ${res.error}`);
    } catch (err) {
      setTestResult(`❌ ${err.message}`);
    } finally {
      setTesting(false);
    }
  };

  const handleCreate = async () => {
    setCreating(true);
    setError('');
    try {
      const res = await apiJson('/api/wizard/create-bot', {
        method: 'POST',
        body: JSON.stringify({
          targetPeerId,
          name: name.trim() || '我的新机器人',
          roleText,
          baseUrl: baseUrl.trim(),
          apiKey: apiKey.trim(),
          model: model.trim(),
          platforms,
          autoStartAgent: true
        })
      });
      if (onCreated) await onCreated(targetPeerId, res.bot);
    } catch (err) {
      setError(err.message);
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      <header className="command-bar">
        <div>
          <div className="command-breadcrumb">机器人向导 · 从零开箱（不迁移手机旧数据）</div>
          <h1 className="command-title">✨ 一键新建机器人</h1>
        </div>
        <div className="row">
          {onOpenDeploy && <button className="f-btn" onClick={onOpenDeploy}>🚀 部署更多机器</button>}
          {onClose && <button className="f-btn" onClick={onClose}>返回控制台</button>}
        </div>
      </header>

      <div className="grid-2">
        <section className="f-card col">
          <div className="f-card-header"><h2 className="f-card-title">1. 目标运行节点与人设</h2></div>
          <div>
            <label className="caption">运行节点</label>
            <select className="f-select" value={targetPeerId} onChange={(e) => setTargetPeerId(e.target.value)}>
              {selectablePeers.map((p) => (
                <option key={p.peerId} value={p.peerId}>
                  {osBadge(p.os).icon} {p.name} · {p.controlMode === 'local' ? '本机免配对' : '远程 P2P'}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="caption">机器人名称 *</label>
            <input className="f-input" required value={name} onChange={(e) => setName(e.target.value)} placeholder="如：小鲸测试号" />
          </div>
          <div>
            <label className="caption">快捷人设模板</label>
            <div className="row" style={{ marginTop: 4 }}>
              {PERSONA_PRESETS.map((pr) => (
                <button
                  key={pr.id}
                  className={`f-btn sm ${presetId === pr.id ? 'primary' : 'subtle'}`}
                  onClick={() => { setPresetId(pr.id); setRoleText(pr.roleText); }}
                >
                  {pr.label}
                </button>
              ))}
            </div>
          </div>
          <div>
            <label className="caption">人格描述</label>
            <textarea className="f-textarea" rows={4} value={roleText} onChange={(e) => setRoleText(e.target.value)} />
          </div>
        </section>

        <section className="f-card col">
          <div className="f-card-header"><h2 className="f-card-title">2. 模型接入与平台勾选</h2></div>
          <div>
            <label className="caption">OpenAI 兼容 Base URL</label>
            <input className="f-input" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
          </div>
          <div>
            <label className="caption">API Key（密写目标节点，绝不落日志）</label>
            <input className="f-input" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="sk-..." />
          </div>
          <div>
            <label className="caption">主对话模型 ID</label>
            <input className="f-input" value={model} onChange={(e) => setModel(e.target.value)} />
          </div>
          <div className="row">
            <button className="f-btn" disabled={testing || !baseUrl} onClick={handleTestLlm}>
              {testing ? '探测中…' : '一键测连通性'}
            </button>
            {testResult && <span className="caption">{testResult}</span>}
          </div>
          <div className="f-divider" />
          <div>
            <label className="caption">启用平台（建完后在控制台按需扫码/填 Cookie）</label>
            <div className="row" style={{ marginTop: 6 }}>
              {[
                { id: 'qq', label: 'QQ 协议端' },
                { id: 'bili', label: 'B 站宿主' },
                { id: 'douyin', label: '抖音互动' }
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

      <footer className="f-card row-between">
        <span className="caption">将在独立实例槽位创建新机器人并启动 Agent 262 API 运行核心，绝不触碰手机现役账号。</span>
        <button className="f-btn primary" disabled={creating} onClick={handleCreate}>
          {creating ? '正在创建并启动…' : '🚀 一键创建并进入控制台'}
        </button>
      </footer>
    </div>
  );
}
