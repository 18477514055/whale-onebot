import React, { useCallback, useEffect, useState } from 'react';
import { apiJson, callPeerConsole, callPeerRpc } from '../api.js';
import ConfigEditor from './ConfigEditor.jsx';
import QrCodeBlock from './QrCodeBlock.jsx';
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

  // QQ 登录态表单
  const [loginMode, setLoginMode] = useState('qr');
  const [expandLogin, setExpandLogin] = useState(false);
  const [pwdForm, setPwdForm] = useState({ uin: '', password: '', remember: true });
  const [captchaForm, setCaptchaForm] = useState({ ticket: '', randStr: '', sid: '', newDeviceLoginSig: '', unusualDeviceCheckSig: '' });

  // B 站与抖音状态
  const [biliInfo, setBiliInfo] = useState(null);
  const [biliCookie, setBiliCookie] = useState('');
  const [douyinInfo, setDouyinInfo] = useState(null);
  const [douyinCookie, setDouyinCookie] = useState('');
  const [douyinUrl, setDouyinUrl] = useState('');

  const notify = (m) => {
    setToast(m);
    setTimeout(() => setToast((cur) => (cur === m ? '' : cur)), 4500);
  };

  const refresh = useCallback(async (forceConfig = false) => {
    try {
      const snap = await callPeerRpc(peerId, 'system.snapshot', {});
      setSnapshot(snap);

      if (platform === 'bilibili') {
        try { setBiliInfo(await callPeerRpc(peerId, 'bili.status', { botId, bindingId: 'initial-bilibili' })); } catch {}
      } else if (platform === 'douyin') {
        try { setDouyinInfo(await callPeerRpc(peerId, 'douyin.summary', { botId })); } catch {}
      }

      if (!dirty || forceConfig) {
        try {
          const cfgRes = await callPeerRpc(peerId, 'config.load', { botId });
          setConfig(cfgRes?.config || (cfgRes?.json ? JSON.parse(cfgRes.json) : {}));
          if (forceConfig) { setDirty(false); setConflictNotice(null); }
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
          const bLog = await callPeerRpc(peerId, 'bili.blackbox', { lines: 80 });
          setLogs(bLog?.log ? String(bLog.log).split('\n').filter(Boolean) : []);
        } catch { setLogs([]); }
      }
    } catch (err) {
      notify(`刷新失败：${err.message}`);
    }
  }, [peerId, botId, platform, isLocal, hostApiPrefix, logRole, dirty]);

  useEffect(() => {
    refresh(true);
    const t = setInterval(() => refresh(false), isLocal ? 4000 : 6000);
    return () => clearInterval(t);
  }, [peerId, botId, platform, logRole]);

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

  const handlePasswordSubmit = async () => {
    const cleanUin = pwdForm.uin.trim();
    if (!/^[1-9][0-9]{4,15}$/.test(cleanUin) || !pwdForm.password) {
      notify('请输入有效的机器人 QQ 号与密码');
      return;
    }
    const pwd = pwdForm.password;
    setPwdForm((cur) => ({ ...cur, password: '' }));
    await runAction('提交账密登录', () => callPeerRpc(peerId, 'login.password', {
      uin: cleanUin, password: pwd, remember: pwdForm.remember, force: true, requestId: `pwd-${Date.now()}`
    }));
  };

  const qqHealth = parseQqHealth(snapshot);
  const qrImgB64 = snapshot?.qrPngB64 || '';
  const qrUrl = snapshot?.qrUrl || '';
  const showLoginForm = !qqHealth.online || expandLogin || Boolean(qqHealth.verifyUrl) || Boolean(qrUrl) || Boolean(qrImgB64);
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
                : '当前未上线，可在下方按需选择扫码或账密重新上线')}
            </div>
            <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
              <button className="f-btn primary" disabled={busy} onClick={() => runAction('打开 QQ 进程', () => callPeerRpc(peerId, 'container.startQq', { botId }))}>打开 QQ</button>
              <button className="f-btn" disabled={busy} onClick={() => runAction('关闭 QQ 进程', () => callPeerRpc(peerId, 'container.stopQq', { botId }))}>关闭 QQ</button>
              <button className="f-btn" disabled={busy} onClick={() => runAction('启动 Agent 核心', () => callPeerRpc(peerId, 'container.start', { botId }))}>启动核心</button>
              <button className="f-btn" disabled={busy} onClick={() => runAction('热重连 QQ', () => callPeerRpc(peerId, 'container.hotReconnectQq', { botId }))}>热重连 QQ</button>
              <button className="f-btn" disabled={busy} onClick={() => runAction('温和唤醒', () => callPeerRpc(peerId, 'login.wakeSession', { reason: 'manual' }))}>温和唤醒</button>
              <button className="f-btn" disabled={busy} onClick={() => runAction('安全下线', () => callPeerRpc(peerId, 'login.safeLogout', {}))}>安全下线</button>
              <button className="f-btn" disabled={busy} onClick={() => { setExpandLogin(true); runAction('切换账号', () => callPeerRpc(peerId, 'login.switchAccount', {})); }}>切换账号</button>
              <button className="f-btn danger" disabled={busy} onClick={() => runAction('停止实例', () => callPeerRpc(peerId, 'container.stop', { botId }))}>停止容器</button>
            </div>
          </section>

          {qqHealth.verifyUrl && (
            <section className="f-card accent-border" style={{ borderColor: 'var(--statusErrFg)' }}>
              <div className="f-card-header">
                <h2 className="f-card-title">🛡️ 需要完成腾讯安全滑块 / 新设备验证</h2>
                <span className="f-pill err">verify-required</span>
              </div>
              <div className="grid-2">
                <div className="col">
                  <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                    {window.whaleDesktop?.openVerifyWindow && (
                      <button
                        className="f-btn primary"
                        disabled={busy}
                        onClick={async () => {
                          const res = await window.whaleDesktop.openVerifyWindow(qqHealth.verifyUrl);
                          if (!res?.ok) { notify(res?.error || '安全验证窗口打开失败'); return; }
                          const payload = { ticket: res.ticket || '', randStr: res.randStr || '', sid: res.sid || '', newDeviceLoginSig: res.newDeviceLoginSig || '', unusualDeviceCheckSig: res.unusualDeviceCheckSig || '' };
                          setCaptchaForm(payload);
                          await runAction(res.captured ? '提交自动捕获的验证票据' : '继续提交账密登录', () => callPeerRpc(peerId, 'login.submitCaptcha', payload));
                        }}
                      >
                        🛡️ 打开内置安全验证窗口
                      </button>
                    )}
                    <a className="f-btn" href={qqHealth.verifyUrl} target="_blank" rel="noreferrer">外部浏览器打开 ↗</a>
                  </div>
                  <div className="row" style={{ gap: 6, marginTop: 6 }}>
                    <input className="f-input" placeholder="ticket (可选)" value={captchaForm.ticket} onChange={(e) => setCaptchaForm({ ...captchaForm, ticket: e.target.value })} />
                    <input className="f-input" placeholder="randStr" value={captchaForm.randStr} onChange={(e) => setCaptchaForm({ ...captchaForm, randStr: e.target.value })} />
                    <button className="f-btn primary" disabled={busy} onClick={() => runAction('提交验证并继续登录', () => callPeerRpc(peerId, 'login.submitCaptcha', captchaForm))}>我已验证</button>
                  </div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center' }}>
                  <QrCodeBlock text={qqHealth.verifyUrl} size={156} label="手机扫码完成安全校验" />
                </div>
              </div>
            </section>
          )}

          <section className="f-card">
            <div className="f-card-header">
              <div className="row">
                <h2 className="f-card-title">QQ 登录通道</h2>
                {qqHealth.online && (
                  <button className="f-btn sm" onClick={() => setExpandLogin((v) => !v)}>{showLoginForm ? '收起' : '展开换号'}</button>
                )}
              </div>
              <div className="segmented" role="tablist">
                <button role="tab" aria-selected={loginMode === 'qr'} className={`segmented-btn ${loginMode === 'qr' ? 'active' : ''}`} onClick={() => setLoginMode('qr')}>按需扫码登录</button>
                <button role="tab" aria-selected={loginMode === 'pwd'} className={`segmented-btn ${loginMode === 'pwd' ? 'active' : ''}`} onClick={() => setLoginMode('pwd')}>账密登录（免扫码）</button>
              </div>
            </div>
            {showLoginForm && loginMode === 'qr' && (
              <div className="grid-2" style={{ alignItems: 'center' }}>
                <div className="col">
                  <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                    <button className="f-btn primary" disabled={busy} onClick={() => runAction('请求 QQ 二维码', () => callPeerRpc(peerId, 'login.requestQr', {}))}>请求 1 张新二维码</button>
                    {qrUrl && <button className="f-btn" onClick={() => { navigator.clipboard?.writeText(qrUrl); notify('已复制授权链接'); }}>复制授权链接</button>}
                    <button className="f-btn" disabled={busy} onClick={() => runAction('清旧连接重出码', () => callPeerRpc(peerId, 'login.forceRelogin', { mode: 'qr' }))}>清旧连接重出码</button>
                  </div>
                  <div className="caption">已关闭后台循环刷码，需要上线时按需点击请求二维码。</div>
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
            {showLoginForm && loginMode === 'pwd' && (
              <div className="col">
                {snapshot?.hasSavedCred && (
                  <div className="row-between" style={{ padding: '8px 12px', borderRadius: 10, background: 'var(--colorNeutralBackground3)' }}>
                    <span className="caption">已保存加密凭据：QQ <strong>{snapshot.savedCredUin}</strong></span>
                    <div className="row" style={{ gap: 6 }}>
                      <button className="f-btn primary sm" disabled={busy} onClick={() => runAction('使用已存加密凭据登录', () => callPeerRpc(peerId, 'login.savedPassword', {}))}>一键重登</button>
                      <button className="f-btn sm" disabled={busy} onClick={() => runAction('清除凭据', () => callPeerRpc(peerId, 'login.forgetSavedPassword', {}))}>清除</button>
                    </div>
                  </div>
                )}
                <div className="grid-2">
                  <div><label className="caption">机器人 QQ 号（严禁输入主号）</label><input className="f-input" value={pwdForm.uin} onChange={(e) => setPwdForm({ ...pwdForm, uin: e.target.value })} /></div>
                  <div><label className="caption">QQ 密码</label><input className="f-input" type="password" value={pwdForm.password} onChange={(e) => setPwdForm({ ...pwdForm, password: e.target.value })} /></div>
                </div>
                <div className="row-between">
                  <label className="row caption" style={{ gap: 6, cursor: 'pointer' }}>
                    <input type="checkbox" checked={pwdForm.remember} onChange={(e) => setPwdForm({ ...pwdForm, remember: e.target.checked })} />
                    在目标设备加密记住密码
                  </label>
                  <button className="f-btn primary" disabled={busy} onClick={handlePasswordSubmit}>提交账密登录</button>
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
            <span className={`f-pill ${douyinInfo?.verified ? 'ok' : 'warn'}`}>{douyinInfo?.verified ? `已验证 (${douyinInfo.uid || 'OK'})` : '未登录'}</span>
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

      {/* 子栏 3：看板与日志 */}
      {subTab === 'dashboard' && (
        <>
          <section className="f-card">
            <div className="f-card-header">
              <h2 className="f-card-title">📊 {plMeta.label} 运行看板与 Agent 状态</h2>
              <button className="f-btn sm" onClick={() => refresh(false)}>↻ 重新拉取</button>
            </div>
            {consoleStatus ? (
              <pre className="f-log-box">{JSON.stringify(consoleStatus, null, 2)}</pre>
            ) : (
              <div className="muted">Agent 核心尚未启动（请切到「启动与上线」启动核心后观测）。</div>
            )}
          </section>

          <section className="f-card">
            <div className="f-card-header">
              <h2 className="f-card-title">实时日志流</h2>
              <div className="segmented" role="tablist">
                {['qq', 'agent', 'bili'].map((r) => (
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
