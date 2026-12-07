import React, { useCallback, useEffect, useState } from 'react';
import { callPeerConsole } from '../api.js';

const PLATFORMS = [
  { id: 'all', label: '全部平台' },
  { id: 'qq', label: 'QQ' },
  { id: 'bilibili', label: 'bilibili' },
  { id: 'douyin', label: '抖音' }
];

const SORTS = [
  { id: 'score', label: '按亲密度' },
  { id: 'messages', label: '按发言量' },
  { id: 'impressions', label: '按印象数' },
  { id: 'lastTs', label: '按最近活跃' }
];

const QUICK_EVENTS = [
  { id: 'help', label: '帮忙/解决问题 (+3.0)' },
  { id: 'care', label: '关心机器人 (+2.5)' },
  { id: 'humor', label: '一起玩梗 (+1.5)' },
  { id: 'praise', label: '夸奖感谢 (+1.5)' },
  { id: 'deep_talk', label: '深入谈心 (+2.8)' },
  { id: 'defend', label: '维护机器人 (+4.0)' },
  { id: 'apologize', label: '道歉和好 (+2.0)' },
  { id: 'insult', label: '辱骂攻击 (-4.0)' },
  { id: 'troll', label: '恶意挑事 (-2.5)' },
  { id: 'spam', label: '刷屏灌水 (-1.5)' }
];

function fmtTime(ts) {
  const n = Number(ts);
  if (!n || !Number.isFinite(n)) return '—';
  try { return new Date(n < 1e12 ? n * 1000 : n).toLocaleString('zh-CN', { hour12: false }); }
  catch { return String(ts); }
}

function chatLabel(ck) {
  const s = String(ck || '');
  if (s.startsWith('group:')) return `群 ${s.slice(6)}`;
  if (s.startsWith('private:')) return `私聊 ${s.slice(8)}`;
  return s || '未知会话';
}

/**
 * 桌面/Web 端「群友人物档案页」（左目录 + 右 5 大模块全量视图与人工纠偏，不依赖 identityPilot）。
 */
