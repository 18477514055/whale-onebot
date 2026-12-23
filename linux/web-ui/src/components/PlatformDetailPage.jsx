import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiJson, callPeerConsole, callPeerRpc } from '../api.js';
import ConfigEditor from './ConfigEditor.jsx';
import QrCodeBlock from './QrCodeBlock.jsx';
import SplitGuiPanel from './SplitGuiPanel.jsx';
import NetworkProxyCard from './NetworkProxyCard.jsx';
import BotDashboardPanel from './BotDashboardPanel.jsx';
import { parseQqHealth } from '../utils/qqHealth.js';
import { emitSettingSaved, subscribeSettingSaved } from '../utils/tabSync.js';

import { readBotConfig } from '../utils/configIndex.js';

const PLATFORM_META = {
  qq: { label: 'QQ', icon: '💬' },
  bilibili: { label: 'bilibili', icon: '📺' },
  douyin: { label: '抖音（测试版）', icon: '🎵' }
};

const DOUYIN_WRITE_ACTIONS = [
  { key: 'comment', label: '发表评论 / 回复评论' },
  { key: 'like', label: '点赞作品或评论' },
  { key: 'favorite', label: '收藏作品' },
  { key: 'follow', label: '关注 / 取关作者' },
  { key: 'publishPost', label: '发布图文 / 视频动态' },
  { key: 'editProfile', label: '修改账号资料' }
];

const BILI_DEFAULT_SETTINGS = {
  'admin.uid': '',
  'browse.enabled': true,
  'browse.sources': ['recommend', 'follow'],
  'browse.freeBrowse': true,
  'browse.partitions': [],
  'browse.keywords': [],
  'browse.maxPerRun': 3,
  'browse.maxPerDay': 20,
  'browse.maxMinutesPerVideo': 3,
  'browse.gapMinutes': 45,
  'browse.jitterPercent': 40,
  'browse.windows': ['09:00-12:00', '14:00-23:00'],
  'browse.skipPercent': 70,
  'read.enabled': true,
  'read.maxPerVideo': 20,
  'read.order': 'hot',
  'read.storeToLibrary': true,
  'write.grantsVersion': 1,
  'write.enabled': false,
  'write.likeEnabled': false,
  'write.favoriteEnabled': false,
  'write.coinEnabled': false,
  'write.followEnabled': false,
  'write.commentPerDay': 10,
  'write.commentPerVideo': 1,
  'write.likePerDay': 50,
  'write.coinPerDay': 10,
  'write.followPerDay': 5,
  'write.replyOnly': true,
  'write.minChars': 15,
  'write.maxChars': 80,
  'write.reviewBeforeSend': true,
  'dm.enabled': false,
  'dm.allowUids': [],
  'dm.denyUids': [],
  'dm.maxPerDay': 20,
  'dm.pollSeconds': 15,
  'live.enabled': false,
  'live.rooms': [],
  'live.danmakuPerHour': 20,
  'lib.retentionDays': 30,
  'lib.condenseEnabled': true,
  'lib.condenseAfterDays': 7,
  'lib.condenseModel': '',
  'risk.maxPerHour': 30,
  'risk.backoffMinutes': 15,
  'risk.stopOnVerify': true
};

const DOUYIN_DEFAULT_CONFIG = {
  actions: {
    comment: 'require_approval',
    like: 'require_approval',
    favorite: 'require_approval',
    follow: 'require_approval',
    publishPost: 'require_approval',
    editProfile: 'require_approval'
  },
  browseEnabled: false,
  browseIntervalMin: 60,
  dailyBrowseBudget: 20,
  dailyWriteBudget: 5
};

const csvJoin = (arr) => (Array.isArray(arr) ? arr.join(', ') : String(arr || ''));
const csvSplit = (s) => String(s || '').split(/[,，\n]/).map((x) => x.trim()).filter(Boolean);

/**
 * 该机器人在该平台的专属设置页（启动与上线 / 平台专属配置 / 看板与日志）。
 * 严格按 platform 隔离：QQ / bilibili / douyin 各自只渲染本平台的配置、看板与日志，绝不串台。
 */
