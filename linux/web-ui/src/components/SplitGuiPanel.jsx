import React, { useCallback, useEffect, useState } from 'react';
import { apiJson } from '../api.js';
import SplitGuiCanvas from './SplitGuiCanvas.jsx';

/**
 * 「双号零篡改 GUI 模式」完整迷你远程桌面与排障工作台：
 * - 实时展示运行在 Xvfb 中的 100% 零篡改原版官方 QQ 画面；
 * - 完整鼠标/键盘交互：左键、双击、右键菜单、滚轮滚动聊天记录、向当前焦点直接粘贴文本与快捷键；
 * - 支持一键跳入「独立整页模拟屏页面」占据整个窗口方便手动操作；
 * - 独立发言号生命周期控制：唤回主窗口、优雅退出发言号 QQ、清理残留并重启发言号 QQ（不断开账号 A 听筒号）；
 * - 实时进程与窗口排障条：展示主 PID、同配置 QQ 进程数、窗口列表与 Bugly 崩溃文件数。
 */
export default function SplitGuiPanel({ peerId = 'local', botId, qqRaw = null, onNotify, onOpenFullScreen }) {
  const hostPrefix = peerId === 'local-wsl2' ? '/api/peers/local-wsl2/host' : '/api/host';
  const baseUrl = `${hostPrefix}/bots/${encodeURIComponent(botId)}/split-gui`;

  const [status, setStatus] = useState(qqRaw?.splitGui || null);
  const [diag, setDiag] = useState(null);
  const [tick, setTick] = useState(Date.now());
  const [refreshMs, setRefreshMs] = useState(2000); // 0 = 手动, 1000 = 流畅, 2000 = 标准
  const [enlarged, setEnlarged] = useState(false);
  const [showDiag, setShowDiag] = useState(false);
  const [speakerInput, setSpeakerInput] = useState(qqRaw?.splitGui?.speakerUin || '');
  const [pasteInput, setPasteInput] = useState('');
  const [testTarget, setTestTarget] = useState('');
  const [testIsGroup, setTestIsGroup] = useState(true);
  const [testText, setTestText] = useState('');
  const [busy, setBusy] = useState(false);

  const notify = (m) => { if (onNotify) onNotify(m); };

  const fetchStatus = useCallback(async () => {
    try {
      const res = await apiJson(`${baseUrl}/status`);
      if (res?.ok) {
        if (res.splitGui) {
          setStatus(res.splitGui);
          if (res.splitGui.speakerUin && !speakerInput) {
            setSpeakerInput(res.splitGui.speakerUin);
          }
        }
        if (res.diag) setDiag(res.diag);
      }
    } catch {}
  }, [baseUrl, speakerInput]);

  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);

  useEffect(() => {
    if (!refreshMs) return undefined;
    const t = setInterval(() => {
      setTick(Date.now());
      fetchStatus();
    }, refreshMs);
    return () => clearInterval(t);
  }, [refreshMs, fetchStatus]);

  const triggerRefresh = useCallback(() => {
    setTick(Date.now());
  }, []);

  const handleKey = async (key) => {
    try {
      await apiJson(`${baseUrl}/key`, { method: 'POST', body: JSON.stringify({ key }) });
      setTimeout(() => setTick(Date.now()), 320);
    } catch (err) {
      notify(`按键发送失败：${err.message}`);
    }
  };

  const handlePasteText = async () => {
    if (!pasteInput) return;
    setBusy(true);
    try {
      await apiJson(`${baseUrl}/text`, { method: 'POST', body: JSON.stringify({ text: pasteInput }) });
      setPasteInput('');
      setTimeout(() => setTick(Date.now()), 350);
    } catch (err) {
      notify(`远程输入失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const runSpeakerOp = async (label, pathSuffix) => {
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

  const handleBindSpeaker = async () => {
    const clean = speakerInput.trim();
    if (!/^\d{5,12}$/.test(clean)) {
      notify('请输入正确的发言号 QQ 号码（5~12 位数字）');
      return;
    }
    setBusy(true);
    try {
      await apiJson(`${baseUrl}/speaker-uin`, { method: 'POST', body: JSON.stringify({ uin: clean }) });
      notify(`✅ 已绑定发言号 QQ（${clean.slice(0, 3)}***），自动开启回显过滤与 @发言号 映射`);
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
      notify('✅ 已通过不可见虚拟屏原版官方 QQ 后台发出测试消息（全程未动宿主机键鼠）');
      setTestText('');
      setTimeout(() => { setTick(Date.now()); fetchStatus(); }, 500);
    } catch (err) {
      notify(`后台 GUI 测试发送失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const sg = status || qqRaw?.splitGui;
  if (!sg && qqRaw?.qqRunMode !== 'split-gui') return null;

  return (
    <section className="f-card col accent-border" style={{ gap: 12 }}>
      <div className="f-card-header">
        <div>
          <h2 className="f-card-title">🎭 双号零篡改 GUI · 账号 B（发言号原版 QQ 后台虚拟桌面）</h2>
          <div className="caption">
            支持左键点击、双击、右键菜单、滚轮滚动聊天记录与直接键入文本；全程隔离在不可见 Xvfb 内，绝不抢占你电脑的键鼠。
          </div>
        </div>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <span className={`f-pill ${sg?.speakerRunning ? 'ok' : 'warn'}`}>
            {sg?.speakerRunning ? `虚拟屏在线 (${sg.speakerDisplay || ':91'})` : '发言号已停止'}
          </span>
          {sg?.speakerCleanPath && <span className="f-pill ok">零篡改 /opt/QQ</span>}
          {sg?.speakerSandboxReady && <span className="f-pill ok">SUID 沙箱</span>}
          <span className="f-pill ok">听筒物理只读</span>
        </div>
      </div>

      {/* 发言号 QQ 绑定 + 独立生命周期控制栏 */}
      <div className="f-list-row" style={{ flexWrap: 'wrap', gap: 10 }}>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <strong style={{ fontSize: 13 }}>发言号 QQ：</strong>
          <input
            className="f-input mono"
            style={{ width: 160 }}
            placeholder="扫码后填入发言号 QQ"
            value={speakerInput}
            onChange={(e) => setSpeakerInput(e.target.value)}
          />
          <button className="f-btn primary sm" disabled={busy} onClick={handleBindSpeaker}>
            {sg?.speakerUin ? '更新绑定' : '绑定发言号'}
          </button>
          {sg?.speakerUin && (
            <span className="caption">已绑定 {String(sg.speakerUin).slice(0, 3)}*** · 发送 {sg.sendStats?.ok || 0} 次</span>
          )}
        </div>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <button className="f-btn sm" disabled={busy} onClick={() => runSpeakerOp('唤回官方 QQ 主窗口', 'restore-window')}>🪟 唤回窗口</button>
          <button className="f-btn sm" disabled={busy} onClick={() => runSpeakerOp('清理残留并重启发言号 QQ', 'restart-speaker')}>↻ 清理残留并重启 QQ</button>
          <button className="f-btn sm danger" disabled={busy} onClick={() => runSpeakerOp('优雅退出发言号 QQ', 'stop-speaker')}>⏹ 退出发言号 QQ</button>
          <button className="f-btn sm" onClick={() => setShowDiag((v) => !v)}>{showDiag ? '收起进程排障' : '🩺 进程/窗口排障'}</button>
        </div>
      </div>

      {/* 实时进程与窗口诊断面板（解决用户无法排查残留 QQ 进程问题） */}
      {showDiag && (
        <div className="f-log-box mono" style={{ fontSize: 12, padding: '10px 12px', maxHeight: 170 }}>
          <div>虚拟显示器：{diag?.display || sg?.speakerDisplay || '—'} · 主进程 PID：{diag?.mainPid || '未运行'} · 同配置 QQ 进程数：{diag?.profileQqPidCount ?? '?'} · Bugly 崩溃文件：{diag?.crashCount ?? 0}</div>
          <div>配置目录：{diag?.profileHome || '—'}</div>
          <div>
            检测到的 QQ 窗口（{diag?.windows?.length || 0} 个）：
            {(diag?.windows || []).map((w) => `[${w.id} "${w.title || 'QQ'}" ${w.width}x${w.height}]`).join(' ') || '无'}
          </div>
          {diag?.profileQqPids?.length > 0 && (
            <div>同配置 PIDs：{diag.profileQqPids.join(', ')}</div>
          )}
        </div>
      )}

      {/* 远程桌面工具栏（刷新率 / 放大 / 远程按键 / 焦点输入） */}
      <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <select className="f-select" style={{ width: 'auto', padding: '4px 8px', fontSize: 12 }} value={refreshMs} onChange={(e) => setRefreshMs(Number(e.target.value))}>
            <option value={1000}>1 秒流畅刷新</option>
            <option value={2000}>2 秒标准刷新</option>
            <option value={0}>暂停自动刷新</option>
          </select>
          <button className="f-btn sm" onClick={() => { setTick(Date.now()); fetchStatus(); }}>↻ 立即刷新</button>
          {onOpenFullScreen && (
            <>
              <button className="f-btn primary sm" onClick={() => onOpenFullScreen(false)} title="切换到独立整页模拟屏，占据整个工作区方便手动操作">
                🖥️ 独立整页模拟屏
              </button>
              <button className="f-btn sm" onClick={() => onOpenFullScreen(true)} title="在新标签页打开整页模拟屏">
                新标签页打开 ↗
              </button>
            </>
          )}
          <button className="f-btn sm" onClick={() => setEnlarged((v) => !v)}>{enlarged ? '🗗 还原尺寸' : '🔍 放大画面'}</button>
          <button className="f-btn sm" onClick={() => handleKey('Return')}>Enter</button>
          <button className="f-btn sm" onClick={() => handleKey('BackSpace')}>退格</button>
          <button className="f-btn sm" onClick={() => handleKey('ctrl+f')}>Ctrl+F</button>
          <button className="f-btn sm" onClick={() => handleKey('ctrl+a')}>Ctrl+A</button>
          <button className="f-btn sm" onClick={() => handleKey('ctrl+q')} title="向官方 QQ 发送标准退出快捷键">Ctrl+Q</button>
        </div>
        <div className="row" style={{ gap: 6, alignItems: 'center' }}>
          <input
            className="f-input"
            style={{ width: 190, padding: '4px 8px', fontSize: 12 }}
            placeholder="向当前焦点粘贴输入文字…"
            value={pasteInput}
            onChange={(e) => setPasteInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') handlePasteText(); }}
          />
          <button className="f-btn sm" disabled={busy || !pasteInput} onClick={handlePasteText}>输入到画面</button>
        </div>
      </div>

      {/* 可完整交互的不可见虚拟屏画面（左键 / 双击 / 右键 / 原生防穿透滚轮） */}
      <SplitGuiCanvas
        baseUrl={baseUrl}
        tick={tick}
        maxWidth={enlarged ? 1280 : 860}
        busy={busy}
        onTriggerRefresh={triggerRefresh}
        onNotify={notify}
      />

      {/* 一键测试后台 GUI 发送 */}
      <div className="f-list-row" style={{ flexWrap: 'wrap', gap: 8 }}>
        <strong style={{ fontSize: 13 }}>🧪 测试后台 GUI 发送：</strong>
        <select className="f-select" style={{ width: 'auto' }} value={testIsGroup ? 'group' : 'private'} onChange={(e) => setTestIsGroup(e.target.value === 'group')}>
          <option value="group">群聊</option>
          <option value="private">私聊</option>
        </select>
        <input
          className="f-input mono"
          style={{ width: 150 }}
          placeholder={testIsGroup ? '测试群号' : '测试好友 QQ'}
          value={testTarget}
          onChange={(e) => setTestTarget(e.target.value)}
        />
        <input
          className="f-input"
          style={{ flex: 1, minWidth: 160 }}
          placeholder="输入一句简短测试消息（全程后台不抢键鼠）"
          value={testText}
          onChange={(e) => setTestText(e.target.value)}
        />
        <button className="f-btn primary sm" disabled={busy} onClick={handleTestSend}>后台发送测试</button>
      </div>
    </section>
  );
}
