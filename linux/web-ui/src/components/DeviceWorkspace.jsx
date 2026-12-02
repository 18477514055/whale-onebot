import React, { useCallback, useEffect, useState } from 'react';
import { apiJson, callPeerConsole, callPeerRpc, osBadge } from '../api.js';
import ConfigEditor from './ConfigEditor.jsx';
import QrCodeBlock from './QrCodeBlock.jsx';
import { parseQqHealth } from '../utils/qqHealth.js';

// 1:1 对齐 Android 手机端主分区与页面架构（QQ 只是首页 4 大平台之一，绝不独占首页）
export const WORKSPACE_TABS = [
  { id: 'home', label: '首页启动台', shortLabel: '首页', icon: '🏠' },
  { id: 'health', label: '登录健康中心', shortLabel: '健康中心', icon: '🩺' },
  { id: 'bots', label: '机器人与核心', shortLabel: '机器人', icon: '🤖' },
  { id: 'config', label: '机器人配置', shortLabel: '配置', icon: '⚙️' },
  { id: 'dashboard', label: '运行看板与日志', shortLabel: '看板', icon: '📊' },
  { id: 'settings', label: '系统设置与运维', shortLabel: '设置', icon: '🛠️' }
];

const PLATFORMS = [
  { id: 'qq', label: 'QQ', sub: '原生 NTQQ 协议与多通道登录', icon: '💬', tag: '', soon: false },
  { id: 'douyin', label: '抖音', sub: '短视频与互动工作台', icon: '🎵', tag: '测试版', soon: false },
  { id: 'bilibili', label: 'bilibili', sub: 'B 站私信、推送与视频互动', icon: '📺', tag: '', soon: false },
  { id: 'xiaoheihe', label: '小黑盒', sub: '游戏社区与战绩', icon: '📦', tag: '敬请期待', soon: true }
];

function normPlatform(p) {
  return p === 'bili' ? 'bilibili' : String(p || '').toLowerCase();
}

function botHasPlatform(bot, platformId) {
  const plats = (bot?.platforms || []).map(normPlatform);
  if (plats.includes(platformId)) return true;
  return (bot?.bindings || []).some((b) => normPlatform(b.platform) === platformId);
}

