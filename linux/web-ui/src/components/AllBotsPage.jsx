import React, { useMemo, useState } from 'react';
import { osBadge } from '../api.js';

function normPlatform(p) {
  return p === 'bili' ? 'bilibili' : String(p || '').toLowerCase();
}

/**
 * 侧栏第 3 项「全部机器人」（对齐 Q2-4）：
 * - 汇总本控制台能操控的所有设备上的全部机器人卡片（离线设备保留缓存摘要并灰态展示）；
 * - 每张卡片展示：机器人名称、所在设备、几大平台主要状态；
 * - 点击进入统一的「机器人详情页」（带 origin='bots' 记住来路）；
 * - 顶部提供自适应设备流程的「✨ 一键部署机器人」。
 */
export default function AllBotsPage({ peers = [], allBots = [], onRefresh, onOpenBotDetail, onOpenNewBot }) {
  const [query, setQuery] = useState('');
  const [filterPeerId, setFilterPeerId] = useState('all');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (allBots || []).filter((b) => {
      if (filterPeerId !== 'all' && b.peerId !== filterPeerId) return false;
      if (!q) return true;
      return String(b.name || b.id).toLowerCase().includes(q)
        || String(b.peerName || '').toLowerCase().includes(q)
        || String(b.id || '').toLowerCase().includes(q);
    });
  }, [allBots, query, filterPeerId]);

  return (
    <div className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      <header className="command-bar">
        <div>
          <div className="command-breadcrumb">Whale OneBot 控制台 / 全部机器人</div>
          <h1 className="command-title">🤖 全部机器人（跨设备 · {allBots.length} 台）</h1>
        </div>
        <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          <input
            className="f-input"
            style={{ width: 200 }}
            placeholder="搜索机器人或设备…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <select className="f-select" style={{ width: 'auto' }} value={filterPeerId} onChange={(e) => setFilterPeerId(e.target.value)}>
            <option value="all">全部设备</option>
            {peers.map((p) => (
              <option key={p.peerId} value={p.peerId}>{osBadge(p.os).icon} {p.name}</option>
            ))}
          </select>
          <button className="f-btn" onClick={onRefresh}>↻ 刷新</button>
          <button className="f-btn primary" onClick={() => onOpenNewBot(filterPeerId === 'all' ? 'local' : filterPeerId)}>
            ✨ 一键部署机器人
          </button>
        </div>
      </header>

      {!filtered.length ? (
        <section className="f-card col" style={{ alignItems: 'center', padding: 36, textAlign: 'center' }}>
          <div style={{ fontSize: 32 }}>🤖</div>
          <strong>当前没有匹配的机器人</strong>
          <span className="caption">点击右上角「✨ 一键部署机器人」，按目标设备自动完成环境检查与开箱。</span>
          <button className="f-btn primary" onClick={() => onOpenNewBot('local')}>✨ 一键部署机器人</button>
        </section>
      ) : (
        <div className="grid-2 f-stagger">
          {filtered.map((bot) => {
            const bOs = osBadge(bot.peerOs);
            const plats = [...new Set([...(bot.platforms || []), ...(bot.bindings || []).map((x) => x.platform)].map(normPlatform))];
            const offline = bot.peerConnected === false;
            return (
              <button
                key={`${bot.peerId}:${bot.id}`}
                className="f-card f-card-interactive"
                style={{ textAlign: 'left', ...(offline ? { opacity: 0.62 } : {}) }}
                onClick={() => onOpenBotDetail({
                  peerId: bot.peerId,
                  peerName: bot.peerName,
                  botId: bot.id,
                  botName: bot.name || bot.id,
                  origin: 'bots'
                })}
              >
                <div className="row-between" style={{ marginBottom: 8 }}>
                  <div className="row" style={{ gap: 10 }}>
                    <div className="platform-tile" style={{ width: 40, height: 40, fontSize: 20 }}>🤖</div>
                    <div className="col" style={{ gap: 2 }}>
                      <strong style={{ fontSize: 15 }}>{bot.name || bot.id}</strong>
                      <span className="caption">
                        所在设备：{bOs.icon} {bot.peerName} {offline ? '（设备离线 · 缓存快照）' : ''}
                      </span>
                    </div>
                  </div>
                  {(() => {
                    const coreUp = Boolean(bot.agentRunning || bot.runtime?.agent?.running);
                    const platformOnline = Boolean(bot.qqOnline || bot.biliRunning || bot.douyinVerified);
                    const hasErr = Boolean((plats.includes('qq') && bot.qqTone === 'err') || (plats.includes('bilibili') && bot.biliTone === 'err') || (plats.includes('douyin') && bot.douyinTone === 'err'));
                    const pillCls = offline ? '' : ((coreUp || platformOnline) ? 'ok' : (hasErr ? 'err' : 'warn'));
                    const pillText = offline
                      ? '缓存'
                      : (coreUp
                        ? (plats.length === 0 ? '核心运行中（纯本体）' : '核心运行中')
                        : (platformOnline ? '运行中' : (plats.includes('qq') && bot.qqBadge ? bot.qqBadge : '未启动')));
                    return <span className={`f-pill ${pillCls}`}>{pillText}</span>;
                  })()}
                </div>

                {/* 几大平台主要状态 */}
                <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
                  {plats.map((pl) => {
                    if (pl === 'qq') {
                      const online = Boolean(bot.qqOnline);
                      const tone = offline ? '' : (online ? 'ok' : (bot.qqTone === 'err' ? 'err' : 'warn'));
                      const label = bot.qqBadge || (online ? `在线${bot.qqUin ? ` (${bot.qqUin})` : ''}` : '未启动');
                      return (
                        <span key={pl} className={`f-pill ${tone}`}>
                          💬 QQ：{label}
                        </span>
                      );
                    }
                    if (pl === 'bilibili') {
                      const on = Boolean(bot.biliRunning || bot.runtime?.bili?.running);
                      const tone = offline ? '' : (on ? 'ok' : (bot.biliTone === 'err' ? 'err' : ''));
                      const label = bot.biliBadge || (on ? '运行中' : '未启动');
                      return <span key={pl} className={`f-pill ${tone}`}>📺 bilibili：{label}</span>;
                    }
                    if (pl === 'douyin') {
                      const tone = offline ? '' : (bot.douyinVerified ? 'ok' : (bot.douyinTone === 'err' ? 'err' : ''));
                      const label = bot.douyinBadge || (bot.douyinSaved ? '已存待核验' : '未登录');
                      return <span key={pl} className={`f-pill ${tone}`}>🎵 抖音：{label}</span>;
                    }
                    return <span key={pl} className={`f-pill`}>{pl}</span>;
                  })}
                </div>

                <div className="row-between">
                  <span className="caption mono">ID: {bot.id}</span>
                  <span className="caption" style={{ color: 'var(--colorBrandForeground1)', fontWeight: 600 }}>进入机器人详情 →</span>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
