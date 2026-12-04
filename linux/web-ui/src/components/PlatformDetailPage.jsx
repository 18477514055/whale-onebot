import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiJson, callPeerConsole, callPeerRpc } from '../api.js';
import ConfigEditor from './ConfigEditor.jsx';
import QrCodeBlock from './QrCodeBlock.jsx';
import BotDashboardPanel from './BotDashboardPanel.jsx';
import { parseQqHealth } from '../utils/qqHealth.js';
import { emitSettingSaved, subscribeSettingSaved } from '../utils/tabSync.js';

const PLATFORM_SPECIFIC_GROUPS = [
  'group-0', 'group-2', 'group-3', 'group-4', 'group-5', 'group-10', 'group-14', 'group-17'
];

const PLATFORM_META = {
  qq: { label: 'QQ', icon: '💬' },
  bilibili: { label: 'bilibili', icon: '📺' },
  douyin: { label: '抖音（测试版）', icon: '🎵' },
  xiaoheihe: { label: '小黑盒', icon: '📦' }
};

/**
 * 该机器人在该平台的专属设置页（启动与上线 / 平台专属配置 / 看板与日志，对齐 Q2-5 / Q4-4）。
 * 面包屑严格记住进入路径（从机器详情页来或从全部机器人来）。
 */
export default function PlatformDetailPage({
  peer,
  botId,
  botName,
  platform = 'qq',
  initialSubTab = 'start',
  origin = 'bots',
  schema,
  tabId,
  onBackToBot,
  onBackToOrigin
}) {
  const peerId = peer?.peerId || 'local';
  const isLocal = peerId === 'local' || peerId === 'local-wsl2';
  const hostApiPrefix = peerId === 'local-wsl2' ? '/api/peers/local-wsl2/host' : '/api/host';
  const plMeta = PLATFORM_META[platform] || { label: platform, icon: '💬' };

  const [subTab, setSubTab] = useState(initialSubTab || 'start'); // 'start' | 'config' | 'dashboard'
  const [snapshot, setSnapshot] = useState(null);
  const [config, setConfig] = useState({});
  const [dirty, setDirty] = useState(false);
  const [conflictNotice, setConflictNotice] = useState(null);
  const [consoleStatus, setConsoleStatus] = useState(null);
  const [logs, setLogs] = useState([]);
  const [logRole, setLogRole] = useState(platform === 'bilibili' ? 'bili' : (platform === 'qq' ? 'qq' : 'agent'));
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');

  // QQ 扫码登录展开状态
  const [expandLogin, setExpandLogin] = useState(false);

  // B 站与抖音状态
  const [biliInfo, setBiliInfo] = useState(null);
  const [biliCookie, setBiliCookie] = useState('');
  const [douyinInfo, setDouyinInfo] = useState(null);
  const [douyinCookie, setDouyinCookie] = useState('');
  const [douyinUrl, setDouyinUrl] = useState('');

  const dirtyRef = useRef(false);
  useEffect(() => { dirtyRef.current = dirty; }, [dirty]);
  const [qrNow, setQrNow] = useState(() => Date.now());

  const notify = (m) => {
    setToast(m);
    setTimeout(() => setToast((cur) => (cur === m ? '' : cur)), 4500);
  };

  const refresh = useCallback(async (forceConfig = false) => {
    try {
      const snap = await callPeerRpc(peerId, 'system.snapshot', { botId });
      setSnapshot(snap);

      if (platform === 'bilibili') {
        try { setBiliInfo(await callPeerRpc(peerId, 'bili.status', { botId, bindingId: 'initial-bilibili' })); } catch {}
      } else if (platform === 'douyin') {
        try { setDouyinInfo(await callPeerRpc(peerId, 'douyin.summary', { botId })); } catch {}
      }

      if (!dirtyRef.current || forceConfig) {
        try {
          const cfgRes = await callPeerRpc(peerId, 'config.load', { botId });
          setConfig(cfgRes?.config || (cfgRes?.json ? JSON.parse(cfgRes.json) : {}));
          if (forceConfig) { setDirty(false); dirtyRef.current = false; setConflictNotice(null); }
        } catch {}
      }

      try { setConsoleStatus(await callPeerConsole(peerId, `api/status?botId=${encodeURIComponent(botId)}`)); } catch { setConsoleStatus(null); }

      if (isLocal && botId) {
        try {
          const logRes = await apiJson(`${hostApiPrefix}/bots/${encodeURIComponent(botId)}/logs?role=${logRole}&limit=80`);
          setLogs(logRes.lines || []);
        } catch {}
      } else if (logRole === 'qq') {
        setLogs(snap?.loginLog ? String(snap.loginLog).split('\n').filter(Boolean) : []);
      } else if (logRole === 'agent') {
        setLogs(snap?.containerLog ? String(snap.containerLog).split('\n').filter(Boolean) : []);
      } else if (logRole === 'bili') {
        try {
          const bLog = await callPeerRpc(peerId, 'bili.blackbox', { botId, lines: 80 });
          setLogs(bLog?.log ? String(bLog.log).split('\n').filter(Boolean) : []);
        } catch { setLogs([]); }
      } else if (logRole === 'douyin') {
        try {
          const dLog = await callPeerRpc(peerId, 'douyin.blackbox', { botId, lines: 80 });
          setLogs(dLog?.log ? String(dLog.log).split('\n').filter(Boolean) : []);
        } catch { setLogs([]); }
      }
    } catch (err) {
      notify(`刷新失败：${err.message}`);
    }
  }, [peerId, botId, platform, isLocal, hostApiPrefix, logRole]);

  useEffect(() => {
    refresh(true);
    const t = setInterval(() => refresh(false), isLocal ? 4000 : 6000);
    return () => clearInterval(t);
  }, [refresh, isLocal]);

  useEffect(() => {
    const t = setInterval(() => setQrNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    return subscribeSettingSaved((ev) => {
      if (ev.tabId === tabId) return;
      if (ev.scope === 'bot-config' && ev.peerId === peerId && (!ev.botId || ev.botId === botId)) {
        if (dirty) {
          setConflictNotice({
            at: new Date(ev.updatedAt || Date.now()).toLocaleTimeString(),
            summary: ev.summary || '其他标签页已更新配置'
          });
        } else {
          refresh(true);
        }
      }
    });
  }, [tabId, peerId, botId, dirty, refresh]);

  const runAction = async (label, fn) => {
    setBusy(true);
    try {
      const res = await fn();
      notify(`${label}已完成${res?.msg ? `（${res.msg}）` : ''}`);
      await refresh(false);
    } catch (err) {
      notify(`${label}失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveConfig = async () => {
    setBusy(true);
    try {
      await callPeerRpc(peerId, 'config.save', { botId, config, json: JSON.stringify(config, null, 2) });
      setDirty(false);
      setConflictNotice(null);
      emitSettingSaved({ scope: 'bot-config', peerId, botId, tabId, summary: `保存 ${plMeta.label} 平台配置`, updatedAt: Date.now() });
      notify(`已保存 ${plMeta.label} 平台配置并广播同步`);
    } catch (err) {
      notify(`保存失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const qqHealth = parseQqHealth(snapshot);
  const qrImgB64 = snapshot?.qrPngB64 || '';
  const qrUrl = snapshot?.qrUrl || '';
  const qrRemainSec = (() => {
    const srvSec = Number(snapshot?.qrLeftSeconds ?? snapshot?.qrLeftSec ?? 0);
    if (srvSec > 0) return srvSec;
    if (qqHealth.qrAt > 0 && (qrImgB64 || qrUrl)) {
      return Math.max(0, Math.round((120_000 - (qrNow - qqHealth.qrAt)) / 1000));
    }
    return 0;
  })();
  const handleDownloadQr = () => {
    if (!qrImgB64) { notify('当前没有可保存的二维码图片'); return; }
    const a = document.createElement('a');
    a.href = qrImgB64.startsWith('data:') ? qrImgB64 : `data:image/png;base64,${qrImgB64}`;
    a.download = `qq-login-qr-${Date.now()}.png`;
    a.click();
    notify('二维码图片已保存');
  };
  const showLoginForm = !qqHealth.online || expandLogin || Boolean(qrUrl) || Boolean(qrImgB64);
  const originLabel = origin === 'device' ? `机器详情 (${peer?.name || peerId})` : (origin === 'monitor' ? '监测中心' : '全部机器人');

  return (
    <div className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      <header className="command-bar">
        <div>
          <div className="command-breadcrumb">
            <button className="crumb-link" onClick={onBackToOrigin}>{originLabel}</button>
            {' / '}
            <button className="crumb-link" onClick={onBackToBot}>{botName || botId}</button>
            {' / '}
            {plMeta.icon} {plMeta.label} 专属页
          </div>
          <h1 className="command-title">{plMeta.icon} {botName || botId} · {plMeta.label}</h1>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <button className="f-btn" onClick={onBackToBot}>← 返回机器人详情</button>
          <button className="f-btn" onClick={() => refresh(false)}>↻ 刷新</button>
        </div>
      </header>

      {conflictNotice && (
        <div className="f-card accent-border row-between" style={{ borderColor: 'var(--statusWarnFg)', padding: '10px 16px' }}>
          <span>⚠ 其他标签页已于 {conflictNotice.at} 更新配置（{conflictNotice.summary}），本页有未保存草稿。</span>
          <div className="row" style={{ gap: 6 }}>
            <button className="f-btn primary sm" onClick={() => refresh(true)}>刷新到最新</button>
            <button className="f-btn sm" onClick={() => setConflictNotice(null)}>继续以本页覆盖</button>
          </div>
        </div>
      )}

      {toast && <div className="f-card accent-border" style={{ padding: '10px 16px' }} role="status">{toast}</div>}

      {/* 固定三子栏：启动与上线 / 平台专属配置 / 看板与日志 */}
      <div className="segmented" role="tablist" style={{ alignSelf: 'flex-start' }}>
        <button role="tab" aria-selected={subTab === 'start'} className={`segmented-btn ${subTab === 'start' ? 'active' : ''}`} onClick={() => setSubTab('start')}>
          ▶️ 启动与上线
        </button>
        <button role="tab" aria-selected={subTab === 'config'} className={`segmented-btn ${subTab === 'config' ? 'active' : ''}`} onClick={() => setSubTab('config')}>
          ⚙️ 平台专属配置
        </button>
        <button role="tab" aria-selected={subTab === 'dashboard'} className={`segmented-btn ${subTab === 'dashboard' ? 'active' : ''}`} onClick={() => setSubTab('dashboard')}>
          📊 看板与日志
        </button>
      </div>

      {/* 子栏 1：启动与上线 */}
      {subTab === 'start' && platform === 'qq' && (
        <>
          <section className="f-card">
            <div className="f-card-header">
              <h2 className="f-card-title">QQ 连接健康 · {botName || botId}</h2>
              <div className="row" style={{ gap: 6 }}>
                <span className={`f-pill ${qqHealth.tone}`}>{qqHealth.badge}</span>
                {qqHealth.silenceAlertBadge && <span className="f-pill err">{qqHealth.silenceAlertBadge}</span>}
              </div>
            </div>
            <div className="muted" style={{ marginBottom: 12 }}>
              {qqHealth.offlineMessage || (qqHealth.online
                ? `QQ 原生会话在线（${qqHealth.uin} · MSF=${qqHealth.msfStatus || '1'}）`
                : '当前未上线，请在下方点击「请求 / 刷新二维码」扫码重新上线')}
            </div>
            <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
              <button className="f-btn primary" disabled={busy} onClick={() => runAction('打开 QQ 进程', () => callPeerRpc(peerId, 'container.startQq', { botId }))}>打开 QQ</button>
              <button className="f-btn" disabled={busy} onClick={() => runAction('关闭 QQ 进程', () => callPeerRpc(peerId, 'container.stopQq', { botId }))}>关闭 QQ</button>
              <button className="f-btn" disabled={busy} onClick={() => runAction('启动 Agent 核心', () => callPeerRpc(peerId, 'container.start', { botId }))}>启动核心</button>
              <button className="f-btn" disabled={busy} onClick={() => runAction('热重连 QQ', () => callPeerRpc(peerId, 'container.hotReconnectQq', { botId }))}>热重连 QQ</button>
              <button className="f-btn" disabled={busy} onClick={() => runAction('温和唤醒', () => callPeerRpc(peerId, 'login.wakeSession', { botId, reason: 'manual' }))}>温和唤醒</button>
              <button className="f-btn" disabled={busy} onClick={() => runAction('安全下线', () => callPeerRpc(peerId, 'login.safeLogout', { botId }))}>安全下线</button>
              <button className="f-btn" disabled={busy} onClick={() => { setExpandLogin(true); runAction('切换账号', () => callPeerRpc(peerId, 'login.switchAccount', { botId })); }}>切换账号</button>
              <button className="f-btn danger" disabled={busy} onClick={() => runAction('停止实例', () => callPeerRpc(peerId, 'container.stop', { botId }))}>停止容器</button>
            </div>
          </section>

          {!qqHealth.online && (qqHealth.offlineAlert || qqHealth.ssoInvalid || qqHealth.anomalyDegraded || qqHealth.msfDisconnected) && (
            <section className="f-card accent-border row-between" style={{ borderColor: 'var(--statusErrFg)', padding: '12px 16px' }}>
              <div>
                <strong>⚠ QQ 会话已掉线或需要重新扫码授权</strong>
                <div className="caption">{qqHealth.offlineMessage || qqHealth.badge} · 点击右侧立即拉取最新二维码</div>
              </div>
              <button className="f-btn primary sm" disabled={busy} onClick={() => { setExpandLogin(true); runAction('请求 QQ 二维码', () => callPeerRpc(peerId, 'login.requestQr', { botId })); }}>
                立即扫码上线
              </button>
            </section>
          )}

          <section className="f-card">
            <div className="f-card-header">
              <div className="row">
                <h2 className="f-card-title">QQ 扫码登录（纯粹扫码 + 免扫码快登）</h2>
                {qqHealth.online && (
                  <button className="f-btn sm" onClick={() => setExpandLogin((v) => !v)}>{showLoginForm ? '收起' : '展开换号'}</button>
                )}
              </div>
              {(qrImgB64 || qrUrl) && (
                <span className={`f-pill ${qrRemainSec > 15 ? 'ok' : 'warn'}`}>
                  {qrRemainSec > 0 ? `二维码有效 ${qrRemainSec}s` : '二维码即将过期，可一键刷新'}
                </span>
              )}
            </div>
            {showLoginForm && (
              <div className="grid-2" style={{ alignItems: 'center' }}>
                <div className="col">
                  <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                    <button className="f-btn primary" disabled={busy} onClick={() => runAction('请求 QQ 二维码', () => callPeerRpc(peerId, 'login.requestQr', { botId }))}>获取 / 刷新二维码</button>
                    {qrImgB64 && <button className="f-btn" onClick={handleDownloadQr}>保存二维码图片</button>}
                    {qrUrl && <button className="f-btn" onClick={() => { navigator.clipboard?.writeText(qrUrl); notify('已复制授权链接'); }}>复制授权链接</button>}
                    <button className="f-btn" disabled={busy} onClick={() => runAction('清旧连接重出码', () => callPeerRpc(peerId, 'login.forceRelogin', { botId, mode: 'qr' }))}>清旧连接重出码</button>
                  </div>
                  <div className="caption">已关闭后台循环刷码，需要上线时按需点击请求；扫码成功后重启自动复用快登态。</div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'center' }}>
                  {qrImgB64 ? (
                    <img alt="QQ 登录二维码" src={qrImgB64.startsWith('data:') ? qrImgB64 : `data:image/png;base64,${qrImgB64}`} style={{ width: 176, height: 176, borderRadius: 12, background: '#fff', padding: 8, border: '1px solid var(--colorNeutralStroke2)' }} />
                  ) : qrUrl ? (
                    <QrCodeBlock text={qrUrl} size={176} label="QQ 授权二维码" />
                  ) : (
                    <div className="caption" style={{ padding: 24, border: '1px dashed var(--colorNeutralStroke1)', borderRadius: 12 }}>等待按需请求二维码</div>
                  )}
                </div>
              </div>
            )}
          </section>
        </>
      )}

      {subTab === 'start' && platform === 'bilibili' && (
        <section className="f-card col">
          <div className="f-card-header">
            <h2 className="f-card-title">📺 bilibili 协议启动与授权登录</h2>
            <span className={`f-pill ${biliInfo?.state === 'verified' ? 'ok' : 'warn'}`}>{biliInfo?.state || '未启动'}</span>
          </div>
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            <button className="f-btn primary" disabled={busy} onClick={() => runAction('启动 B 站', () => callPeerRpc(peerId, 'bili.start', { botId, bindingId: 'initial-bilibili' }))}>启动 B 站</button>
            <button className="f-btn" disabled={busy} onClick={() => runAction('重启 B 站', () => callPeerRpc(peerId, 'bili.restart', { botId, bindingId: 'initial-bilibili' }))}>热重启</button>
            <button className="f-btn" disabled={busy} onClick={() => runAction('停止 B 站', () => callPeerRpc(peerId, 'bili.stop', { botId, bindingId: 'initial-bilibili' }))}>停止</button>
            <button className="f-btn" disabled={busy} onClick={() => runAction('申请授权二维码', () => callPeerRpc(peerId, 'bili.enroll', { botId, slot: 'initial-bilibili', fresh: false }))}>拉取授权二维码</button>
            <button className="f-btn danger" disabled={busy} onClick={() => runAction('清除登录态', () => callPeerRpc(peerId, 'bili.forget', { botId, bindingId: 'initial-bilibili' }))}>清除登录态</button>
          </div>
          {biliInfo?.authLink && (
            <div className="row" style={{ gap: 12 }}>
              <QrCodeBlock text={biliInfo.authLink} size={156} label="B 站 App 扫码确认" />
              <a className="f-btn sm" href={biliInfo.authLink} target="_blank" rel="noreferrer">在浏览器打开授权页 ↗</a>
            </div>
          )}
          <div className="row" style={{ gap: 8 }}>
            <input className="f-input" style={{ flex: 1 }} type="password" placeholder="或直接粘贴 B 站 Cookie（含 SESSDATA / bili_jct）" value={biliCookie} onChange={(e) => setBiliCookie(e.target.value)} />
            <button className="f-btn primary" disabled={busy || !biliCookie.trim()} onClick={() => runAction('导入 B 站 Cookie', () => callPeerRpc(peerId, 'bili.importCookie', { botId, bindingId: 'initial-bilibili', rawCookie: biliCookie, cookie: biliCookie }))}>保存导入</button>
          </div>
        </section>
      )}

      {subTab === 'start' && platform === 'douyin' && (
        <section className="f-card col">
          <div className="f-card-header">
            <h2 className="f-card-title">🎵 抖音（测试版）账号登录与作品队列</h2>
            <span className={`f-pill ${(douyinInfo?.verified || douyinInfo?.configured) ? 'ok' : 'warn'}`}>
              {douyinInfo?.verified ? `已验证 (${douyinInfo.uid || 'OK'})` : (douyinInfo?.configured || douyinInfo?.saved ? '已配置待探测' : '未登录')}
            </span>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <input className="f-input" style={{ flex: 1 }} type="password" placeholder="粘贴抖音网页版 Cookie" value={douyinCookie} onChange={(e) => setDouyinCookie(e.target.value)} />
            <button className="f-btn primary" disabled={busy || !douyinCookie.trim()} onClick={() => runAction('导入抖音 Cookie', () => callPeerRpc(peerId, 'douyin.importCookie', { botId, rawCookie: douyinCookie, cookie: douyinCookie }))}>保存并校验</button>
            <button className="f-btn" disabled={busy} onClick={() => runAction('探测在线态', () => callPeerRpc(peerId, 'douyin.probe', { botId }))}>立即探测</button>
            <button className="f-btn danger" disabled={busy} onClick={() => runAction('清除凭证', () => callPeerRpc(peerId, 'douyin.forget', { botId }))}>清除</button>
          </div>
          <div className="f-divider" />
          <div className="row" style={{ gap: 8 }}>
            <input className="f-input" style={{ flex: 1 }} placeholder="追加公开作品分享链接到待浏览队列" value={douyinUrl} onChange={(e) => setDouyinUrl(e.target.value)} />
            <button className="f-btn" disabled={busy || !douyinUrl.trim()} onClick={() => runAction('加入队列', () => callPeerRpc(peerId, 'douyin.queueAdd', { botId, url: douyinUrl.trim() }))}>加入队列</button>
            <button className="f-btn" disabled={busy} onClick={() => runAction('清空队列', () => callPeerRpc(peerId, 'douyin.queueClear', { botId }))}>清空</button>
          </div>
        </section>
      )}

      {/* 子栏 2：平台专属配置 */}
      {subTab === 'config' && (
        <ConfigEditor
          schema={schema}
          config={config}
          groupFilter={PLATFORM_SPECIFIC_GROUPS}
          title={`${plMeta.label} 平台专属配置`}
          subtitle="白名单/黑名单、回复与发送节奏、主动发言、群游戏、表情包、消息类型、平台行为与协议端连接（跨平台全局设置请回到机器人详情页）"
          onChange={(next) => { setConfig(next); setDirty(true); }}
          saving={busy}
          onSave={handleSaveConfig}
        />
      )}

      {/* 子栏 3：运行看板（1:1 完整复现手机端 8 项运行看板）与实时日志 */}
      {subTab === 'dashboard' && (
        <>
          <section className="f-card col" style={{ gap: 10 }}>
            <div className="f-card-header">
              <div>
                <h2 className="f-card-title">📊 {plMeta.label} 运行看板（完整 8 项观测与关系面板）</h2>
                <div className="caption">与手机端「运行看板」1:1 完整对齐：总览与体检 · 会话监控 · 调用明细 · 待对账 · 异常与主机 · 运行控制 · 亲密度与心情 · 好友申请</div>
              </div>
            </div>
            <BotDashboardPanel peerId={peerId} botId={botId} botName={botName} />
          </section>

          <section className="f-card">
            <div className="f-card-header">
              <h2 className="f-card-title">实时日志流</h2>
              <div className="segmented" role="tablist">
                {['qq', 'agent', 'bili', 'douyin'].map((r) => (
                  <button key={r} role="tab" aria-selected={logRole === r} className={`segmented-btn ${logRole === r ? 'active' : ''}`} onClick={() => setLogRole(r)}>
                    {r.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
            <div className="f-log-box">{logs.length ? logs.join('\n') : '暂无日志输出'}</div>
          </section>
        </>
      )}
    </div>
  );
}
