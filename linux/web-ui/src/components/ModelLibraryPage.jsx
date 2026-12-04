import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { apiJson, osBadge } from '../api.js';
import { emitSettingSaved, subscribeSettingSaved } from '../utils/tabSync.js';

const CATEGORY_TABS = [
  { id: 'all', label: '全部模型', icon: '✨' },
  { id: 'llm', label: 'LLM 大语言', icon: '🧠' },
  { id: 'audio', label: '语音 (ASR/TTS)', icon: '🎙️' },
  { id: 'image', label: '图像生成', icon: '🎨' },
  { id: 'video', label: '视频生成', icon: '🎬' },
  { id: 'embedding', label: '向量 (Embedding)', icon: '🧭' },
  { id: 'rerank', label: '重排 (Rerank)', icon: '⚖️' }
];

const KIND_LABELS = {
  cloud: '云端 API',
  local: '本机模型',
  'local-pool': '本地云端账号池'
};

/**
 * 侧栏第 4 项「模型库」（对齐 Q3-1 ~ Q3-6 / Q4-3）：
 * - 多设备模型库切换器（默认本机模型库为主页，可切到任意已连接远端设备操控其模型库）；
 * - 支持双向同步（本机 ↔ 远端，勾选渠道、合并/覆盖、含/不含 Key、127.0.0.1 局域网地址提示与改写）；
 * - 一键自动探测本机本地模型（Ollama / LM Studio / llama.cpp / vLLM）与本地云端账号池（CLIProxyAPI 8317 / NewAPI / OneAPI）；
 * - 6 大类分类管理 + 拉取 `/models` + 连通性测试；
 * - 向量与重排提供国内镜像优先（HF-Mirror / ModelScope + HuggingFace）轻量本地 ONNX 模型下载源与进度条。
 */