export default function PlatformDetailPage({
  peer,
  botId,
  botName,
  platform = 'qq',
  initialBindingId,
  initialSubTab = 'start',
  origin = 'bots',
  schema,
  tabId,
  onBackToBot,
  onBackToOrigin,
  onOpenSplitGuiScreen
}) {
  const peerId = peer?.peerId || 'local';
  const isLocal = peerId === 'local' || peerId === 'local-wsl2';
  const hostApiPrefix = peerId === 'local-wsl2' ? '/api/peers/local-wsl2/host' : '/api/host';
  const plMeta = PLATFORM_META[platform] || { label: platform, icon: '💬' };

  const defaultLogRole = platform === 'bilibili' ? 'bili' : (platform === 'douyin' ? 'douyin' : 'qq');
  const allowedLogRoles = platform === 'bilibili'
    ? ['bili', 'agent']
    : platform === 'douyin'
      ? ['douyin', 'agent']
      : ['qq', 'agent'];

  const [subTab, setSubTab] = useState(initialSubTab || 'start'); // 'start' | 'config' | 'dashboard'
  const [snapshot, setSnapshot] = useState(null);
  const [config, setConfig] = useState({});
  const [dirty, setDirty] = useState(false);
  const [conflictNotice, setConflictNotice] = useState(null);
  const [logs, setLogs] = useState([]);
  const [logRole, setLogRole] = useState(defaultLogRole);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');

  // QQ 扫码登录展开状态 & 白名单群/好友实时列表 & B 站常用/全部切换
  const [expandLogin, setExpandLogin] = useState(false);
  const [qqGroups, setQqGroups] = useState([]);
  const [qqFriends, setQqFriends] = useState([]);
  const [qqListsLoading, setQqListsLoading] = useState(false);
  const [biliTier, setBiliTier] = useState('all');
  const [loadedStore, setLoadedStore] = useState('');

  const fetchQqLiveLists = async () => {
    setQqListsLoading(true);
    try {
      const q = botId ? `?botId=${encodeURIComponent(botId)}` : '';
      const [gRes, fRes] = await Promise.allSettled([
        callPeerConsole(peerId, `api/onebot/groups${q}`),
        callPeerConsole(peerId, `api/onebot/friends${q}`)
      ]);
      if (gRes.status === 'fulfilled') setQqGroups(Array.isArray(gRes.value?.groups) ? gRes.value.groups : []);
      if (fRes.status === 'fulfilled') setQqFriends(Array.isArray(fRes.value?.friends) ? fRes.value.friends : []);
      notify(`已拉取 ${gRes.value?.groups?.length || 0} 个群 · ${fRes.value?.friends?.length || 0} 位好友`);
    } catch (err) {
      notify(`拉取群/好友失败：${err.message}`);
    } finally {
      setQqListsLoading(false);
    }
  };

  // B 站专属状态（与 Android BiliSettings / BiliPlatformScreen 1:1 对齐）
  const [biliBindingId, setBiliBindingId] = useState(() => initialBindingId == null ? 'initial-bilibili'
    : typeof initialBindingId === 'string' && /^[\w-]{1,64}$/.test(initialBindingId) ? initialBindingId : '');
  const storeId = platform === 'bilibili' ? `bilibili:${peerId}:${botId}:${biliBindingId}` : platform;
  const activeStore = useRef(storeId);
  activeStore.current = storeId;
  const biliPoll = useRef(0);
  const [biliInfo, setBiliInfo] = useState(null);
  const [biliCookie, setBiliCookie] = useState('');
  const [dmDraft, setDmDraft] = useState({});
  const [biliSettings, setBiliSettings] = useState(BILI_DEFAULT_SETTINGS);
  const [biliDirty, setBiliDirty] = useState(false);
  const [biliActionData, setBiliActionData] = useState({ items: [], total: 0, page: 0, today: {}, pending: [] });
  const [biliPage, setBiliPage] = useState(0);
  const [platformIncidents, setPlatformIncidents] = useState([]);

  // 抖音专属状态（与 Android DouyinSettings / DouyinPlatformScreen 1:1 对齐）
  const [douyinInfo, setDouyinInfo] = useState(null);
  const [douyinCookie, setDouyinCookie] = useState('');
  const [douyinUrl, setDouyinUrl] = useState('');
  const [douyinQueue, setDouyinQueue] = useState([]);
  const [douyinConfig, setDouyinConfig] = useState(DOUYIN_DEFAULT_CONFIG);
  const [douyinDirty, setDouyinDirty] = useState(false);

  const dirtyRef = useRef(false);
  useEffect(() => { dirtyRef.current = dirty; }, [dirty]);
  const biliDirtyRef = useRef(false);
  useEffect(() => { biliDirtyRef.current = biliDirty; }, [biliDirty]);
  useEffect(() => {
    setBiliCookie(''); setBiliInfo(null); setDmDraft({});
    setBiliDirty(false); biliDirtyRef.current = false;
  }, [peerId, botId, platform]);
  const douyinDirtyRef = useRef(false);
  useEffect(() => { douyinDirtyRef.current = douyinDirty; }, [douyinDirty]);

  // 切换 platform 时重置 logRole，避免跨平台残留
  useEffect(() => {
    setLogRole(platform === 'bilibili' ? 'bili' : (platform === 'douyin' ? 'douyin' : 'qq'));
  }, [platform]);

  const [qrNow, setQrNow] = useState(() => Date.now());

  const notify = (m) => {
    setToast(m);
    setTimeout(() => setToast((cur) => (cur === m ? '' : cur)), 4500);
  };

  const refresh = useCallback(async (forceConfig = false) => {
    const poll = platform === 'bilibili' ? ++biliPoll.current : 0;
    const stale = () => storeId !== activeStore.current || poll !== biliPoll.current;
    try {
      const snap = await callPeerRpc(peerId, 'system.snapshot', { botId });
      setSnapshot(snap);

      if (platform === 'qq') {
        if (!dirtyRef.current || forceConfig) {
          try {
            const cfgRes = await callPeerRpc(peerId, 'config.load', { botId });
            const next = readBotConfig(cfgRes);
            if (dirtyRef.current && !forceConfig) return;
            setConfig(next);
            setLoadedStore('qq');
            if (forceConfig) { setDirty(false); dirtyRef.current = false; setConflictNotice(null); }
          } catch (err) { notify(`读取 QQ 配置失败：${err.message}`); }
        }
      } else if (platform === 'bilibili') {
        if (stale() || !/^[\w-]{1,64}$/.test(biliBindingId)) return;
        try {
          const status = await callPeerRpc(peerId, 'bili.status', { botId, bindingId: biliBindingId });
          if (stale()) return;
          setBiliInfo(status?.ok === false ? null : status);
        } catch { if (!stale()) setBiliInfo(null); }
        if (!biliDirtyRef.current || forceConfig) {
          try {
            const bsRes = await callPeerRpc(peerId, 'bili.settingsGet', { botId, bindingId: biliBindingId });
            const parsed = bsRes?.settings || (bsRes?.json ? JSON.parse(bsRes.json) : bsRes);
            if (stale()) return;
            if (bsRes?.ok !== false && parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).some(k => Object.hasOwn(BILI_DEFAULT_SETTINGS,k)) && (!biliDirtyRef.current || forceConfig)) {
              setBiliSettings({ ...BILI_DEFAULT_SETTINGS, ...parsed });
              setLoadedStore(storeId);
              if (forceConfig) { setDmDraft({}); setBiliDirty(false); biliDirtyRef.current = false; }
            }
          } catch {}
        }
        try {
          const actRes = await callPeerRpc(peerId, 'bili.actionLog', { botId, bindingId:biliBindingId, page: biliPage, size: 20 });
          if (stale()) return;
          if (actRes) {
            setBiliActionData({
              items: [actRes.items, actRes.rows, actRes.list].find(Array.isArray) || [],
              total: Number(actRes.total || 0),
              page: Number(actRes.page || biliPage),
              today: actRes.today || {},
              pending: Array.isArray(actRes.pending) ? actRes.pending : []
            });
          }
        } catch {}
        try {
          const inc = await callPeerConsole(peerId, `api/incidents/grouped?days=14&limit=30&platform=bilibili&botId=${encodeURIComponent(botId)}`);
          setPlatformIncidents(inc?.groups || inc?.items || []);
        } catch { setPlatformIncidents([]); }
      } else if (platform === 'douyin') {
        try { setDouyinInfo(await callPeerRpc(peerId, 'douyin.summary', { botId })); } catch {}
        try {
          const qRes = await callPeerRpc(peerId, 'douyin.queueGet', { botId });
          setDouyinQueue(Array.isArray(qRes?.items) ? qRes.items : (Array.isArray(qRes?.queue) ? qRes.queue : []));
        } catch {}
        if (!douyinDirtyRef.current || forceConfig) {
          try {
            const dcRes = await callPeerRpc(peerId, 'douyin.configGet', { botId });
            const parsed = dcRes?.config || (dcRes?.json ? JSON.parse(dcRes.json) : null);
            if (dcRes?.ok !== false && parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (!douyinDirtyRef.current || forceConfig)) {
              setLoadedStore('douyin');
              setDouyinConfig({
                ...DOUYIN_DEFAULT_CONFIG,
                ...parsed,
                actions: { ...DOUYIN_DEFAULT_CONFIG.actions, ...(parsed.actions || {}) }
              });
              if (forceConfig) { setDouyinDirty(false); douyinDirtyRef.current = false; }
            }
          } catch {}
        }
        try {
          const inc = await callPeerConsole(peerId, `api/incidents/grouped?days=14&limit=30&platform=douyin&botId=${encodeURIComponent(botId)}`);
          setPlatformIncidents(inc?.groups || inc?.items || []);
        } catch { setPlatformIncidents([]); }
      }

      if (isLocal && botId && logRole !== 'bili') {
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
          const bLog = await callPeerRpc(peerId, 'bili.blackbox', { botId, bindingId:biliBindingId, lines: 80 });
          if (stale()) return;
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
  }, [peerId, botId, platform, isLocal, hostApiPrefix, logRole, biliBindingId, biliPage, storeId]);

  useEffect(() => {
    refresh(false);
    const t = setInterval(() => refresh(false), isLocal ? 4000 : 6000);
    return () => clearInterval(t);
  }, [refresh, isLocal]);

  // 仅 QQ 平台有二维码时才按秒倒计时，避免其他平台无意义整页重渲染
  const qqHealth = platform === 'qq' ? parseQqHealth(snapshot) : null;
  const qrImgB64 = platform === 'qq' ? (snapshot?.qrPngB64 || '') : '';
  const qrUrl = platform === 'qq' ? (snapshot?.qrUrl || '') : '';
  useEffect(() => {
    if (platform !== 'qq' || (!qrImgB64 && !qrUrl)) return undefined;
    const t = setInterval(() => setQrNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [platform, qrImgB64, qrUrl]);

  useEffect(() => {
    return subscribeSettingSaved((ev) => {
      if (ev.tabId === tabId) return;
      if (ev.scope === 'bot-config' && ev.peerId === peerId && (!ev.botId || ev.botId === botId)) {
        if (dirty || biliDirty || douyinDirty) {
          setConflictNotice({
            at: new Date(ev.updatedAt || Date.now()).toLocaleTimeString(),
            summary: ev.summary || '其他标签页已更新配置'
          });
        } else {
          refresh(true);
        }
      }
    });
  }, [tabId, peerId, botId, dirty, biliDirty, douyinDirty, refresh]);

  const runAction = async (label, fn) => {
    setBusy(true);
    try {
      const res = await fn();
      if (!res || res.ok === false || res.accepted === false) {
        notify(`${label}失败：${res?.error || res?.msg || res?.note || '运行端未确认受理'}`);
      } else {
        const pending = res.accepted || res.queued || res.intentId || ['starting','awaiting_confirmation'].includes(res.state)
          || /登录|快登|二维码|授权|出码|唤醒|重连|启动|重启|切换账号|导入/.test(label);
        notify(res.msg || res.note || (pending ? `${label}请求已提交，请查看最新状态` : `${label}已完成`));
      }
      await refresh(false);
    } catch (err) {
      notify(`${label}失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveQqConfig = async () => {
    setBusy(true);
    try {
      const result = await callPeerRpc(peerId, 'config.save', { botId, config, json: JSON.stringify(config, null, 2) });
      if (result?.ok === false) throw new Error(result.error || '运行端未接受配置');
      setDirty(false);
      setConflictNotice(null);
      emitSettingSaved({ scope: 'bot-config', peerId, botId, tabId, summary: '保存 QQ 平台配置', updatedAt: Date.now() });
      notify('已保存 QQ 平台配置并广播同步');
    } catch (err) {
      notify(`保存失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveBiliSettings = async () => {
    setBusy(true);
    try {
      const result = await callPeerRpc(peerId, 'bili.settingsSet', {
        botId,
        bindingId: biliBindingId,
        settings: biliSettings,
        json: JSON.stringify(biliSettings)
      });
      if (result?.ok !== true) throw new Error(result?.error || result?.msg || '运行端未确认保存');
      if (storeId !== activeStore.current) return;
      setDmDraft({}); setBiliDirty(false); biliDirtyRef.current = false;
      if (result.settings) setBiliSettings({ ...BILI_DEFAULT_SETTINGS,...result.settings });
      setConflictNotice(null);
      emitSettingSaved({ scope: 'bot-config', peerId, botId, tabId, summary: '保存 B 站平台配置', updatedAt: Date.now() });
      notify(result?.restartRequired ? '权限已更新，原连接已停止。请手动启动 B 站。' : '已保存 B 站平台专属配置');
    } catch (err) {
      notify(`保存 B 站配置失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveDouyinConfig = async () => {
    setBusy(true);
    try {
      const result = await callPeerRpc(peerId, 'douyin.configSet', {
        botId,
        config: douyinConfig,
        json: JSON.stringify(douyinConfig)
      });
      if (result?.ok === false) throw new Error(result.error || '运行端未接受配置');
      setDouyinDirty(false);
      setConflictNotice(null);
      emitSettingSaved({ scope: 'bot-config', peerId, botId, tabId, summary: '保存抖音平台配置', updatedAt: Date.now() });
      notify('已保存抖音平台专属配置');
    } catch (err) {
      notify(`保存抖音配置失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const qrRemainSec = (() => {
    if (platform !== 'qq') return 0;
    const srvSec = Number(snapshot?.qrLeftSeconds ?? snapshot?.qrLeftSec ?? 0);
    if (srvSec > 0) return srvSec;
    if (qqHealth?.qrAt > 0 && (qrImgB64 || qrUrl)) {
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

  const setBiliField = (key, val) => {
    biliDirtyRef.current = true;
    setBiliSettings((prev) => ({ ...prev, [key]: val }));
    setBiliDirty(true);
  };

  const showLoginForm = platform === 'qq' && (!qqHealth?.online || expandLogin || Boolean(qrUrl) || Boolean(qrImgB64));
  const originLabel = origin === 'device' ? `机器详情 (${peer?.name || peerId})` : (origin === 'monitor' ? '监测中心' : '全部机器人');
  const returnToBot = (destination) => {
    if ((dirty || biliDirty || douyinDirty) && !window.confirm('放弃当前平台尚未保存的设置并返回工作台？')) return;
    onBackToBot(destination);
  };

  return (
    <div className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      <header className="command-bar">
        <div>
          <div className="command-breadcrumb">
            <button className="crumb-link" onClick={onBackToOrigin}>{originLabel}</button>
            {' / '}
            <button className="crumb-link" onClick={() => returnToBot()}>{botName || botId}</button>
            {' / '}
            {plMeta.icon} {plMeta.label} 专属页
          </div>
          <h1 className="command-title">{plMeta.icon} {botName || botId} · {plMeta.label}</h1>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <button className="f-btn" onClick={() => returnToBot()}>← 机器人工作台</button>
          <button className="f-btn" onClick={() => returnToBot({ id: 'global-config' })}>全部配置</button>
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

      {/* 三子栏：启动与上线 / 平台专属配置 / 看板与日志 */}
      <div className="segmented" role="tablist" style={{ alignSelf: 'flex-start' }}>
        <button role="tab" aria-selected={subTab === 'start'} className={`segmented-btn ${subTab === 'start' ? 'active' : ''}`} onClick={() => setSubTab('start')}>
          ▶️ 启动与上线
        </button>
        <button role="tab" aria-selected={subTab === 'config'} className={`segmented-btn ${subTab === 'config' ? 'active' : ''}`} onClick={() => setSubTab('config')}>
          ⚙️ {plMeta.label} 专属配置
        </button>
        <button role="tab" aria-selected={subTab === 'dashboard'} className={`segmented-btn ${subTab === 'dashboard' ? 'active' : ''}`} onClick={() => setSubTab('dashboard')}>
          📊 {platform === 'douyin' ? '探活诊断与日志' : `${plMeta.label} 看板与日志`}
        </button>
      </div>

      {/* ==================== 子栏 1：启动与上线 ==================== */}
      {subTab === 'start' && platform === 'qq' && qqHealth && (
        <>
          <section className="f-card">
            <div className="f-card-header">
              <h2 className="f-card-title">QQ 连接健康 · {botName || botId}</h2>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                <span className={`f-pill ${qqHealth.tone}`}>{qqHealth.badge}</span>
                {qqHealth.riskDefense && (
                  <span className={`f-pill ${qqHealth.riskDefense.level === 'red' ? 'err' : (qqHealth.riskDefense.level === 'yellow' ? 'warn' : 'ok')}`}>
                    🛡️ 防风控：{qqHealth.riskDefense.level === 'red' ? '红灯止损' : (qqHealth.riskDefense.level === 'yellow' ? '黄灯降速' : '绿灯正常')}
                    {qqHealth.riskDefense.reason ? ` (${qqHealth.riskDefense.reason})` : ''}
                  </span>
                )}
                {qqHealth.coldStartWarmup?.active && (
                  <span className="f-pill warn">
                    🔥 冷启动预热 {qqHealth.coldStartWarmup.ageHours}h/{qqHealth.coldStartWarmup.totalHours}h（限速 {Math.round((qqHealth.coldStartWarmup.rateFactor || 1) * 100)}%）
                  </span>
                )}
                {qqHealth.silenceAlertBadge && <span className="f-pill err">{qqHealth.silenceAlertBadge}</span>}
              </div>
            </div>
            <div className="muted" style={{ marginBottom: 6 }}>
              {qqHealth.offlineMessage || (qqHealth.online
                ? `QQ 原生会话在线（${qqHealth.uin} · MSF=${qqHealth.msfStatus || '1'}）`
                : '当前未上线，请在下方点击「请求 / 刷新二维码」扫码重新上线')}
            </div>
            {(qqHealth.hostname || qqHealth.coldStartWarmup) && (
              <div className="caption" style={{ marginBottom: 12 }}>
                {qqHealth.hostname ? `伪装设备主机名：${qqHealth.hostname}` : '伪装设备主机名：待启动'}
                {' · '}
                {qqHealth.coldStartWarmup?.active
                  ? `新指纹预热中（${qqHealth.coldStartWarmup.ageHours}h / ${qqHealth.coldStartWarmup.totalHours}h，发送限速 ${Math.round((qqHealth.coldStartWarmup.rateFactor || 1) * 100)}%）`
                  : '新指纹预热：已完成'}
              </div>
            )}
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
            <section className="f-card accent-border row-between" style={{ borderColor: 'var(--statusErrFg)', padding: '12px 16px', flexWrap: 'wrap', gap: 10 }}>
              <div>
                <strong>
                  {qqHealth.localTicketStop
                    ? '🛡️ 本地票据规则已保护停止（未注销本机登录凭据）'
                    : qqHealth.nativeOfflineNotice
                      ? '⚠ 收到 QQ 原生明确下线通知（native.lifecycle）'
                      : qqHealth.quickLoginResultCode === '140022015'
                        ? '⚠ 本次手动免扫码快登已被原生拒绝（140022015），请改用扫码登录'
                        : '⚠ QQ 会话已掉线或需要重新登录授权'}
                </strong>
                <div className="caption">
                  {qqHealth.offlineMessage || qqHealth.badge}
                  {qqHealth.quickRecord && qqHealth.quickRecord !== 'unknown' ? ` · 快登资格：${qqHealth.quickRecordLabel}` : ''}
                </div>
              </div>
              <div className="row" style={{ gap: 8 }}>
                {qqHealth.quickLoginResultCode !== '140022015' && (
                  <button className="f-btn primary sm" disabled={busy} onClick={() => { setExpandLogin(true); runAction('发起免扫码快登', () => callPeerRpc(peerId, 'login.quickLogin', { botId })); }}>
                    ⚡ 优先免扫码快登
                  </button>
                )}
                <button className={`f-btn sm ${qqHealth.quickLoginResultCode === '140022015' ? 'primary' : ''}`} disabled={busy} onClick={() => { setExpandLogin(true); runAction('请求 QQ 二维码', () => callPeerRpc(peerId, 'login.requestQr', { botId })); }}>
                  获取扫码二维码
                </button>
              </div>
            </section>
          )}

          <section className="f-card">
            <div className="f-card-header">
              <div className="row">
                <h2 className="f-card-title">
                  {qqHealth.raw?.qqRunMode === 'split-gui'
                    ? '账号 A · 听筒号登录（物理只读，仅收消息绝不发言）'
                    : 'QQ 扫码登录（纯粹扫码 + 免扫码快登）'}
                </h2>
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
                    <button className={`f-btn ${qqHealth.quickLoginResultCode !== '140022015' ? 'primary' : ''}`} disabled={busy} onClick={() => runAction('发起免扫码快登', () => callPeerRpc(peerId, 'login.quickLogin', { botId }))}>⚡ 免扫码快登（优先）</button>
                    <button className={`f-btn ${qqHealth.quickLoginResultCode === '140022015' ? 'primary' : ''}`} disabled={busy} onClick={() => runAction('请求 QQ 二维码', () => callPeerRpc(peerId, 'login.requestQr', { botId }))}>获取 / 刷新二维码</button>
                    {qrImgB64 && <button className="f-btn" onClick={handleDownloadQr}>保存二维码图片</button>}
                    {qrUrl && <button className="f-btn" onClick={() => { navigator.clipboard?.writeText(qrUrl); notify('已复制授权链接'); }}>复制授权链接</button>}
                    <button className="f-btn" disabled={busy} onClick={() => runAction('清旧连接重出码', () => callPeerRpc(peerId, 'login.forceRelogin', { botId, mode: 'qr' }))}>清旧连接重出码</button>
                  </div>
                  <div className="caption">
                    快登状态：{qqHealth.quickRecordLabel}{qqHealth.quickStage && qqHealth.quickStage !== 'idle' ? ` · 阶段 ${qqHealth.quickStage}` : ''}
                    {qqHealth.quickLoginResultCode ? ` · 返回码 ${qqHealth.quickLoginResultCode}` : ''}
                    。本地保护停止不会注销旧凭据；如快登返回 140022015 请改用单次扫码，绝不自动循环刷码。
                  </div>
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

          <SplitGuiPanel
            peerId={peerId}
            botId={botId}
            qqRaw={qqHealth.raw}
            onNotify={notify}
            onOpenFullScreen={onOpenSplitGuiScreen ? (newTab) => onOpenSplitGuiScreen({ peerId, botId, botName, newTab }) : undefined}
          />
        </>
      )}

      {subTab === 'start' && platform === 'bilibili' && (
        <section className="f-card col" style={{ gap: 12 }}>
          <div className="f-card-header">
            <div>
              <h2 className="f-card-title">📺 bilibili 协议启动与授权登录</h2>
              <div className="caption">仅操作当前机器人的 B 站托管账号与协议宿主，与 QQ 会话完全独立。</div>
            </div>
            <span role="status" className={`f-pill ${biliInfo?.state === 'verified' ? 'ok' : 'warn'}`}>
              {biliInfo?.expectedMid && `UID ${biliInfo.expectedMid} · `}
              {({ starting:'正在启动', awaiting_confirmation:'等待扫码确认', enrolled:'已添加，请启动连接', verified:'已验证', stopped:'未启动',
                expired:'二维码已过期', reauth_required:'需要授权', network_error:'网络异常', restart_required:'权限已更新，请重新启动',
                authorization_failed:'授权失败', already_bound:'账号已在其他槽位绑定', disconnected:'已断开' })[biliInfo?.state] || biliInfo?.state || '状态待确认'}
            </span>
          </div>
          <div className="row" style={{ gap: 8, alignItems: 'center' }}>
            <span className="caption">账号槽位 ID：</span>
            <input className="f-input" aria-label="B 站账号槽位 ID" maxLength={64} style={{ maxWidth: 220 }} disabled={busy || biliDirty} value={biliBindingId} onChange={(e) => {
              const next = e.target.value.trim();
              if (!/^[\w-]{0,64}$/.test(next)) return;
              setBiliBindingId(next); setBiliCookie(''); setBiliInfo(null); setDmDraft({}); setLoadedStore(''); setBiliPage(0); setLogs([]);
              setBiliSettings(BILI_DEFAULT_SETTINGS); setBiliActionData({ items:[], total:0, page:0, today:{}, pending:[] });
            }} />
            {biliDirty && <span className="caption">请先保存当前槽位的设置。</span>}
          </div>
          <fieldset className="row" disabled={!biliBindingId} style={{ flexWrap: 'wrap', gap: 8, border:0, padding:0, margin:0 }}>
            <button className="f-btn primary" disabled={busy} onClick={() => runAction('启动 B 站', () => callPeerRpc(peerId, 'bili.start', { botId, bindingId: biliBindingId }))}>启动 B 站</button>
            <button className="f-btn" disabled={busy} onClick={() => runAction('重启 B 站', () => callPeerRpc(peerId, 'bili.restart', { botId, bindingId: biliBindingId }))}>热重启</button>
            <button className="f-btn" disabled={busy} onClick={() => runAction('停止 B 站', () => callPeerRpc(peerId, 'bili.stop', { botId, bindingId: biliBindingId }))}>停止</button>
            <button className="f-btn" disabled={busy || biliInfo?.hasSaved || !!biliInfo?.expectedMid} onClick={() => runAction('申请授权二维码', () => callPeerRpc(peerId, 'bili.enroll', { botId, slot: biliBindingId, fresh: biliBindingId !== 'initial-bilibili' }))}>首次扫码添加</button>
            <button className="f-btn" disabled={busy} onClick={() => runAction('重新授权', () => callPeerRpc(peerId, 'bili.reauthorize', { botId, bindingId:biliBindingId }))}>重新授权</button>
            {['starting','awaiting_confirmation'].includes(biliInfo?.state) && !['resume','import'].includes(biliInfo.mode) && <button className="f-btn" disabled={busy} onClick={() => runAction('取消授权', () => callPeerRpc(peerId, biliInfo.mode === 'reauthorize' || (!biliInfo.mode && biliInfo.hasSaved) ? 'bili.stop' : 'bili.enrollCancel', { botId, slot:biliBindingId, bindingId:biliBindingId }))}>取消授权</button>}
            <button className="f-btn danger" disabled={busy} onClick={() => runAction('清除登录态', () => callPeerRpc(peerId, 'bili.forget', { botId, bindingId: biliBindingId }))}>清除登录态</button>
          </fieldset>
          {biliInfo?.state === 'awaiting_confirmation' && /^https:\/\/(?:passport\.bilibili\.com\/h5-app\/passport\/login\/scan|account\.bilibili\.com\/h5\/account-h5\/auth\/scan-web)\?/.test(biliInfo.authLink) && (!biliInfo.expiresAt || biliInfo.expiresAt > Date.now()) && (
            <div className="row" style={{ gap: 12 }}>
              <QrCodeBlock text={biliInfo.authLink} size={156} label="B 站 App 扫码确认" />
              <a className="f-btn sm" href={biliInfo.authLink} target="_blank" rel="noreferrer">在浏览器打开授权页 ↗</a>
            </div>
          )}
          <div className="row" style={{ gap: 8 }}>
            <input className="f-input" style={{ flex: 1 }} type="password" autoComplete="off" aria-label="B 站 Cookie" placeholder="含 SESSDATA / bili_jct，首次导入需 DedeUserID" value={biliCookie} onChange={(e) => setBiliCookie(e.target.value)} />
            <button className="f-btn primary" disabled={busy || !biliBindingId || !biliCookie.trim()} onClick={() => runAction('导入 B 站 Cookie', () => {
              setBiliCookie('');
              return callPeerRpc(peerId, 'bili.importCookie', { botId, bindingId: biliBindingId, rawCookie: biliCookie, expectedUid:biliInfo?.expectedMid || biliInfo?.selfId || '', newSlot:biliBindingId !== 'initial-bilibili' && !biliInfo?.hasSaved && !biliInfo?.expectedMid });
            })}>验证并导入</button>
          </div>
        </section>
      )}

      {subTab === 'start' && platform === 'douyin' && (
        <>
          <section className="f-card col" style={{ gap: 12 }}>
            <div className="f-card-header">
              <div>
                <h2 className="f-card-title">🎵 抖音（测试版）账号登录与保活状态</h2>
                <div className="caption">独立凭证存储与只读保活，与 QQ / B 站完全隔离。</div>
              </div>
              <span className={`f-pill ${(douyinInfo?.verified || douyinInfo?.state === 'verified') ? 'ok' : (douyinInfo?.state === 'expired' ? 'err' : 'warn')}`}>
                {douyinInfo?.verified ? `已验真 (${douyinInfo.nickname || douyinInfo.uid || 'OK'})` : (douyinInfo?.saved || douyinInfo?.configured ? '已存待核验' : '未登录')}
              </span>
            </div>
            {douyinInfo?.lastError && (
              <div className="caption" style={{ color: 'var(--statusErrFg)' }}>状态说明：{douyinInfo.lastError}</div>
            )}
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <input className="f-input" style={{ flex: 1, minWidth: 260 }} type="password" placeholder="粘贴抖音网页版 Cookie（含 sessionid / sid_tt）" value={douyinCookie} onChange={(e) => setDouyinCookie(e.target.value)} />
              <button className="f-btn primary" disabled={busy || !douyinCookie.trim()} onClick={() => runAction('导入抖音 Cookie', () => callPeerRpc(peerId, 'douyin.importCookie', { botId, rawCookie: douyinCookie, cookie: douyinCookie }))}>保存并校验</button>
              <button className="f-btn" disabled={busy} onClick={() => runAction('探测在线态', () => callPeerRpc(peerId, 'douyin.probe', { botId }))}>立即探测</button>
              <button className="f-btn danger" disabled={busy} onClick={() => runAction('清除凭证', () => callPeerRpc(peerId, 'douyin.forget', { botId }))}>清除凭证</button>
            </div>
          </section>

          <section className="f-card col" style={{ gap: 10 }}>
            <div className="f-card-header">
              <h2 className="f-card-title">公开作品链接候选队列（{douyinQueue.length}）</h2>
              <button className="f-btn sm" disabled={busy || douyinQueue.length === 0} onClick={() => runAction('清空队列', () => callPeerRpc(peerId, 'douyin.queueClear', { botId }))}>清空队列</button>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <input className="f-input" style={{ flex: 1 }} placeholder="粘贴公开抖音 HTTPS 作品链接（https://www.douyin.com/video/... 或 https://v.douyin.com/...）" value={douyinUrl} onChange={(e) => setDouyinUrl(e.target.value)} />
              <button className="f-btn primary" disabled={busy || !douyinUrl.trim()} onClick={async () => {
                await runAction('加入队列', () => callPeerRpc(peerId, 'douyin.queueAdd', { botId, url: douyinUrl.trim() }));
                setDouyinUrl('');
              }}>校验并加入</button>
            </div>
            {douyinQueue.length === 0 ? (
              <div className="caption">当前候选队列为空</div>
            ) : (
              <div className="col" style={{ gap: 6 }}>
                {douyinQueue.map((u, idx) => (
                  <div key={`${u}-${idx}`} className="row-between" style={{ padding: '6px 10px', borderRadius: 8, background: 'var(--colorNeutralBackground2)' }}>
                    <span className="mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>{idx + 1}. {u}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {subTab === 'start' && !['qq', 'bilibili', 'douyin'].includes(platform) && (
        <section className="f-card">
          <h2 className="f-card-title">{plMeta.icon} {plMeta.label}（预留平台）</h2>
          <div className="caption" style={{ marginTop: 8 }}>该平台协议桥接处于预留阶段，暂无可启停的协议实例。</div>
        </section>
      )}

      {/* ==================== 子栏 2：平台专属配置（严格分流） ==================== */}
      {subTab === 'config' && loadedStore !== storeId && <div role="status" className="f-card row-between">
        尚未读取到当前平台配置，读取成功后可编辑。<button className="f-btn" onClick={() => refresh(false)}>重试</button>
      </div>}
      {subTab === 'config' && loadedStore === storeId && platform === 'qq' && (() => {
        const allowGroups = Array.isArray(config?.allow?.groups) ? config.allow.groups.map(String) : [];
        const allowPrivate = Array.isArray(config?.allow?.private) ? config.allow.private.map(String) : [];
        const gd = config?.groupDefaults || {
          randomPercent: config?.store?.contextSliderPos ?? 5,
          mentionCooldownSec: config?.conversation?.mentionCooldownSec ?? 60,
          pokeCooldownSec: config?.conversation?.pokeCooldownSec ?? 60
        };
        const pc = config?.privateChat || {
          enabled: true, replyCooldownSec: 0, proactiveEnabled: false, allowImage: true, allowVoice: true, maxMessagesPerRun: 3
        };
        const groupSliderPos = config?.store?.groupSliderPos || {};
        const toggleAllow = (kind, id) => {
          const sid = String(id);
          const cur = kind === 'groups' ? allowGroups : allowPrivate;
          const nextArr = cur.includes(sid) ? cur.filter((x) => x !== sid) : [...cur, sid];
          setConfig({ ...config, allow: { ...(config?.allow || {}), [kind]: nextArr } });
          setDirty(true);
        };
        const updateGd = (patch) => {
          const nextGd = { ...gd, ...patch };
          setConfig({
            ...config,
            groupDefaults: nextGd,
            store: { ...(config?.store || {}), contextSliderPos: nextGd.randomPercent, randomPercent: nextGd.randomPercent, unifiedTier: false },
            conversation: { ...(config?.conversation || {}), mentionCooldownSec: nextGd.mentionCooldownSec, pokeCooldownSec: nextGd.pokeCooldownSec }
          });
          setDirty(true);
        };
        const updatePc = (patch) => {
          setConfig({ ...config, privateChat: { ...pc, ...patch } });
          setDirty(true);
        };
        return (
          <div className="col" style={{ gap: 14 }}>
            {/* 1. 实时白名单群与好友选择器 */}
            <section className="f-card col" style={{ gap: 10 }}>
              <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <h3 className="f-card-title" style={{ margin: 0 }}>✅ 实时白名单群与好友选择器</h3>
                  <div className="caption">自动聚合 OneBot 实时群/好友列表、本地群名缓存与历史会话，勾选后点保存生效</div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <button className="f-btn sm" disabled={qqListsLoading} onClick={fetchQqLiveLists}>
                    {qqListsLoading ? '拉取中…' : '↻ 拉取全部群与好友'}
                  </button>
                  <button className="f-btn primary sm" disabled={busy} onClick={handleSaveQqConfig}>保存 QQ 配置</button>
                </div>
              </div>
              {(qqGroups.length > 0 || qqFriends.length > 0) && (
                <div className="grid-2" style={{ gap: 12 }}>
                  <div className="col" style={{ gap: 4, maxHeight: 220, overflow: 'auto', padding: 8, borderRadius: 8, background: 'var(--colorNeutralBackground2)' }}>
                    <strong style={{ fontSize: 12 }}>已加群列表 ({qqGroups.length} · 已允许 {allowGroups.length})</strong>
                    {qqGroups.map((g) => {
                      const gid = String(g.id || g.group_id);
                      const checked = allowGroups.includes(gid);
                      return (
                        <label key={gid} className="row" style={{ gap: 6, cursor: 'pointer', fontSize: 12 }}>
                          <input type="checkbox" checked={checked} onChange={() => toggleAllow('groups', gid)} />
                          <span>{g.name && g.name !== gid ? `${g.name} (${gid})` : `群 ${gid}`}</span>
                        </label>
                      );
                    })}
                  </div>
                  <div className="col" style={{ gap: 4, maxHeight: 220, overflow: 'auto', padding: 8, borderRadius: 8, background: 'var(--colorNeutralBackground2)' }}>
                    <strong style={{ fontSize: 12 }}>好友列表 ({qqFriends.length} · 已允许 {allowPrivate.length})</strong>
                    {qqFriends.map((f) => {
                      const uid = String(f.id || f.user_id);
                      const checked = allowPrivate.includes(uid);
                      return (
                        <label key={uid} className="row" style={{ gap: 6, cursor: 'pointer', fontSize: 12 }}>
                          <input type="checkbox" checked={checked} onChange={() => toggleAllow('private', uid)} />
                          <span>{f.name && f.name !== uid ? `${f.name} (${uid})` : `好友 ${uid}`}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>

            {/* 2. 全部群全局默认 + 按群独立覆盖 + 私聊设置 */}
            <div className="grid-2" style={{ gap: 14 }}>
              <section className="f-card col" style={{ gap: 10 }}>
                <h3 className="f-card-title" style={{ margin: 0 }}>⚙️ 全部群全局默认与按群覆盖</h3>
                <div className="grid-3" style={{ gap: 8 }}>
                  <label className="col" style={{ gap: 4 }}>
                    <span className="caption">全局回复概率 %</span>
                    <input className="f-input" type="number" min={0} max={100} value={gd.randomPercent ?? 5} onChange={(e) => updateGd({ randomPercent: Math.max(0, Math.min(100, Number(e.target.value) || 0)) })} />
                  </label>
                  <label className="col" style={{ gap: 4 }}>
                    <span className="caption">全局 @ 冷却 (s)</span>
                    <input className="f-input" type="number" min={0} max={3600} value={gd.mentionCooldownSec ?? 60} onChange={(e) => updateGd({ mentionCooldownSec: Math.max(0, Number(e.target.value) || 0) })} />
                  </label>
                  <label className="col" style={{ gap: 4 }}>
                    <span className="caption">全局戳冷却 (s)</span>
                    <input className="f-input" type="number" min={0} max={3600} value={gd.pokeCooldownSec ?? 60} onChange={(e) => updateGd({ pokeCooldownSec: Math.max(0, Number(e.target.value) || 0) })} />
                  </label>
                </div>
                {allowGroups.length > 0 && (
                  <div className="col" style={{ gap: 6, maxHeight: 170, overflow: 'auto' }}>
                    {allowGroups.map((gid) => {
                      const hasOwn = Object.prototype.hasOwnProperty.call(groupSliderPos, gid);
                      return (
                        <div key={gid} className="f-list-row row-between" style={{ padding: '4px 0', gap: 6 }}>
                          <span style={{ fontSize: 12 }}>群 {gid}</span>
                          <div className="row" style={{ gap: 6, alignItems: 'center' }}>
                            <select
                              className="f-select"
                              style={{ width: 'auto', padding: '2px 6px', fontSize: 12 }}
                              value={hasOwn ? 'custom' : 'global'}
                              onChange={(e) => {
                                const nextMap = { ...groupSliderPos };
                                if (e.target.value === 'global') delete nextMap[gid];
                                else nextMap[gid] = gd.randomPercent ?? 5;
                                setConfig({ ...config, store: { ...(config?.store || {}), groupSliderPos: nextMap, unifiedTier: false } });
                                setDirty(true);
                              }}
                            >
                              <option value="global">跟随全局 ({gd.randomPercent ?? 5}%)</option>
                              <option value="custom">本群独立</option>
                            </select>
                            {hasOwn && (
                              <input
                                className="f-input"
                                type="number"
                                min={0}
                                max={100}
                                style={{ width: 64, padding: '2px 6px', fontSize: 12 }}
                                value={groupSliderPos[gid] ?? 5}
                                onChange={(e) => {
                                  const nextMap = { ...groupSliderPos, [gid]: Math.max(0, Math.min(100, Number(e.target.value) || 0)) };
                                  setConfig({ ...config, store: { ...(config?.store || {}), groupSliderPos: nextMap, unifiedTier: false } });
                                  setDirty(true);
                                }}
                              />
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              <section className="f-card col" style={{ gap: 10 }}>
                <h3 className="f-card-title" style={{ margin: 0 }}>💌 私聊专属设置</h3>
                <div className="row" style={{ gap: 14, flexWrap: 'wrap' }}>
                  <label className="row" style={{ gap: 6 }}>
                    <input type="checkbox" checked={pc.enabled !== false} onChange={(e) => updatePc({ enabled: e.target.checked })} />
                    <span>启用私聊回复</span>
                  </label>
                  <label className="row" style={{ gap: 6 }}>
                    <input type="checkbox" checked={Boolean(pc.proactiveEnabled)} onChange={(e) => updatePc({ proactiveEnabled: e.target.checked })} />
                    <span>私聊主动关怀</span>
                  </label>
                  <label className="row" style={{ gap: 6 }}>
                    <input type="checkbox" checked={pc.allowImage !== false} onChange={(e) => updatePc({ allowImage: e.target.checked })} />
                    <span>允许发图/表情</span>
                  </label>
                  <label className="row" style={{ gap: 6 }}>
                    <input type="checkbox" checked={pc.allowVoice !== false} onChange={(e) => updatePc({ allowVoice: e.target.checked })} />
                    <span>允许发语音</span>
                  </label>
                </div>
                <div className="grid-2" style={{ gap: 8 }}>
                  <label className="col" style={{ gap: 4 }}>
                    <span className="caption">私聊回复冷却（秒，0=不限）</span>
                    <input className="f-input" type="number" min={0} max={3600} value={pc.replyCooldownSec ?? 0} onChange={(e) => updatePc({ replyCooldownSec: Math.max(0, Number(e.target.value) || 0) })} />
                  </label>
                  <label className="col" style={{ gap: 4 }}>
                    <span className="caption">单轮最多气泡数（1–10）</span>
                    <input className="f-input" type="number" min={1} max={10} value={pc.maxMessagesPerRun ?? 3} onChange={(e) => updatePc({ maxMessagesPerRun: Math.max(1, Math.min(10, Number(e.target.value) || 3)) })} />
                  </label>
                </div>
              </section>
            </div>

            <NetworkProxyCard peerId={peerId} botId={botId} onNotify={notify} />

            <ConfigEditor
              schema={schema}
              config={config}
              qqOnly peerId={peerId} botId={botId}
              onNavigate={page => {
                if (page.id === 'qq') return;
                returnToBot(page.platform ? { id: 'global-config', query: page.title } : page);
              }}
              title="QQ 平台详细参数配置"
              subtitle="这里编辑 QQ 相关分组；搜索覆盖全部配置，本体项目在工作台修改。"
              onChange={(next) => { setConfig(next); setDirty(true); }}
              saving={busy}
              onSave={handleSaveQqConfig}
            />
          </div>
        );
      })()}

      {subTab === 'config' && loadedStore === storeId && platform === 'bilibili' && (
        <div className="col" style={{ gap: 14 }}>
          <section className="f-card row-between">
            <div>
              <h2 className="f-card-title">📺 B 站平台专属配置</h2>
              <div className="caption">仅修改当前 B 站账号（槽位 {biliBindingId}）。</div>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <div className="segmented" role="tablist">
                <button role="tab" aria-selected={biliTier === 'all'} className={`segmented-btn ${biliTier === 'all' ? 'active' : ''}`} onClick={() => setBiliTier('all')}>完整分组</button>
                <button role="tab" aria-selected={biliTier === 'basic'} className={`segmented-btn ${biliTier === 'basic' ? 'active' : ''}`} onClick={() => setBiliTier('basic')}>常用快捷</button>
              </div>
              <button className="f-btn" disabled={busy} onClick={() => { setDmDraft({}); setBiliSettings({ ...BILI_DEFAULT_SETTINGS, 'write.grantsVersion':biliSettings['write.grantsVersion'] }); setBiliDirty(true); notify('已载入 B 站默认参数，点保存生效'); }}>恢复默认</button>
              <button className="f-btn primary" disabled={busy || !biliDirty} onClick={handleSaveBiliSettings}>
                {busy ? '保存中…' : (biliDirty ? '保存 B 站配置' : '已同步')}
              </button>
            </div>
          </section>

          <section className="f-card col" style={{ gap: 10 }}>
            <h3 className="f-card-title">1. 管理员与定时巡看</h3>
            <div className="grid-2">
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">B 站管理员 UID（留空则不指定）</span>
                <input className="f-input" value={biliSettings['admin.uid'] || ''} onChange={(e) => setBiliField('admin.uid', e.target.value)} placeholder="纯数字 UID" />
              </label>
              <label className="row" style={{ gap: 8, alignItems: 'center', marginTop: 18 }}>
                <input type="checkbox" checked={Boolean(biliSettings['browse.enabled'])} onChange={(e) => setBiliField('browse.enabled', e.target.checked)} />
                <span>启用定时巡看</span>
              </label>
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={Boolean(biliSettings['browse.freeBrowse'])} onChange={(e) => setBiliField('browse.freeBrowse', e.target.checked)} />
                <span>自由巡看（综合推荐流，关闭后按下方分区取流）</span>
              </label>
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">巡看来源（逗号分隔，如 recommend, follow）</span>
                <input className="f-input" value={csvJoin(biliSettings['browse.sources'])} onChange={(e) => setBiliField('browse.sources', csvSplit(e.target.value))} />
              </label>
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">指定分区（关闭自由巡看时生效，逗号分隔）</span>
                <input className="f-input" value={csvJoin(biliSettings['browse.partitions'])} onChange={(e) => setBiliField('browse.partitions', csvSplit(e.target.value))} placeholder="如 动画, 科技, 游戏" />
              </label>
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">偏好关键词（逗号分隔）</span>
                <input className="f-input" value={csvJoin(biliSettings['browse.keywords'])} onChange={(e) => setBiliField('browse.keywords', csvSplit(e.target.value))} />
              </label>
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">巡看活跃时段（逗号分隔，如 09:00-12:00, 14:00-23:00）</span>
                <input className="f-input" value={csvJoin(biliSettings['browse.windows'])} onChange={(e) => setBiliField('browse.windows', csvSplit(e.target.value))} />
              </label>
              <div className="grid-2" style={{ gap: 8 }}>
                <label className="col" style={{ gap: 4 }}>
                  <span className="caption">单轮最多看（条）</span>
                  <input className="f-input" type="number" min={1} max={20} value={biliSettings['browse.maxPerRun']} onChange={(e) => setBiliField('browse.maxPerRun', Number(e.target.value) || 1)} />
                </label>
                <label className="col" style={{ gap: 4 }}>
                  <span className="caption">每日浏览上限</span>
                  <input className="f-input" type="number" min={1} max={200} value={biliSettings['browse.maxPerDay']} onChange={(e) => setBiliField('browse.maxPerDay', Number(e.target.value) || 1)} />
                </label>
                <label className="col" style={{ gap: 4 }}>
                  <span className="caption">单视频最长（分钟）</span>
                  <input className="f-input" type="number" min={1} max={30} value={biliSettings['browse.maxMinutesPerVideo']} onChange={(e) => setBiliField('browse.maxMinutesPerVideo', Number(e.target.value) || 1)} />
                </label>
                <label className="col" style={{ gap: 4 }}>
                  <span className="caption">轮次间隔（分钟）</span>
                  <input className="f-input" type="number" min={5} max={360} value={biliSettings['browse.gapMinutes']} onChange={(e) => setBiliField('browse.gapMinutes', Number(e.target.value) || 15)} />
                </label>
                <label className="col" style={{ gap: 4 }}>
                  <span className="caption">间隔随机抖动（%）</span>
                  <input className="f-input" type="number" min={0} max={90} value={biliSettings['browse.jitterPercent']} onChange={(e) => setBiliField('browse.jitterPercent', Number(e.target.value) || 0)} />
                </label>
                <label className="col" style={{ gap: 4 }}>
                  <span className="caption">轮次随机跳过率（%）</span>
                  <input className="f-input" type="number" min={0} max={95} value={biliSettings['browse.skipPercent']} onChange={(e) => setBiliField('browse.skipPercent', Number(e.target.value) || 0)} />
                </label>
              </div>
            </div>
          </section>

          <section className="f-card col" style={{ gap: 10 }}>
            <h3 className="f-card-title">2. 评论读取与写操作配额（默认关闭写入）</h3>
            <div className="grid-2">
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={Boolean(biliSettings['read.enabled'])} onChange={(e) => setBiliField('read.enabled', e.target.checked)} />
                <span>自动读取视频评论区</span>
              </label>
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={Boolean(biliSettings['read.storeToLibrary'])} onChange={(e) => setBiliField('read.storeToLibrary', e.target.checked)} />
                <span>浏览摘要写入 B 站资料库</span>
              </label>
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">单视频最多读评论数</span>
                <input className="f-input" type="number" min={1} max={100} value={biliSettings['read.maxPerVideo']} onChange={(e) => setBiliField('read.maxPerVideo', Number(e.target.value) || 10)} />
              </label>
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">评论排序方式</span>
                <select className="f-select" value={biliSettings['read.order'] || 'hot'} onChange={(e) => setBiliField('read.order', e.target.value)}>
                  <option value="hot">按热度（hot）</option>
                  <option value="time">按时间（time）</option>
                </select>
              </label>
            </div>
            <div className="f-divider" />
            <div className="caption" style={{ fontWeight: 600 }}>五类写操作独立分权（对齐手机端 1.3.22，默认全部关闭，互不影响）：</div>
            {biliSettings['write.grantsVersion'] === 0 && (
              <div className="f-card accent-border" style={{ padding: '8px 12px', borderColor: 'var(--statusWarnFg)' }}>
                <span>⚠ 检测到旧版总闸配置，保存前请勾选下方五类权限确认迁移范围。</span>
                <label className="row" style={{ gap: 6, marginTop: 4 }}>
                  <input type="checkbox" checked={Boolean(biliSettings['write.confirmMigration'])} onChange={(e) => setBiliField('write.confirmMigration', e.target.checked)} />
                  <span>我已核对并确认旧版写权限迁移至五类分权</span>
                </label>
              </div>
            )}
            <div className="grid-2">
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={Boolean(biliSettings['write.enabled'])} onChange={(e) => setBiliField('write.enabled', e.target.checked)} />
                <strong>1. 允许发表评论 / 回复（write.enabled）</strong>
              </label>
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={Boolean(biliSettings['write.likeEnabled'])} onChange={(e) => setBiliField('write.likeEnabled', e.target.checked)} />
                <strong>2. 允许视频点赞（write.likeEnabled）</strong>
              </label>
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={Boolean(biliSettings['write.favoriteEnabled'])} onChange={(e) => setBiliField('write.favoriteEnabled', e.target.checked)} />
                <strong>3. 允许收藏视频（write.favoriteEnabled）</strong>
              </label>
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={Boolean(biliSettings['write.coinEnabled'])} onChange={(e) => setBiliField('write.coinEnabled', e.target.checked)} />
                <strong>4. 允许投币（write.coinEnabled）</strong>
              </label>
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={Boolean(biliSettings['write.followEnabled'])} onChange={(e) => setBiliField('write.followEnabled', e.target.checked)} />
                <strong>5. 允许关注 UP 主（write.followEnabled）</strong>
              </label>
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={Boolean(biliSettings['write.reviewBeforeSend'])} onChange={(e) => setBiliField('write.reviewBeforeSend', e.target.checked)} />
                <span>发评论前需人工审核</span>
              </label>
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={Boolean(biliSettings['write.replyOnly'])} onChange={(e) => setBiliField('write.replyOnly', e.target.checked)} />
                <span>仅回复互动，不主动发根评论</span>
              </label>
              <div className="grid-2" style={{ gap: 8 }}>
                <label className="col" style={{ gap: 4 }}>
                  <span className="caption">每日评论上限</span>
                  <input className="f-input" type="number" min={0} max={100} value={biliSettings['write.commentPerDay']} onChange={(e) => setBiliField('write.commentPerDay', Number(e.target.value) || 0)} />
                </label>
                <label className="col" style={{ gap: 4 }}>
                  <span className="caption">单视频评论上限</span>
                  <input className="f-input" type="number" min={0} max={10} value={biliSettings['write.commentPerVideo']} onChange={(e) => setBiliField('write.commentPerVideo', Number(e.target.value) || 0)} />
                </label>
                <label className="col" style={{ gap: 4 }}>
                  <span className="caption">每日点赞上限</span>
                  <input className="f-input" type="number" min={0} max={200} value={biliSettings['write.likePerDay']} onChange={(e) => setBiliField('write.likePerDay', Number(e.target.value) || 0)} />
                </label>
                <label className="col" style={{ gap: 4 }}>
                  <span className="caption">每日投币上限</span>
                  <input className="f-input" type="number" min={0} max={50} value={biliSettings['write.coinPerDay']} onChange={(e) => setBiliField('write.coinPerDay', Number(e.target.value) || 0)} />
                </label>
                <label className="col" style={{ gap: 4 }}>
                  <span className="caption">每日关注上限</span>
                  <input className="f-input" type="number" min={0} max={50} value={biliSettings['write.followPerDay']} onChange={(e) => setBiliField('write.followPerDay', Number(e.target.value) || 0)} />
                </label>
                <label className="col" style={{ gap: 4 }}>
                  <span className="caption">评论字数下限 / 上限</span>
                  <div className="row" style={{ gap: 6 }}>
                    <input className="f-input" type="number" min={1} max={200} value={biliSettings['write.minChars']} onChange={(e) => setBiliField('write.minChars', Number(e.target.value) || 5)} />
                    <input className="f-input" type="number" min={10} max={500} value={biliSettings['write.maxChars']} onChange={(e) => setBiliField('write.maxChars', Number(e.target.value) || 80)} />
                  </div>
                </label>
              </div>
            </div>
          </section>

          {biliTier === 'all' ? (
          <section className="f-card col" style={{ gap: 10 }}>
            <h3 className="f-card-title">3. 私信、直播间、资料库浓缩与风控退避（高级）</h3>
            <div className="grid-2">
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={Boolean(biliSettings['dm.enabled'])} onChange={(e) => setBiliField('dm.enabled', e.target.checked)} />
                <span>允许回复收到的私信</span>
              </label>
              {['allow','deny'].map(mode => <label key={mode} className="col" style={{ gap:4 }}>
                <span className="caption">{mode === 'allow' ? '仅回复这些 UID（留空不限）' : '不回复这些 UID（优先）'}</span>
                <input className="f-input" value={dmDraft[mode] ?? csvJoin(biliSettings[`dm.${mode}Uids`])} placeholder="多个 UID 用逗号分隔" onChange={e => {
                  const text = e.target.value;
                  setDmDraft(prev => ({ ...prev,[mode]:text }));
                  setBiliField(`dm.${mode}Uids`,csvSplit(text));
                }} />
              </label>)}
              <div className="row" style={{ gap: 8 }}>
                <label className="col" style={{ flex: 1, gap: 4 }}>
                  <span className="caption">每日私信上限</span>
                  <input className="f-input" type="number" min={0} max={200} value={biliSettings['dm.maxPerDay']} onChange={(e) => setBiliField('dm.maxPerDay', Number(e.target.value) || 0)} />
                </label>
                <label className="col" style={{ flex: 1, gap: 4 }}>
                  <span className="caption">私信轮询（秒）</span>
                  <input className="f-input" type="number" min={5} max={300} value={biliSettings['dm.pollSeconds']} onChange={(e) => setBiliField('dm.pollSeconds', Number(e.target.value) || 15)} />
                </label>
              </div>
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={Boolean(biliSettings['live.enabled'])} onChange={(e) => setBiliField('live.enabled', e.target.checked)} />
                <span>启用直播间弹幕监听/互动</span>
              </label>
              <div className="row" style={{ gap: 8 }}>
                <label className="col" style={{ flex: 1, gap: 4 }}>
                  <span className="caption">直播间号（逗号分隔）</span>
                  <input className="f-input" value={csvJoin(biliSettings['live.rooms'])} onChange={(e) => setBiliField('live.rooms', csvSplit(e.target.value))} />
                </label>
                <label className="col" style={{ width: 130, gap: 4 }}>
                  <span className="caption">每小时弹幕上限</span>
                  <input className="f-input" type="number" min={0} max={200} value={biliSettings['live.danmakuPerHour']} onChange={(e) => setBiliField('live.danmakuPerHour', Number(e.target.value) || 0)} />
                </label>
              </div>
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={Boolean(biliSettings['lib.condenseEnabled'])} onChange={(e) => setBiliField('lib.condenseEnabled', e.target.checked)} />
                <span>启用资料库定期浓缩</span>
              </label>
              <div className="row" style={{ gap: 8 }}>
                <label className="col" style={{ flex: 1, gap: 4 }}>
                  <span className="caption">保留天数 / 浓缩触发天</span>
                  <div className="row" style={{ gap: 6 }}>
                    <input className="f-input" type="number" min={1} max={365} value={biliSettings['lib.retentionDays']} onChange={(e) => setBiliField('lib.retentionDays', Number(e.target.value) || 30)} />
                    <input className="f-input" type="number" min={1} max={90} value={biliSettings['lib.condenseAfterDays']} onChange={(e) => setBiliField('lib.condenseAfterDays', Number(e.target.value) || 7)} />
                  </div>
                </label>
                <label className="col" style={{ flex: 1, gap: 4 }}>
                  <span className="caption">浓缩模型（空=跟主模型）</span>
                  <input className="f-input" value={biliSettings['lib.condenseModel'] || ''} onChange={(e) => setBiliField('lib.condenseModel', e.target.value)} />
                </label>
              </div>
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={Boolean(biliSettings['risk.stopOnVerify'])} onChange={(e) => setBiliField('risk.stopOnVerify', e.target.checked)} />
                <span>遇到风控验证立即暂停写操作</span>
              </label>
              <div className="row" style={{ gap: 8 }}>
                <label className="col" style={{ flex: 1, gap: 4 }}>
                  <span className="caption">每小时总请求上限</span>
                  <input className="f-input" type="number" min={5} max={300} value={biliSettings['risk.maxPerHour']} onChange={(e) => setBiliField('risk.maxPerHour', Number(e.target.value) || 30)} />
                </label>
                <label className="col" style={{ flex: 1, gap: 4 }}>
                  <span className="caption">风控退避时长（分钟）</span>
                  <input className="f-input" type="number" min={1} max={240} value={biliSettings['risk.backoffMinutes']} onChange={(e) => setBiliField('risk.backoffMinutes', Number(e.target.value) || 15)} />
                </label>
              </div>
            </div>
          </section>
          ) : (
            <section className="f-card row-between">
              <span className="caption">已折叠私信轮询、直播间弹幕、资料库浓缩与风控退避等高级项（均已配置安全默认值）。</span>
              <button className="f-btn sm subtle" onClick={() => setBiliTier('all')}>展开完整分组</button>
            </section>
          )}
        </div>
      )}

      {subTab === 'config' && loadedStore === storeId && platform === 'douyin' && (
        <div className="col" style={{ gap: 14 }}>
          <section className="f-card row-between">
            <div>
              <h2 className="f-card-title">🎵 抖音平台专属配置</h2>
              <div className="caption">仅修改当前机器人的抖音权限与浏览计划。</div>
            </div>
            <button className="f-btn primary" disabled={busy || !douyinDirty} onClick={handleSaveDouyinConfig}>
              {busy ? '保存中…' : (douyinDirty ? '保存抖音配置' : '已同步')}
            </button>
          </section>

          <section className="f-card col" style={{ gap: 10 }}>
            <h3 className="f-card-title">写操作分级授权策略（安全默认：全部需要授权）</h3>
            <div className="caption">开启 = 允许机器人自主执行该操作；关闭（默认）= 每次执行前必须经人工审批授权。</div>
            <div className="col" style={{ gap: 8 }}>
              {DOUYIN_WRITE_ACTIONS.map((a) => {
                const autonomous = douyinConfig.actions?.[a.key] === 'autonomous';
                return (
                  <div key={a.key} className="row-between" style={{ padding: '10px 12px', borderRadius: 10, background: 'var(--colorNeutralBackground2)' }}>
                    <div>
                      <strong>{a.label}</strong>
                      <div className="caption">{autonomous ? '当前：自主进行（无需每次弹窗确认）' : '当前：需要授权（默认安全策略）'}</div>
                    </div>
                    <label className="row" style={{ gap: 6, alignItems: 'center' }}>
                      <input
                        type="checkbox"
                        checked={autonomous}
                        onChange={(e) => {
                          setDouyinConfig((prev) => ({
                            ...prev,
                            actions: { ...(prev.actions || {}), [a.key]: e.target.checked ? 'autonomous' : 'require_approval' }
                          }));
                          setDouyinDirty(true);
                        }}
                      />
                      <span className="caption">{autonomous ? '自主' : '需审批'}</span>
                    </label>
                  </div>
                );
              })}
            </div>
          </section>

          <section className="f-card col" style={{ gap: 10 }}>
            <h3 className="f-card-title">定时浏览计划与每日配额</h3>
            <label className="row" style={{ gap: 8, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={Boolean(douyinConfig.browseEnabled)}
                onChange={(e) => { setDouyinConfig((p) => ({ ...p, browseEnabled: e.target.checked })); setDouyinDirty(true); }}
              />
              <span>启用定时浏览计划</span>
            </label>
            <div className="grid-3">
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">浏览周期（分钟，15–1440）</span>
                <input className="f-input" type="number" min={15} max={1440} value={douyinConfig.browseIntervalMin} onChange={(e) => { setDouyinConfig((p) => ({ ...p, browseIntervalMin: Number(e.target.value) || 60 })); setDouyinDirty(true); }} />
              </label>
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">每日浏览上限（1–200）</span>
                <input className="f-input" type="number" min={1} max={200} value={douyinConfig.dailyBrowseBudget} onChange={(e) => { setDouyinConfig((p) => ({ ...p, dailyBrowseBudget: Number(e.target.value) || 20 })); setDouyinDirty(true); }} />
              </label>
              <label className="col" style={{ gap: 4 }}>
                <span className="caption">每日写操作上限（0–100）</span>
                <input className="f-input" type="number" min={0} max={100} value={douyinConfig.dailyWriteBudget} onChange={(e) => { setDouyinConfig((p) => ({ ...p, dailyWriteBudget: Number(e.target.value) || 5 })); setDouyinDirty(true); }} />
              </label>
            </div>
          </section>
        </div>
      )}

      {/* ==================== 子栏 3：看板与日志（严格分流） ==================== */}
      {subTab === 'dashboard' && platform === 'qq' && (
        <>
          <section className="f-card col" style={{ gap: 10 }}>
            <div className="f-card-header">
              <div>
                <h2 className="f-card-title">📊 QQ 运行看板（完整 8 项观测与关系面板）</h2>
                <div className="caption">与手机端 QQ「运行看板」1:1 完整对齐：总览与体检 · 会话监控 · 调用明细 · 待对账 · 异常与主机 · 运行控制 · 亲密度与心情 · 好友申请</div>
              </div>
            </div>
            <BotDashboardPanel peerId={peerId} botId={botId} botName={botName} platform="qq" />
          </section>

          <section className="f-card">
            <div className="f-card-header">
              <h2 className="f-card-title">QQ 与核心实时日志流</h2>
              <div className="segmented" role="tablist">
                {allowedLogRoles.map((r) => (
                  <button key={r} role="tab" aria-selected={logRole === r} className={`segmented-btn ${logRole === r ? 'active' : ''}`} onClick={() => setLogRole(r)}>
                    {r.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
            <div className="f-log-box">{logs.length ? logs.join('\n') : '暂无日志输出'}</div>
          </section>

          <SplitGuiPanel
            peerId={peerId}
            botId={botId}
            qqRaw={qqHealth.raw}
            onNotify={notify}
            onOpenFullScreen={onOpenSplitGuiScreen ? (newTab) => onOpenSplitGuiScreen({ peerId, botId, botName, newTab }) : undefined}
          />
        </>
      )}

      {subTab === 'dashboard' && platform === 'bilibili' && (
        <>
          <section className="f-card col" style={{ gap: 12 }}>
            <div className="f-card-header">
              <div>
                <h2 className="f-card-title">📺 B 站专属运行看板</h2>
                <div className="caption">仅展示 B 站今日巡看/互动统计、每日配额进度、待审评论与 B 站动作流水（不含任何 QQ/OneBot 项）。</div>
              </div>
              <span className={`f-pill ${biliInfo?.state === 'verified' ? 'ok' : 'warn'}`}>
                {biliInfo?.state || '未启动'}
              </span>
            </div>
            <div className="grid-4">
              <div className="f-card" style={{ padding: 12, background: 'var(--colorNeutralBackground2)' }}>
                <div className="caption">今日浏览 / 上限</div>
                <div className="metric-val">{biliActionData.today?.browse ?? 0} / {biliSettings['browse.maxPerDay']}</div>
              </div>
              <div className="f-card" style={{ padding: 12, background: 'var(--colorNeutralBackground2)' }}>
                <div className="caption">今日评论 / 上限</div>
                <div className="metric-val">{biliActionData.today?.comment ?? 0} / {biliSettings['write.commentPerDay']}</div>
              </div>
              <div className="f-card" style={{ padding: 12, background: 'var(--colorNeutralBackground2)' }}>
                <div className="caption">今日点赞 / 上限</div>
                <div className="metric-val">{biliActionData.today?.like ?? 0} / {biliSettings['write.likePerDay']}</div>
              </div>
              <div className="f-card" style={{ padding: 12, background: 'var(--colorNeutralBackground2)' }}>
                <div className="caption">今日投币 · 关注</div>
                <div className="metric-val">{biliActionData.today?.coin ?? 0} · {biliActionData.today?.follow ?? 0}</div>
              </div>
            </div>
          </section>

          <section className="f-card col" style={{ gap: 10 }}>
            <div className="f-card-header">
              <h3 className="f-card-title">B 站动作流水（共 {biliActionData.total} 条）</h3>
              <div className="row" style={{ gap: 6 }}>
                <button className="f-btn sm" disabled={biliPage <= 0} onClick={() => setBiliPage((p) => Math.max(0, p - 1))}>上一页</button>
                <span className="caption">第 {biliPage + 1} 页</span>
                <button className="f-btn sm" disabled={(biliPage + 1) * 20 >= biliActionData.total} onClick={() => setBiliPage((p) => p + 1)}>下一页</button>
              </div>
            </div>
            {biliActionData.items.length === 0 ? (
              <div className="caption">暂无 B 站巡看/互动动作流水记录</div>
            ) : (
              <div className="col" style={{ gap: 6 }}>
                {biliActionData.items.map((it, idx) => (
                  <div key={idx} className="row-between" style={{ padding: '8px 10px', borderRadius: 8, background: 'var(--colorNeutralBackground2)' }}>
                    <div>
                      <strong>{it.kind || it.action || it.type || 'action'}</strong>
                      {it.target && <span className="caption" style={{ marginLeft: 8 }}>{it.target}</span>}
                      {(it.summary || it.detail) && <div className="caption">{it.summary || it.detail}</div>}
                    </div>
                    <span className="caption">{(it.ts || it.t || it.at) ? new Date(it.ts || it.t || it.at).toLocaleString() : ''}</span>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="f-card col" style={{ gap: 8 }}>
            <h3 className="f-card-title">B 站专属异常事件（{platformIncidents.length}）</h3>
            {platformIncidents.length === 0 ? (
              <div className="caption">近 14 天暂无 B 站未处理异常</div>
            ) : (
              platformIncidents.map((g, idx) => (
                <div key={idx} className="row-between" style={{ padding: '8px 10px', borderRadius: 8, background: 'var(--colorNeutralBackground2)' }}>
                  <span>{g.code || g.title || g.message || 'B 站异常'}</span>
                  <span className="f-pill warn">{g.count || 1} 次</span>
                </div>
              ))
            )}
          </section>

          <section className="f-card col" style={{ gap: 10 }}>
            <h3 className="f-card-title" style={{ margin: 0 }}>🧠 B 站模型调用思考追踪与人物档案</h3>
            <BotDashboardPanel peerId={peerId} botId={botId} botName={botName} platform="bilibili" initialTab="calls" />
          </section>

          <section className="f-card">
            <div className="f-card-header">
              <h2 className="f-card-title">B 站黑匣子与核心日志流</h2>
              <div className="segmented" role="tablist">
                {allowedLogRoles.map((r) => (
                  <button key={r} role="tab" aria-selected={logRole === r} className={`segmented-btn ${logRole === r ? 'active' : ''}`} onClick={() => setLogRole(r)}>
                    {r.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
            <div className="f-log-box">{logs.length ? logs.join('\n') : '暂无 B 站日志输出'}</div>
          </section>
        </>
      )}

      {subTab === 'dashboard' && platform === 'douyin' && (
        <>
          <section className="f-card col" style={{ gap: 10 }}>
            <div className="f-card-header">
              <div>
                <h2 className="f-card-title">🎵 抖音探活状态与异常诊断</h2>
                <div className="caption">仅展示抖音账号探活结果、候选队列进度与抖音专属黑匣子（不含任何 QQ/OneBot 项）。</div>
              </div>
              <button className="f-btn sm" disabled={busy} onClick={() => runAction('立即探测', () => callPeerRpc(peerId, 'douyin.probe', { botId }))}>立即探活</button>
            </div>
            <div className="grid-3">
              <div className="f-card" style={{ padding: 12, background: 'var(--colorNeutralBackground2)' }}>
                <div className="caption">登录凭证状态</div>
                <div className="metric-val">{douyinInfo?.verified ? '已验真' : (douyinInfo?.saved ? '待核验' : '未登录')}</div>
              </div>
              <div className="f-card" style={{ padding: 12, background: 'var(--colorNeutralBackground2)' }}>
                <div className="caption">候选作品队列</div>
                <div className="metric-val">{douyinQueue.length} 条</div>
              </div>
              <div className="f-card" style={{ padding: 12, background: 'var(--colorNeutralBackground2)' }}>
                <div className="caption">近 14 天抖音异常</div>
                <div className="metric-val">{platformIncidents.length} 组</div>
              </div>
            </div>
          </section>

          <section className="f-card col" style={{ gap: 10 }}>
            <h3 className="f-card-title" style={{ margin: 0 }}>🧠 抖音模型调用追踪与人物档案</h3>
            <BotDashboardPanel peerId={peerId} botId={botId} botName={botName} platform="douyin" initialTab="calls" />
          </section>

          <section className="f-card">
            <div className="f-card-header">
              <h2 className="f-card-title">抖音黑匣子与核心日志流</h2>
              <div className="segmented" role="tablist">
                {allowedLogRoles.map((r) => (
                  <button key={r} role="tab" aria-selected={logRole === r} className={`segmented-btn ${logRole === r ? 'active' : ''}`} onClick={() => setLogRole(r)}>
                    {r.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
            <div className="f-log-box">{logs.length ? logs.join('\n') : '暂无抖音日志输出'}</div>
          </section>
        </>
      )}
    </div>
  );
}
