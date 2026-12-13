import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiJson } from '../api.js';
import SplitGuiCanvas from './SplitGuiCanvas.jsx';

/**
 * 「双号零篡改 GUI 模式」独立整页模拟屏工作台：
 * - 占据整个工作区页面（支持一键「⛶ 占满全窗」覆盖顶栏与侧栏进入 100% 沉浸模式）；
 * - 专为人工手动操作原版官方 QQ 设计：大视野 1280×800 迷你桌面、流畅无闪屏刷新、精准点击/右键/滚轮与焦点输入；
 * - 绑定发言号、后台发送测试、进程与窗口排障收纳在顶部可折叠抽屉，默认绝不占用画面空间。
 */
export default function SplitGuiScreenPage({
  peers = [],
  allBots = [],
  initialPeerId = '',
  initialBotId = '',
  onRefreshBots,
  onOpenPlatformDetail
}) {
  // 筛选支持双号虚拟屏的本机 / WSL2 QQ 机器人
  const eligibleBots = useMemo(() => {
    return (allBots || []).filter((b) => {
      const pid = b.peerId || 'local';
      const isLocalish = pid === 'local' || pid === 'local-wsl2';
      const hasQq = !Array.isArray(b.platforms) || b.platforms.includes('qq');
      return isLocalish && hasQq;
    });
  }, [allBots]);

  // 默认优先选中传入的 botId，其次选中正在运行 split-gui 的机器人，再次选第一台本机/WSL2 QQ 机器人
  const pickDefaultKey = useCallback(() => {
    if (initialBotId) {
      const pid = initialPeerId || 'local';
      return `${pid}::${initialBotId}`;
    }
    const runningSplit = eligibleBots.find((b) => (
      b.runtime?.qq?.raw?.qqRunMode === 'split-gui'
      || b.runtime?.qq?.raw?.splitGui
      || b.runtime?.qq?.running
    ));
    const target = runningSplit || eligibleBots[0];
    return target ? `${target.peerId || 'local'}::${target.id}` : '';
  }, [eligibleBots, initialPeerId, initialBotId]);

  const [selectedKey, setSelectedKey] = useState(pickDefaultKey);
  useEffect(() => {
    if (!selectedKey && eligibleBots.length > 0) {
      setSelectedKey(pickDefaultKey());
    }
  }, [selectedKey, eligibleBots.length, pickDefaultKey]);

  const selectedBot = useMemo(() => {
    const [pid, bid] = String(selectedKey || '').split('::');
    if (bid) {
      const exact = eligibleBots.find((b) => (b.peerId || 'local') === pid && b.id === bid);
      if (exact) return exact;
    }
    return eligibleBots[0] || (initialBotId ? { peerId: initialPeerId || 'local', id: initialBotId, name: initialBotId } : null);
  }, [selectedKey, eligibleBots, initialPeerId, initialBotId]);

  const peerId = selectedBot?.peerId || initialPeerId || 'local';
  const botId = selectedBot?.id || initialBotId || '';
  const hostPrefix = peerId === 'local-wsl2' ? '/api/peers/local-wsl2/host' : '/api/host';
  const baseUrl = botId ? `${hostPrefix}/bots/${encodeURIComponent(botId)}/split-gui` : '';

  const [status, setStatus] = useState(null);
  const [diag, setDiag] = useState(null);
  const [tick, setTick] = useState(Date.now());
  const [refreshMs, setRefreshMs] = useState(1000); // 整页模拟屏默认 1 秒流畅刷新
  const [immersive, setImmersive] = useState(false); // 占满整个浏览器窗口（盖住顶栏与侧栏）
  const [drawer, setDrawer] = useState(''); // '' | 'tools' | 'diag'
  const [pasteInput, setPasteInput] = useState('');
  const [speakerInput, setSpeakerInput] = useState('');
  const [testTarget, setTestTarget] = useState('');
  const [testIsGroup, setTestIsGroup] = useState(true);
  const [testText, setTestText] = useState('');
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');
  const [cursorPt, setCursorPt] = useState({ x: 640, y: 400 });
  const toastTimerRef = useRef(null);

  const notify = useCallback((m) => {
    setToast(m);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(''), 3800);
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  // 按 Esc 退出沉浸全窗模式
  useEffect(() => {
    if (!immersive) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') setImmersive(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [immersive]);

  const fetchStatus = useCallback(async () => {
    if (!baseUrl) return;
    try {
      const res = await apiJson(`${baseUrl}/status`);
      if (res?.ok) {
        if (res.splitGui) {
          setStatus(res.splitGui);
          setSpeakerInput((cur) => cur || res.splitGui.speakerUin || '');
        }
        if (res.diag) setDiag(res.diag);
      } else {
        setStatus(null);
      }
    } catch {
      setStatus(null);
    }
  }, [baseUrl]);

  useEffect(() => {
    setStatus(null);
    setDiag(null);
    setSpeakerInput('');
    setTick(Date.now());
    fetchStatus();
  }, [baseUrl, fetchStatus]);

  useEffect(() => {
    if (!refreshMs || !baseUrl) return undefined;
    const t = setInterval(() => {
      setTick(Date.now());
      fetchStatus();
    }, refreshMs);
    return () => clearInterval(t);
  }, [refreshMs, baseUrl, fetchStatus]);

  const triggerRefresh = useCallback(() => {
    setTick(Date.now());
  }, []);

  const handleKey = async (key) => {
    if (!baseUrl) return;
    try {
      await apiJson(`${baseUrl}/key`, { method: 'POST', body: JSON.stringify({ key }) });
      setTimeout(() => setTick(Date.now()), 260);
    } catch (err) {
      notify(`按键发送失败：${err.message}`);
    }
  };

  const handleQuickScroll = async (deltaY) => {
    if (!baseUrl) return;
    try {
      await apiJson(`${baseUrl}/scroll`, {
        method: 'POST',
        body: JSON.stringify({ x: cursorPt.x || 640, y: cursorPt.y || 400, deltaY, steps: 5 })
      });
      setTimeout(() => setTick(Date.now()), 180);
    } catch (err) {
      notify(`滚动失败：${err.message}`);
    }
  };

  const handlePasteText = async () => {
    if (!pasteInput || !baseUrl) return;
    setBusy(true);
    try {
      await apiJson(`${baseUrl}/text`, { method: 'POST', body: JSON.stringify({ text: pasteInput }) });
      setPasteInput('');
      setTimeout(() => setTick(Date.now()), 260);
    } catch (err) {
      notify(`远程输入失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const runSpeakerOp = async (label, pathSuffix) => {
    if (!baseUrl) return;
    setBusy(true);
    try {
      await apiJson(`${baseUrl}/${pathSuffix}`, { method: 'POST', body: '{}' });
      notify(`✅ ${label}完成`);
      setTimeout(() => { setTick(Date.now()); fetchStatus(); }, 800);
    } catch (err) {
      notify(`${label}失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleStartBot = async () => {
    if (!botId) return;
    setBusy(true);
    try {
      await apiJson(`${hostPrefix}/bots/${encodeURIComponent(botId)}/start`, {
        method: 'POST',
        body: JSON.stringify({ role: 'qq', autoStagger: false })
      });
      notify('✅ 已启动双号零篡改模式，正在拉起后台迷你桌面…');
      if (onRefreshBots) onRefreshBots();
      setTimeout(() => { setTick(Date.now()); fetchStatus(); }, 2500);
      setTimeout(() => { setTick(Date.now()); fetchStatus(); }, 5500);
    } catch (err) {
      notify(`启动失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleBindSpeaker = async () => {
    const clean = speakerInput.trim();
    if (!/^\d{5,12}$/.test(clean)) {
      notify('请输入正确的发言号 QQ 号码（5~12 位数字）');
      return;
    }
    setBusy(true);
    try {
      await apiJson(`${baseUrl}/speaker-uin`, { method: 'POST', body: JSON.stringify({ uin: clean }) });
      notify(`✅ 已绑定发言号 QQ（${clean.slice(0, 3)}***）`);
      await fetchStatus();
    } catch (err) {
      notify(`绑定发言号失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleTestSend = async () => {
    if (!testTarget.trim() || !testText.trim()) {
      notify('请填写目标群号/QQ号与测试正文');
      return;
    }
    setBusy(true);
    try {
      await apiJson(`${baseUrl}/test-send`, {
        method: 'POST',
        body: JSON.stringify({
          ...(testIsGroup ? { group_id: testTarget.trim() } : { user_id: testTarget.trim() }),
          text: testText.trim()
        })
      });
      notify('✅ 已通过后台虚拟屏原版官方 QQ 发出测试消息');
      setTestText('');
      setTimeout(() => { setTick(Date.now()); fetchStatus(); }, 450);
    } catch (err) {
      notify(`后台发送失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const speakerOnline = Boolean(status?.speakerRunning);
  const botRunning = Boolean(selectedBot?.runtime?.qq?.running || speakerOnline);

  return (
    <div className={`split-screen-page ${immersive ? 'immersive' : ''}`}>
      {/* 顶部紧凑单行控制栏（仅占 ~46px，把剩下 93% 空间完整让给虚拟桌面画布） */}
      <div className="split-screen-toolbar">
        <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <strong style={{ fontSize: 13, whiteSpace: 'nowrap' }}>🖥️ 模拟屏</strong>
          {eligibleBots.length > 0 ? (
            <select
              className="f-select"
              style={{ width: 'auto', minWidth: 150, padding: '3px 8px', fontSize: 12 }}
              value={selectedBot ? `${selectedBot.peerId || 'local'}::${selectedBot.id}` : ''}
              onChange={(e) => setSelectedKey(e.target.value)}
              title="切换要查看的双号机器人模拟屏"
            >
              {eligibleBots.map((b) => {
                const pid = b.peerId || 'local';
                const pName = peers.find((p) => p.peerId === pid)?.name || (pid === 'local-wsl2' ? 'WSL 2' : '本机');
                return (
                  <option key={`${pid}::${b.id}`} value={`${pid}::${b.id}`}>
                    {b.name || b.id}（{pName}）
                  </option>
                );
              })}
            </select>
          ) : (
            <span className="caption">暂无本机/WSL2 QQ 机器人</span>
          )}

          <span className={`f-pill ${speakerOnline ? 'ok' : 'warn'}`} style={{ fontSize: 11 }}>
            {speakerOnline ? `在线 ${status?.speakerDisplay || ':91'}` : (botRunning ? '启动中…' : '未运行')}
          </span>
          {status?.speakerCleanPath && <span className="f-pill ok" style={{ fontSize: 11 }}>零篡改</span>}
          {status?.listenerOnline && <span className="f-pill ok" style={{ fontSize: 11 }}>听筒在线</span>}
        </div>

        <div className="row" style={{ gap: 5, flexWrap: 'wrap', alignItems: 'center' }}>
          <select
            className="f-select"
            style={{ width: 'auto', padding: '3px 6px', fontSize: 12 }}
            value={refreshMs}
            onChange={(e) => setRefreshMs(Number(e.target.value))}
            title="画面刷新频率"
          >
            <option value={500}>0.5秒 实时</option>
            <option value={1000}>1秒 流畅</option>
            <option value={2000}>2秒 标准</option>
            <option value={0}>暂停刷新</option>
          </select>
          <button className="f-btn sm" onClick={() => { setTick(Date.now()); fetchStatus(); }} title="立即抓取一帧">↻</button>
          <button className="f-btn sm" onClick={() => handleQuickScroll(-240)} title="在当前光标位置向上滚动">⬆ 上滚</button>
          <button className="f-btn sm" onClick={() => handleQuickScroll(240)} title="在当前光标位置向下滚动">⬇ 下滚</button>
          <button className="f-btn sm" onClick={() => handleKey('Return')}>Enter</button>
          <button className="f-btn sm" onClick={() => handleKey('BackSpace')}>退格</button>
          <button className="f-btn sm" onClick={() => handleKey('ctrl+f')}>Ctrl+F</button>
          <button className="f-btn sm" onClick={() => handleKey('ctrl+a')}>Ctrl+A</button>
          <button className="f-btn sm" onClick={() => handleKey('ctrl+q')} title="标准退出 QQ">Ctrl+Q</button>

          <input
            className="f-input"
            style={{ width: 155, padding: '3px 8px', fontSize: 12 }}
            placeholder="输入文字粘贴到焦点…"
            value={pasteInput}
            onChange={(e) => setPasteInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') handlePasteText(); }}
          />
          <button className="f-btn sm" disabled={busy || !pasteInput} onClick={handlePasteText}>输入</button>

          <button className="f-btn sm" disabled={busy || !botId} onClick={() => runSpeakerOp('唤回官方 QQ 主窗口', 'restore-window')} title="唤回被最小化或隐藏的 QQ 主窗口">🪟 唤回</button>
          <button className="f-btn sm" disabled={busy || !botId} onClick={() => runSpeakerOp('清理残留并重启发言号 QQ', 'restart-speaker')} title="安全清理同配置残留并重启发言号 QQ">↻ 重启QQ</button>
          <button className="f-btn sm danger" disabled={busy || !botId} onClick={() => runSpeakerOp('优雅退出发言号 QQ', 'stop-speaker')} title="仅优雅退出发言号 QQ，不断开账号 A 听筒号">⏹ 退出QQ</button>

          <button
            className={`f-btn sm ${drawer === 'tools' ? 'primary' : ''}`}
            onClick={() => setDrawer((d) => (d === 'tools' ? '' : 'tools'))}
          >
            🔧 绑定与测试
          </button>
          <button
            className={`f-btn sm ${drawer === 'diag' ? 'primary' : ''}`}
            onClick={() => setDrawer((d) => (d === 'diag' ? '' : 'diag'))}
          >
            🩺 排障
          </button>
          {selectedBot && onOpenPlatformDetail && (
            <button
              className="f-btn sm"
              onClick={() => onOpenPlatformDetail({
                peerId,
                botId: selectedBot.id,
                botName: selectedBot.name || selectedBot.id,
                platform: 'qq',
                subTab: 'start',
                origin: 'bots'
              })}
              title="前往该机器人的 QQ 启动与听筒号登录页"
            >
              听筒号/设置 ↗
            </button>
          )}
          <button
            className={`f-btn sm ${immersive ? 'primary' : ''}`}
            onClick={() => setImmersive((v) => !v)}
            title={immersive ? '退出占满全窗 (Esc)' : '隐藏顶栏与侧栏，让模拟屏占满整个窗口'}
          >
            {immersive ? '🗗 退出全窗' : '⛶ 占满全窗'}
          </button>
        </div>
      </div>

      {/* 轻量浮动提示条 */}
      {toast && (
        <div className="split-screen-toast">{toast}</div>
      )}

      {/* 可折叠抽屉 1：发言号绑定与后台 GUI 发送测试（默认收起，不占画布面积） */}
      {drawer === 'tools' && (
        <div className="split-screen-drawer">
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <strong style={{ fontSize: 12 }}>发言号 QQ 绑定：</strong>
            <input
              className="f-input mono"
              style={{ width: 155, padding: '4px 8px', fontSize: 12 }}
              placeholder="扫码后填入发言号 QQ"
              value={speakerInput}
              onChange={(e) => setSpeakerInput(e.target.value)}
            />
            <button className="f-btn primary sm" disabled={busy} onClick={handleBindSpeaker}>
              {status?.speakerUin ? '更新绑定' : '绑定发言号'}
            </button>
            {status?.speakerUin && (
              <span className="caption">已绑定 {String(status.speakerUin).slice(0, 3)}*** · 累计发送 {status.sendStats?.ok || 0} 次</span>
            )}
            <span style={{ opacity: 0.3 }}>|</span>
            <strong style={{ fontSize: 12 }}>🧪 后台自动切群发送测试：</strong>
            <select className="f-select" style={{ width: 'auto', padding: '4px 8px', fontSize: 12 }} value={testIsGroup ? 'group' : 'private'} onChange={(e) => setTestIsGroup(e.target.value === 'group')}>
              <option value="group">群聊</option>
              <option value="private">私聊</option>
            </select>
            <input
              className="f-input mono"
              style={{ width: 135, padding: '4px 8px', fontSize: 12 }}
              placeholder={testIsGroup ? '测试群号' : '测试好友 QQ'}
              value={testTarget}
              onChange={(e) => setTestTarget(e.target.value)}
            />
            <input
              className="f-input"
              style={{ flex: 1, minWidth: 160, padding: '4px 8px', fontSize: 12 }}
              placeholder="输入一句简短测试消息（免手动切群）"
              value={testText}
              onChange={(e) => setTestText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handleTestSend(); }}
            />
            <button className="f-btn primary sm" disabled={busy} onClick={handleTestSend}>后台发送</button>
          </div>
        </div>
      )}

      {/* 可折叠抽屉 2：进程与窗口排障 */}
      {drawer === 'diag' && (
        <div className="split-screen-drawer mono" style={{ fontSize: 12 }}>
          <div>
            显示器：{diag?.display || status?.speakerDisplay || '—'} · 主 PID：{diag?.mainPid || '未运行'} · 同配置 QQ 进程数：{diag?.profileQqPidCount ?? '?'} · Bugly 崩溃文件：{diag?.crashCount ?? 0} · 当前光标：({cursorPt.x}, {cursorPt.y})
          </div>
          <div>配置目录：{diag?.profileHome || '—'}</div>
          <div>
            检测到的 QQ 窗口（{diag?.windows?.length || 0} 个）：
            {(diag?.windows || []).map((w) => `[${w.id} "${w.title || 'QQ'}" ${w.width}x${w.height}]`).join(' ') || '无'}
          </div>
        </div>
      )}

      {/* 主舞台：100% 铺满剩余页面高度与宽度，可直接点击/右键/滚轮手动操作 */}
      <div className="split-screen-stage">
        {!botId ? (
          <div className="col" style={{ alignItems: 'center', gap: 10, color: '#cbd5e1' }}>
            <div style={{ fontSize: 15, fontWeight: 600 }}>尚未检测到可用的双号机器人实例</div>
            <div className="caption" style={{ color: '#94a3b8' }}>请先在本机 Linux / WSL 2 创建一个 QQ 机器人，并在「桌面设置」确认开启「双号零篡改 GUI 模式」。</div>
          </div>
        ) : !speakerOnline ? (
          <div className="col" style={{ alignItems: 'center', gap: 12, color: '#cbd5e1', padding: 32, textAlign: 'center' }}>
            <div style={{ fontSize: 16, fontWeight: 600 }}>
              「{selectedBot?.name || botId}」的虚拟屏尚未启动
            </div>
            <div className="caption" style={{ color: '#94a3b8', maxWidth: 480 }}>
              启动后将自动在不可见 Xvfb 迷你 Linux 桌面（壁纸 + 底部任务栏 + 系统托盘）中拉起 100% 零篡改原版官方 QQ，点击、右键、滚轮全在这里直接操作。
            </div>
            <div className="row" style={{ gap: 10 }}>
              <button className="f-btn primary" disabled={busy} onClick={handleStartBot}>
                ▶ 一键启动双号模拟屏
              </button>
              <button className="f-btn" onClick={() => { setTick(Date.now()); fetchStatus(); }}>
                ↻ 刷新状态
              </button>
            </div>
          </div>
        ) : (
          <SplitGuiCanvas
            baseUrl={baseUrl}
            tick={tick}
            fullBleed
            busy={busy}
            onTriggerRefresh={triggerRefresh}
            onNotify={notify}
            onCursorMove={(pt) => setCursorPt({ x: pt.x, y: pt.y })}
          />
        )}
      </div>
    </div>
  );
}