export default function ModelLibraryPage({ peers = [], initialPeerId = 'local', tabId }) {
  const [activePeerId, setActivePeerId] = useState(initialPeerId || 'local');
  const [library, setLibrary] = useState(null);
  const [activeCategory, setActiveCategory] = useState('all');
  const [downloads, setDownloads] = useState([]);
  const [mirrorPref, setMirrorPref] = useState('hf-mirror');
  const [customMirror, setCustomMirror] = useState('');

  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');

  // 新增/编辑渠道弹窗状态
  const [editingChannel, setEditingChannel] = useState(null);
  const [newModelText, setNewModelText] = useState('');
  const [newModelCat, setNewModelCat] = useState('llm');
  const [testResult, setTestResult] = useState('');

  // 双向同步弹窗状态
  const [showSyncModal, setShowSyncModal] = useState(false);
  const [syncForm, setSyncForm] = useState({
    fromPeerId: 'local',
    toPeerId: '',
    mode: 'merge',
    includeKeys: true,
    skipLoopback: false,
    loopbackReplacementHost: '',
    selectedChannelIds: []
  });
  const [syncSourceChannels, setSyncSourceChannels] = useState([]);
  const [syncSourceLoading, setSyncSourceLoading] = useState(false);

  const loadSyncSourceChannels = async (peerId) => {
    setSyncSourceLoading(true);
    try {
      const data = await apiJson(`/api/model-library?peerId=${encodeURIComponent(peerId)}`);
      const rawChannels = data?.library?.channels || data?.channels || [];
      const list = rawChannels.filter((c) => c.protocol !== 'local-onnx');
      setSyncSourceChannels(list);
      setSyncForm((cur) => cur.fromPeerId === peerId ? { ...cur, selectedChannelIds: list.map((c) => c.id) } : cur);
    } catch {
      setSyncSourceChannels([]);
    } finally {
      setSyncSourceLoading(false);
    }
  };

  const notify = (m) => {
    setToast(m);
    setTimeout(() => setToast((cur) => (cur === m ? '' : cur)), 5000);
  };

  const loadLibrary = useCallback(async (pid = activePeerId) => {
    try {
      const res = await apiJson(`/api/model-library?peerId=${encodeURIComponent(pid)}`);
      setLibrary(res.library || null);
      if (res.library?.mirrorPreference) setMirrorPref(res.library.mirrorPreference);
      if (typeof res.library?.customMirror === 'string') setCustomMirror(res.library.customMirror);
    } catch (err) {
      notify(`读取模型库失败（${pid}）：${err.message}`);
    }
  }, [activePeerId]);

  const loadDownloads = useCallback(async (pid = activePeerId) => {
    try {
      const res = await apiJson(`/api/model-library/downloads?peerId=${encodeURIComponent(pid)}`);
      setDownloads(res.downloads || []);
    } catch {}
  }, [activePeerId]);

  useEffect(() => {
    loadLibrary(activePeerId);
    loadDownloads(activePeerId);
  }, [activePeerId, loadLibrary, loadDownloads]);

  // 有进行中的模型下载时自动轮询字节进度
  useEffect(() => {
    if (!downloads.some((d) => d.status === 'downloading')) return undefined;
    const t = setInterval(() => {
      loadDownloads(activePeerId);
      loadLibrary(activePeerId);
    }, 1500);
    return () => clearInterval(t);
  }, [downloads, activePeerId, loadDownloads, loadLibrary]);

  // 跨标签页模型库同步监听
  useEffect(() => {
    return subscribeSettingSaved((ev) => {
      if (ev.tabId !== tabId && ev.scope === 'model-library' && ev.peerId === activePeerId) {
        loadLibrary(activePeerId);
      }
    });
  }, [tabId, activePeerId, loadLibrary]);

  const handleProbeLocal = async () => {
    setProbing(true);
    setProbeResult(null);
    try {
      const res = await apiJson(`/api/model-library/probe-local?peerId=${encodeURIComponent(activePeerId)}`, {
        method: 'POST', body: '{}'
      });
      setProbeResult(res);
      notify(res.discovered?.length ? `探测到 ${res.discovered.length} 个本机服务/账号池` : '未探测到正在运行的本机模型服务（Ollama / LM Studio / CLIProxyAPI 等）');
    } catch (err) {
      notify(`探测失败：${err.message}`);
    } finally {
      setProbing(false);
    }
  };

  const handleImportProbed = async (srv) => {
    setBusy(true);
    try {
      await apiJson(`/api/model-library/channel?peerId=${encodeURIComponent(activePeerId)}`, {
        method: 'POST',
        body: JSON.stringify({
          id: `local-${srv.id}`,
          name: srv.name,
          kind: srv.kind,
          protocol: srv.protocol,
          presetId: srv.id,
          baseUrl: srv.baseUrl,
          models: srv.models || []
        })
      });
      emitSettingSaved({ scope: 'model-library', peerId: activePeerId, tabId, summary: `导入本机服务 ${srv.name}` });
      notify(`已导入「${srv.name}」（含 ${(srv.models || []).length} 个模型）`);
      await loadLibrary(activePeerId);
    } catch (err) {
      notify(`导入失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const openNewFromPreset = (preset) => {
    setTestResult('');
    setEditingChannel({
      id: '',
      name: preset ? preset.name : '自定义模型渠道',
      kind: preset ? preset.kind : 'cloud',
      protocol: preset ? preset.protocol : 'openai',
      presetId: preset ? preset.id : '',
      baseUrl: preset ? preset.baseUrl : 'https://api.openai.com/v1',
      lanBaseUrl: '',
      apiKey: '',
      hasKey: false,
      note: '',
      models: preset?.sampleModels ? preset.sampleModels.map((m) => ({ ...m, name: m.id, enabled: true })) : []
    });
  };

  const handleFetchChannelModels = async (ch) => {
    setBusy(true);
    setTestResult('正在拉取远程 /models 列表并自动分 6 大类…');
    try {
      const res = await apiJson(`/api/model-library/fetch-models?peerId=${encodeURIComponent(activePeerId)}`, {
        method: 'POST',
        body: JSON.stringify({
          channelId: ch.id || '',
          baseUrl: ch.baseUrl,
          apiKey: ch.apiKey || '',
          protocol: ch.protocol || 'openai'
        })
      });
      const fetched = res.models || [];
      if (editingChannel && (editingChannel === ch || editingChannel.id === ch.id)) {
        setEditingChannel((cur) => ({ ...cur, models: fetched }));
      } else if (ch.id) {
        await apiJson(`/api/model-library/channel?peerId=${encodeURIComponent(activePeerId)}`, {
          method: 'POST',
          body: JSON.stringify({ ...ch, models: fetched })
        });
        emitSettingSaved({ scope: 'model-library', peerId: activePeerId, tabId, summary: `拉取 ${ch.name} 模型列表` });
        await loadLibrary(activePeerId);
      }
      setTestResult(`✅ 成功拉取并分类 ${fetched.length} 个模型`);
      notify(`成功拉取 ${fetched.length} 个模型`);
    } catch (err) {
      setTestResult(`❌ ${err.message}`);
      notify(`拉取失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveChannel = async () => {
    if (!editingChannel?.name?.trim()) { notify('请填写渠道名称'); return; }
    setBusy(true);
    try {
      const body = { ...editingChannel };
      if (!body.apiKey) delete body.apiKey; // 空则不覆盖已有密钥
      await apiJson(`/api/model-library/channel?peerId=${encodeURIComponent(activePeerId)}`, {
        method: 'POST',
        body: JSON.stringify(body)
      });
      emitSettingSaved({ scope: 'model-library', peerId: activePeerId, tabId, summary: `保存渠道 ${body.name}` });
      setEditingChannel(null);
      notify(`已保存渠道「${body.name}」`);
      await loadLibrary(activePeerId);
    } catch (err) {
      notify(`保存渠道失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteChannel = async (ch) => {
    if (!window.confirm(`确定删除渠道「${ch.name}」吗？`)) return;
    setBusy(true);
    try {
      await apiJson(`/api/model-library/channel/${encodeURIComponent(ch.id)}?peerId=${encodeURIComponent(activePeerId)}`, { method: 'DELETE' });
      emitSettingSaved({ scope: 'model-library', peerId: activePeerId, tabId, summary: `删除渠道 ${ch.name}` });
      notify(`已删除渠道「${ch.name}」`);
      await loadLibrary(activePeerId);
    } catch (err) {
      notify(`删除失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleTestModel = async (ch, modelObj) => {
    setBusy(true);
    setTestResult(`正在测试 ${modelObj.id} (${modelObj.category})…`);
    try {
      const res = await apiJson(`/api/model-library/test?peerId=${encodeURIComponent(activePeerId)}`, {
        method: 'POST',
        body: JSON.stringify({
          channelId: ch.id || '',
          baseUrl: ch.baseUrl,
          apiKey: ch.apiKey || '',
          model: modelObj.id,
          category: modelObj.category
        })
      });
      const txt = res.ok ? `✅ ${res.message}` : `❌ ${res.message}`;
      setTestResult(txt);
      notify(txt);
    } catch (err) {
      notify(`测试失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadLocalModel = async (item) => {
    setBusy(true);
    try {
      await apiJson(`/api/model-library/preferences?peerId=${encodeURIComponent(activePeerId)}`, {
        method: 'POST', body: JSON.stringify({ mirrorPreference: mirrorPref, customMirror })
      });
      await apiJson(`/api/model-library/local-download?peerId=${encodeURIComponent(activePeerId)}`, {
        method: 'POST',
        body: JSON.stringify({ modelId: item.id, mirror: mirrorPref, customMirror })
      });
      notify(`开始从 ${mirrorPref} 下载 ${item.name}…`);
      await loadDownloads(activePeerId);
    } catch (err) {
      notify(`发起下载失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteLocalModel = async (item) => {
    if (!window.confirm(`确定删除本地权重「${item.name}」吗？`)) return;
    setBusy(true);
    try {
      await apiJson(`/api/model-library/local-model/${encodeURIComponent(item.id)}?peerId=${encodeURIComponent(activePeerId)}`, { method: 'DELETE' });
      notify(`已移除本地模型 ${item.name}`);
      await loadLibrary(activePeerId);
    } catch (err) {
      notify(`移除失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const openSyncModal = () => {
    const otherPeers = peers.filter((p) => p.connected && p.peerId !== activePeerId);
    const curList = (library?.channels || []).filter((c) => c.protocol !== 'local-onnx');
    setSyncSourceChannels(curList);
    setSyncForm({
      fromPeerId: activePeerId,
      toPeerId: otherPeers[0]?.peerId || (activePeerId === 'local' ? '' : 'local'),
      mode: 'merge',
      includeKeys: true,
      skipLoopback: false,
      loopbackReplacementHost: '',
      selectedChannelIds: curList.map((c) => c.id)
    });
    setShowSyncModal(true);
  };

  const handleExecuteSync = async () => {
    if (!syncForm.toPeerId) { notify('请选择目标设备'); return; }
    setBusy(true);
    try {
      const res = await apiJson('/api/model-library/sync', {
        method: 'POST',
        body: JSON.stringify({
          fromPeerId: syncForm.fromPeerId,
          toPeerId: syncForm.toPeerId,
          mode: syncForm.mode,
          includeKeys: syncForm.includeKeys,
          skipLoopback: syncForm.skipLoopback,
          loopbackReplacementHost: syncForm.loopbackReplacementHost.trim(),
          channelIds: syncForm.selectedChannelIds
        })
      });
      emitSettingSaved({ scope: 'model-library', peerId: syncForm.toPeerId, tabId, summary: '跨设备模型库同步' });
      setShowSyncModal(false);
      notify(`✅ 同步完成：新增 ${res.added} 个、更新 ${res.updated} 个渠道${res.skippedLoopback?.length ? `（跳过 ${res.skippedLoopback.length} 个 127.0.0.1 本地渠道）` : ''}`);
      await loadLibrary(activePeerId);
    } catch (err) {
      notify(`双向同步失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const channels = library?.channels || [];
  const filteredChannels = useMemo(() => {
    if (activeCategory === 'all') return channels;
    return channels.filter((ch) => (ch.models || []).some((m) => m.category === activeCategory));
  }, [channels, activeCategory]);

  const localCatalog = (library?.localCatalog || []).filter((item) =>
    activeCategory === 'all' ? false : item.category === activeCategory
  );

  const onlinePeers = peers.filter((p) => p.connected);
  const hasSelectedLoopback = syncSourceChannels.some((c) => syncForm.selectedChannelIds.includes(c.id) && c.isLoopback && !c.lanBaseUrl);

  return (
    <div className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      <header className="command-bar">
        <div>
          <div className="command-breadcrumb">Whale OneBot 控制台 / 模型库（统一调配与拉取）</div>
          <h1 className="command-title">🧩 模型库</h1>
        </div>
        <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          <select
            className="f-select"
            style={{ width: 'auto', fontWeight: 600 }}
            value={activePeerId}
            onChange={(e) => setActivePeerId(e.target.value)}
            aria-label="切换设备模型库"
          >
            {onlinePeers.map((p) => (
              <option key={p.peerId} value={p.peerId}>
                {osBadge(p.os).icon} {p.peerId === 'local' ? `${p.name}（本机主库）` : `${p.name} 的模型库`}
              </option>
            ))}
          </select>
          <button className="f-btn sm" disabled={probing} onClick={handleProbeLocal}>
            {probing ? '探测中…' : '🔍 探测本机模型 / 账号池'}
          </button>
          <button className="f-btn sm" disabled={onlinePeers.length < 2} onClick={openSyncModal} title="在本机与远端设备间一键双向同步模型库">
            🔄 跨设备双向同步
          </button>
          <button className="f-btn primary sm" onClick={() => openNewFromPreset(null)}>+ 添加渠道</button>
        </div>
      </header>

      {toast && <div className="f-card accent-border" style={{ padding: '10px 16px' }} role="status">{toast}</div>}

      {/* 本机服务 & 本地云端账号池探测结果条 */}
      {probeResult && (
        <section className="f-card accent-border col">
          <div className="f-card-header">
            <h2 className="f-card-title">🔍 本机模型与本地云端账号池探测结果</h2>
            <button className="f-btn sm" onClick={() => setProbeResult(null)}>收起</button>
          </div>
          {!probeResult.discovered?.length ? (
            <div className="caption">未扫描到正在监听的 Ollama(11434) / LM Studio(1234) / CLIProxyAPI(8317) / NewAPI(3000) / vLLM(8000) / llama.cpp(8080)。你仍可点击上方「+ 添加渠道」手动填写。</div>
          ) : (
            <div>
              {probeResult.discovered.map((srv) => (
                <div key={srv.id} className="f-list-row">
                  <div>
                    <strong>{srv.name}</strong> <span className="f-pill">{KIND_LABELS[srv.kind]}</span>
                    <div className="caption mono">{srv.baseUrl} · {srv.note}</div>
                  </div>
                  <button className="f-btn primary sm" disabled={busy} onClick={() => handleImportProbed(srv)}>一键导入入库</button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* 快捷预设条（含云端 + 本机模型 + 本地云端账号池） */}
      <section className="f-card col" style={{ gap: 8 }}>
        <div className="row-between">
          <span className="caption" style={{ fontWeight: 700 }}>快速从预设添加（云端供应商 · 本地模型 · 本地云端账号池）</span>
          <span className="caption">当前共 {channels.length} 个渠道</span>
        </div>
        <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
          {(library?.presets || []).map((pr) => (
            <button key={pr.id} className="f-btn sm subtle" onClick={() => openNewFromPreset(pr)}>
              + {pr.name}
            </button>
          ))}
        </div>
      </section>

      {/* 6 大类模型分类标签栏 */}
      <div className="segmented" role="tablist" style={{ flexWrap: 'wrap' }}>
        {CATEGORY_TABS.map((cat) => {
          const count = cat.id === 'all'
            ? channels.reduce((a, c) => a + (c.models?.length || 0), 0)
            : channels.reduce((a, c) => a + (c.models || []).filter((m) => m.category === cat.id).length, 0);
          return (
            <button
              key={cat.id}
              role="tab"
              aria-selected={activeCategory === cat.id}
              className={`segmented-btn ${activeCategory === cat.id ? 'active' : ''}`}
              onClick={() => setActiveCategory(cat.id)}
            >
              {cat.icon} {cat.label} ({count})
            </button>
          );
        })}
      </div>

      {/* 向量 / 重排 / 语音专属：本地轻量模型国内镜像下载源中心 + 硅基流动外链（Q7/Q8） */}
      {(activeCategory === 'embedding' || activeCategory === 'rerank' || activeCategory === 'audio') && (
        <section className="f-card accent-border col">
          <div className="f-card-header">
            <div>
              <h2 className="f-card-title">
                ⬇️ {activeCategory === 'embedding' ? '本地轻量向量 (Embedding)' : activeCategory === 'rerank' ? '本地轻量重排 (Rerank)' : '免费 / 本地开源语音 (STT 转写 & TTS 输出)'}模型下载源（免梯国内加速）
              </h2>
              <div className="caption">
                {activeCategory === 'audio'
                  ? '内置开源免费本地 STT（Whisper.cpp / Sherpa-ONNX SenseVoiceSmall）与 TTS（免 Key 免费 Edge-TTS / Sherpa-ONNX / Kokoro-ONNX），全部按需下载、默认不预下。'
                  : '下载后自动注册进本机轻量模型渠道，供全站机器人直接点选；也可注册硅基流动使用强力在线向量（BAAI/bge-m3）与重排（bge-reranker-v2-m3）。'}
              </div>
              {(activeCategory === 'embedding' || activeCategory === 'rerank') && (
                <div className="row" style={{ gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
                  <a
                    className="f-btn sm"
                    href="https://cloud.siliconflow.cn"
                    target="_blank"
                    rel="noreferrer"
                    style={{ textDecoration: 'none' }}
                  >
                    🌐 前往硅基流动官网注册获取 API Key（强力向量/重排）↗
                  </a>
                </div>
              )}
            </div>
            <div className="row" style={{ gap: 6 }}>
              <select className="f-select" style={{ width: 'auto' }} value={mirrorPref} onChange={(e) => setMirrorPref(e.target.value)}>
                <option value="hf-mirror">HF-Mirror 国内加速（推荐）</option>
                <option value="modelscope">ModelScope 魔搭社区</option>
                <option value="huggingface">HuggingFace 官方源</option>
                <option value="custom">自定义镜像源</option>
              </select>
              {mirrorPref === 'custom' && (
                <input className="f-input" style={{ width: 200 }} placeholder="https://your-mirror.example" value={customMirror} onChange={(e) => setCustomMirror(e.target.value)} />
              )}
            </div>
          </div>

          <div className="grid-2">
            {localCatalog.map((item) => {
              const dl = downloads.find((d) => d.id === item.id) || item.download;
              const isDownloading = dl?.status === 'downloading';
              const pct = dl?.bytesTotal > 0 ? Math.min(100, Math.round((dl.bytesDone / dl.bytesTotal) * 100)) : 0;
              return (
                <div key={item.id} className="f-card col" style={{ gap: 8, background: 'var(--colorNeutralBackground2)' }}>
                  <div className="row-between">
                    <strong>{item.name}</strong>
                    <div className="row" style={{ gap: 6 }}>
                      {item.recommended && <span className="f-pill ok">推荐</span>}
                      <span className="f-pill">~{item.sizeMB} MB · {item.lang}</span>
                    </div>
                  </div>
                  <div className="caption">{item.desc}</div>
                  {isDownloading && (
                    <div className="col" style={{ gap: 4 }}>
                      <div className="caption">下载中（{dl.fileIndex}/{dl.fileCount} · {dl.currentFile}）：{(dl.bytesDone / 1048576).toFixed(1)} MB {pct > 0 ? `(${pct}%)` : ''}</div>
                      <div style={{ height: 6, borderRadius: 4, background: 'var(--colorNeutralStroke2)', overflow: 'hidden' }}>
                        <div style={{ width: `${pct || 18}%`, height: '100%', background: 'var(--colorBrandBackground)' }} />
                      </div>
                    </div>
                  )}
                  {dl?.status === 'error' && <div className="caption" style={{ color: 'var(--statusErrFg)' }}>下载失败：{dl.error}</div>}
                  <div className="row-between" style={{ marginTop: 4 }}>
                    <span className="caption mono">
                      {item.ollamaModel ? `Ollama: ollama pull ${item.ollamaModel}` : `引擎: ${item.runtime || 'onnx'}${item.heavyWarning ? ' · ⚠ >500MB 大体积' : ''}`}
                    </span>
                    <div className="row" style={{ gap: 6 }}>
                      {item.runtime === 'edge-tts' ? (
                        <button className="f-btn primary sm" disabled={busy} onClick={() => handleDownloadLocalModel(item)}>
                          一键启用免费 Edge-TTS
                        </button>
                      ) : item.installed ? (
                        <>
                          <span className="f-pill ok">✓ 已就绪</span>
                          <button className="f-btn sm danger" disabled={busy} onClick={() => handleDeleteLocalModel(item)}>删除</button>
                        </>
                      ) : (
                        <button className="f-btn primary sm" disabled={busy || isDownloading} onClick={() => handleDownloadLocalModel(item)}>
                          {isDownloading ? '下载中…' : '一键下载到本地'}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 渠道与模型列表 */}
      {!filteredChannels.length ? (
        <section className="f-card col" style={{ alignItems: 'center', padding: 32, textAlign: 'center' }}>
          <strong>当前分类下暂无模型渠道</strong>
          <span className="caption">点击上方「🔍 探测本机模型 / 账号池」自动导入，或从预设/自定义渠道添加并一键拉取模型列表。</span>
        </section>
      ) : (
        <div className="col" style={{ gap: 'var(--spacingVerticalM)' }}>
          {filteredChannels.map((ch) => {
            const visibleModels = activeCategory === 'all'
              ? (ch.models || [])
              : (ch.models || []).filter((m) => m.category === activeCategory);
            return (
              <section key={ch.id} className="f-card col">
                <div className="f-card-header">
                  <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <h2 className="f-card-title">{ch.name}</h2>
                    <span className="f-pill">{KIND_LABELS[ch.kind] || ch.kind}</span>
                    <span className={`f-pill ${ch.hasKey || ch.kind === 'local' ? 'ok' : 'warn'}`}>
                      {ch.protocol === 'local-onnx' ? '本机权重' : (ch.hasKey ? 'Key 已加密保存' : (ch.kind === 'local' ? '免 Key 本地' : '未填 Key'))}
                    </span>
                    {ch.isLoopback && <span className="f-pill warn">127.0.0.1 本机地址</span>}
                  </div>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    {ch.protocol !== 'local-onnx' && (
                      <button className="f-btn sm" disabled={busy} onClick={() => handleFetchChannelModels(ch)}>↻ 拉取模型列表</button>
                    )}
                    <button className="f-btn sm" onClick={() => { setTestResult(''); setEditingChannel({ ...ch, apiKey: '' }); }}>编辑</button>
                    {ch.protocol !== 'local-onnx' && (
                      <button className="f-btn sm danger" disabled={busy} onClick={() => handleDeleteChannel(ch)}>删除</button>
                    )}
                  </div>
                </div>
                {ch.baseUrl && (
                  <div className="caption mono">
                    地址：{ch.baseUrl}{ch.lanBaseUrl ? ` · 远端同步替换地址：${ch.lanBaseUrl}` : ''}
                  </div>
                )}
                <div style={{ marginTop: 4 }}>
                  {visibleModels.length ? visibleModels.map((m) => (
                    <div key={`${ch.id}:${m.id}`} className="f-list-row">
                      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                        <strong className="mono" style={{ fontSize: 13 }}>{m.id}</strong>
                        <span className="f-pill">{m.category}{m.subtype ? `:${m.subtype}` : ''}</span>
                        {(m.tags || []).map((tg) => <span key={tg} className="f-pill ok">{tg}</span>)}
                        {m.localPath && <span className="caption mono">{m.localPath}</span>}
                      </div>
                      {ch.protocol !== 'local-onnx' && (
                        <button className="f-btn sm" disabled={busy} onClick={() => handleTestModel(ch, m)}>测连通</button>
                      )}
                    </div>
                  )) : <div className="caption">该渠道下暂无模型，点右上角「↻ 拉取模型列表」或「编辑」手动添加。</div>}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {/* 渠道新增/编辑弹窗 */}
      {editingChannel && (
        <div className="f-backdrop" onClick={() => setEditingChannel(null)} role="dialog" aria-modal="true">
          <div className="f-dialog" style={{ maxWidth: 720 }} onClick={(e) => e.stopPropagation()}>
            <div className="f-card-header">
              <h2 className="f-card-title">{editingChannel.id ? `编辑渠道：${editingChannel.name}` : '添加模型渠道'}</h2>
              <button className="f-btn sm" onClick={() => setEditingChannel(null)}>关闭</button>
            </div>
            {!editingChannel.id && (
              <div className="row-between" style={{ padding: '6px 10px', borderRadius: 8, background: 'var(--colorNeutralBackground2)', marginBottom: 10 }}>
                <span className="caption">需要强力向量（bge-m3）/ 重排（bge-reranker-v2-m3）或开源大模型？</span>
                <a className="f-btn sm" href="https://cloud.siliconflow.cn" target="_blank" rel="noreferrer" style={{ textDecoration: 'none' }}>
                  🌐 前往硅基流动官网注册 ↗
                </a>
              </div>
            )}
            <div className="grid-2">
              <div>
                <label className="caption">渠道名称 *</label>
                <input className="f-input" value={editingChannel.name} onChange={(e) => setEditingChannel({ ...editingChannel, name: e.target.value })} />
              </div>
              <div>
                <label className="caption">渠道类型</label>
                <select className="f-select" value={editingChannel.kind} onChange={(e) => setEditingChannel({ ...editingChannel, kind: e.target.value })}>
                  <option value="cloud">云端 API 供应商</option>
                  <option value="local">本机模型服务（Ollama / LM Studio / llama.cpp）</option>
                  <option value="local-pool">本地云端账号池（CLIProxyAPI / NewAPI / OneAPI）</option>
                </select>
              </div>
              <div>
                <label className="caption">接口 Base URL</label>
                <input className="f-input mono" value={editingChannel.baseUrl} onChange={(e) => setEditingChannel({ ...editingChannel, baseUrl: e.target.value })} placeholder="https://api.deepseek.com/v1 或 http://127.0.0.1:8317/v1" />
              </div>
              <div>
                <label className="caption">API Key（加密存保险箱，留空保持原值/免 Key）</label>
                <input className="f-input" type="password" value={editingChannel.apiKey || ''} onChange={(e) => setEditingChannel({ ...editingChannel, apiKey: e.target.value })} placeholder={editingChannel.hasKey ? '已加密保存（输入新值覆盖）' : 'sk-...'} />
              </div>
              <div>
                <label className="caption">协议 / 视频适配器</label>
                <select className="f-select" value={editingChannel.protocol || 'openai'} onChange={(e) => setEditingChannel({ ...editingChannel, protocol: e.target.value })}>
                  <option value="openai">OpenAI 兼容（通用）</option>
                  <option value="ollama">Ollama 原生 + OpenAI</option>
                  <option value="dashscope">阿里百炼 DashScope</option>
                  <option value="volcengine">火山方舟 / 即梦</option>
                  <option value="kling">可灵 Kling</option>
                  <option value="veo">Google Veo</option>
                </select>
              </div>
              <div>
                <label className="caption">局域网 / Tailscale 替换地址（供 127.0.0.1 同步给远端设备用，可选）</label>
                <input className="f-input mono" value={editingChannel.lanBaseUrl || ''} onChange={(e) => setEditingChannel({ ...editingChannel, lanBaseUrl: e.target.value })} placeholder="如 http://192.168.1.10:8317/v1" />
              </div>
            </div>

            <div className="f-divider" />
            <div className="row-between" style={{ marginBottom: 8 }}>
              <strong>模型列表（{(editingChannel.models || []).length} 个）</strong>
              <button className="f-btn sm" disabled={busy || !editingChannel.baseUrl} onClick={() => handleFetchChannelModels(editingChannel)}>
                ↻ 从接口拉取并自动分类
              </button>
            </div>
            {testResult && <div className="caption" style={{ marginBottom: 8 }}>{testResult}</div>}

            <div className="row" style={{ gap: 6, marginBottom: 8 }}>
              <input className="f-input" style={{ flex: 1 }} placeholder="手动添加模型 ID（如 deepseek-chat / bge-m3 / veo-2）" value={newModelText} onChange={(e) => setNewModelText(e.target.value)} />
              <select className="f-select" style={{ width: 'auto' }} value={newModelCat} onChange={(e) => setNewModelCat(e.target.value)}>
                <option value="llm">LLM</option>
                <option value="audio">语音 (ASR/TTS)</option>
                <option value="image">图像生成</option>
                <option value="video">视频生成</option>
                <option value="embedding">向量</option>
                <option value="rerank">重排</option>
              </select>
              <button
                className="f-btn sm"
                onClick={() => {
                  const id = newModelText.trim();
                  if (!id) return;
                  setEditingChannel((cur) => ({
                    ...cur,
                    models: [...(cur.models || []).filter((x) => x.id !== id), { id, name: id, category: newModelCat, enabled: true }]
                  }));
                  setNewModelText('');
                }}
              >
                + 添加
              </button>
            </div>

            <div style={{ maxHeight: 200, overflowY: 'auto', border: '1px solid var(--colorNeutralStroke2)', borderRadius: 10, padding: 8 }}>
              {(editingChannel.models || []).map((m, i) => (
                <div key={`${m.id}-${i}`} className="f-list-row" style={{ padding: '6px 4px' }}>
                  <span className="mono" style={{ fontSize: 12 }}>{m.id}</span>
                  <div className="row" style={{ gap: 6 }}>
                    <select
                      className="f-select"
                      style={{ width: 'auto', minHeight: 26, padding: '2px 6px' }}
                      value={m.category}
                      onChange={(e) => {
                        const val = e.target.value;
                        setEditingChannel((cur) => ({
                          ...cur,
                          models: cur.models.map((x, idx) => idx === i ? { ...x, category: val } : x)
                        }));
                      }}
                    >
                      <option value="llm">LLM</option>
                      <option value="audio">语音</option>
                      <option value="image">图像</option>
                      <option value="video">视频</option>
                      <option value="embedding">向量</option>
                      <option value="rerank">重排</option>
                    </select>
                    <button className="f-btn sm danger" onClick={() => setEditingChannel((cur) => ({ ...cur, models: cur.models.filter((_, idx) => idx !== i) }))}>删</button>
                  </div>
                </div>
              ))}
            </div>

            <div className="row-between" style={{ marginTop: 14 }}>
              <span className="caption">保存后将实时广播至所有标签页。</span>
              <button className="f-btn primary" disabled={busy} onClick={handleSaveChannel}>保存渠道</button>
            </div>
          </div>
        </div>
      )}

      {/* 跨设备模型库双向同步弹窗（Q3-2 / Q4-3） */}
      {showSyncModal && (
        <div className="f-backdrop" onClick={() => setShowSyncModal(false)} role="dialog" aria-modal="true">
          <div className="f-dialog" style={{ maxWidth: 620 }} onClick={(e) => e.stopPropagation()}>
            <div className="f-card-header">
              <h2 className="f-card-title">🔄 跨设备模型库双向同步</h2>
              <button className="f-btn sm" onClick={() => setShowSyncModal(false)}>关闭</button>
            </div>
            <div className="grid-2" style={{ marginBottom: 10 }}>
              <div>
                <label className="caption">来源设备</label>
                <select
                  className="f-select"
                  value={syncForm.fromPeerId}
                  onChange={(e) => {
                    const nextFrom = e.target.value;
                    const nextTo = syncForm.toPeerId === nextFrom
                      ? (onlinePeers.find((p) => p.peerId !== nextFrom)?.peerId || '')
                      : syncForm.toPeerId;
                    setSyncForm({ ...syncForm, fromPeerId: nextFrom, toPeerId: nextTo, selectedChannelIds: [] });
                    loadSyncSourceChannels(nextFrom);
                  }}
                >
                  {onlinePeers.map((p) => <option key={p.peerId} value={p.peerId}>{osBadge(p.os).icon} {p.name}</option>)}
                </select>
              </div>
              <div>
                <label className="caption">目标设备</label>
                <select className="f-select" value={syncForm.toPeerId} onChange={(e) => setSyncForm({ ...syncForm, toPeerId: e.target.value })}>
                  <option value="">— 选择目标设备 —</option>
                  {onlinePeers.filter((p) => p.peerId !== syncForm.fromPeerId).map((p) => (
                    <option key={p.peerId} value={p.peerId}>{osBadge(p.os).icon} {p.name}</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="row" style={{ gap: 16, flexWrap: 'wrap', marginBottom: 10 }}>
              <label className="row caption" style={{ gap: 6 }}>
                <input type="radio" name="syncMode" checked={syncForm.mode === 'merge'} onChange={() => setSyncForm({ ...syncForm, mode: 'merge' })} />
                合并同步（保留目标已有，同 ID 以来源覆盖）
              </label>
              <label className="row caption" style={{ gap: 6 }}>
                <input type="radio" name="syncMode" checked={syncForm.mode === 'replace'} onChange={() => setSyncForm({ ...syncForm, mode: 'replace' })} />
                全量覆盖目标模型库
              </label>
              <label className="row caption" style={{ gap: 6 }}>
                <input type="checkbox" checked={syncForm.includeKeys} onChange={(e) => setSyncForm({ ...syncForm, includeKeys: e.target.checked })} />
                通过加密 P2P 连同 API Key 一起同步
              </label>
            </div>
            <div style={{ maxHeight: 160, overflowY: 'auto', border: '1px solid var(--colorNeutralStroke2)', borderRadius: 10, padding: 8, marginBottom: 10 }}>
              <div className="row-between" style={{ marginBottom: 4 }}>
                <span className="caption">勾选要从来源设备同步的渠道（共 {syncSourceChannels.length} 个）：</span>
                <button className="f-btn sm" type="button" onClick={() => loadSyncSourceChannels(syncForm.fromPeerId)}>↻ 刷新来源</button>
              </div>
              {syncSourceLoading ? (
                <div className="caption">正在读取来源设备模型库…</div>
              ) : !syncSourceChannels.length ? (
                <div className="caption">来源设备暂无可同步渠道（请确保对端已更新至最新版并已导入渠道）。</div>
              ) : syncSourceChannels.map((c) => (
                <label key={c.id} className="row" style={{ gap: 8, padding: '3px 0', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={syncForm.selectedChannelIds.includes(c.id)}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setSyncForm((cur) => ({
                        ...cur,
                        selectedChannelIds: checked ? [...cur.selectedChannelIds, c.id] : cur.selectedChannelIds.filter((x) => x !== c.id)
                      }));
                    }}
                  />
                  <span>{c.name}</span>
                  {(c.hasKey || c.hasApiKey) && <span className="f-pill ok">含 Key</span>}
                  {c.isLoopback && <span className="f-pill warn">127.0.0.1</span>}
                </label>
              ))}
            </div>
            {hasSelectedLoopback && (
              <div className="col" style={{ gap: 6, padding: 10, borderRadius: 10, background: 'var(--statusWarnBg)', marginBottom: 10 }}>
                <span className="caption" style={{ color: 'var(--statusWarnFg)', fontWeight: 600 }}>
                  ⚠ 选中了 127.0.0.1 本地端点（如本地账号池/Ollama），远端设备无法访问 127.0.0.1：
                </span>
                <input
                  className="f-input"
                  placeholder="填写本机局域网或 Tailscale IP（如 100.122.x.x）自动改写，或勾选下方跳过"
                  value={syncForm.loopbackReplacementHost}
                  onChange={(e) => setSyncForm({ ...syncForm, loopbackReplacementHost: e.target.value })}
                />
                <label className="row caption" style={{ gap: 6 }}>
                  <input type="checkbox" checked={syncForm.skipLoopback} onChange={(e) => setSyncForm({ ...syncForm, skipLoopback: e.target.checked })} />
                  自动跳过未设局域网地址的 127.0.0.1 渠道
                </label>
              </div>
            )}
            <div className="row-between">
              <span className="caption">端到端 AES-GCM 加密传输，不经第三方中转服务器。</span>
              <button className="f-btn primary" disabled={busy || !syncForm.toPeerId} onClick={handleExecuteSync}>
                {busy ? '同步中…' : '立即执行同步'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
