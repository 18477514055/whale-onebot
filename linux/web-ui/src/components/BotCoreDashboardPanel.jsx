import React, { useCallback, useEffect, useState } from 'react';
import { callPeerConsole } from '../api.js';

function fmtUptime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h} 小时 ${m} 分`;
}

/**
 * [layer: shell-desktop] 机器人本体 6 卡运行看板（2026-12-13 Q9 拍板）：
 * 完全脱离 QQ / 任何平台登录状态，只要内置机器人核心运行中即可查看并操作：
 * 1) 实时状态与心情精力卡（含快捷微调心情）
 * 2) 全栈调用与 7 天费用总览（汇总 QQ / B站 / 抖音 / 本地模型网关 / 未来直聊）
 * 3) 记忆、知识库与自我学习资产卡
 * 4) 本地模型网关（作为模型提供方）状态与工作/伴侣模式快切卡
 * 5) 全栈异常与核心体检卡（自动跳过未启用 QQ）
 * 6) 宿主机与核心资源卡
 */
export default function BotCoreDashboardPanel({
  peerId = 'local',
  botId = '',
  botName = '',
  onJumpTab,
  onStartCore,
  onNotify
}) {
  const [ov, setOv] = useState(null);
  const [usage7d, setUsage7d] = useState(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [healthRes, setHealthRes] = useState(null);

  const q = botId ? `?botId=${encodeURIComponent(botId)}` : '';
  const qAnd = (extra) => (q ? `${q}&${extra}` : `?${extra}`);
  const notify = (m) => { if (onNotify) onNotify(m); };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [oRes, uRes] = await Promise.allSettled([
        callPeerConsole(peerId, `api/core/overview${q}`),
        callPeerConsole(peerId, `api/usage/breakdown${qAnd('range=7')}`)
      ]);
      if (oRes.status === 'fulfilled' && oRes.value?.ok) setOv(oRes.value);
      else setOv(null);
      if (uRes.status === 'fulfilled') setUsage7d(uRes.value);
    } finally {
      setLoading(false);
    }
  }, [peerId, q]);

  useEffect(() => {
    load();
    const t = setInterval(load, 8000);
    return () => clearInterval(t);
  }, [load]);

  const nudgeMood = async (dMood, dEnergy) => {
    setBusy(true);
    try {
      await callPeerConsole(peerId, `api/local/mood/nudge${q}`, {
        method: 'POST',
        body: JSON.stringify({ dMood, dEnergy, note: '本体看板快捷微调' })
      });
      notify(`✅ 已微调心情 (${dMood >= 0 ? `+${dMood}` : dMood}) / 精力 (${dEnergy >= 0 ? `+${dEnergy}` : dEnergy})`);
      await load();
    } catch (err) {
      notify(`微调心情失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const toggleGatewayMode = async (nextMode) => {
    setBusy(true);
    try {
      await callPeerConsole(peerId, `api/config${q}`, {
        method: 'POST',
        body: JSON.stringify({ core: { gateway: { mode: nextMode } } })
      });
      notify(`✅ 本地模型网关已切换为「${nextMode === 'companion' ? '伴侣模式（注入实时心情与作息）' : '工作助手模式（冷静客观）'}」`);
      await load();
    } catch (err) {
      notify(`切换网关模式失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const runCoreHealthCheck = async () => {
    setBusy(true);
    try {
      const res = await callPeerConsole(peerId, `api/health/check${q}`, { method: 'POST', body: '{}' });
      setHealthRes(res);
      notify(res?.healthy ? '✅ 机器人核心体检通过（未启用平台已自动跳过）' : '⚠️ 核心体检发现需关注项，见下方明细');
    } catch (err) {
      notify(`核心体检失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  if (!ov) {
    return (
      <section className="f-card col" style={{ gap: 12, padding: 24, alignItems: 'flex-start' }}>
        <h2 className="f-card-title">🧠 机器人本体尚未启动</h2>
        <div className="caption">
          内置机器人核心完全独立于 QQ 等任何平台——无需登录 QQ，启动本体核心即可立刻查看心情、精力、记忆库、知识库，并通过本地模型网关将「{botName || '该机器人'}」作为模型提供方使用。
        </div>
        <div className="row" style={{ gap: 8 }}>
          {onStartCore && (
            <button className="f-btn primary" onClick={onStartCore}>▶ 立即启动机器人核心</button>
          )}
          <button className="f-btn" disabled={loading} onClick={load}>{loading ? '刷新中…' : '↻ 重新检测'}</button>
        </div>
      </section>
    );
  }

  const moodGlobal = ov.mood?.global || ov.mood || {};
  const moodVal = moodGlobal.mood != null ? Math.round(Number(moodGlobal.mood)) : null;
  const energyVal = moodGlobal.energy != null ? Math.round(Number(moodGlobal.energy)) : null;
  const moodLabel = moodGlobal.label || moodGlobal.moodLabel || '平稳';
  const isSleeping = Boolean(moodGlobal.sleeping || ov.mood?.sleeping);
  const total7dRuns = Number(usage7d?.totals?.runs ?? usage7d?.runs ?? 0);
  const total7dYuan = Number(usage7d?.totals?.cost ?? usage7d?.totals?.yuan ?? usage7d?.yuan ?? 0);
  const memMb = ov.host?.memoryMb ?? (ov.host?.rssBytes ? Math.round(ov.host.rssBytes / (1024 * 1024)) : null);

  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div>
          <h2 className="f-card-title" style={{ margin: 0 }}>🧠 机器人本体运行看板（6 项独立观测 · 零平台登录依赖）</h2>
          <div className="caption">即使不登录 QQ 或任何社交平台，也可实时查看心情、记忆、全栈费用与模型网关状态。</div>
        </div>
        <button className="f-btn sm" disabled={loading} onClick={load}>{loading ? '刷新中…' : '↻ 刷新本体看板'}</button>
      </div>

      {/* 第一排：卡 1 实时状态与心情精力 + 卡 2 全栈调用与 7 天费用 */}
      <div className="grid-2">
        <section className="f-card col" style={{ gap: 10 }}>
          <div className="f-card-header">
            <h3 className="f-card-title">1. 实时状态与心情精力</h3>
            <span className="f-pill ok">🟢 核心运行中 · {fmtUptime(ov.uptimeSec)}</span>
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <span className="f-pill">心情：{moodLabel}{moodVal != null ? ` (${moodVal})` : ''}</span>
            <span className="f-pill">精力：{energyVal != null ? `${energyVal}` : '—'}</span>
            <span className={`f-pill ${isSleeping ? 'warn' : 'ok'}`}>{isSleeping ? '🌙 休眠时段' : '☀️ 清醒活跃'}</span>
            <span className="f-pill">运行模式：{ov.runtimeMode === 'observe' ? '仅观察' : '主动运行'}</span>
          </div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <button className="f-btn sm" disabled={busy} onClick={() => nudgeMood(10, 5)}>😊 心情 +10</button>
            <button className="f-btn sm" disabled={busy} onClick={() => nudgeMood(-10, 0)}>😔 心情 -10</button>
            <button className="f-btn sm" disabled={busy} onClick={() => nudgeMood(0, 15)}>⚡ 补充精力 +15</button>
          </div>
        </section>

        <section className="f-card col" style={{ gap: 10 }}>
          <div className="f-card-header">
            <h3 className="f-card-title">2. 全栈调用与 7 天费用总览</h3>
            <span className="f-pill">跨平台 + 网关汇总</span>
          </div>
          <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
            <div>
              <div className="caption">今日 Token / 费用</div>
              <strong>{Math.round((ov.usage?.todayTokens || 0) / 1000)}k · ¥{(ov.usage?.todayYuan || 0).toFixed(2)}</strong>
            </div>
            <div>
              <div className="caption">近 7 天总调用 / 费用</div>
              <strong>{total7dRuns} 次 · ¥{total7dYuan.toFixed(2)}</strong>
            </div>
          </div>
          <div className="col" style={{ gap: 4 }}>
            {(ov.recentSessions || []).slice(0, 4).map((s) => (
              <div key={s.id} className="row-between caption" style={{ gap: 6 }}>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  [{s.platform || 'core'}] {s.triggerSummary || s.chatKey || '会话'}
                </span>
                <span className="mono">{s.model || '—'}</span>
              </div>
            ))}
            {(!ov.recentSessions || ov.recentSessions.length === 0) && (
              <div className="caption">暂无最近调用流水（发起网关对话或上线平台后将实时记录思考链与花费）。</div>
            )}
          </div>
        </section>
      </div>

      {/* 第二排：卡 3 记忆/知识库资产 + 卡 4 本地模型网关状态 */}
      <div className="grid-2">
        <section className="f-card col" style={{ gap: 10 }}>
          <div className="f-card-header">
            <h3 className="f-card-title">3. 记忆、知识库与自我学习资产</h3>
            <span className="f-pill ok">本地持久化</span>
          </div>
          <div className="row" style={{ gap: 16, flexWrap: 'wrap' }}>
            <div>
              <div className="caption">长期记忆</div>
              <strong>{ov.assets?.memories ?? 0} 条</strong>
            </div>
            <div>
              <div className="caption">人物档案</div>
              <strong>{ov.assets?.people ?? 0} 人</strong>
            </div>
            <div>
              <div className="caption">知识库条目</div>
              <strong>{ov.assets?.kbDocs ?? 0} 条</strong>
            </div>
          </div>
          {onJumpTab && (
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              <button className="f-btn sm" onClick={() => onJumpTab('persona')}>🎭 人设管理</button>
              <button className="f-btn sm" onClick={() => onJumpTab('work')}>💼 工作分区</button>
              <button className="f-btn sm" onClick={() => onJumpTab('tools')}>🧰 工具列表</button>
            </div>
          )}
        </section>

        <section className="f-card col" style={{ gap: 10 }}>
          <div className="f-card-header">
            <h3 className="f-card-title">4. 本地模型网关（作为模型提供方）</h3>
            <span className="f-pill ok">今日 {ov.gateway?.todayCalls ?? 0} 次 · 累计 {ov.gateway?.totalCalls ?? 0} 次</span>
          </div>
          <div className="caption">
            外部客户端（Cursor / OpenWebUI / DSH）通过本地 OpenAI 接口直接与该机器人协作，无需任何社交平台在线。
          </div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="caption">网关对话人格：</span>
            <button
              className={`f-btn sm ${ov.gatewayMode !== 'companion' ? 'primary' : ''}`}
              disabled={busy}
              onClick={() => toggleGatewayMode('work')}
            >
              💼 工作助手模式（冷静客观）
            </button>
            <button
              className={`f-btn sm ${ov.gatewayMode === 'companion' ? 'primary' : ''}`}
              disabled={busy}
              onClick={() => toggleGatewayMode('companion')}
            >
              💬 伴侣模式（带实时心情/作息）
            </button>
          </div>
        </section>
      </div>

      {/* 第三排：卡 5 全栈异常与核心体检 + 卡 6 宿主机与核心资源 */}
      <div className="grid-2">
        <section className="f-card col" style={{ gap: 10 }}>
          <div className="f-card-header">
            <h3 className="f-card-title">5. 全栈异常（incidentPilot）与核心体检</h3>
            <span className={`f-pill ${ov.openIncidents > 0 ? 'warn' : 'ok'}`}>
              {ov.openIncidents > 0 ? `未处置 ${ov.openIncidents} 组` : '零未处置异常'}
            </span>
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button className="f-btn sm primary" disabled={busy} onClick={runCoreHealthCheck}>🧪 立即核心体检</button>
            <span className="caption">未启用 QQ 协议通道时将自动跳过 OneBot 检查。</span>
          </div>
          {healthRes?.checks?.length > 0 && (
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              {healthRes.checks.map((c, idx) => (
                <span key={c.name || idx} className={`f-pill ${c.skipped ? '' : (c.ok ? 'ok' : 'err')}`}>
                  {c.name}: {c.skipped ? '已跳过' : (c.ok ? '正常' : '异常')}
                </span>
              ))}
            </div>
          )}
        </section>

        <section className="f-card col" style={{ gap: 10 }}>
          <div className="f-card-header">
            <h3 className="f-card-title">6. 宿主机与核心进程资源</h3>
            <span className="f-pill mono">PID {ov.pid} · :{ov.port}</span>
          </div>
          <div className="row" style={{ gap: 16, flexWrap: 'wrap' }}>
            <div>
              <div className="caption">内存占用</div>
              <strong>{memMb != null ? `${memMb} MB` : '—'}</strong>
            </div>
            <div>
              <div className="caption">已接 MCP 服务</div>
              <strong>{ov.mcpCount ?? 0} 个</strong>
            </div>
            <div>
              <div className="caption">已禁用工具</div>
              <strong>{ov.disabledToolsCount ?? 0} 项</strong>
            </div>
            <div>
              <div className="caption">QQ 通道状态</div>
              <strong>{ov.onebotEnabled ? (ov.onebotConnected ? '已挂载在线' : '待登录（不影响本体）') : '纯本体模式'}</strong>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