export default function DeviceWorkspace({
  peer,
  peers,
  schema,
  themes,
  themeId,
  onChangeTheme,
  activeTab,
  onTabChange,
  onSelectPeer,
  onOpenPairModal,
  onOpenNewBot,
  onOpenDeploy,
  isSplit
}) {
  const [localTab, setLocalTab] = useState(activeTab || 'home');
  const tab = isSplit ? localTab : (activeTab || 'home');
  const setTab = isSplit ? setLocalTab : onTabChange;

  // 首页内部钻取路由，1:1 复刻手机端：首页 → 平台(选机器人) → 启动/配置 → 启动页
  const [homeRoute, setHomeRoute] = useState({ page: 'root', platform: '', botId: '' });

  const [snapshot, setSnapshot] = useState(null);
  const [doctor, setDoctor] = useState(null);
  const [archive, setArchive] = useState(null);
  const [config, setConfig] = useState({});
  const [consoleStatus, setConsoleStatus] = useState(null);
  const [qqClient, setQqClient] = useState(null);
  const [updateInfo, setUpdateInfo] = useState(null);
  const [logs, setLogs] = useState([]);
  const [logRole, setLogRole] = useState('agent');
  const [toast, setToast] = useState('');
  const [busy, setBusy] = useState(false);

  // 设置与折叠状态（镜像手机 SettingsScreen & BotListScreen）
  const [coresExpanded, setCoresExpanded] = useState(false);
  const [envExpanded, setEnvExpanded] = useState(false);
  const [devExpanded, setDevExpanded] = useState(false);

  // QQ 启动页状态（仅进入 QQ → 机器人 → 启动与上线 后使用）
  const [loginMode, setLoginMode] = useState('qr'); // 'qr' | 'pwd'
  const [expandLogin, setExpandLogin] = useState(false);
  const [pwdForm, setPwdForm] = useState({ uin: '', password: '', remember: true });
  const [captchaForm, setCaptchaForm] = useState({
    ticket: '', randStr: '', sid: '', newDeviceLoginSig: '', unusualDeviceCheckSig: ''
  });

  // B 站与抖音启动页状态
  const [biliInfo, setBiliInfo] = useState(null);
  const [biliCookie, setBiliCookie] = useState('');
  const [douyinInfo, setDouyinInfo] = useState(null);
  const [douyinCookie, setDouyinCookie] = useState('');
  const [douyinUrl, setDouyinUrl] = useState('');

  const peerId = peer?.peerId || 'local';
  const isLocal = peerId === 'local' || peerId === 'local-wsl2';
  const isAndroidPeer = (peer?.os || '').toLowerCase() === 'android' || snapshot?.hostOs === 'android';
  const hostApiPrefix = peerId === 'local-wsl2' ? '/api/peers/local-wsl2/host' : '/api/host';
  const badge = osBadge(peer?.os);

  // 切换受控设备时重置首页内部钻取栈，防止跨设备串台（对齐 AppShell.switchTargetDevice）
  useEffect(() => {
    setHomeRoute({ page: 'root', platform: '', botId: '' });
  }, [peerId]);

  const notify = (msg) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 4600);
  };

  const refresh = useCallback(async () => {
    try {
      const snap = await callPeerRpc(peerId, 'system.snapshot', {});
      setSnapshot(snap);

      const botsList = snap?.bots || (() => {
        try { return JSON.parse(snap?.botsJson || '{}')?.bots || []; } catch { return []; }
      })();
      const activeBot = botsList.find((b) => b.id === snap?.activeBotId) || botsList[0];
      const activeBotId = activeBot?.id || '';

      if (isLocal) {
        const [docRes, archRes, qqRes, updRes] = await Promise.allSettled([
          apiJson(`${hostApiPrefix}/doctor`),
          apiJson(`${hostApiPrefix}/health-archive`),
          apiJson(`${hostApiPrefix}/qq-client`),
          apiJson(`${hostApiPrefix}/update/check`)
        ]);
        if (docRes.status === 'fulfilled') setDoctor(docRes.value);
        if (archRes.status === 'fulfilled') setArchive(archRes.value);
        if (qqRes.status === 'fulfilled') setQqClient(qqRes.value.qq);
        if (updRes.status === 'fulfilled') setUpdateInfo(updRes.value);
        if (activeBotId) {
          const logRes = await apiJson(`${hostApiPrefix}/bots/${encodeURIComponent(activeBotId)}/logs?role=${logRole}&limit=80`);
          setLogs(logRes.lines || []);
        }
      } else {
        if (snap?.doctor) setDoctor(snap.doctor);
        else if ((peer?.os || '').toLowerCase() === 'linux') {
          try { setDoctor(await callPeerRpc(peerId, 'host.doctor', {})); } catch {}
        } else {
          setDoctor(null);
        }
        if (snap?.qqClient) setQqClient(snap.qqClient);
        else if (snap?.qqClientVersion) setQqClient({ installed: true, ready: true, version: snap.qqClientVersion, missingLibs: [] });

        if (logRole === 'qq') {
          setLogs(snap?.loginLog ? String(snap.loginLog).split('\n').filter(Boolean) : []);
        } else if (logRole === 'agent') {
          setLogs(snap?.containerLog ? String(snap.containerLog).split('\n').filter(Boolean) : []);
        } else if (logRole === 'bili') {
          try {
            const bLog = await callPeerRpc(peerId, 'bili.blackbox', { lines: 80 });
            setLogs(bLog?.log ? String(bLog.log).split('\n').filter(Boolean) : []);
          } catch { setLogs([]); }
        }

        const [archRes, updRes] = await Promise.allSettled([
          callPeerRpc(peerId, 'health.archive', { rangeDays: 7 }),
          callPeerRpc(peerId, 'version.status', {})
        ]);
        if (archRes.status === 'fulfilled') {
          const val = archRes.value;
          const parsedArch = val?.archiveJson ? JSON.parse(val.archiveJson) : (val?.archive || val);
          setArchive(parsedArch);
        }
        if (updRes.status === 'fulfilled') setUpdateInfo(updRes.value);
      }

      if (activeBotId) {
        const [bRes, dRes] = await Promise.allSettled([
          callPeerRpc(peerId, 'bili.status', { botId: activeBotId, bindingId: 'initial-bilibili' }),
          callPeerRpc(peerId, 'douyin.summary', { botId: activeBotId })
        ]);
        if (bRes.status === 'fulfilled') setBiliInfo(bRes.value);
        if (dRes.status === 'fulfilled') setDouyinInfo(dRes.value);
      }

      try {
        const cfgRes = await callPeerRpc(peerId, 'config.load', {});
        if (cfgRes?.config) setConfig(cfgRes.config);
        else if (cfgRes?.json) setConfig(JSON.parse(cfgRes.json));
      } catch {}
      try {
        const st = await callPeerConsole(peerId, 'api/status');
        setConsoleStatus(st);
      } catch {
        setConsoleStatus(null);
      }
    } catch (err) {
      notify(`刷新失败：${err.message}`);
    }
  }, [peerId, peer?.os, isLocal, hostApiPrefix, logRole]);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, isLocal ? 4000 : 6000);
    return () => clearInterval(timer);
  }, [refresh, isLocal]);

  const runAction = async (label, fn) => {
    setBusy(true);
    try {
      const res = await fn();
      const extraMsg = res?.msg ? `（${res.msg}）` : '';
      notify(`${label}已完成${extraMsg}`);
      await refresh();
    } catch (err) {
      notify(`${label}失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const parsedBotsDoc = (() => {
    try { return JSON.parse(snapshot?.botsJson || '{}') || {}; } catch { return {}; }
  })();
  const parsedBots = (() => {
    if (Array.isArray(snapshot?.bots) && snapshot.bots.length) return snapshot.bots;
    return Array.isArray(parsedBotsDoc?.bots) ? parsedBotsDoc.bots : [];
  })();
  const parsedCores = snapshot?.cores || parsedBotsDoc?.coreInstances || [];
  const activeBot = parsedBots.find((b) => b.id === snapshot?.activeBotId) || parsedBots[0];
  const currentTabMeta = WORKSPACE_TABS.find((t) => t.id === tab) || WORKSPACE_TABS[0];

  const qqHealth = parseQqHealth(snapshot);
  const qrImgB64 = snapshot?.qrPngB64 || activeBot?.runtime?.qq?.qrBase64 || '';
  const qrUrl = snapshot?.qrUrl || activeBot?.runtime?.qq?.qrUrl || '';
  const showLoginForm = !qqHealth.online || expandLogin || Boolean(qqHealth.verifyUrl) || Boolean(qrUrl) || Boolean(qrImgB64);

  const biliText = biliInfo?.state || activeBot?.runtime?.bili?.state || '未启动';
  const biliOnline = biliInfo?.state === 'verified' || activeBot?.runtime?.bili?.running;
  const dyText = douyinInfo?.saved
    ? (douyinInfo.verified ? `已验证 (${douyinInfo.uid || 'OK'})` : douyinInfo.state || '已保存')
    : '未登录';
  const dyOnline = Boolean(douyinInfo?.verified);
  const kaScore = Number(snapshot?.keepAliveScore ?? 100);

  const navigateToPlatformStart = (platformId, botId) => {
    const targetBot = botId || activeBot?.id || parsedBots[0]?.id || '';
    if (targetBot && activeBot?.id && targetBot !== activeBot.id) {
      callPeerRpc(peerId, 'bots.setActive', { botId: targetBot }).catch(() => {});
    }
    setLogRole(platformId === 'bilibili' ? 'bili' : (platformId === 'qq' ? 'qq' : 'agent'));
    setTab('home');
    setHomeRoute({ page: 'platform-start', platform: platformId, botId: targetBot });
  };

  const openBotConfigFor = (botId) => {
    if (botId && activeBot?.id && botId !== activeBot.id) {
      callPeerRpc(peerId, 'bots.setActive', { botId }).catch(() => {});
    }
    setTab('config');
  };

  const handlePasswordSubmit = async () => {
    const cleanUin = pwdForm.uin.trim();
    if (!/^[1-9][0-9]{4,15}$/.test(cleanUin) || !pwdForm.password) {
      notify('请输入有效的机器人 QQ 号与密码');
      return;
    }
    const pwd = pwdForm.password;
    setPwdForm((cur) => ({ ...cur, password: '' }));
    await runAction('提交账密登录（自动替换旧会话）', () => callPeerRpc(peerId, 'login.password', {
      uin: cleanUin,
      password: pwd,
      remember: pwdForm.remember,
      force: true,
      requestId: `pwd-${Date.now()}`
    }));
  };

  const handleRestoreFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await runAction('上传并恢复 .whalebackup', async () => {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 8192) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
      }
      const b64 = btoa(bin);
      return await apiJson(`/api/peers/${encodeURIComponent(peerId)}/backup-restore`, {
        method: 'POST',
        body: JSON.stringify({ base64: b64, botId: activeBot?.id || '', coreId: activeBot?.coreInstanceId || activeBot?.coreId || '' })
      });
    });
  };

  const routePlatformMeta = PLATFORMS.find((p) => p.id === homeRoute.platform) || PLATFORMS[0];
  const routeBot = parsedBots.find((b) => b.id === homeRoute.botId) || activeBot;
  const setupDoneCount = [Boolean(snapshot?.setupEnv), Boolean(snapshot?.setupQq || qqClient?.ready), parsedBots.length > 0].filter(Boolean).length;

  return (
    <div className="split-pane-col">
      {/* 顶部 Fluent Command Bar */}
      <header className="command-bar">
        <div>
          <div className="command-breadcrumb">
            {badge.icon} {peer?.name || '本机节点'} / {currentTabMeta.label}
            {tab === 'home' && homeRoute.page !== 'root' && ` / ${routePlatformMeta.label}`}
            {tab === 'home' && (homeRoute.page === 'platform-bot' || homeRoute.page === 'platform-start') && ` / ${routeBot?.name || '机器人'}`}
          </div>
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            {isSplit ? (
              <select
                className="f-select"
                style={{ width: 'auto', fontWeight: 600 }}
                aria-label="选择该分屏栏控制的设备"
                value={peerId}
                onChange={(e) => onSelectPeer(e.target.value)}
              >
                {peers.map((p) => (
                  <option key={p.peerId} value={p.peerId}>
                    {osBadge(p.os).icon} {p.name} ({p.connected ? `${p.rttMs ?? 0}ms` : '离线'})
                  </option>
                ))}
              </select>
            ) : (
              <h1 className="command-title">
                {tab === 'home' && homeRoute.page === 'platform-bots' && `${routePlatformMeta.icon} ${routePlatformMeta.label} 机器人`}
                {tab === 'home' && homeRoute.page === 'platform-bot' && `${routeBot?.name || '机器人'} · ${routePlatformMeta.label}`}
                {tab === 'home' && homeRoute.page === 'platform-start' && `${routeBot?.name || '机器人'} · ${routePlatformMeta.label} 启动与上线`}
                {!(tab === 'home' && homeRoute.page !== 'root') && currentTabMeta.label}
              </h1>
            )}
            <span className={`f-pill ${peer?.connected ? 'ok' : 'err'}`}>
              <span className={`status-led ${peer?.connected ? 'ok' : 'off'}`} />
              {peer?.connected ? (peer?.controlMode === 'local' ? '本机直连' : '远程加密 P2P') : '未连接'}
            </span>
          </div>
        </div>

        <div className="row">
          {tab === 'home' && homeRoute.page !== 'root' && (
            <button
              className="f-btn"
              onClick={() => {
                if (homeRoute.page === 'platform-start') setHomeRoute({ page: 'platform-bot', platform: homeRoute.platform, botId: homeRoute.botId });
                else if (homeRoute.page === 'platform-bot') setHomeRoute({ page: 'platform-bots', platform: homeRoute.platform, botId: '' });
                else setHomeRoute({ page: 'root', platform: '', botId: '' });
              }}
            >
              ← 返回上一级
            </button>
          )}
          {isSplit && (
            <div className="segmented" role="tablist">
              {WORKSPACE_TABS.map((t) => (
                <button
                  key={t.id}
                  role="tab"
                  aria-selected={tab === t.id}
                  className={`segmented-btn ${tab === t.id ? 'active' : ''}`}
                  onClick={() => setTab(t.id)}
                >
                  {t.icon} {t.shortLabel}
                </button>
              ))}
            </div>
          )}
          <button className="f-btn" onClick={refresh}>↻ 刷新</button>
          {onOpenNewBot && (
            <button className="f-btn primary" onClick={onOpenNewBot}>✨ 新建机器人</button>
          )}
        </div>
      </header>

      {toast && (
        <div className="f-card accent-border" style={{ padding: '10px 16px' }} role="status" aria-live="polite">
          <span style={{ fontWeight: 600 }}>{toast}</span>
        </div>
      )}

      {/* ===================== 1. 首页启动台（1:1 复刻手机 HomeScreen + 三层钻取） ===================== */}
      {tab === 'home' && homeRoute.page === 'root' && (
        <>
          {/* 顶部三平台登录健康与保活总览条（完全对标 HomeScreen.addLoginHealthStrip） */}
          <button
            className="f-card f-card-interactive"
            onClick={() => setTab('health')}
            style={{ padding: '14px 18px' }}
          >
            <div className="row-between">
              <div className="col" style={{ gap: 4 }}>
                <strong style={{ fontSize: 15 }}>登录健康与系统保活中心</strong>
                <span className="caption">
                  QQ：{qqHealth.badge} &nbsp;·&nbsp; B站：{biliText} &nbsp;·&nbsp; 抖音：{dyText}
                  {snapshot?.hostOs ? ` · 节点：${snapshot.hostOs}` : ''}
                </span>
              </div>
              <span className={`f-pill ${qqHealth.silenceAlertBadge || qqHealth.offlineAlert || qqHealth.anomalyDegraded || kaScore < 70 ? 'warn' : 'ok'}`}>
                {qqHealth.silenceAlertBadge || `保活 ${kaScore} 分 · 查看明细 →`}
              </span>
            </div>
          </button>

          {/* 新手指引 3 步准备进度卡（未全就绪时展示，对标 HomeScreen.addGuide） */}
          {setupDoneCount < 3 && (
            <section className="f-card accent-border">
              <div className="f-card-header">
                <h2 className="f-card-title">第一次用？一键向导准备进度 {setupDoneCount} / 3</h2>
                {onOpenDeploy && (
                  <button className="f-btn primary sm" onClick={onOpenDeploy}>开始一键部署向导</button>
                )}
              </div>
              <div className="grid-3">
                <div className="caption">{snapshot?.setupEnv ? '✓' : '○'} 1. 自动准备运行环境与内置核心</div>
                <div className="caption">{snapshot?.setupQq || qqClient?.ready ? '✓' : '○'} 2. 自动拉取并安装官方 QQ 客户端</div>
                <div className="caption">{parsedBots.length > 0 ? '✓' : '○'} 3. 新建机器人 → 按平台按需上线</div>
              </div>
            </section>
          )}

          {/* 平台四卡网格（与手机端同等并列展示 QQ / 抖音 / bilibili / 小黑盒） */}
          <div className="row-between" style={{ padding: '0 2px' }}>
            <span className="caption" style={{ fontWeight: 700, letterSpacing: 1 }}>平台（共 {PLATFORMS.length} 项）</span>
            <span className="caption">点击进入平台选机器人，再选择「启动与上线」或「机器人配置」</span>
          </div>

          <div className={`${isSplit ? 'col' : 'grid-2'} f-stagger`}>
            {PLATFORMS.map((pl) => {
              const count = parsedBots.filter((b) => botHasPlatform(b, pl.id)).length;
              const qqWarn = pl.id === 'qq' && snapshot?.containerRunning && (
                qqHealth.offlineAlert || qqHealth.ssoInvalid || qqHealth.msfDisconnected || qqHealth.anomalyDegraded || Boolean(qqHealth.silenceAlertBadge)
              );
              return (
                <button
                  key={pl.id}
                  className="f-card f-card-interactive"
                  style={pl.soon ? { opacity: 0.65 } : undefined}
                  onClick={() => {
                    if (pl.soon) {
                      notify('此平台尚未开放；可先配置 QQ、bilibili 或抖音（测试版）');
                      return;
                    }
                    setHomeRoute({ page: 'platform-bots', platform: pl.id, botId: '' });
                  }}
                >
                  <div className="row-between" style={{ flexWrap: 'nowrap' }}>
                    <div className="row" style={{ flexWrap: 'nowrap', gap: 14, minWidth: 0 }}>
                      <div className="platform-tile">{pl.icon}</div>
                      <div className="col" style={{ gap: 4, minWidth: 0 }}>
                        <div className="row" style={{ gap: 8 }}>
                          <strong style={{ fontSize: 16 }}>{pl.label}</strong>
                          {pl.tag && <span className={`f-pill ${pl.soon ? '' : 'warn'}`}>{pl.tag}</span>}
                          {qqWarn && <span className="f-pill err">{qqHealth.silenceAlertBadge || qqHealth.badge}</span>}
                        </div>
                        <span className="caption">
                          {pl.soon ? pl.sub : `${count} 台机器人 · ${pl.sub}`}
                        </span>
                      </div>
                    </div>
                    <span className="caption" style={{ fontSize: 16 }}>{pl.soon ? '—' : '›'}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </>
      )}

      {/* 首页钻取 Layer 1：某平台的机器人列表（对标 PlatformBotsScreen.java） */}
      {tab === 'home' && homeRoute.page === 'platform-bots' && (
        <>
          {(() => {
            const bots = parsedBots.filter((b) => botHasPlatform(b, homeRoute.platform));
            return (
              <section className="f-card col">
                <div className="f-card-header">
                  <h2 className="f-card-title">{routePlatformMeta.icon} {routePlatformMeta.label} 机器人 · {bots.length}</h2>
                  {homeRoute.platform === 'qq' && !qqClient?.ready && !snapshot?.setupQq && (
                    <button className="f-btn sm primary" onClick={() => setTab('settings')}>去「设置 → 环境配置」装 QQ</button>
                  )}
                </div>
                {!bots.length ? (
                  <div className="muted">
                    当前没有启用 {routePlatformMeta.label} 的机器人。请在「机器人与核心」或点击右上角「新建机器人」添加。
                  </div>
                ) : (
                  <div className={`${isSplit ? 'col' : 'grid-2'} f-stagger`}>
                    {bots.map((b) => (
                      <button
                        key={b.id}
                        className="f-card f-card-interactive"
                        onClick={() => setHomeRoute({ page: 'platform-bot', platform: homeRoute.platform, botId: b.id })}
                      >
                        <div className="row-between">
                          <div className="row" style={{ gap: 12 }}>
                            <div className="platform-tile" style={{ width: 42, height: 42, fontSize: 20 }}>{routePlatformMeta.icon}</div>
                            <div className="col" style={{ gap: 2 }}>
                              <strong>{b.name || b.id}</strong>
                              <span className="caption">
                                {homeRoute.platform === 'qq'
                                  ? qqHealth.badge
                                  : homeRoute.platform === 'bilibili'
                                    ? `B 站：${biliText}`
                                    : `抖音：${dyText}`}
                              </span>
                            </div>
                          </div>
                          <span className="f-pill">{b.runtimeKind === 'custom' ? '自定义运行端' : '内置运行端'}</span>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </section>
            );
          })()}
        </>
      )}

      {/* 首页钻取 Layer 2：启动与上线 / 机器人配置 并列双卡（对标 PlatformBotScreen.java） */}
      {tab === 'home' && homeRoute.page === 'platform-bot' && (
        <div className={`${isSplit ? 'col' : 'grid-2'} f-stagger`}>
          <button
            className="f-card f-card-interactive"
            onClick={() => navigateToPlatformStart(homeRoute.platform, routeBot?.id)}
          >
            <div className="row-between">
              <div className="row" style={{ gap: 14 }}>
                <div className="platform-tile">▶️</div>
                <div className="col" style={{ gap: 4 }}>
                  <strong style={{ fontSize: 16 }}>启动与上线</strong>
                  <span className="caption">
                    {homeRoute.platform === 'bilibili'
                      ? 'B 站账号登录、状态核验与连接控制'
                      : homeRoute.platform === 'douyin'
                        ? '抖音测试版：凭证核验、Cookie 登录与待浏览队列'
                        : 'QQ 连接状态、扫码 / 账密多通道登录、热重连与实时日志'}
                  </span>
                </div>
              </div>
              <span className="caption" style={{ fontSize: 16 }}>›</span>
            </div>
          </button>

          <button
            className="f-card f-card-interactive"
            onClick={() => openBotConfigFor(routeBot?.id)}
          >
            <div className="row-between">
              <div className="row" style={{ gap: 14 }}>
                <div className="platform-tile">🎛️</div>
                <div className="col" style={{ gap: 4 }}>
                  <strong style={{ fontSize: 16 }}>机器人配置</strong>
                  <span className="caption">
                    模型库、人设模板、白名单、记忆与全部 {schema?.totalItems || 378} 项配置参数
                  </span>
                </div>
              </div>
              <span className="caption" style={{ fontSize: 16 }}>›</span>
            </div>
          </button>
        </div>
      )}

      {/* 首页钻取 Layer 3A：QQ 启动与上线专页（仅点进 QQ 后出现，完整复刻 BoundStartScreen） */}
      {tab === 'home' && homeRoute.page === 'platform-start' && homeRoute.platform === 'qq' && (
        <>
          <section className="f-card">
            <div className="f-card-header">
              <h2 className="f-card-title">QQ 连接健康 · {routeBot?.name || '当前机器人'}</h2>
              <div className="row" style={{ gap: 6 }}>
                <span className={`f-pill ${qqHealth.tone}`}>{qqHealth.badge}</span>
                {qqHealth.silenceAlertBadge && <span className="f-pill err">{qqHealth.silenceAlertBadge}</span>}
              </div>
            </div>
            <div className="muted" style={{ marginBottom: 12, lineHeight: 1.6 }}>
              {qqHealth.offlineMessage || (qqHealth.online
                ? `QQ 原生会话在线（${qqHealth.uin} · MSF=${qqHealth.msfStatus || '1'}）`
                : '当前未上线，可在下方选择扫码或账密重新上线（已关闭后台盲目刷码）')}
              <div className="caption">
                Agent 端口：<span className="mono">{routeBot?.agentPort || 3210}</span> ·
                保活：<span className="mono">{snapshot?.keepAliveMode || 'limited'}</span>
                {qqHealth.lastInboundAt > 0 && ` · 最近入站：${new Date(qqHealth.lastInboundAt).toLocaleTimeString()}`}
              </div>
            </div>
            <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
              <button className="f-btn primary" disabled={busy} onClick={() => runAction('打开 QQ 进程', () => callPeerRpc(peerId, 'container.startQq', { botId: routeBot?.id }))}>打开 QQ</button>
              <button className="f-btn" disabled={busy} onClick={() => runAction('关闭 QQ 进程', () => callPeerRpc(peerId, 'container.stopQq', { botId: routeBot?.id }))}>关闭 QQ</button>
              <button className="f-btn" disabled={busy} onClick={() => runAction('启动 Agent 核心', () => callPeerRpc(peerId, 'container.start', { botId: routeBot?.id }))}>启动核心</button>
              <button className="f-btn" disabled={busy} onClick={() => runAction('热重连 QQ', () => callPeerRpc(peerId, 'container.hotReconnectQq', { botId: routeBot?.id }))}>热重连 QQ</button>
              <button className="f-btn" disabled={busy} onClick={() => runAction('温和唤醒', () => callPeerRpc(peerId, 'login.wakeSession', { reason: 'manual' }))}>温和唤醒</button>
              <button className="f-btn" disabled={busy} onClick={() => runAction('安全下线', () => callPeerRpc(peerId, 'login.safeLogout', {}))}>安全下线</button>
              <button className="f-btn" disabled={busy} onClick={() => { setExpandLogin(true); runAction('切换账号', () => callPeerRpc(peerId, 'login.switchAccount', {})); }}>切换账号</button>
              <button className="f-btn danger" disabled={busy} onClick={() => runAction('停止全部实例', () => callPeerRpc(peerId, 'container.stop', { botId: routeBot?.id }))}>停止容器</button>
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
                  <div className="muted">
                    {window.whaleDesktop?.openVerifyWindow
                      ? '请点击「打开内置安全验证窗口」（滑完自动回传票据），或用手机扫码完成后点「我已验证 · 继续登录」。'
                      : '请打开下方官方验证页完成验证后，回填或点击「我已验证 · 继续登录」。'}
                  </div>
                  <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                    {window.whaleDesktop?.openVerifyWindow && (
                      <button
                        className="f-btn primary"
                        disabled={busy}
                        onClick={async () => {
                          const res = await window.whaleDesktop.openVerifyWindow(qqHealth.verifyUrl);
                          if (!res?.ok) {
                            notify(res?.error || '安全验证窗口打开失败');
                            return;
                          }
                          const payload = {
                            ticket: res.ticket || '',
                            randStr: res.randStr || '',
                            sid: res.sid || '',
                            newDeviceLoginSig: res.newDeviceLoginSig || '',
                            unusualDeviceCheckSig: res.unusualDeviceCheckSig || ''
                          };
                          setCaptchaForm(payload);
                          await runAction(
                            res.captured ? '已自动捕获验证票据，正在提交继续登录' : '继续提交验证后账密登录',
                            () => callPeerRpc(peerId, 'login.submitCaptcha', payload)
                          );
                        }}
                      >
                        🛡️ 打开内置安全验证窗口（自动回传票据）
                      </button>
                    )}
                    <a className={`f-btn ${window.whaleDesktop?.openVerifyWindow ? '' : 'primary'}`} href={qqHealth.verifyUrl} target="_blank" rel="noreferrer">外部浏览器打开 ↗</a>
                    <button className="f-btn" onClick={() => { navigator.clipboard?.writeText(qqHealth.verifyUrl); notify('已复制验证链接'); }}>复制链接</button>
                  </div>
                  <div className="row" style={{ gap: 6, marginTop: 6 }}>
                    <input className="f-input" placeholder="ticket (可选)" value={captchaForm.ticket} onChange={(e) => setCaptchaForm({ ...captchaForm, ticket: e.target.value })} />
                    <input className="f-input" placeholder="randStr" value={captchaForm.randStr} onChange={(e) => setCaptchaForm({ ...captchaForm, randStr: e.target.value })} />
                    <button className="f-btn primary" disabled={busy} onClick={() => runAction('提交验证并继续登录', () => callPeerRpc(peerId, 'login.submitCaptcha', captchaForm))}>
                      我已验证 · 继续登录
                    </button>
                  </div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center' }}>
                  <QrCodeBlock text={qqHealth.verifyUrl} size={160} label="手机扫码完成安全校验" />
                </div>
              </div>
            </section>
          )}

          <section className="f-card">
            <div className="f-card-header">
              <div className="row">
                <h2 className="f-card-title">QQ 登录通道</h2>
                {qqHealth.online && (
                  <button className="f-btn sm" onClick={() => setExpandLogin((v) => !v)}>
                    {showLoginForm ? '收起登录面板' : '展开重新登录 / 换号'}
                  </button>
                )}
              </div>
              <div className="segmented" role="tablist">
                <button role="tab" aria-selected={loginMode === 'qr'} className={`segmented-btn ${loginMode === 'qr' ? 'active' : ''}`} onClick={() => setLoginMode('qr')}>
                  按需扫码登录
                </button>
                <button role="tab" aria-selected={loginMode === 'pwd'} className={`segmented-btn ${loginMode === 'pwd' ? 'active' : ''}`} onClick={() => setLoginMode('pwd')}>
                  账密登录（免扫码）
                </button>
              </div>
            </div>

            {showLoginForm && loginMode === 'qr' && (
              <div className={isSplit ? 'col' : 'grid-2'} style={{ alignItems: 'center' }}>
                <div className="col">
                  <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                    <button className="f-btn primary" disabled={busy} onClick={() => runAction('请求 QQ 二维码', () => callPeerRpc(peerId, 'login.requestQr', {}))}>
                      请求 1 张新二维码
                    </button>
                    {qrUrl && (
                      <button className="f-btn" onClick={() => { navigator.clipboard?.writeText(qrUrl); notify('已复制官方授权链接'); }}>
                        复制授权链接
                      </button>
                    )}
                    <button className="f-btn" disabled={busy} onClick={() => runAction('释放重拉 QQ', () => callPeerRpc(peerId, 'login.forceRelogin', { mode: 'qr' }))}>
                      清旧连接重出码
                    </button>
                  </div>
                  <div className="caption" style={{ lineHeight: 1.7 }}>
                    {qrImgB64 || qrUrl
                      ? `二维码有效期约 ${snapshot?.qrLeftSeconds || 120} 秒，请使用小号 QQ 扫码确认（严禁登录主号）。`
                      : '已关闭后台自动循环刷码。需要上线时点击「请求 1 张新二维码」。'}
                  </div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'center' }}>
                  {qrImgB64 ? (
                    <div className="col" style={{ alignItems: 'center', gap: 6 }}>
                      <img
                        alt="QQ 登录二维码"
                        src={qrImgB64.startsWith('data:') ? qrImgB64 : `data:image/png;base64,${qrImgB64}`}
                        style={{ width: 176, height: 176, borderRadius: 12, background: '#fff', padding: 8, border: '1px solid var(--colorNeutralStroke2)' }}
                      />
                      <span className="caption">QQ 原生高清二维码</span>
                    </div>
                  ) : qrUrl ? (
                    <QrCodeBlock text={qrUrl} size={176} label="QQ 授权二维码" />
                  ) : (
                    <div className="caption" style={{ padding: 24, border: '1px dashed var(--colorNeutralStroke1)', borderRadius: 12 }}>
                      等待按需请求二维码
                    </div>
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
                      <button className="f-btn primary sm" disabled={busy} onClick={() => runAction('使用已存加密凭据登录', () => callPeerRpc(peerId, 'login.savedPassword', {}))}>
                        一键账密重登
                      </button>
                      <button className="f-btn sm" disabled={busy} onClick={() => runAction('遗忘已存凭据', () => callPeerRpc(peerId, 'login.forgetSavedPassword', {}))}>
                        清除凭据
                      </button>
                    </div>
                  </div>
                )}
                <div className={isSplit ? 'col' : 'grid-2'}>
                  <div>
                    <label className="caption">机器人 QQ 号（严禁输入主号）</label>
                    <input className="f-input" placeholder="如：100000001" value={pwdForm.uin} onChange={(e) => setPwdForm({ ...pwdForm, uin: e.target.value })} />
                  </div>
                  <div>
                    <label className="caption">QQ 密码（提交即清空前端回显）</label>
                    <input className="f-input" type="password" placeholder="输入 QQ 密码" value={pwdForm.password} onChange={(e) => setPwdForm({ ...pwdForm, password: e.target.value })} />
                  </div>
                </div>
                <div className="row-between">
                  <label className="row caption" style={{ gap: 6, cursor: 'pointer' }}>
                    <input type="checkbox" checked={pwdForm.remember} onChange={(e) => setPwdForm({ ...pwdForm, remember: e.target.checked })} />
                    在目标设备加密记住密码（仅人工点击重登）
                  </label>
                  <button className="f-btn primary" disabled={busy} onClick={handlePasswordSubmit}>
                    提交账密登录（自动释放旧会话）
                  </button>
                </div>
                {qqHealth.pwdLoginStatus && (
                  <div
                    className={`f-pill ${qqHealth.pwdLoginStatus.status === 'succeeded' ? 'ok' : (qqHealth.pwdLoginStatus.status === 'failed' || qqHealth.pwdLoginStatus.status === 'skipped' ? 'err' : 'warn')}`}
                    style={{ padding: '8px 12px', justifyContent: 'flex-start', whiteSpace: 'normal' }}
                  >
                    <strong>[账密回执 · {qqHealth.pwdLoginStatus.status}]</strong>&nbsp;{qqHealth.pwdLoginStatus.message}
                  </div>
                )}
              </div>
            )}
          </section>

          <section className="f-card">
            <div className="f-card-header">
              <h2 className="f-card-title">实时 QQ 登录日志</h2>
              <button className="f-btn sm" onClick={refresh}>刷新日志</button>
            </div>
            <div className="f-log-box">
              {logs.length ? logs.join('\n') : '暂无 QQ 日志'}
            </div>
          </section>
        </>
      )}

      {/* 首页钻取 Layer 3B：bilibili 启动与登录专页（1:1 复刻 BiliPlatformScreen） */}
      {tab === 'home' && homeRoute.page === 'platform-start' && homeRoute.platform === 'bilibili' && (
        <section className="f-card col">
          <div className="f-card-header">
            <h2 className="f-card-title">📺 bilibili 协议启动与授权登录</h2>
            <span className={`f-pill ${biliOnline ? 'ok' : 'warn'}`}>{biliText}</span>
          </div>
          <div className="muted">
            已为您独立保留 B 站通道，与 QQ 进程解耦，互不打扰。
          </div>
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            <button className="f-btn primary" disabled={busy} onClick={() => runAction('启动 B 站', () => callPeerRpc(peerId, 'bili.start', { botId: routeBot?.id, bindingId: 'initial-bilibili' }))}>快速登录 / 启动 B 站</button>
            <button className="f-btn" disabled={busy} onClick={() => runAction('重启 B 站', () => callPeerRpc(peerId, 'bili.restart', { botId: routeBot?.id, bindingId: 'initial-bilibili' }))}>热重启 B 站</button>
            <button className="f-btn" disabled={busy} onClick={() => runAction('停止 B 站', () => callPeerRpc(peerId, 'bili.stop', { botId: routeBot?.id, bindingId: 'initial-bilibili' }))}>停止 B 站</button>
            <button className="f-btn" disabled={busy} onClick={() => runAction('申请 B 站授权二维码', () => callPeerRpc(peerId, 'bili.enroll', { botId: routeBot?.id, slot: 'initial-bilibili', fresh: false }))}>拉取授权二维码</button>
            <button className="f-btn danger" disabled={busy} onClick={() => runAction('退出并清除 B 站登录态', () => callPeerRpc(peerId, 'bili.forget', { botId: routeBot?.id, bindingId: 'initial-bilibili' }))}>清除登录态</button>
          </div>
          {biliInfo?.authLink && (
            <div className="row" style={{ gap: 12 }}>
              <QrCodeBlock text={biliInfo.authLink} size={156} label="B 站 App 扫码确认" />
              <a className="f-btn sm" href={biliInfo.authLink} target="_blank" rel="noreferrer">在浏览器打开授权页 ↗</a>
            </div>
          )}
          <div className="row" style={{ gap: 8 }}>
            <input className="f-input" style={{ flex: 1 }} type="password" placeholder="或直接粘贴 B 站 Cookie（含 SESSDATA / bili_jct）" value={biliCookie} onChange={(e) => setBiliCookie(e.target.value)} />
            <button className="f-btn primary" disabled={busy || !biliCookie.trim()} onClick={() => runAction('导入 B 站 Cookie', () => callPeerRpc(peerId, 'bili.importCookie', { botId: routeBot?.id, bindingId: 'initial-bilibili', rawCookie: biliCookie, cookie: biliCookie }))}>保存并导入</button>
          </div>
          <div className="f-log-box">
            {logs.length ? logs.join('\n') : '点击「启动」或切回监控刷新查看 B 站黑匣子日志'}
          </div>
        </section>
      )}

      {/* 首页钻取 Layer 3C：抖音（测试版）启动与会话专页（1:1 复刻 DouyinPlatformScreen） */}
      {tab === 'home' && homeRoute.page === 'platform-start' && homeRoute.platform === 'douyin' && (
        <section className="f-card col">
          <div className="f-card-header">
            <h2 className="f-card-title">🎵 抖音（测试版）账号登录与作品队列</h2>
            <span className={`f-pill ${dyOnline ? 'ok' : 'warn'}`}>{dyText}</span>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <input className="f-input" style={{ flex: 1 }} type="password" placeholder="粘贴抖音网页版 Cookie（自动校验 UID / 昵称）" value={douyinCookie} onChange={(e) => setDouyinCookie(e.target.value)} />
            <button className="f-btn primary" disabled={busy || !douyinCookie.trim()} onClick={() => runAction('导入并校验抖音 Cookie', () => callPeerRpc(peerId, 'douyin.importCookie', { botId: routeBot?.id, rawCookie: douyinCookie, cookie: douyinCookie }))}>保存并校验</button>
            <button className="f-btn" disabled={busy} onClick={() => runAction('探测抖音在线态', () => callPeerRpc(peerId, 'douyin.probe', { botId: routeBot?.id }))}>立即探测</button>
            <button className="f-btn danger" disabled={busy} onClick={() => runAction('清除抖音登录态', () => callPeerRpc(peerId, 'douyin.forget', { botId: routeBot?.id }))}>清除凭证</button>
          </div>
          <div className="f-divider" />
          <div className="row" style={{ gap: 8 }}>
            <input className="f-input" style={{ flex: 1 }} placeholder="追加公开作品分享链接到待浏览队列" value={douyinUrl} onChange={(e) => setDouyinUrl(e.target.value)} />
            <button className="f-btn" disabled={busy || !douyinUrl.trim()} onClick={() => runAction('加入抖音队列', () => callPeerRpc(peerId, 'douyin.queueAdd', { botId: routeBot?.id, url: douyinUrl.trim() }))}>加入队列</button>
            <button className="f-btn" disabled={busy} onClick={() => runAction('清空抖音队列', () => callPeerRpc(peerId, 'douyin.queueClear', { botId: routeBot?.id }))}>清空队列</button>
          </div>
        </section>
      )}

      {/* ===================== 2. 登录健康中心（1:1 LoginHealthScreen） ===================== */}
      {tab === 'health' && (
        <>
          <section className="f-card">
            <div className="f-card-header">
              <h2 className="f-card-title">各平台账号与会话健康明细（平权展示）</h2>
              <span className={`f-pill ${kaScore < 70 ? 'warn' : 'ok'}`}>系统保活 {kaScore} 分</span>
            </div>
            <div>
              <div className="f-list-row">
                <div>
                  <strong>💬 QQ 协议端</strong>
                  <div className="caption">{qqHealth.offlineMessage || qqHealth.badge}</div>
                </div>
                <div className="row">
                  <span className={`f-pill ${qqHealth.tone}`}>{qqHealth.badge}</span>
                  <button className="f-btn sm" onClick={() => navigateToPlatformStart('qq', activeBot?.id)}>进入上线页 →</button>
                </div>
              </div>
              <div className="f-list-row">
                <div>
                  <strong>📺 bilibili 宿主</strong>
                  <div className="caption">状态：{biliText}</div>
                </div>
                <div className="row">
                  <span className={`f-pill ${biliOnline ? 'ok' : 'warn'}`}>{biliText}</span>
                  <button className="f-btn sm" onClick={() => navigateToPlatformStart('bilibili', activeBot?.id)}>进入上线页 →</button>
                </div>
              </div>
              <div className="f-list-row">
                <div>
                  <strong>🎵 抖音互动（测试版）</strong>
                  <div className="caption">凭证：{dyText}</div>
                </div>
                <div className="row">
                  <span className={`f-pill ${dyOnline ? 'ok' : 'warn'}`}>{dyText}</span>
                  <button className="f-btn sm" onClick={() => navigateToPlatformStart('douyin', activeBot?.id)}>进入上线页 →</button>
                </div>
              </div>
            </div>
          </section>

          {doctor && (
            <section className="f-card">
              <div className="f-card-header">
                <h2 className="f-card-title">宿主机 5 项开机自检（whale doctor）</h2>
                <span className={`f-pill ${doctor.overall === 'ok' ? 'ok' : doctor.overall === 'error' ? 'err' : 'warn'}`}>
                  总评：{doctor.overall?.toUpperCase()}
                </span>
              </div>
              <div>
                {(doctor.checks || []).map((c) => (
                  <div key={c.id} className="f-list-row">
                    <div>
                      <div style={{ fontWeight: 600 }}>{c.name}</div>
                      <div className="caption">{c.detail}</div>
                    </div>
                    <span className={`f-pill ${c.status === 'ok' ? 'ok' : c.status === 'error' ? 'err' : 'warn'}`}>{c.status}</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          <div className={isSplit ? 'col' : 'grid-2'}>
            <section className="f-card">
              <div className="f-card-header"><h2 className="f-card-title">全局保活模式</h2></div>
              <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                {[
                  { id: 'off', label: '关闭' },
                  { id: 'limited', label: '有限 · 默认推荐' },
                  { id: 'standard', label: 'Linux 标准保活' }
                ].map((m) => (
                  <button
                    key={m.id}
                    className={`f-btn sm ${(snapshot?.keepAliveMode || 'limited') === m.id ? 'primary' : ''}`}
                    onClick={() => runAction(`切换 ${m.label}`, () => callPeerRpc(peerId, 'health.setConfig', {
                      mode: m.id,
                      configJson: JSON.stringify({ keepaliveMode: m.id === 'standard' ? 'limited' : m.id, selfHealEnabled: m.id !== 'off' })
                    }))}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </section>

            <section className="f-card">
              <div className="f-card-header">
                <h2 className="f-card-title">双轨在线率与诊断包</h2>
                {isLocal && (
                  <a className="f-btn sm" href={`${hostApiPrefix}/health-archive/export`} target="_blank" rel="noreferrer">导出脱敏诊断包</a>
                )}
              </div>
              <div className="row" style={{ gap: 28 }}>
                <div>
                  <div className="caption">协议端在线率</div>
                  <div className="metric-val">{archive?.dualTrackStats?.protocolUptimePct ?? 100}%</div>
                </div>
                <div>
                  <div className="caption">AI 完整响应率</div>
                  <div className="metric-val">{archive?.dualTrackStats?.aiUptimePct ?? 100}%</div>
                </div>
              </div>
            </section>
          </div>

          <section className="f-card">
            <div className="f-card-header"><h2 className="f-card-title">故障与静默事件时间线（4 类归因）</h2></div>
            {!(archive?.events || archive?.incidents || []).length ? (
              <div className="muted">近期运行平稳，暂无故障事件记录。</div>
            ) : (
              <div>
                {(archive.events || archive.incidents || []).slice(0, 12).map((ev, idx) => (
                  <div key={ev.id || idx} className="f-list-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                    <div className="row-between">
                      <strong>[{ev.code}] {ev.title || ev.detail}</strong>
                      <span className="caption">{new Date(ev.at || ev.tsWall).toLocaleString()}</span>
                    </div>
                    <div className="caption">{ev.advice || ev.detail}</div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {/* ===================== 3. 机器人与核心（1:1 BotListScreen） ===================== */}
      {tab === 'bots' && (
        <>
          <section className="f-card col">
            <div className="f-card-header">
              <h2 className="f-card-title">全部机器人 · {parsedBots.length}</h2>
              <div className="row">
                {onOpenDeploy && <button className="f-btn sm" onClick={onOpenDeploy}>🚀 一键部署向导</button>}
                {onOpenNewBot && <button className="f-btn primary sm" onClick={onOpenNewBot}>✨ 手动新建机器人</button>}
              </div>
            </div>
            {!parsedBots.length ? (
              <div className="muted">当前节点还没有机器人，可点击上方「新建机器人」立刻开箱。</div>
            ) : (
              <div className="col f-stagger">
                {parsedBots.map((b) => {
                  const plats = [...new Set([...(b.platforms || []), ...(b.bindings || []).map((x) => x.platform)].map(normPlatform))];
                  const isActive = b.id === activeBot?.id;
                  return (
                    <div key={b.id} className="f-list-row" style={{ padding: '12px 6px' }}>
                      <div className="col" style={{ gap: 4 }}>
                        <div className="row">
                          <strong>🤖 {b.name || b.id}</strong>
                          {isActive && <span className="f-pill ok">当前活跃</span>}
                          {plats.map((p) => (
                            <span key={p} className="f-pill">{p}</span>
                          ))}
                        </div>
                        <span className="caption">
                          ID：<span className="mono">{b.id}</span> · 核心槽位：<span className="mono">{b.coreInstanceId || b.coreId || 'default'}</span>
                        </span>
                      </div>
                      <div className="row">
                        {!isActive && (
                          <button className="f-btn sm" disabled={busy} onClick={() => runAction('设为活跃', () => callPeerRpc(peerId, 'bots.setActive', { botId: b.id }))}>
                            设为当前
                          </button>
                        )}
                        {plats.includes('qq') && <button className="f-btn sm" onClick={() => navigateToPlatformStart('qq', b.id)}>QQ 上线</button>}
                        {plats.includes('bilibili') && <button className="f-btn sm" onClick={() => navigateToPlatformStart('bilibili', b.id)}>B 站</button>}
                        {plats.includes('douyin') && <button className="f-btn sm" onClick={() => navigateToPlatformStart('douyin', b.id)}>抖音</button>}
                        <button className="f-btn sm primary" onClick={() => openBotConfigFor(b.id)}>配置</button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="f-card col">
            <div className="f-card-header">
              <div className="row">
                <h2 className="f-card-title">核心库存 · {parsedCores.length} 份</h2>
                <span className="f-pill">空闲 {parsedCores.filter((c) => !c.ownerId).length} 份</span>
              </div>
              <button className="f-btn sm" onClick={() => setCoresExpanded((v) => !v)}>
                {coresExpanded ? '收起库存明细' : '展开查看核心明细'}
              </button>
            </div>
            {(coresExpanded || !parsedCores.length) && (
              <div>
                {!parsedCores.length ? (
                  <div className="muted">暂无独立核心库存记录（请先从「设置 → 版本或部署」安装内置核心）。</div>
                ) : parsedCores.map((c) => (
                  <div key={c.id} className="f-list-row">
                    <div>
                      <strong>{c.id}</strong>
                      <div className="caption">版本：{c.version || '1.2.30'} · 归属：{c.ownerId || '空闲可分配'}</div>
                    </div>
                    <span className={`f-pill ${c.ownerId ? '' : 'ok'}`}>{c.kind === 'custom' ? '自定义' : '内置核心'}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {/* ===================== 4. 全量机器人配置（1:1 BotConfigScreen） ===================== */}
      {tab === 'config' && (
        <ConfigEditor
          schema={schema}
          config={config}
          onChange={setConfig}
          saving={busy}
          onSave={() => runAction('保存配置', () => callPeerRpc(peerId, 'config.save', { config, json: JSON.stringify(config, null, 2) }))}
        />
      )}

      {/* ===================== 5. 运行看板与诊断日志（1:1 DashboardHubScreen） ===================== */}
      {tab === 'dashboard' && (
        <>
          <section className="f-card">
            <div className="f-card-header">
              <h2 className="f-card-title">Agent 262 运行状态 · 总览与体检</h2>
              <div className="row">
                <button className="f-btn sm primary" disabled={busy} onClick={() => runAction('启动 Agent 核心', () => callPeerRpc(peerId, 'container.start', { botId: activeBot?.id }))}>启动核心</button>
                <button className="f-btn sm" onClick={refresh}>重新拉取</button>
              </div>
            </div>
            {consoleStatus ? (
              <pre className="f-log-box">{JSON.stringify(consoleStatus, null, 2)}</pre>
            ) : (
              <div className="muted">当前节点的 Agent 核心尚未启动（可在上方点「启动核心」后实时观测）。</div>
            )}
          </section>

          <section className="f-card">
            <div className="f-card-header">
              <h2 className="f-card-title">统一实时日志流（{isLocal ? '本机' : '远程 P2P 快照'}）</h2>
              <div className="segmented" role="tablist">
                {['agent', 'qq', 'bili'].map((r) => (
                  <button
                    key={r}
                    role="tab"
                    aria-selected={logRole === r}
                    className={`segmented-btn ${logRole === r ? 'active' : ''}`}
                    onClick={() => setLogRole(r)}
                  >
                    {r.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
            <div className="f-log-box">
              {logs.length ? logs.join('\n') : '暂无日志输出（启动核心或触发登录后将自动刷新）'}
            </div>
          </section>
        </>
      )}

      {/* ===================== 6. 设置主页（1:1 复刻手机 SettingsScreen 4 大分组） ===================== */}
      {tab === 'settings' && (
        <>
          {!isLocal && (
            <section className="f-card accent-border">
              <div className="row-between">
                <div>
                  <strong>正在远程设置：{peer?.name}</strong>
                  <div className="caption">机器人、环境与保活操作直接作用于远端节点；外观主题与配对管理作用于本控制台。</div>
                </div>
                <span className="f-pill ok">远端生效</span>
              </div>
            </section>
          )}

          {/* 顶置主推卡：一键部署向导 */}
          {onOpenDeploy && (
            <button className="f-card f-card-interactive accent-border" onClick={onOpenDeploy}>
              <div className="row-between">
                <div className="row" style={{ gap: 14 }}>
                  <div className="platform-tile">🚀</div>
                  <div className="col" style={{ gap: 4 }}>
                    <strong style={{ fontSize: 16 }}>一键部署向导（全平台通用）</strong>
                    <span className="caption">部署至本机 / WSL 2 / 云服务器 / 局域网主机或远程手机环境</span>
                  </div>
                </div>
                <span className="f-btn primary sm">打开向导</span>
              </div>
            </button>
          )}

          {/* 分组 1：机器人与部署 */}
          <span className="caption" style={{ fontWeight: 700, letterSpacing: 0.8 }}>机器人与部署</span>
          <section className="f-card col" style={{ gap: 0 }}>
            <div className="f-list-row" style={{ cursor: 'pointer' }} onClick={() => setTab('bots')}>
              <div>
                <strong>🤖 机器人与核心</strong>
                <div className="caption">管理 {parsedBots.length} 台机器人 · 空闲核心 {parsedCores.filter((c) => !c.ownerId).length} 份</div>
              </div>
              <span className="f-pill">{parsedBots.length} 台 ›</span>
            </div>

            <div className="f-list-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}>
              <div className="row-between" style={{ cursor: 'pointer' }} onClick={() => setEnvExpanded((v) => !v)}>
                <div>
                  <strong>🖥️ 环境配置（运行环境与官方 QQ 客户端）</strong>
                  <div className="caption">
                    环境：{snapshot?.setupEnv ? '已就绪' : '待铺开'} · QQ：{qqClient?.installed || snapshot?.setupQq ? `已安装 ${qqClient?.version || snapshot?.qqClientVersion || ''}` : '未安装'}
                  </div>
                </div>
                <span className={`f-pill ${qqClient?.ready || snapshot?.setupQq ? 'ok' : 'warn'}`}>
                  {envExpanded ? '收起' : (qqClient?.ready || snapshot?.setupQq ? '已就绪 ▾' : '展开配置 ▾')}
                </span>
              </div>
              {envExpanded && (
                <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                  <button className="f-btn primary sm" disabled={busy} onClick={() => runAction('一键安装/更新官方 QQ', () => isLocal ? apiJson(`${hostApiPrefix}/qq-client/install`, { method: 'POST', body: '{}' }) : callPeerRpc(peerId, 'env.downloadQqOfficial', {}))}>
                    一键拉取并安装官方 QQ
                  </button>
                  {isAndroidPeer && (
                    <button className="f-btn sm" disabled={busy} onClick={() => runAction('铺开手机内置环境', () => callPeerRpc(peerId, 'env.ensureBundled', {}))}>
                      铺开手机运行环境
                    </button>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* 分组 2：更新与数据 */}
          <span className="caption" style={{ fontWeight: 700, letterSpacing: 0.8 }}>更新与数据</span>
          <section className="f-card col" style={{ gap: 0 }}>
            <div className="f-list-row">
              <div>
                <strong>🌐 版本与国内镜像</strong>
                <div className="caption">当前核心版本：{updateInfo?.currentVersion || snapshot?.appVersionName || '1.2.30'} · 自动无 VPN 国内镜像路由</div>
              </div>
              <span className="f-pill ok">已校验</span>
            </div>

            <div className="f-list-row" style={{ flexWrap: 'wrap', gap: 10 }}>
              <div>
                <strong>📦 备份中心（.whalebackup 跨端互通）</strong>
                <div className="caption">支持与 Android 手机互传二进制备份（严格过滤登录态与密钥）</div>
              </div>
              <div className="row" style={{ gap: 6 }}>
                <a
                  className="f-btn sm"
                  href={`/api/peers/${encodeURIComponent(peerId)}/backup-export?botId=${encodeURIComponent(activeBot?.id || '')}&coreId=${encodeURIComponent(activeBot?.coreInstanceId || activeBot?.coreId || '')}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  导出备份
                </a>
                <label className="f-btn primary sm" style={{ cursor: 'pointer' }}>
                  导入恢复
                  <input type="file" accept=".whalebackup,.zip" style={{ display: 'none' }} onChange={handleRestoreFile} />
                </label>
              </div>
            </div>

            <div className="f-list-row" style={{ cursor: 'pointer' }} onClick={onOpenPairModal}>
              <div>
                <strong>🔗 远程设备与配对</strong>
                <div className="caption">已配对 {peers.length} 台设备 · 手机扫码或口令加密直连本机</div>
              </div>
              <span className="f-btn sm">配对管理</span>
            </div>
          </section>

          {/* 分组 3：外观与保活 */}
          <span className="caption" style={{ fontWeight: 700, letterSpacing: 0.8 }}>外观与保活</span>
          <section className="f-card col" style={{ gap: 0 }}>
            <div className="f-list-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}>
              <div>
                <strong>🎨 外观主题（与手机端 6 套色盘同步）</strong>
                <div className="caption">切换立即实时生效（支持浅色晨纸 dawn 及深色沉浸主题）</div>
              </div>
              <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                {(themes?.length ? themes : [{ id: 'dawn', name: '晨纸（浅色）' }]).map((th) => (
                  <button
                    key={th.id}
                    className={`f-btn sm ${themeId === th.id ? 'primary' : ''}`}
                    onClick={() => onChangeTheme && onChangeTheme(th.id)}
                  >
                    {th.dark ? '🌙' : '☀️'} {th.name}
                  </button>
                ))}
              </div>
            </div>

            <div className="f-list-row">
              <div>
                <strong>⚡ 自动重启保活</strong>
                <div className="caption">仅对可复用快登票据限频保活，绝不盲杀或循环刷码</div>
              </div>
              <button
                className={`f-btn sm ${snapshot?.watchdogEnabled !== false ? 'primary' : ''}`}
                disabled={busy}
                onClick={() => runAction('切换自动保活', () => callPeerRpc(peerId, 'watchdog.set', { enabled: snapshot?.watchdogEnabled === false }))}
              >
                {snapshot?.watchdogEnabled === false ? '已关闭（点此开启）' : '已开启'}
              </button>
            </div>

            <div className="f-list-row" style={{ cursor: 'pointer' }} onClick={() => setTab('health')}>
              <div>
                <strong>🩺 登录健康与系统保活自检仪</strong>
                <div className="caption">统一观测 QQ / B 站 / 抖音 在线态、网络风险与异常时间线</div>
              </div>
              <span className={`f-pill ${kaScore < 70 ? 'warn' : 'ok'}`}>{kaScore} 分 ›</span>
            </div>
          </section>

          {/* 分组 4：高级与开发者维护（折叠收纳，对齐 SettingsScreen） */}
          <section className="f-card col">
            <div className="row-between" style={{ cursor: 'pointer' }} onClick={() => setDevExpanded((v) => !v)}>
              <div>
                <strong>🔧 高级与开发者维护</strong>
                <div className="caption">{devExpanded ? '点击收起底层维护入口' : '点击展开：systemd 服务 · 远端核心下载与高级运维'}</div>
              </div>
              <span className="f-pill">{devExpanded ? '收起 ▴' : '高级 ▾'}</span>
            </div>
            {devExpanded && (
              <div className="row" style={{ flexWrap: 'wrap', gap: 8, paddingTop: 6 }}>
                {isLocal && (
                  <button className="f-btn sm" disabled={busy} onClick={() => runAction('安装 systemd --user 服务', () => apiJson(`${hostApiPrefix}/systemd/install`, { method: 'POST', body: '{}' }))}>
                    安装 systemd 常驻服务
                  </button>
                )}
                {isAndroidPeer && (
                  <button className="f-btn sm" disabled={busy} onClick={() => runAction('远端下载新核心', () => callPeerRpc(peerId, 'cores.download', { version: '', count: 1 }))}>
                    为远端手机下载 1 份核心
                  </button>
                )}
                <button className="f-btn sm" disabled={busy} onClick={() => runAction('整容器全链路重启', () => callPeerRpc(peerId, 'container.restartFull', {}))}>
                  全链路重启容器
                </button>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
