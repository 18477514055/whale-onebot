import React from 'react';
import { apiJson, osBadge } from '../api.js';

/**
 * 侧栏第 1 项「首页 · 设备管理」（严格对齐 Q2-1 / Q2-6）：
 * - 最前面并列展示两张主操作卡片：「🔗 P2P 加密配对」与「🚀 一键部署设备」；
 * - 下方展示本机（Windows / Linux / WSL2）与全部已配对远端机器卡片（离线机灰态显示并带一键重连）；
 * - 点击任意机器卡片进入「机器详情页」。
 */
export default function HomeDevicesPage({ peers = [], allBots = [], onOpenDevice, onOpenDeploy, onOpenPairModal, onRefresh }) {
  const [reconnecting, setReconnecting] = React.useState('');
  const [wslBusy, setWslBusy] = React.useState('');
  const [msg, setMsg] = React.useState('');

  const handleWslPower = async (e, peer, action) => {
    e.stopPropagation();
    setWslBusy(action);
    setMsg(action === 'start' ? '正在启动本机 WSL 2 宿主管家…' : '正在优雅关闭本机 WSL 2 宿主管家与机器人…');
    try {
      if (action === 'start') {
        const res = await apiJson('/api/deploy/local-wsl2', {
          method: 'POST',
          body: JSON.stringify(peer?.distro ? { distro: peer.distro } : {})
        });
        setMsg(`✅ 本机 WSL 2 (${res?.peer?.distro || peer?.distro || 'Linux'}) 已启动并免配对上线`);
      } else {
        await apiJson('/api/deploy/local-wsl2/stop', {
          method: 'POST',
          body: JSON.stringify({ distro: peer?.distro || undefined, terminateDistro: false })
        });
        setMsg('✅ 已关闭本机 WSL 2 宿主管家（随时可点「打开 WSL 2」一键恢复）');
      }
      if (onRefresh) await onRefresh();
    } catch (err) {
      setMsg(`${action === 'start' ? '启动' : '关闭'}本机 WSL 2 失败：${err.message}`);
    } finally {
      setWslBusy('');
    }
  };

  const handleReconnect = async (e, peer) => {
    e.stopPropagation();
    setReconnecting(peer.peerId);
    setMsg('');
    try {
      await apiJson(`/api/peers/${encodeURIComponent(peer.peerId)}/connect`, { method: 'POST', body: '{}' });
      setMsg(`已重新连接「${peer.name}」`);
      if (onRefresh) await onRefresh();
    } catch (err) {
      setMsg(`重连「${peer.name}」失败：${err.message}`);
    } finally {
      setReconnecting('');
    }
  };

  return (
    <div className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      <header className="command-bar">
        <div>
          <div className="command-breadcrumb">Whale OneBot 控制台 / 首页 · 设备管理</div>
          <h1 className="command-title">🖥️ 设备与运行节点</h1>
        </div>
        <div className="row">
          <button className="f-btn" onClick={onRefresh}>↻ 刷新设备</button>
        </div>
      </header>

      {msg && (
        <div className="f-card accent-border" style={{ padding: '10px 16px' }} role="status">{msg}</div>
      )}

      {/* 最前面并列主卡：P2P 配对 + 一键部署设备（Q2-6 用户拍板） */}
      <div className="grid-2 f-stagger">
        <button className="f-card f-card-interactive accent-border" onClick={onOpenPairModal}>
          <div className="row-between" style={{ flexWrap: 'nowrap' }}>
            <div className="row" style={{ gap: 14, flexWrap: 'nowrap', minWidth: 0 }}>
              <div className="platform-tile">🔗</div>
              <div className="col" style={{ gap: 4, textAlign: 'left' }}>
                <strong style={{ fontSize: 16 }}>P2P 加密配对</strong>
                <span className="caption">粘贴配对码接入手机 / Linux / Windows，或生成本机 60s 二维码供他机双向互控</span>
              </div>
            </div>
            <span className="f-btn primary sm">打开配对</span>
          </div>
        </button>

        <button className="f-card f-card-interactive accent-border" onClick={() => onOpenDeploy('')}>
          <div className="row-between" style={{ flexWrap: 'nowrap' }}>
            <div className="row" style={{ gap: 14, flexWrap: 'nowrap', minWidth: 0 }}>
              <div className="platform-tile">🚀</div>
              <div className="col" style={{ gap: 4, textAlign: 'left' }}>
                <strong style={{ fontSize: 16 }}>一键部署设备</strong>
                <span className="caption">部署本机 Windows / Linux / WSL 2，或通过 SSH / 单行脚本部署云服务器与局域网主机</span>
              </div>
            </div>
            <span className="f-btn primary sm">开始部署</span>
          </div>
        </button>
      </div>

      {/* 本机与已配对远端机器卡片网格 */}
      <div className="row-between" style={{ padding: '0 2px' }}>
        <span className="caption" style={{ fontWeight: 700, letterSpacing: 0.8 }}>
          已接入设备（在线 {peers.filter((p) => p.connected).length} / 共 {peers.length} 台）
        </span>
        <span className="caption">点击机器卡片进入「机器详情页」查看该机全部机器人与设备环境</span>
      </div>

      <div className="grid-2 f-stagger">
        {peers.map((peer) => {
          const b = osBadge(peer.os);
          const peerBots = allBots.filter((bot) => bot.peerId === peer.peerId);
          const botCount = peerBots.length || Number(peer.botCount || 0);
          const onlineBotCount = peerBots.filter((bot) => bot.qqOnline || bot.biliRunning || bot.douyinVerified).length;
          return (
            <div
              key={peer.peerId}
              role="button"
              tabIndex={0}
              className={`f-card f-card-interactive ${peer.connected ? '' : 'card-offline'}`}
              style={!peer.connected ? { opacity: 0.68 } : undefined}
              onClick={() => onOpenDevice(peer)}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpenDevice(peer); } }}
            >
              <div className="row-between" style={{ marginBottom: 10 }}>
                <div className="row" style={{ gap: 12 }}>
                  <div className="platform-tile" style={{ width: 44, height: 44, fontSize: 22 }}>{b.icon}</div>
                  <div className="col" style={{ gap: 3 }}>
                    <div className="row" style={{ gap: 8 }}>
                      <strong style={{ fontSize: 15 }}>{peer.name}</strong>
                      <span className="f-pill">{peer.controlMode === 'local' ? '本机直控' : '远程 P2P'}</span>
                    </div>
                    <span className="caption">
                      {b.label} · {peer.connected ? `在线 (${peer.rttMs ?? 0}ms)` : '离线'} · 通道：{peer.transport || 'local'}
                    </span>
                  </div>
                </div>
                <span className={`f-pill ${peer.connected ? 'ok' : 'err'}`}>
                  <span className={`status-led ${peer.connected ? 'ok' : 'off'}`} />
                  {peer.connected ? '在线' : '离线'}
                </span>
              </div>

              <div className="f-divider" style={{ margin: '10px 0' }} />

              <div className="row-between">
                <div className="row" style={{ gap: 10 }}>
                  <span className="caption">机器人：<strong>{botCount} 台</strong></span>
                  {peer.connected && <span className="caption">活跃运行：<strong>{onlineBotCount}</strong></span>}
                </div>
                <div className="row" style={{ gap: 6 }}>
                  {peer.peerId === 'local-wsl2' && !peer.connected && (
                    <button
                      className="f-btn sm primary"
                      disabled={Boolean(wslBusy)}
                      onClick={(e) => handleWslPower(e, peer, 'start')}
                    >
                      {wslBusy === 'start' ? '启动中…' : '▶ 打开 WSL 2'}
                    </button>
                  )}
                  {peer.peerId === 'local-wsl2' && peer.connected && (
                    <button
                      className="f-btn sm danger"
                      disabled={Boolean(wslBusy)}
                      onClick={(e) => handleWslPower(e, peer, 'stop')}
                    >
                      {wslBusy === 'stop' ? '关闭中…' : '⏹ 关闭 WSL 2'}
                    </button>
                  )}
                  {!peer.connected && !peer.isLocal && (
                    <button
                      className="f-btn sm primary"
                      disabled={reconnecting === peer.peerId}
                      onClick={(e) => handleReconnect(e, peer)}
                    >
                      {reconnecting === peer.peerId ? '重连中…' : '一键重连'}
                    </button>
                  )}
                  <span className="caption" style={{ fontWeight: 600, color: 'var(--colorBrandForeground1)' }}>进入机器详情 →</span>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