export default function MemberDossierPanel({ peerId = 'local', botId = '', platform = 'all', initialActorId = '' }) {
  const [platFilter, setPlatFilter] = useState(platform && platform !== 'all' ? platform : 'all');
  const [sortBy, setSortBy] = useState('score');
  const [query, setQuery] = useState('');
  const [dirRows, setDirRows] = useState([]);
  const [dirCounts, setDirCounts] = useState({ all: 0, qq: 0, bilibili: 0, douyin: 0 });
  const [loadingDir, setLoadingDir] = useState(false);

  const [selectedId, setSelectedId] = useState(initialActorId || '');
  const [dossier, setDossier] = useState(null);
  const [loadingDossier, setLoadingDossier] = useState(false);
  const [detailTab, setDetailTab] = useState('portrait'); // portrait | memories | messages | intimacy

  // 聊天记录分页
  const [msgChatFilter, setMsgChatFilter] = useState('');
  const [messages, setMessages] = useState([]);
  const [loadingMsgs, setLoadingMsgs] = useState(false);

  // 编辑草稿状态
  const [editingNote, setEditingNote] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');
  const [editingStatus, setEditingStatus] = useState(false);
  const [statusDraft, setStatusDraft] = useState('');
  const [editingDim, setEditingDim] = useState('');
  const [dimDraft, setDimDraft] = useState('');
  const [newImpText, setNewImpText] = useState('');
  const [editingImpKey, setEditingImpKey] = useState('');
  const [editingImpVal, setEditingImpVal] = useState('');
  const [newEvKind, setNewEvKind] = useState('help');
  const [newEvNote, setNewEvNote] = useState('');
  const [forgetPreview, setForgetPreview] = useState(null);
  const [forgetBusy, setForgetBusy] = useState(false);
  const [toast, setToast] = useState('');

  const notify = (msg) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 3500);
  };

  const qPrefix = botId ? `botId=${encodeURIComponent(botId)}&` : '';

  const loadDirectory = useCallback(async () => {
    setLoadingDir(true);
    try {
      const res = await callPeerConsole(
        peerId,
        `api/local/people/directory?${qPrefix}platform=${encodeURIComponent(platFilter)}&sort=${encodeURIComponent(sortBy)}&limit=150${query.trim() ? `&q=${encodeURIComponent(query.trim())}` : ''}`
      );
      setDirRows(res?.rows || []);
      if (res?.counts) setDirCounts(res.counts);
      if (!selectedId && res?.rows?.length) {
        setSelectedId(res.rows[0].actorId);
      }
    } catch {
      setDirRows([]);
    } finally {
      setLoadingDir(false);
    }
  }, [peerId, qPrefix, platFilter, sortBy, query, selectedId]);

  const loadDossier = useCallback(async (actorId) => {
    if (!actorId) { setDossier(null); return; }
    setLoadingDossier(true);
    try {
      const res = await callPeerConsole(
        peerId,
        `api/local/people/${encodeURIComponent(actorId)}/dossier${botId ? `?botId=${encodeURIComponent(botId)}` : ''}`
      );
      setDossier(res?.ok ? res : null);
      setNoteDraft(res?.header?.note || '');
      setStatusDraft(res?.header?.status?.line || '');
    } catch {
      setDossier(null);
    } finally {
      setLoadingDossier(false);
    }
  }, [peerId, botId]);

  const loadMessages = useCallback(async (actorId, chatKey = '') => {
    if (!actorId) return;
    setLoadingMsgs(true);
    try {
      const res = await callPeerConsole(
        peerId,
        `api/local/people/${encodeURIComponent(actorId)}/messages?${qPrefix}limit=40${chatKey ? `&chatKey=${encodeURIComponent(chatKey)}` : ''}`
      );
      setMessages(res?.messages || []);
    } catch {
      setMessages([]);
    } finally {
      setLoadingMsgs(false);
    }
  }, [peerId, qPrefix]);

  useEffect(() => {
    if (initialActorId && initialActorId !== selectedId) {
      setSelectedId(initialActorId);
    }
  }, [initialActorId]);

  useEffect(() => {
    loadDirectory();
  }, [platFilter, sortBy]);

  useEffect(() => {
    if (selectedId) {
      setMsgChatFilter('');
      loadDossier(selectedId);
    }
  }, [selectedId, loadDossier]);

  useEffect(() => {
    if (selectedId && detailTab === 'messages') {
      loadMessages(selectedId, msgChatFilter);
    }
  }, [selectedId, detailTab, msgChatFilter, loadMessages]);

  const mutate = async (method, subPath, body, okMsg) => {
    try {
      const res = await callPeerConsole(
        peerId,
        `api/local/people/${encodeURIComponent(selectedId)}${subPath}${botId ? `?botId=${encodeURIComponent(botId)}` : ''}`,
        { method, body: JSON.stringify(body || {}) }
      );
      if (res?.ok === false) throw new Error(res.error || '请求失败');
      notify(okMsg);
      await loadDossier(selectedId);
      loadDirectory();
    } catch (err) {
      notify(`操作失败：${err.message || err}`);
    }
  };

  const hdr = dossier?.header;
  const inti = dossier?.intimacy;
  const prof = dossier?.profile;

  return (
    <div className="col" style={{ gap: 12 }}>
      {toast && <div className="f-card accent-border" style={{ padding: '8px 12px' }}>{toast}</div>}

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(250px, 310px) minmax(0, 1fr)', gap: 14, alignItems: 'start' }}>
        {/* 左栏：群友人物目录 */}
        <section className="f-card col" style={{ gap: 10 }}>
          <div className="row-between">
            <h3 className="f-card-title" style={{ margin: 0 }}>🧬 群友目录</h3>
            <span className="f-pill">{dirRows.length} 人</span>
          </div>
          <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
            {PLATFORMS.map((p) => (
              <button
                key={p.id}
                className={`f-btn sm ${platFilter === p.id ? 'primary' : 'subtle'}`}
                onClick={() => setPlatFilter(p.id)}
              >
                {p.label} ({dirCounts[p.id] ?? 0})
              </button>
            ))}
          </div>
          <div className="row" style={{ gap: 6 }}>
            <input
              className="f-input"
              placeholder="搜昵称/备注/QQ…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') loadDirectory(); }}
            />
            <button className="f-btn sm" onClick={loadDirectory}>搜</button>
          </div>
          <select className="f-select" value={sortBy} onChange={(e) => setSortBy(e.target.value)}>
            {SORTS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
          </select>

          <div className="col" style={{ gap: 4, maxHeight: 560, overflow: 'auto' }}>
            {loadingDir && !dirRows.length && <div className="caption">正在汇总人物目录…</div>}
            {!loadingDir && !dirRows.length && <div className="caption">暂无匹配的人物记录。</div>}
            {dirRows.map((r) => {
              const active = r.actorId === selectedId;
              const title = r.note || r.displayName || r.actorId;
              return (
                <button
                  key={r.actorId}
                  onClick={() => setSelectedId(r.actorId)}
                  style={{
                    textAlign: 'left',
                    padding: '8px 10px',
                    borderRadius: 10,
                    border: active ? '1px solid var(--colorBrandStroke1)' : '1px solid transparent',
                    background: active ? 'var(--colorBrandBackground2)' : 'transparent',
                    cursor: 'pointer'
                  }}
                >
                  <div className="row-between">
                    <strong style={{ fontSize: 13 }}>{title}</strong>
                    <span className="f-pill ok">{Number(r.score || 0).toFixed(0)}分</span>
                  </div>
                  <div className="caption" style={{ marginTop: 2 }}>
                    {r.actorId} · {r.tier} · {r.impressionCount}印象 · {r.messageCount}句
                  </div>
                  {r.latestStatus && <div className="caption" style={{ opacity: 0.8 }}>近况：{r.latestStatus.slice(0, 26)}</div>}
                </button>
              );
            })}
          </div>
        </section>

        {/* 右栏：单人完整 5 模块档案 */}
        <div className="col" style={{ gap: 12 }}>
          {!selectedId ? (
            <section className="f-card"><div className="muted">请从左侧选择一位群友查看完整人物档案。</div></section>
          ) : loadingDossier && !dossier ? (
            <section className="f-card"><div className="muted">正在加载人物档案…</div></section>
          ) : !dossier ? (
            <section className="f-card"><div className="muted">暂未读取到该人物档案（请确认机器人核心运行中）。</div></section>
          ) : (
            <>
              {/* 模块 1：头部档案卡 */}
              <section className="f-card col" style={{ gap: 10 }}>
                <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                  <div>
                    <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                      <h2 style={{ margin: 0, fontSize: 18 }}>{hdr.displayName}</h2>
                      <span className="f-pill">{hdr.platformLabel} · {hdr.actorId}</span>
                      <span className="f-pill ok">{inti?.relationshipState || '陌生'}</span>
                    </div>
                    <div className="caption" style={{ marginTop: 4 }}>
                      相识 {hdr.daysKnown} 天 · 共发言 {hdr.messageCount} 句 · 活跃 {hdr.activeDays} 天 · @{hdr.mentions} 次 · 互动 {hdr.rounds} 回合
                    </div>
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    <button className="f-btn sm" onClick={() => setEditingNote((v) => !v)}>✏️ 改备注</button>
                    <button className="f-btn sm" onClick={() => setEditingStatus((v) => !v)}>📝 改近况</button>
                    <button
                      className="f-btn sm"
                      disabled={forgetBusy}
                      onClick={async () => {
                        setForgetBusy(true);
                        try {
                          const r = await callPeerConsole(peerId, `api/memory/forget/preview?${qPrefix}`, {
                            method: 'POST',
                            body: { kind: 'person', userId: String(hdr.actorId || '').replace(/^qq:/i, ''), level: 'auto-only' }
                          });
                          setForgetPreview({ userId: String(hdr.actorId || '').replace(/^qq:/i, ''), level: 'auto-only', result: r });
                        } catch (err) {
                          notify(`预演失败：${err.message || err}`);
                        } finally {
                          setForgetBusy(false);
                        }
                      }}
                    >
                      🧹 遗忘 TA（预览）
                    </button>
                    <button
                      className="f-btn primary sm"
                      onClick={() => mutate('POST', '/refresh-ai', {}, '已触发后台 AI 刷新该人画像与印象')}
                    >
                      ✨ 一键 AI 刷新画像
                    </button>
                  </div>
                </div>

                {forgetPreview && (
                  <div className="f-card col" style={{ padding: '10px 12px', gap: 6, border: '1px solid var(--colorPaletteRedBorder2, #d13438)' }}>
                    <div className="row-between">
                      <strong>🧹 选择性遗忘预演（QQ {forgetPreview.userId} · {forgetPreview.level === 'full' ? '全量清理含备注' : '仅清理自动提取，保留手动印象'}）</strong>
                      <button className="f-btn sm subtle" onClick={() => setForgetPreview(null)}>关闭</button>
                    </div>
                    <div className="caption">
                      共命中 {forgetPreview.result?.totalMatched || 0} 条：
                      {Object.entries(forgetPreview.result?.breakdown || {}).filter(([, v]) => v?.matched > 0).map(([k, v]) => `${k} ${v.matched} 条`).join('、') || '暂无可清理条目'}
                    </div>
                    <div className="row" style={{ gap: 6 }}>
                      <button
                        className="f-btn sm"
                        disabled={forgetBusy}
                        onClick={async () => {
                          const nextLv = forgetPreview.level === 'full' ? 'auto-only' : 'full';
                          setForgetBusy(true);
                          try {
                            const r = await callPeerConsole(peerId, `api/memory/forget/preview?${qPrefix}`, {
                              method: 'POST',
                              body: { kind: 'person', userId: forgetPreview.userId, level: nextLv }
                            });
                            setForgetPreview({ ...forgetPreview, level: nextLv, result: r });
                          } finally { setForgetBusy(false); }
                        }}
                      >
                        切换为「{forgetPreview.level === 'full' ? '仅清理自动提取' : '全量清理含备注'}」
                      </button>
                      <button
                        className="f-btn primary sm"
                        disabled={forgetBusy || !(forgetPreview.result?.totalMatched > 0)}
                        onClick={async () => {
                          setForgetBusy(true);
                          try {
                            const r = await callPeerConsole(peerId, `api/memory/forget/execute?${qPrefix}`, {
                              method: 'POST',
                              body: { kind: 'person', userId: forgetPreview.userId, level: forgetPreview.level, confirm: true }
                            });
                            setForgetPreview(null);
                            notify(`已完成选择性遗忘，共清理 ${r?.totalDeleted || 0} 条`);
                            await loadDossier(selectedId);
                            loadDirectory();
                          } catch (err) {
                            notify(`遗忘失败：${err.message || err}`);
                          } finally { setForgetBusy(false); }
                        }}
                      >
                        确认清理 ({forgetPreview.result?.totalMatched || 0} 条)
                      </button>
                    </div>
                  </div>
                )}

                {editingNote && (
                  <div className="row" style={{ gap: 6 }}>
                    <input className="f-input" value={noteDraft} onChange={(e) => setNoteDraft(e.target.value)} placeholder="输入专属备注（留空清除）" />
                    <button className="f-btn primary sm" onClick={() => { setEditingNote(false); mutate('PUT', '/note', { note: noteDraft }, '专属备注已更新'); }}>保存</button>
                  </div>
                )}

                {editingStatus && (
                  <div className="row" style={{ gap: 6 }}>
                    <input className="f-input" value={statusDraft} onChange={(e) => setStatusDraft(e.target.value)} placeholder="输入 TA 的最新近况（留空清除）" />
                    <button className="f-btn primary sm" onClick={() => { setEditingStatus(false); mutate('PUT', '/status', { status: statusDraft }, '最新近况已更新'); }}>保存</button>
                  </div>
                )}

                {hdr.status?.line && (
                  <div className="f-card" style={{ padding: '8px 12px', background: 'var(--colorNeutralBackground2)' }}>
                    <strong>最新近况：</strong>{hdr.status.line} <span className="caption">（{hdr.status.ago || fmtTime(hdr.status.ts)}）</span>
                  </div>
                )}

                {/* 融合亲密度条 */}
                <div className="col" style={{ gap: 4 }}>
                  <div className="row-between">
                    <span className="caption">融合亲密度（统计 {Number(inti?.baseScore || 0).toFixed(1)} {Number(inti?.eventDelta || 0) >= 0 ? '+' : ''}{Number(inti?.eventDelta || 0).toFixed(1)} 事件修正）</span>
                    <strong>{Number(inti?.score || 0).toFixed(1)} / 100</strong>
                  </div>
                  <div style={{ height: 8, borderRadius: 99, background: 'var(--colorNeutralBackground3, rgba(128,128,128,0.18))', overflow: 'hidden' }}>
                    <div style={{ width: `${Math.min(100, Math.max(0, Number(inti?.score || 0)))}%`, height: '100%', background: 'var(--colorBrandForeground1)', borderRadius: 99 }} />
                  </div>
                </div>

                <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
                  {hdr.aliases?.length > 0 && (
                    <span className="caption"><strong>曾用名：</strong>{hdr.aliases.map((a) => a.name).join('、')}</span>
                  )}
                  {hdr.sharedGroups?.length > 0 && (
                    <span className="caption"><strong>共同会话（{hdr.sharedGroups.length}）：</strong>{hdr.sharedGroups.slice(0, 6).map((g) => `${chatLabel(g.chatKey)}(${g.messageCount}句)`).join(' · ')}</span>
                  )}
                </div>
              </section>

              {/* 子分页切换 */}
              <div className="segmented" role="tablist" style={{ alignSelf: 'flex-start' }}>
                <button role="tab" aria-selected={detailTab === 'portrait'} className={`segmented-btn ${detailTab === 'portrait' ? 'active' : ''}`} onClick={() => setDetailTab('portrait')}>
                  🧩 6 维画像与印象 ({dossier.impressions?.length || 0})
                </button>
                <button role="tab" aria-selected={detailTab === 'memories'} className={`segmented-btn ${detailTab === 'memories' ? 'active' : ''}`} onClick={() => setDetailTab('memories')}>
                  🧠 事件与长期记忆 ({(dossier.episodes?.length || 0) + (dossier.livingMemories?.length || 0)})
                </button>
                <button role="tab" aria-selected={detailTab === 'messages'} className={`segmented-btn ${detailTab === 'messages' ? 'active' : ''}`} onClick={() => setDetailTab('messages')}>
                  💬 交流记录
                </button>
                <button role="tab" aria-selected={detailTab === 'intimacy'} className={`segmented-btn ${detailTab === 'intimacy' ? 'active' : ''}`} onClick={() => setDetailTab('intimacy')}>
                  💗 亲密度事件与里程碑 ({inti?.events?.length || 0})
                </button>
              </div>

              {/* 模块 2 & 3：6 维立体画像 + 印象锁定与纠偏 */}
              {detailTab === 'portrait' && (
                <div className="col" style={{ gap: 12 }}>
                  <section className="f-card col" style={{ gap: 8 }}>
                    <h3 className="f-card-title" style={{ margin: 0 }}>🎭 6 维立体人物画像</h3>
                    <div className="grid-2" style={{ gap: 10 }}>
                      {(prof?.dimensionsMeta || []).map((d) => {
                        const val = prof?.data?.dimensions?.[d.key] || '';
                        const isEd = editingDim === d.key;
                        return (
                          <div key={d.key} className="f-card col" style={{ padding: 10, gap: 6, background: 'var(--colorNeutralBackground2)' }}>
                            <div className="row-between">
                              <strong style={{ fontSize: 13 }}>{d.label}</strong>
                              <button className="f-btn sm subtle" onClick={() => { setEditingDim(isEd ? '' : d.key); setDimDraft(val); }}>
                                {isEd ? '取消' : '编辑'}
                              </button>
                            </div>
                            {isEd ? (
                              <div className="col" style={{ gap: 6 }}>
                                <textarea className="f-textarea" rows={2} value={dimDraft} onChange={(e) => setDimDraft(e.target.value)} placeholder="留空保存即清空该维度" />
                                <button className="f-btn primary sm" onClick={() => { setEditingDim(''); mutate('PUT', '/profile', { dimensions: { [d.key]: dimDraft } }, `已更新「${d.label}」`); }}>保存维度</button>
                              </div>
                            ) : (
                              <div className="caption" style={{ whiteSpace: 'pre-wrap' }}>{val || '（暂无记录）'}</div>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {prof?.history?.length > 0 && (
                      <details style={{ marginTop: 4 }}>
                        <summary className="caption" style={{ cursor: 'pointer' }}>查看被替换的画像历史（{prof.history.length} 条，支持一键恢复）</summary>
                        <div className="col" style={{ gap: 6, marginTop: 6 }}>
                          {prof.history.map((h) => (
                            <div key={h.id} className="f-list-row row-between">
                              <div>
                                <strong>{h.dimensionLabel}</strong> <span className="caption">{fmtTime(h.createdAt)}</span>
                                <div className="caption">旧值：{h.oldValue}</div>
                              </div>
                              <button className="f-btn sm" onClick={() => mutate('POST', '/profile/restore', { historyId: h.id }, '已恢复该历史画像')}>一键恢复</button>
                            </div>
                          ))}
                        </div>
                      </details>
                    )}
                  </section>

                  <section className="f-card col" style={{ gap: 8 }}>
                    <h3 className="f-card-title" style={{ margin: 0 }}>💡 人物印象（支持人工锁定防 AI 覆盖）</h3>
                    <div className="row" style={{ gap: 6 }}>
                      <input
                        className="f-input"
                        value={newImpText}
                        onChange={(e) => setNewImpText(e.target.value)}
                        placeholder="手动补充一条准确印象（默认 🔒 人工锁定永久保护）…"
                      />
                      <button
                        className="f-btn primary sm"
                        onClick={() => {
                          if (!newImpText.trim()) return;
                          const text = newImpText.trim();
                          setNewImpText('');
                          mutate('POST', '/impressions', { content: text, manual: true }, '已新增永久保护印象');
                        }}
                      >
                        + 添加
                      </button>
                    </div>

                    {!(dossier.impressions?.length) ? (
                      <div className="caption">暂无人物印象。</div>
                    ) : dossier.impressions.map((imp, idx) => {
                      const isEd = editingImpKey === imp.content;
                      return (
                        <div key={`${imp.content}-${idx}`} className="f-list-row row-between" style={{ alignItems: 'flex-start', gap: 10 }}>
                          <div style={{ flex: 1 }}>
                            {isEd ? (
                              <div className="row" style={{ gap: 6 }}>
                                <input className="f-input" value={editingImpVal} onChange={(e) => setEditingImpVal(e.target.value)} />
                                <button className="f-btn primary sm" onClick={() => { setEditingImpKey(''); mutate('PUT', '/impressions', { oldContent: imp.content, newContent: editingImpVal, manual: true }, '印象已修改并锁定'); }}>保存</button>
                                <button className="f-btn sm" onClick={() => setEditingImpKey('')}>取消</button>
                              </div>
                            ) : (
                              <>
                                <div style={{ fontSize: 13 }}>{imp.content}</div>
                                <div className="caption" style={{ marginTop: 2 }}>
                                  <span className={`f-pill ${imp.manual ? 'ok' : ''}`}>{imp.manual ? '🔒 人工锁定' : '自动整理'}</span>{' '}
                                  {fmtTime(imp.lastObservedAt)}
                                  {imp.sourceChatKeys?.length ? ` · 来源：${imp.sourceChatKeys.map(chatLabel).join(', ')}` : ''}
                                </div>
                              </>
                            )}
                          </div>
                          {!isEd && (
                            <div className="row" style={{ gap: 4 }}>
                              <button className="f-btn sm subtle" onClick={() => { setEditingImpKey(imp.content); setEditingImpVal(imp.content); }}>改</button>
                              <button
                                className="f-btn sm subtle"
                                onClick={() => mutate('PUT', '/impressions', { oldContent: imp.content, manual: !imp.manual }, imp.manual ? '已解除锁定' : '已设为人工锁定保护')}
                              >
                                {imp.manual ? '解锁' : '锁定'}
                              </button>
                              <button
                                className="f-btn sm subtle"
                                onClick={() => {
                                  if (window.confirm(`确定删除印象：\n${imp.content}`)) {
                                    mutate('DELETE', '/impressions', { confirm: true, content: imp.content }, '已删除印象');
                                  }
                                }}
                              >
                                删
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </section>
                </div>
              )}

              {/* 模块 3b：事件记忆与长期语义记忆 */}
              {detailTab === 'memories' && (
                <div className="grid-2" style={{ gap: 12 }}>
                  <section className="f-card col" style={{ gap: 8 }}>
                    <h3 className="f-card-title" style={{ margin: 0 }}>📅 相关事件记忆 ({dossier.episodes?.length || 0})</h3>
                    {!(dossier.episodes?.length) ? <div className="caption">暂无关联事件。</div> : dossier.episodes.map((e, i) => (
                      <div key={e.id || i} className="f-list-row">
                        <div>
                          <div style={{ fontSize: 13 }}>{e.summary || e.what}</div>
                          <div className="caption">{fmtTime(e.occurredAt || e.occurred_at)} · {chatLabel(e.chatKey || e.chat_key)}</div>
                        </div>
                      </div>
                    ))}
                  </section>
                  <section className="f-card col" style={{ gap: 8 }}>
                    <h3 className="f-card-title" style={{ margin: 0 }}>🗂️ 长期语义记忆 ({dossier.livingMemories?.length || 0})</h3>
                    {!(dossier.livingMemories?.length) ? <div className="caption">暂无关联长期语义记忆卡片。</div> : dossier.livingMemories.map((m, i) => (
                      <div key={m.id || i} className="f-list-row">
                        <div>
                          <span className="f-pill">{m.type}</span> <span style={{ fontSize: 13 }}>{m.summary}</span>
                          <div className="caption">{chatLabel(m.scopeKey)} · {fmtTime(m.updatedAt)}</div>
                        </div>
                      </div>
                    ))}
                  </section>
                </div>
              )}

              {/* 模块 4：历史交流记录（按群/跨群 + 机器人回复上下文） */}
              {detailTab === 'messages' && (
                <section className="f-card col" style={{ gap: 10 }}>
                  <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                    <h3 className="f-card-title" style={{ margin: 0 }}>💬 历史交流记录</h3>
                    <div className="row" style={{ gap: 6 }}>
                      <select className="f-select" style={{ width: 'auto' }} value={msgChatFilter} onChange={(e) => setMsgChatFilter(e.target.value)}>
                        <option value="">跨群全部会话</option>
                        {(hdr.sharedGroups || []).map((g) => (
                          <option key={g.chatKey} value={g.chatKey}>{chatLabel(g.chatKey)} ({g.messageCount}句)</option>
                        ))}
                      </select>
                      <button className="f-btn sm" onClick={() => loadMessages(selectedId, msgChatFilter)}>↻ 刷新</button>
                    </div>
                  </div>
                  {loadingMsgs ? (
                    <div className="caption">正在拉取历史交流记录…</div>
                  ) : !messages.length ? (
                    <div className="caption">暂无匹配的发言记录。</div>
                  ) : messages.map((m) => (
                    <div key={`${m.chatKey}-${m.id}`} className="f-list-row col" style={{ alignItems: 'stretch', gap: 4 }}>
                      <div className="row-between">
                        <strong style={{ fontSize: 13 }}>{m.senderName || hdr.displayName}</strong>
                        <span className="caption">{fmtTime(m.ts)} · {chatLabel(m.chatKey)}</span>
                      </div>
                      <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{m.text || '[非文本消息]'}</div>
                      {(m.botReplies || []).map((r) => (
                        <div key={r.id} className="caption" style={{ padding: '4px 8px', borderLeft: '2px solid var(--colorBrandForeground1)', background: 'var(--colorNeutralBackground2)' }}>
                          <strong>↳ 机器人回复：</strong>{r.text}
                        </div>
                      ))}
                    </div>
                  ))}
                </section>
              )}

              {/* 模块 5：亲密度事件流水与相处里程碑 */}
              {detailTab === 'intimacy' && (
                <div className="col" style={{ gap: 12 }}>
                  <section className="f-card col" style={{ gap: 8 }}>
                    <h3 className="f-card-title" style={{ margin: 0 }}>💗 手动补记亲密度事件</h3>
                    <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <select className="f-select" style={{ width: 'auto' }} value={newEvKind} onChange={(e) => setNewEvKind(e.target.value)}>
                        {QUICK_EVENTS.map((ev) => <option key={ev.id} value={ev.id}>{ev.label}</option>)}
                      </select>
                      <input className="f-input" style={{ flex: 1, minWidth: 160 }} value={newEvNote} onChange={(e) => setNewEvNote(e.target.value)} placeholder="简短备注发生了什么（选填）" />
                      <button
                        className="f-btn primary sm"
                        onClick={() => {
                          const n = newEvNote.trim();
                          setNewEvNote('');
                          mutate('POST', '/intimacy-event', { kind: newEvKind, note: n, noDedupe: true }, '已补记亲密度事件');
                        }}
                      >
                        + 记一笔
                      </button>
                    </div>
                    {!(inti?.events?.length) ? (
                      <div className="caption">暂无亲密度事件记录。</div>
                    ) : inti.events.map((ev) => (
                      <div key={ev.id} className="f-list-row row-between">
                        <div>
                          <strong>{ev.label}</strong> <span className={`f-pill ${ev.weight >= 0 ? 'ok' : 'err'}`}>{ev.weight > 0 ? `+${ev.weight}` : ev.weight}</span>
                          <div className="caption">{ev.note || '无备注'} · {chatLabel(ev.chatKey)} · {fmtTime(ev.ts)}</div>
                        </div>
                        <button
                          className="f-btn sm subtle"
                          onClick={() => mutate('DELETE', `/intimacy-event/${ev.id}`, {}, '已撤销该亲密度事件')}
                        >
                          撤销
                        </button>
                      </div>
                    ))}
                  </section>

                  {dossier.timeline?.milestones?.length > 0 && (
                    <section className="f-card col" style={{ gap: 6 }}>
                      <h3 className="f-card-title" style={{ margin: 0 }}>🏆 相处里程碑</h3>
                      {dossier.timeline.milestones.map((ms, i) => (
                        <div key={i} className="f-list-row row-between">
                          <strong>{ms.label}</strong>
                          <span className="caption">{ms.detail}</span>
                        </div>
                      ))}
                    </section>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
