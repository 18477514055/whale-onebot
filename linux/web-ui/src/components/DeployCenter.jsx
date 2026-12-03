import React, { useEffect, useState } from 'react';
import { apiJson, callPeerRpc, osBadge } from '../api.js';

export default function DeployCenter({ peers = [], focusPeerId = '', onDeployed, onOpenNewBot, onOpenPairModal, onClose }) {
  const [catalog, setCatalog] = useState(null);
  const [selectedDistro, setSelectedDistro] = useState('');
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [remoteMode, setRemoteMode] = useState('script');
  const [mirrorPrefix, setMirrorPrefix] = useState('');
  const [oneLineCmd, setOneLineCmd] = useState('');
  const [sshForm, setSshForm] = useState({ host: '', port: 22, username: 'root', keyPath: '' });

  const loadCatalog = async () => {
    try {
      const res = await apiJson('/api/deploy/catalog');
      setCatalog(res);
      const wslTarget = (res.targets || []).find((t) => t.id === 'local-wsl2');
      if (wslTarget?.meta?.wslEnv?.recommendedDistro && !selectedDistro) {
        setSelectedDistro(wslTarget.meta.wslEnv.recommendedDistro);
      }
      const cloud = (res.targets || []).find((t) => t.id === 'cloud-server');
      if (cloud?.meta?.oneLineCommand && !oneLineCmd) {
        setOneLineCmd(cloud.meta.oneLineCommand);
      }
    } catch (err) {
      setStatusMsg(`读取部署目录失败：${err.message}`);
    }
  };

  useEffect(() => { loadCatalog(); }, []);

  const refreshOneLine = async (prefix) => {
    setMirrorPrefix(prefix);
    try {
      const res = await apiJson('/api/deploy/one-line-script', {
        method: 'POST',
        body: JSON.stringify({ mirrorPrefix: prefix })
      });
      setOneLineCmd(res.command || '');
    } catch {}
  };

  const handleInstallLocalQq = async () => {
    setBusy(true);
    setStatusMsg('正在为本机拉取并免安装解包官方 QQ 运行时…');
    try {
      await apiJson('/api/host/qq-client/install', { method: 'POST', body: '{}' });
      setStatusMsg('本机官方 QQ 运行时已准备就绪！现在可直接点击「一键部署机器人」。');
      await loadCatalog();
      if (onDeployed) await onDeployed('local');
    } catch (err) {
      setStatusMsg(`本机 QQ 环境部署失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDeployWsl2 = async () => {
    setBusy(true);
    setStatusMsg('正在免配对部署并启动本机 WSL 2 宿主管家（ext4 ~/.local/share/whale-onebot）…');
    try {
      const res = await apiJson('/api/deploy/local-wsl2', {
        method: 'POST',
        body: JSON.stringify({ distro: selectedDistro || undefined })
      });
      setStatusMsg(`本机 WSL 2 (${res.peer?.distro}) 已就绪，免配对直连成功！`);
      await loadCatalog();
      if (onDeployed) await onDeployed('local-wsl2');
    } catch (err) {
      setStatusMsg(`部署失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSshDeploy = async () => {
    setBusy(true);
    setStatusMsg(`正在通过 SSH 部署到 ${sshForm.username}@${sshForm.host}:${sshForm.port} 并自动配对…`);
    try {
      const res = await apiJson('/api/deploy/ssh', {
        method: 'POST',
        body: JSON.stringify({ ...sshForm, mirrorPrefix })
      });
      if (res.pairedPeer) {
        setStatusMsg(`远端服务器已部署并自动加密配对成功：${res.pairedPeer.name}`);
        if (onDeployed) await onDeployed(res.pairedPeer.peerId);
      } else if (res.pairUri) {
        setStatusMsg(`远端安装完成，已获取配对码：${res.pairUri}`);
      } else {
        setStatusMsg('远端 SSH 执行完成，请在服务器查看 whale pair 配对码。');
      }
    } catch (err) {
      setStatusMsg(`SSH 部署未完成：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const copyText = async (txt) => {
    try {
      await navigator.clipboard.writeText(txt);
      setStatusMsg('已复制到剪贴板');
    } catch {
      setStatusMsg('请手动选中复制');
    }
  };

  const targets = catalog?.targets || [];
  const wslTarget = targets.find((t) => t.id === 'local-wsl2');
  const winTarget = targets.find((t) => t.id === 'local-windows');
  const linuxTarget = targets.find((t) => t.id === 'local-linux');
  const remotePeers = (peers || []).filter((p) => !p.isLocal && p.peerId !== 'local-wsl2');

  const handleRemoteDeployAction = async (peer, method, params, label) => {
    setBusy(true);
    setStatusMsg(`正在对「${peer.name}」执行 ${label}…`);
    try {
      await callPeerRpc(peer.peerId, method, params);
      setStatusMsg(`「${peer.name}」${label}完成！`);
      if (onDeployed) await onDeployed(peer.peerId);
    } catch (err) {
      setStatusMsg(`「${peer.name}」${label}失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      <header className="command-bar">
        <div>
          <div className="command-breadcrumb">首页 · 设备管理 / 一键部署设备</div>
          <h1 className="command-title">🚀 一键部署设备 / 运行节点</h1>
        </div>
        <div className="row">
          {onOpenNewBot && (
            <button className="f-btn primary" onClick={() => onOpenNewBot(focusPeerId || 'local')}>✨ 去一键部署机器人</button>
          )}
          {onClose && <button className="f-btn" onClick={onClose}>← 返回设备首页</button>}
        </div>
      </header>

      <section className="f-card">
        <div className="muted">
          <strong>部署通道原则</strong>：本机 Windows（M2 原生运行时已落地）、本机 Linux 与本机 WSL 2 <strong>免配对直控</strong>；云服务器、局域网电脑、NAS 与 Android 手机统一走 <strong>端到端加密 P2P 远程协议</strong>。
        </div>
        {statusMsg && (
          <div style={{ marginTop: 10 }} className="f-pill ok" role="status" aria-live="polite">{statusMsg}</div>
        )}
      </section>

      <div className="grid-2">
        {winTarget && (
          <section className="f-card accent-border">
            <div className="f-card-header">
              <h2 className="f-card-title">🪟 本机 Windows（默认推荐 · 原生直跑）</h2>
              <span className={`f-pill ${winTarget.available ? 'ok' : 'warn'}`}>
                {winTarget.available
                  ? (winTarget.meta?.qqReady ? `QQ ${winTarget.meta.qqVersion || 'NT'} 就绪` : '原生扩展就绪')
                  : '原生扩展待构建'}
              </span>
            </div>
            <div className="muted" style={{ marginBottom: 12 }}>{winTarget.subtitle}</div>
            <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
              <button className="f-btn primary" disabled={busy} onClick={handleInstallLocalQq}>
                {winTarget.meta?.qqReady ? '重新检测 / 更新本机官方 QQ' : '一键免安装解包本机官方 QQ'}
              </button>
              <button className="f-btn" onClick={() => onOpenNewBot && onOpenNewBot('local')}>
                ✨ 在本机 Windows 建机器人
              </button>
            </div>
          </section>
        )}

        {wslTarget && (
          <section className="f-card">
            <div className="f-card-header">
              <h2 className="f-card-title">🐧 本机 WSL 2（可选 Linux 容器 · 免配对）</h2>
              <span className={`f-pill ${wslTarget.online ? 'ok' : 'warn'}`}>
                {wslTarget.online ? '免配对已在线' : '可选 Linux 节点'}
              </span>
            </div>
            <div className="muted" style={{ marginBottom: 12 }}>{wslTarget.subtitle}</div>
            {wslTarget.meta?.wslEnv?.wsl2Distros?.length > 0 ? (
              <div className="col">
                <label className="caption">目标发行版</label>
                <select className="f-select" value={selectedDistro} onChange={(e) => setSelectedDistro(e.target.value)}>
                  {wslTarget.meta.wslEnv.wsl2Distros.map((d) => (
                    <option key={d.name} value={d.name}>{d.name} ({d.state} · WSL {d.version})</option>
                  ))}
                </select>
                <div className="row" style={{ marginTop: 4 }}>
                  <button className="f-btn primary" disabled={busy} onClick={handleDeployWsl2}>
                    {wslTarget.online ? '重新校验并启用 WSL 2' : '一键部署并启动本机 WSL 2'}
                  </button>
                </div>
              </div>
            ) : (
              <div className="col">
                <div className="caption">未检测到已安装的 WSL 2 发行版，需要 Linux 容器时可运行：</div>
                <div className="f-log-box" style={{ maxHeight: 60 }}>wsl --install -d Debian</div>
                <div><button className="f-btn sm" onClick={() => copyText('wsl --install -d Debian')}>复制安装命令</button></div>
              </div>
            )}
          </section>
        )}

        {linuxTarget && (
          <section className="f-card accent-border">
            <div className="f-card-header">
              <h2 className="f-card-title">🐧 本机 Linux（默认推荐 · 免配对直控）</h2>
              <span className="f-pill ok">免配对已就绪</span>
            </div>
            <div className="muted" style={{ marginBottom: 12 }}>{linuxTarget.subtitle}</div>
            <div className="row" style={{ gap: 8 }}>
              <button className="f-btn primary" disabled={busy} onClick={handleInstallLocalQq}>一键安装 / 校验官方 QQ</button>
              <button className="f-btn" onClick={() => onDeployed && onDeployed('local')}>进入本机详情</button>
            </div>
          </section>
        )}
      </div>

      <section className="f-card">
        <div className="f-card-header">
          <h2 className="f-card-title">☁️ 云服务器 / 本地服务器 / 局域网电脑与手机（远程 P2P）</h2>
          <div className="row">
            <div className="segmented" role="tablist">
              <button role="tab" aria-selected={remoteMode === 'script'} className={`segmented-btn ${remoteMode === 'script' ? 'active' : ''}`} onClick={() => setRemoteMode('script')}>
                单行脚本 + 配对码
              </button>
              <button role="tab" aria-selected={remoteMode === 'ssh'} className={`segmented-btn ${remoteMode === 'ssh' ? 'active' : ''}`} onClick={() => setRemoteMode('ssh')}>
                SSH 一键推送部署
              </button>
            </div>
            <button className="f-btn" onClick={onOpenPairModal}>🔗 粘贴配对码 / 扫码</button>
          </div>
        </div>

        {remoteMode === 'script' ? (
          <div className="col">
            <div className="row">
              <span className="caption">下载源（可选国内加速镜像）：</span>
              <select className="f-select" style={{ width: 'auto' }} value={mirrorPrefix} onChange={(e) => refreshOneLine(e.target.value)}>
                <option value="">GitHub 官方直连</option>
                <option value="https://hk.gh-proxy.org">hk.gh-proxy.org</option>
                <option value="https://cdn.gh-proxy.org">cdn.gh-proxy.org</option>
              </select>
            </div>
            <div className="f-log-box" style={{ maxHeight: 110 }}>{oneLineCmd}</div>
            <div className="row">
              <button className="f-btn primary" onClick={() => copyText(oneLineCmd)}>复制单行安装命令</button>
              <button className="f-btn" onClick={onOpenPairModal}>已安装？粘贴 whale-pair:// 配对码</button>
            </div>
          </div>
        ) : (
          <div className="grid-2">
            <div><label className="caption">服务器 IP 或域名</label><input className="f-input" placeholder="如 192.168.1.50" value={sshForm.host} onChange={(e) => setSshForm({ ...sshForm, host: e.target.value })} /></div>
            <div><label className="caption">SSH 端口</label><input className="f-input" type="number" value={sshForm.port} onChange={(e) => setSshForm({ ...sshForm, port: Number(e.target.value) })} /></div>
            <div><label className="caption">用户名</label><input className="f-input" value={sshForm.username} onChange={(e) => setSshForm({ ...sshForm, username: e.target.value })} /></div>
            <div><label className="caption">私钥路径（可选）</label><input className="f-input" placeholder="~/.ssh/id_ed25519" value={sshForm.keyPath} onChange={(e) => setSshForm({ ...sshForm, keyPath: e.target.value })} /></div>
            <div className="row" style={{ gridColumn: '1 / -1' }}>
              <button className="f-btn primary" disabled={busy || !sshForm.host} onClick={handleSshDeploy}>
                {busy ? '部署中…' : 'SSH 一键远程部署并自动配对'}
              </button>
              <span className="caption">调用本机 OpenSSH 客户端，绝不打印或落盘私钥与凭据。</span>
            </div>
          </div>
        )}
      </section>

      <section className="f-card">
        <div className="f-card-header">
          <h2 className="f-card-title">📱 已配对远端设备（手机 App / 远端主机）环境补齐</h2>
          <button className="f-btn sm primary" onClick={onOpenPairModal}>+ 扫码 / 贴口令配对新设备</button>
        </div>
        {!remotePeers.length ? (
          <div className="muted">
            尚未配对远端设备。点击右上角配对后，可在此一键为远端手机铺开内置环境、下载核心与安装 QQ。
          </div>
        ) : (
          <div>
            {remotePeers.map((rp) => {
              const b = osBadge(rp.os);
              const isPhone = (rp.os || '').toLowerCase() === 'android';
              return (
                <div key={rp.peerId} className="f-list-row" style={{ flexWrap: 'wrap', gap: 10 }}>
                  <div>
                    <div style={{ fontWeight: 600 }}>{b.icon} {rp.name}</div>
                    <div className="caption">
                      {rp.connected ? `已加密直连 · ${rp.rttMs ?? 0}ms` : '当前离线 · 请确保目标端常驻服务已打开'}
                    </div>
                  </div>
                  <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                    {isPhone && (
                      <>
                        <button className="f-btn sm" disabled={busy || !rp.connected} onClick={() => handleRemoteDeployAction(rp, 'env.ensureBundled', {}, '铺开内置环境')}>
                          铺开环境
                        </button>
                        <button className="f-btn sm" disabled={busy || !rp.connected} onClick={() => handleRemoteDeployAction(rp, 'cores.download', { version: '', count: 1 }, '下载最新核心')}>
                          下载核心
                        </button>
                      </>
                    )}
                    <button className="f-btn sm" disabled={busy || !rp.connected} onClick={() => handleRemoteDeployAction(rp, 'env.downloadQqOfficial', {}, '安装官方 QQ')}>
                      安装 QQ
                    </button>
                    <button className="f-btn sm primary" disabled={busy || !rp.connected} onClick={() => onOpenNewBot && onOpenNewBot(rp.peerId)}>
                      ✨ 在此建机器人
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
