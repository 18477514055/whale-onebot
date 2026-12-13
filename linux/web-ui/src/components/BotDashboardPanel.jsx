import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { callPeerConsole } from '../api.js';
import MemberDossierPanel from './MemberDossierPanel.jsx';

/**
 * 桌面端 1:1 复现手机端「运行看板」（DashboardHubScreen.java）全部 8 项模块：
 * 1. 总览与体检（实时连接 · 心情精力/PAD三维/调制/生活流 · 今日用量 · 存储 · 亲密度 Top 10）
 * 2. 会话监控（各群与私聊活跃度 + 点击进入单会话最近 20 条调用时间线）
 * 3. 调用明细（20 条分页 + 5 卡详情：概览/注入/推理/用量/触发内容）
 * 4. 待对账与纠偏（待确认解锁 resolve-held + 二次确认重试补发 retry-failed）
 * 5. 异常与主机状态（4 子分面：观测[贴纸/黑话/记忆/身份/试点] · 异常分组[一键归档+详情] · 7天用量 · 技能）
 * 6. 运行控制与实时指标（运行状态 · 主机 · 时间控制 · 人类化 · 健康 + 一键深度体检，不含上游 auto-update）
 * 7. 亲密度与心情（熟人榜 · 查一个人+14类手工事件补记 · 心情与精力+4大快捷调节+心情记录）
 * 8. 好友申请与身份库（认识的人+详情 · 好友申请 · 派发）
 */

const DASH_TABS = [
  { id: 'overview', group: 'obs', icon: '🩺', label: '总览与心情' },
  { id: 'chats', group: 'obs', icon: '💬', label: '会话监控' },
  { id: 'calls', group: 'obs', icon: '🧾', label: '调用与思考追踪' },
  { id: 'dossier', group: 'rel', icon: '🧬', label: '群友人物档案' },
  { id: 'reconcile', group: 'obs', icon: '⚖️', label: '待对账与纠偏' },
  { id: 'ops', group: 'obs', icon: '🛡️', label: '异常与7天用量' },
  { id: 'control', group: 'obs', icon: '🎛️', label: '运行控制与指标' },
  { id: 'intimacy', group: 'rel', icon: '💗', label: '亲密度与心情调节' },
  { id: 'people', group: 'rel', icon: '👥', label: '好友申请' }
];

const EVENT_KINDS = [
  { id: 'praise', label: '夸奖鼓励 (+)' },
  { id: 'care', label: '关心照顾 (+)' },
  { id: 'help', label: '帮忙解决 (+)' },
  { id: 'humor', label: '逗乐互动 (+)' },
  { id: 'deep_talk', label: '走心深聊 (+)' },
  { id: 'defend', label: '维护撑腰 (+)' },
  { id: 'apologize', label: '诚恳道歉 (+)' },
  { id: 'feed', label: '投喂投食 (+)' },
  { id: 'annoy', label: '添堵烦人 (-)' },
  { id: 'ignore', label: '冷落无视 (-)' },
  { id: 'spam', label: '刷屏骚扰 (-)' },
  { id: 'troll', label: '阴阳怪气 (-)' },
  { id: 'insult', label: '出言不逊 (-)' },
  { id: 'harass', label: '恶意纠缠 (-)' }
];

const FIELD_LABELS = {
  hostname: '主机名', platform: '平台', arch: '架构', cpuCount: 'CPU 核数', cpuModel: 'CPU 型号',
  uptimeSec: '运行时长', nodeVersion: 'Node 版本', pid: '进程 PID', rssBytes: '常驻内存',
  heapUsedBytes: '堆内存已用', heapTotalBytes: '堆内存总量', freeMemBytes: '可用内存', totalMemBytes: '总内存',
  timeZone: '时区', localTime: '本地时间', sleeping: '睡眠时段', quietHours: '静默时段',
  enabled: '启用状态', active: '活跃状态', mode: '运行模式', state: '当前状态',
  healthy: '健康状态', ok: '正常', lastCheckAt: '最近体检时间', score: '健康分'
};

function decodeHtml(raw) {
  if (raw == null) return '';
  let s = String(raw);
  for (let i = 0; i < 3; i++) {
    const next = s
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(Number(n)); } catch { return _; } });
    if (next === s) break;
    s = next;
  }
  return s;
}

function ago(ts) {
  const n = Number(ts);
  if (!n || !Number.isFinite(n)) return '—';
  const diff = Math.max(0, Date.now() - (n < 1e12 ? n * 1000 : n));
  if (diff < 60_000) return `${Math.floor(diff / 1000)} 秒前`;
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  return `${Math.floor(diff / 86400_000)} 天前`;
}

function when(ts) {
  const n = Number(ts);
  if (!n || !Number.isFinite(n)) return typeof ts === 'string' && ts ? ts : '—';
  try { return new Date(n < 1e12 ? n * 1000 : n).toLocaleString('zh-CN', { hour12: false }); } catch { return String(ts); }
}

function km(v) {
  const n = Number(v || 0);
  if (!Number.isFinite(n)) return '0';
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtBytes(b) {
  const n = Number(b || 0);
  if (!n || !Number.isFinite(n)) return '0 B';
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function moodTier(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '';
  if (n >= 70) return '很好';
  if (n >= 58) return '不错';
  if (n >= 43) return '一般';
  if (n >= 32) return '偏低';
  return '很差';
}

function chatLabel(key) {
  const s = String(key || '');
  if (!s) return '未知会话';
  if (s.startsWith('group:')) return `群 ${s.slice(6)}`;
  if (s.startsWith('private:')) return `私聊 ${s.slice(8)}`;
  return s;
}

function fmtScalar(key, val) {
  if (val == null || val === '') return '—';
  if (typeof val === 'boolean') return val ? '是' : '否';
  const kl = String(key || '').toLowerCase();
  if (typeof val === 'number') {
    if (kl.endsWith('bytes')) return fmtBytes(val);
    if (kl.endsWith('sec') || kl === 'uptimesec') {
      const d = Math.floor(val / 86400), h = Math.floor((val % 86400) / 3600), m = Math.floor((val % 3600) / 60);
      return d > 0 ? `${d}天 ${h}时 ${m}分` : (h > 0 ? `${h}时 ${m}分` : `${m}分 ${Math.floor(val % 60)}秒`);
    }
    if (kl.endsWith('at') || kl === 'ts' || kl === 'now' || kl === 'time') return when(val);
    if (kl.endsWith('pct') || kl.endsWith('percent') || kl.endsWith('rate')) return `${val}%`;
    if (Math.abs(val) >= 100000) return km(val);
  }
  return decodeHtml(String(val));
}

function extractArray(obj, keys) {
  if (Array.isArray(obj)) return obj;
  if (!obj || typeof obj !== 'object') return [];
  for (const k of keys) {
    if (Array.isArray(obj[k])) return obj[k];
  }
  for (const v of Object.values(obj)) {
    if (Array.isArray(v)) return v;
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      for (const vv of Object.values(v)) {
        if (Array.isArray(vv)) return vv;
      }
    }
  }
  return [];
}

function ProgressBar({ label, value, max = 100, rightText = '', tone = 'accent' }) {
  const pct = Math.max(0, Math.min(100, (Number(value || 0) / max) * 100));
  const bg = tone === 'ok' ? 'var(--statusOkFg)' : (tone === 'warn' ? 'var(--statusWarnFg)' : 'var(--colorBrandForeground1)');
  return (
    <div className="col" style={{ gap: 4 }}>
      <div className="row-between">
        <span className="caption">{label}</span>
        <span className="caption" style={{ fontWeight: 600 }}>{rightText || `${Math.round(Number(value || 0))}`}</span>
      </div>
      <div style={{ height: 7, borderRadius: 99, background: 'var(--colorNeutralBackground3, rgba(128,128,128,0.18))', overflow: 'hidden' }}>
        <div style={{ width: `${pct}%`, height: '100%', background: bg, borderRadius: 99, transition: 'width 0.25s ease' }} />
      </div>
    </div>
  );
}

function ScalarGrid({ data, title, badge }) {
  if (!data || typeof data !== 'object') return null;
  const entries = [];
  for (const [k, v] of Object.entries(data)) {
    if (v == null || typeof v === 'object') continue;
    entries.push([k, v]);
  }
  // 附带展平一层常见子对象（如 mem/disk/global/health）
  for (const subKey of ['global', 'health', 'mem', 'disk', 'process']) {
    if (data[subKey] && typeof data[subKey] === 'object' && !Array.isArray(data[subKey])) {
      for (const [sk, sv] of Object.entries(data[subKey])) {
        if (sv == null || typeof sv === 'object') continue;
        entries.push([`${subKey}.${sk}`, sv]);
      }
    }
  }
  if (!entries.length) return null;
  return (
    <section className="f-card col" style={{ gap: 6 }}>
      <div className="row-between">
        <h3 className="f-card-title" style={{ margin: 0 }}>{title}</h3>
        {badge && <span className="f-pill">{badge}</span>}
      </div>
      <div className="grid-2" style={{ gap: 8 }}>
        {entries.slice(0, 20).map(([k, v]) => {
          const shortK = k.includes('.') ? k.split('.').pop() : k;
          return (
            <div key={k} className="f-list-row" style={{ padding: '4px 0' }}>
              <span className="caption">{FIELD_LABELS[shortK] || k}</span>
              <strong style={{ fontSize: 12, textAlign: 'right' }}>{fmtScalar(shortK, v)}</strong>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export default function BotDashboardPanel({ peerId = 'local', botId = '', botName = '', platform = 'all', initialTab = 'overview' }) {
  const isQqScope = platform === 'all' || platform === 'qq';
  const visibleTabs = useMemo(
    () => (isQqScope ? DASH_TABS : DASH_TABS.filter((t) => t.id !== 'reconcile' && t.id !== 'people')),
    [isQqScope]
  );
  const [tab, setTab] = useState(initialTab);
  useEffect(() => {
    if (!visibleTabs.some((t) => t.id === tab)) setTab('overview');
  }, [visibleTabs, tab]);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');
  const [fetchedAt, setFetchedAt] = useState(0);

  // 1. 总览与体检
  const [statusData, setStatusData] = useState(null);
  const [moodData, setMoodData] = useState(null);
  const [intimacyTop, setIntimacyTop] = useState([]);
  const [lifeStream, setLifeStream] = useState(null);

  // 2. 会话监控
  const [chats, setChats] = useState([]);
  const [selectedChat, setSelectedChat] = useState(null);
  const [chatSessions, setChatSessions] = useState([]);
  const [chatMembers, setChatMembers] = useState([]);

  // 3. 调用明细与深度思考追踪
  const [callsPage, setCallsPage] = useState({ offset: 0, nextOffset: 0, hasMore: false, sessions: [] });
  const [selectedCall, setSelectedCall] = useState(null);
  const [selectedCallFull, setSelectedCallFull] = useState(null);
  const [callLoading, setCallLoading] = useState(false);
  const [callInspectTab, setCallInspectTab] = useState('overview'); // overview | input | thinking | tools | json
  const [liveActivity, setLiveActivity] = useState('');
  const [learningBatches, setLearningBatches] = useState([]);
  const [forgetKind, setForgetKind] = useState('time-range');
  const [forgetArg, setForgetArg] = useState('24');
  const [forgetRes, setForgetRes] = useState(null);

  // 3b. 群友人物档案直达目标
  const [dossierActorId, setDossierActorId] = useState('');

  // 4. 待对账
  const [reconcileNote, setReconcileNote] = useState('');

  // 5. 异常与主机状态（4 子分面）
  const [opsSub, setOpsSub] = useState('obs'); // 'obs' | 'incidents' | 'usage' | 'skills'
  const [assetsOverview, setAssetsOverview] = useState(null);
  const [pilots, setPilots] = useState({});
  const [incidentsData, setIncidentsData] = useState(null);
  const [selectedIncident, setSelectedIncident] = useState(null);
  const [usageBreakdown, setUsageBreakdown] = useState(null);
  const [skillsList, setSkillsList] = useState([]);

  // 6. 运行控制与实时指标
  const [controlData, setControlData] = useState({});

  // 7. 亲密度与心情（3 子分面）
  const [intSub, setIntSub] = useState('rank'); // 'rank' | 'person' | 'mood'
  const [intimacyList, setIntimacyList] = useState([]);
  const [personQuery, setPersonQuery] = useState('');
  const [personData, setPersonData] = useState(null);
  const [eventKind, setEventKind] = useState('praise');
  const [eventNote, setEventNote] = useState('');
  const [moodLogs, setMoodLogs] = useState([]);
  const [customMood, setCustomMood] = useState(60);
  const [customEnergy, setCustomEnergy] = useState(75);

  // 8. 好友申请与身份库（3 子分面）
  const [peopleSub, setPeopleSub] = useState('known'); // 'known' | 'requests' | 'proposals'
  const [peopleKnown, setPeopleKnown] = useState([]);
  const [selectedPerson, setSelectedPerson] = useState(null);
  const [friendRequests, setFriendRequests] = useState([]);
  const [friendProposals, setFriendProposals] = useState([]);

  const notify = (m) => {
    setToast(m);
    setTimeout(() => setToast((cur) => (cur === m ? '' : cur)), 4500);
  };

  const q = botId ? `botId=${encodeURIComponent(botId)}` : '';
  const apiPath = useCallback((base, extra = '') => {
    const parts = [q, extra].filter(Boolean).join('&');
    return parts ? `${base}?${parts}` : base;
  }, [q]);

  const callGet = useCallback((base, extra = '') => callPeerConsole(peerId, apiPath(base, extra)), [peerId, apiPath]);
  const callPost = useCallback((base, body = {}) => callPeerConsole(peerId, apiPath(base), {
    method: 'POST',
    body: JSON.stringify(body)
  }), [peerId, apiPath]);

  const loadTab = useCallback(async (targetTab = tab, opts = {}) => {
    setBusy(true);
    try {
      if (targetTab === 'overview') {
        const [st, md, it, ls] = await Promise.allSettled([
          callGet('api/status'),
          callGet('api/local/mood/overview'),
          callGet('api/local/intimacy/list', 'limit=10'),
          callGet('api/local/life-stream')
        ]);
        if (st.status === 'fulfilled') setStatusData(st.value);
        if (md.status === 'fulfilled') setMoodData(md.value);
        if (it.status === 'fulfilled') setIntimacyTop(Array.isArray(it.value?.rows) ? it.value.rows : []);
        if (ls.status === 'fulfilled') setLifeStream(ls.value);
      } else if (targetTab === 'chats' || targetTab === 'reconcile') {
        const res = await callGet('api/chats');
        setChats(Array.isArray(res?.chats) ? res.chats : (Array.isArray(res) ? res : []));
      } else if (targetTab === 'calls') {
        const off = Number(opts.offset ?? callsPage.offset ?? 0);
        const platParam = platform && platform !== 'all' ? `&platform=${encodeURIComponent(platform)}` : '';
        const res = await callGet('api/sessions', `limit=20&offset=${off}${platParam}`);
        const list = Array.isArray(res?.sessions) ? res.sessions : (Array.isArray(res?.items) ? res.items : []);
        const running = list.find((x) => x.status === 'running' || x.status === 'waiting');
        setLiveActivity(running ? `${chatLabel(running.chatKey)} · ${running.activity || '正在思考与处理…'}` : '');
        setCallsPage({
          offset: Number(res?.offset ?? off),
          nextOffset: Number(res?.nextOffset ?? off + 20),
          hasMore: Boolean(res?.hasMore),
          sessions: list
        });
      } else if (targetTab === 'ops') {
        const sub = opts.opsSub || opsSub;
        if (sub === 'obs') {
          const [ov, idp, slp, inp, lb] = await Promise.allSettled([
            callGet('api/assets/overview'),
            callGet('api/identity-pilot/status'),
            callGet('api/slang-pilot/status'),
            callGet('api/incident-pilot/status'),
            callGet('api/learning/batches', 'limit=20')
          ]);
          if (ov.status === 'fulfilled') setAssetsOverview(ov.value);
          if (lb.status === 'fulfilled') setLearningBatches(Array.isArray(lb.value?.batches) ? lb.value.batches : []);
          setPilots({
            identity: idp.status === 'fulfilled' ? idp.value : null,
            slang: slp.status === 'fulfilled' ? slp.value : null,
            incident: inp.status === 'fulfilled' ? inp.value : null
          });
        } else if (sub === 'incidents') {
          const platParam = platform && platform !== 'all' ? `&platform=${encodeURIComponent(platform)}` : '';
          setIncidentsData(await callGet('api/incidents/grouped', `days=14&limit=40&state=open${platParam}`));
        } else if (sub === 'usage') {
          setUsageBreakdown(await callGet('api/usage/breakdown', 'range=7'));
        } else if (sub === 'skills') {
          const sk = await callGet('api/skills');
          setSkillsList(Array.isArray(sk?.skills) ? sk.skills : []);
        }
      } else if (targetTab === 'control') {
        const [st, host, tc, hm, hl] = await Promise.allSettled([
          callGet('api/status'),
          callGet('api/host'),
          callGet('api/time-control/status'),
          callGet('api/humanize/state'),
          callGet('api/health')
        ]);
        setControlData({
          status: st.status === 'fulfilled' ? st.value : null,
          host: host.status === 'fulfilled' ? host.value : null,
          timeControl: tc.status === 'fulfilled' ? tc.value : null,
          humanize: hm.status === 'fulfilled' ? hm.value : null,
          health: hl.status === 'fulfilled' ? hl.value : null
        });
      } else if (targetTab === 'intimacy') {
        const sub = opts.intSub || intSub;
        if (sub === 'rank') {
          const r = await callGet('api/local/intimacy/list', 'limit=30');
          setIntimacyList(Array.isArray(r?.rows) ? r.rows : []);
        } else if (sub === 'mood') {
          const [md, ml, ls] = await Promise.allSettled([
            callGet('api/local/mood/overview'),
            callGet('api/local/mood/log', 'limit=30'),
            callGet('api/local/life-stream')
          ]);
          if (md.status === 'fulfilled') {
            setMoodData(md.value);
            if (md.value?.global?.mood != null) setCustomMood(Math.round(Number(md.value.global.mood)));
            if (md.value?.global?.energy != null) setCustomEnergy(Math.round(Number(md.value.global.energy)));
          }
          if (ml.status === 'fulfilled') setMoodLogs(Array.isArray(ml.value?.rows) ? ml.value.rows : []);
          if (ls.status === 'fulfilled') setLifeStream(ls.value);
        }
      } else if (targetTab === 'people') {
        const sub = opts.peopleSub || peopleSub;
        if (sub === 'known') {
          const r = await callGet('api/identity-pilot/people', 'limit=50');
          setPeopleKnown(Array.isArray(r?.people) ? r.people : extractArray(r, ['people', 'rows', 'items']));
        } else if (sub === 'requests') {
          const r = await callGet('api/identity-pilot/incoming-friend-requests', 'limit=50');
          setFriendRequests(extractArray(r, ['requests', 'proposals', 'opportunities', 'data', 'items', 'rows']));
        } else if (sub === 'proposals') {
          let r = await callGet('api/identity-pilot/friend-proposals', 'limit=50').catch(() => null);
          let list = extractArray(r, ['proposals', 'opportunities', 'requests', 'data', 'items', 'rows']);
          if (!list.length) {
            r = await callGet('api/identity-pilot/friend-opportunities', 'limit=50').catch(() => null);
            list = extractArray(r, ['opportunities', 'proposals', 'requests', 'data', 'items', 'rows']);
          }
          setFriendProposals(list);
        }
      }
      setFetchedAt(Date.now());
    } catch (err) {
      notify(`读取看板数据失败（请确认核心已运行）：${err.message}`);
    } finally {
      setBusy(false);
    }
  }, [tab, opsSub, intSub, peopleSub, callsPage.offset, callGet]);

  useEffect(() => {
    loadTab(tab);
  }, [tab, opsSub, intSub, peopleSub, peerId, botId]);

  const openChatTimeline = async (chat) => {
    setSelectedChat(chat);
    setChatSessions([]);
    setChatMembers([]);
    const key = chat.key || chat.chatKey || '';
    try {
      const [sesRes, memRes] = await Promise.allSettled([
        callGet('api/sessions', `limit=20&chatKey=${encodeURIComponent(key)}`),
        callGet('api/local/people/directory', `chatKey=${encodeURIComponent(key)}&limit=25`)
      ]);
      if (sesRes.status === 'fulfilled') setChatSessions(Array.isArray(sesRes.value?.sessions) ? sesRes.value.sessions : []);
      if (memRes.status === 'fulfilled') setChatMembers(Array.isArray(memRes.value?.rows) ? memRes.value.rows : []);
    } catch (err) {
      notify(`读取会话调用记录失败：${err.message}`);
    }
  };

  const openDeepCall = async (summary) => {
    setSelectedCall(summary);
    setSelectedCallFull(null);
    setCallInspectTab('overview');
    if (!summary?.id) return;
    setCallLoading(true);
    try {
      const full = await callGet(`api/sessions/${encodeURIComponent(summary.id)}`);
      setSelectedCallFull(full || summary);
    } catch {
      setSelectedCallFull(summary);
    } finally {
      setCallLoading(false);
    }
  };

  const openPersonDossier = (actorId) => {
    setDossierActorId(String(actorId || ''));
    setTab('dossier');
  };

  const queryPerson = async (uinRaw) => {
    const uin = String(uinRaw ?? personQuery).trim();
    if (!uin) return;
    setPersonQuery(uin);
    setIntSub('person');
    setBusy(true);
    try {
      const res = await callGet('api/local/intimacy/person', `uin=${encodeURIComponent(uin)}`);
      if (res?.ok === false) {
        setPersonData(null);
        notify('这个人还没有互动记录');
      } else {
        setPersonData(res);
      }
    } catch (err) {
      notify(`查询失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const submitIntimacyEvent = async () => {
    const uin = personQuery.trim();
    if (!uin) return;
    const chatKey = uin.includes(':') ? uin.replace(':', ':private:') : `private:${uin}`;
    setBusy(true);
    try {
      await callPost('api/local/intimacy/event', { uin, chatKey, kind: eventKind, note: eventNote.trim() });
      setEventNote('');
      notify('已补记互动事件');
      await queryPerson(uin);
    } catch (err) {
      notify(`补记失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const doMoodNudge = async (dMood, dEnergy, note) => {
    setBusy(true);
    try {
      await callPost('api/local/mood/nudge', { dMood, dEnergy, note });
      notify(`已执行：${note}`);
      await loadTab('intimacy', { intSub: 'mood' });
    } catch (err) {
      notify(`调节失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const doMoodSet = async (mood, energy, label) => {
    setBusy(true);
    try {
      await callPost('api/local/mood/set', { mood: Number(mood), energy: Number(energy), by: 'desktop' });
      notify(`已设置：${label}`);
      await loadTab('intimacy', { intSub: 'mood' });
    } catch (err) {
      notify(`设置失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const reconcileChatAction = async (chat, action) => {
    const rawKey = String(chat.key || chat.chatKey || '');
    const colon = rawKey.indexOf(':');
    const pathKey = colon > 0 ? `${rawKey.slice(0, colon)}_${rawKey.slice(colon + 1)}` : `group_${rawKey}`;
    if (action === 'retry-failed') {
      const ok = window.confirm(`确认重试补发「${decodeHtml(chat.chatName || chatLabel(rawKey))}」中的 ${chat.failed || 0} 条失败消息？可能造成补发刷屏，过时消息建议改点「解锁（不重发）」。`);
      if (!ok) return;
    }
    setBusy(true);
    try {
      const res = await callPost(`api/chats/${encodeURIComponent(pathKey)}/${action}`, { confirm: true });
      setReconcileNote(`${action === 'resolve-held' ? '已解锁' : '已触发重试补发'} ${res?.count ?? 0} 条`);
      await loadTab('reconcile');
    } catch (err) {
      setReconcileNote(`操作失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const bulkArchiveIncidents = async (group = null, action = 'acknowledge') => {
    setBusy(true);
    try {
      const payload = group
        ? {
            action,
            fromState: 'open',
            ids: Array.isArray(group.incidentIds) ? group.incidentIds : (group.id ? [group.id] : undefined),
            semanticCode: group.semanticCode || undefined,
            resolution: action === 'resolve' ? '桌面看板标记解决' : '桌面看板确认归档'
          }
        : { action: 'acknowledge', fromState: 'open', resolution: '看板一键归档堆积' };
      await callPost('api/incidents/bulk-transition', payload);
      notify(action === 'resolve' ? '已标记解决' : '已归档确认');
      await loadTab('ops', { opsSub: 'incidents' });
    } catch (err) {
      notify(`处置失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const runHealthCheck = async () => {
    setBusy(true);
    try {
      await callPost('api/health/check', {});
      notify('深度体检已完成');
      await loadTab('control');
    } catch (err) {
      notify(`深度体检失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  // 待对账过滤排序
  const reconcileRows = chats
    .filter((c) => Number(c.held || 0) > 0 || Number(c.failed || 0) > 0)
    .sort((a, b) => (Number(b.held || 0) - Number(a.held || 0)) || (Number(b.failed || 0) - Number(a.failed || 0)) || (Number(b.lastTs || 0) - Number(a.lastTs || 0)));

  return (
    <div className="col" style={{ gap: 12 }}>
      {/* 顶部 8 大分面导航（1:1 对齐手机「运行看板」全部 8 项） */}
      <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
          {visibleTabs.map((t) => (
            <button
              key={t.id}
              className={`f-btn sm ${tab === t.id ? 'primary' : ''}`}
              onClick={() => { setSelectedChat(null); setSelectedCall(null); setTab(t.id); }}
            >
              {t.icon} {t.label}
            </button>
          ))}
        </div>
        <div className="row" style={{ gap: 8 }}>
          {fetchedAt > 0 && <span className="caption">更新于 {ago(fetchedAt)}</span>}
          <button className="f-btn sm" disabled={busy} onClick={() => loadTab(tab)}>
            {busy ? '读取中…' : '↻ 刷新'}
          </button>
        </div>
      </div>

      {toast && <div className="f-card accent-border" style={{ padding: '8px 12px' }}>{toast}</div>}

      {/* ================== 1. 总览与体检 ================== */}
      {tab === 'overview' && (
        <div className="col" style={{ gap: 12 }}>
          <div className="grid-2" style={{ gap: 12 }}>
            {/* 卡 1：实时状态 */}
            <section className="f-card col" style={{ gap: 6 }}>
              <div className="row-between">
                <h3 className="f-card-title" style={{ margin: 0 }}>{isQqScope ? '📡 实时连接与编排' : '📡 机器人核心编排'}</h3>
                {isQqScope ? (
                  <span className={`f-pill ${statusData?.onebot?.connected && (statusData?.onebot?.self?.userId || statusData?.onebot?.self?.user_id) ? 'ok' : 'warn'}`}>
                    {statusData?.onebot?.connected
                      ? ((statusData?.onebot?.self?.userId || statusData?.onebot?.self?.user_id) ? 'OneBot 在线' : '已连未验身 / 鉴权异常')
                      : 'OneBot 离线'}
                  </span>
                ) : (
                  <span className={`f-pill ${statusData?.paused ? 'warn' : 'ok'}`}>
                    {statusData?.paused ? '已暂停' : '运行中'}
                  </span>
                )}
              </div>
              {isQqScope && (
                <>
                  <div className="f-list-row" style={{ padding: '4px 0' }}>
                    <span className="caption">OneBot 连接</span>
                    <strong>
                      {statusData?.onebot?.connected
                        ? ((statusData?.onebot?.self?.userId || statusData?.onebot?.self?.user_id)
                          ? `已连接并验身 (${statusData.onebot.self.userId || statusData.onebot.self.user_id})`
                          : (statusData?.onebot?.error || 'WS 已连但身份未验身（请查令牌或 QQ 登录）'))
                        : (statusData?.onebot?.error || '未连接')}
                    </strong>
                  </div>
                  <div className="f-list-row" style={{ padding: '4px 0' }}><span className="caption">最近心跳 / 事件</span><strong>{ago(statusData?.onebot?.lastHeartbeatAt)} · {ago(statusData?.onebot?.lastEventAt)}</strong></div>
                </>
              )}
              <div className="f-list-row" style={{ padding: '4px 0' }}><span className="caption">当前主模型</span><strong className="mono">{statusData?.orchestrator?.model || '—'}</strong></div>
              <div className="f-list-row" style={{ padding: '4px 0' }}><span className="caption">进行中 / 活跃会话</span><strong>{Array.isArray(statusData?.orchestrator?.running) ? statusData.orchestrator.running.length : (statusData?.orchestrator?.running ?? 0)} / {Array.isArray(statusData?.orchestrator?.activeSessions) ? statusData.orchestrator.activeSessions.length : (statusData?.orchestrator?.activeSessions ?? 0)}</strong></div>
              <div className="f-list-row" style={{ padding: '4px 0' }}><span className="caption">编排模式</span><strong>{statusData?.paused ? '已暂停' : (statusData?.orchestrator?.mode || 'active')}</strong></div>
            </section>

            {/* 卡 3 + 卡 4：今日用量与存储 */}
            <section className="f-card col" style={{ gap: 6 }}>
              <div className="row-between">
                <h3 className="f-card-title" style={{ margin: 0 }}>💰 今日用量与存储</h3>
                <span className="f-pill">{statusData?.usage?.dayKey || '今日'}</span>
              </div>
              <div className="f-list-row" style={{ padding: '4px 0' }}><span className="caption">总 Token（上行 / 下行）</span><strong>{km(statusData?.usage?.totalTokens ?? statusData?.usage?.todayTokens)}（{km(statusData?.usage?.promptTokens)} / {km(statusData?.usage?.completionTokens)}）</strong></div>
              <div className="f-list-row" style={{ padding: '4px 0' }}>
                <span className="caption">缓存命中 / 复用</span>
                <strong>
                  {Math.round((Number(statusData?.cacheHitRate ?? (Number(statusData?.usage?.cacheHitRate || 0) / 100))) * 100)}% · {km(statusData?.usage?.cachedTokens)}
                </strong>
              </div>
              <div className="f-list-row" style={{ padding: '4px 0' }}><span className="caption">调用次数 / 估算花费</span><strong>{statusData?.usage?.runs ?? 0} 次 · ¥{Number(statusData?.usage?.estimatedYuan ?? statusData?.usage?.todayYuan ?? 0).toFixed(2)}{statusData?.budget?.enabled ? ` / 预算 ¥${statusData.budget.limitYuan}` : ''}</strong></div>
              <div className="f-list-row" style={{ padding: '4px 0' }}><span className="caption">数据存储（文件数）</span><strong>{fmtBytes(statusData?.storage?.bytes)}（{statusData?.storage?.files ?? 0} 个 · 上限 {fmtBytes(statusData?.storage?.maxTotalBytes)}）</strong></div>
              <div className="f-list-row" style={{ padding: '4px 0' }}><span className="caption">运行端核心版本</span><strong className="mono">{statusData?.version ? `v${statusData.version}` : '—'}</strong></div>
            </section>
          </div>

          {/* 卡 2：心情 / 精力 / PAD 三维 / 生效调制 / 生活流 */}
          <section className="f-card col" style={{ gap: 10 }}>
            <div className="row-between">
              <h3 className="f-card-title" style={{ margin: 0 }}>🎭 心情 / 精力 / PAD 三维状态与生活流</h3>
              {moodData?.pad?.quadrant?.label && <span className="f-pill ok">{moodData.pad.quadrant.label}</span>}
            </div>
            {moodData?.global ? (
              <div className="grid-2" style={{ gap: 14 }}>
                <div className="col" style={{ gap: 8 }}>
                  <ProgressBar
                    label="全局心情"
                    value={moodData.global.mood}
                    rightText={`${Math.round(Number(moodData.global.mood || 0))} · ${moodData.global.sleeping ? '睡觉中' : moodTier(moodData.global.mood)}`}
                    tone="ok"
                  />
                  <ProgressBar
                    label="全局精力"
                    value={moodData.global.energy}
                    rightText={`${Math.round(Number(moodData.global.energy || 0))} / 100`}
                  />
                  {moodData.pad?.socialBattery != null && (
                    <ProgressBar
                      label="社交电量"
                      value={moodData.pad.socialBattery}
                      rightText={`${Math.round(Number(moodData.pad.socialBattery))}% · 困意 ${Math.round(Number(moodData.pad.sleepPressure || 0))}%`}
                      tone="warn"
                    />
                  )}
                </div>
                <div className="col" style={{ gap: 8 }}>
                  {moodData.pad?.p != null && (
                    <>
                      <ProgressBar label="愉悦度 P (-1~+1)" value={(Number(moodData.pad.p) + 1) * 50} rightText={`${Number(moodData.pad.p) >= 0 ? '+' : ''}${Number(moodData.pad.p).toFixed(2)}`} />
                      <ProgressBar label="唤醒度 A (-1~+1)" value={(Number(moodData.pad.a) + 1) * 50} rightText={`${Number(moodData.pad.a) >= 0 ? '+' : ''}${Number(moodData.pad.a).toFixed(2)}`} />
                      <ProgressBar label="掌控感 D (-1~+1)" value={(Number(moodData.pad.d) + 1) * 50} rightText={`${Number(moodData.pad.d) >= 0 ? '+' : ''}${Number(moodData.pad.d).toFixed(2)}`} />
                    </>
                  )}
                </div>
              </div>
            ) : <div className="caption">暂未获取到心情状态数据。</div>}

            {moodData?.modulation?.maxBubbles != null && (
              <div className="caption">
                <strong>生效表达调制：</strong>
                气泡 ≤ {moodData.modulation.maxBubbles} · 字数 ≤ {moodData.modulation.maxChars} · 节奏 ×{Number(moodData.modulation.delayScale || 1).toFixed(2)} · 温度 {Number(moodData.modulation.tempDelta || 0) >= 0 ? '+' : ''}{Number(moodData.modulation.tempDelta || 0).toFixed(2)}
                {isQqScope && Number(moodData.modulation.participationFactor ?? 1) < 0.99 ? ` · 群插话 ×${Math.round(Number(moodData.modulation.participationFactor) * 100)}%` : ''}
              </div>
            )}
            {lifeStream?.slice && (
              <div className="f-card" style={{ padding: '8px 12px', background: 'var(--colorNeutralBackground2)' }}>
                <span className="caption"><strong>此刻生活流：</strong>{decodeHtml(lifeStream.slice)}</span>
              </div>
            )}
          </section>

          {/* 卡 5：亲密度 Top 10 */}
          <section className="f-card col" style={{ gap: 6 }}>
            <div className="row-between">
              <h3 className="f-card-title" style={{ margin: 0 }}>💗 亲密度 Top 10 熟人榜</h3>
              <button className="f-btn sm" onClick={() => setTab('intimacy')}>查看完整榜单与调节 →</button>
            </div>
            {intimacyTop.length === 0 ? (
              <div className="caption">暂无亲密度互动记录。</div>
            ) : (
              <div className="grid-2" style={{ gap: 8 }}>
                {intimacyTop.slice(0, 10).map((r, i) => (
                  <button
                    key={r.uin || i}
                    className="f-list-row"
                    style={{ padding: '4px 0', background: 'transparent', border: 'none', textAlign: 'left', cursor: 'pointer', width: '100%' }}
                    onClick={() => openPersonDossier(r.uin)}
                    title="点击直达 TA 的群友人物档案"
                  >
                    <div>
                      <strong>#{i + 1} {decodeHtml(r.displayName || r.uin)}</strong>
                      <div className="caption">{r.uin} · {r.tier || r.relationshipState || '熟人'} · {r.messageCount ?? 0} 句</div>
                    </div>
                    <span className="f-pill ok">{Math.round(Number(r.score || 0))} 分 →</span>
                  </button>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {/* ================== 2. 会话监控 ================== */}
      {tab === 'chats' && (
        selectedChat ? (
          <section className="f-card col" style={{ gap: 10 }}>
            <div className="row-between">
              <div>
                <h3 className="f-card-title" style={{ margin: 0 }}>
                  💬 {decodeHtml(selectedChat.chatName || chatLabel(selectedChat.key || selectedChat.chatKey))} · 最近调用时间线（{chatSessions.length}）
                </h3>
              </div>
              <button className="f-btn sm" onClick={() => setSelectedChat(null)}>← 返回会话列表</button>
            </div>
            {chatSessions.length === 0 ? (
              <div className="caption">该会话暂无调用记录。</div>
            ) : chatSessions.map((s, idx) => (
              <button
                key={s.id || idx}
                className="f-list-row row-between"
                style={{ gap: 10, width: '100%', background: 'transparent', border: 'none', textAlign: 'left', cursor: 'pointer' }}
                onClick={() => { setTab('calls'); openDeepCall(s); }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <strong>{String(s.status || '').split('.')[0] || 'completed'}</strong>
                  <div className="caption">{decodeHtml(String(s.trigger || '').slice(0, 80))}{s.outcome?.finishReason ? ` → ${s.outcome.finishReason}` : ''}</div>
                </div>
                <span className="caption mono">{when(s.startedAt)} · {s.rounds ?? 1} 轮 · {s.model || '—'} →</span>
              </button>
            ))}
            {chatMembers.length > 0 && (
              <div className="col" style={{ gap: 6, marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--colorNeutralStroke2)' }}>
                <strong style={{ fontSize: 13 }}>🧬 本会话活跃群友（点此直达人物档案）</strong>
                <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  {chatMembers.map((m) => (
                    <button key={m.actorId} className="f-btn sm subtle" onClick={() => openPersonDossier(m.actorId)}>
                      {m.note || m.displayName || m.actorId} ({Math.round(Number(m.score || 0))}分 · {m.impressionCount}印象)
                    </button>
                  ))}
                </div>
              </div>
            )}
          </section>
        ) : (
          <section className="f-card col" style={{ gap: 8 }}>
            <div className="row-between">
              <h3 className="f-card-title" style={{ margin: 0 }}>💬 会话监控（{chats.length} 个会话 · 未读 {chats.reduce((a, c) => a + Number(c.unread || 0), 0)}）</h3>
            </div>
            {chats.length === 0 ? (
              <div className="caption">暂无活跃群聊或私聊会话记录。</div>
            ) : chats.map((c, idx) => (
              <button
                key={c.key || c.chatKey || idx}
                className="f-list-row row-between"
                style={{ width: '100%', background: 'transparent', border: 'none', textAlign: 'left', cursor: 'pointer' }}
                onClick={() => openChatTimeline(c)}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="row" style={{ gap: 6, alignItems: 'center' }}>
                    <strong>{decodeHtml(c.chatName || chatLabel(c.key || c.chatKey))}</strong>
                    {c.lastDecision?.reason && (
                      <span className="f-pill warn" title="最近一次唤醒/未回复原因">决策: {String(c.lastDecision.reason).slice(0, 22)}</span>
                    )}
                  </div>
                  <div className="caption">
                    共 {c.total ?? 0} 条
                    {Number(c.unread || 0) > 0 ? ` · 未读 ${c.unread}` : ''}
                    {Number(c.failed || 0) > 0 ? ` · 失败 ${c.failed}` : ''}
                    {c.lastText ? ` · ${decodeHtml(String(c.lastText).slice(0, 40))}` : ''}
                  </div>
                </div>
                <span className="caption">{ago(c.lastTs)} →</span>
              </button>
            ))}
          </section>
        )
      )}

      {/* ================== 3. 调用与深度思考追踪 ================== */}
      {tab === 'calls' && (
        selectedCall ? (() => {
          const detail = selectedCallFull || selectedCall;
          const callsArr = Array.isArray(detail.callUsage) ? detail.callUsage : [];
          const msgs = Array.isArray(detail.messages) ? detail.messages : [];
          const sentArr = Array.isArray(detail.sent) ? detail.sent : [];
          const thinkingTurns = msgs
            .filter((m) => m.role === 'assistant' && (m.reasoning_content || m.reasoning || m.content))
            .map((m, idx) => ({
              idx: idx + 1,
              reasoning: String(m.reasoning_content || m.reasoning || ''),
              content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')
            }));
          const toolSteps = [];
          for (const m of msgs) {
            if (Array.isArray(m.tool_calls)) {
              for (const tc of m.tool_calls) {
                toolSteps.push({ kind: 'call', name: tc.function?.name || tc.name || 'tool', body: tc.function?.arguments || '' });
              }
            }
            if (m.role === 'tool') {
              toolSteps.push({ kind: 'result', name: m.name || 'tool', body: typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '') });
            }
          }
          const rawJsonStr = JSON.stringify(detail, null, 2);
          return (
            <div className="col" style={{ gap: 12 }}>
              <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <h3 style={{ margin: 0 }}>🧾 深度调用追踪 · {decodeHtml(chatLabel(detail.chatKey))}</h3>
                  <div className="caption">
                    平台：{detail.platform || 'qq'} · 状态：{detail.status} · 模型：{detail.model || '—'} · 耗时 {detail.durationMs ? `${(detail.durationMs / 1000).toFixed(1)}s` : '—'}
                  </div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <button
                    className="f-btn sm"
                    onClick={() => {
                      navigator.clipboard?.writeText(rawJsonStr);
                      notify('已复制完整原始 JSON 到剪贴板');
                    }}
                  >
                    📋 复制原始 JSON
                  </button>
                  <button className="f-btn sm" onClick={() => { setSelectedCall(null); setSelectedCallFull(null); }}>← 返回列表</button>
                </div>
              </div>

              {callLoading && <div className="caption">正在加载完整留档（含完整输入、思考链与工具流）…</div>}

              <div className="segmented" role="tablist" style={{ alignSelf: 'flex-start' }}>
                {[
                  { id: 'overview', label: `概览与逐轮 Token (${callsArr.length})` },
                  { id: 'input', label: '完整输入与上下文' },
                  { id: 'thinking', label: `思考过程 (${thinkingTurns.length})` },
                  { id: 'tools', label: `工具与发信 (${toolSteps.length}/${sentArr.length})` },
                  { id: 'json', label: '原始 JSON' }
                ].map((it) => (
                  <button key={it.id} role="tab" aria-selected={callInspectTab === it.id} className={`segmented-btn ${callInspectTab === it.id ? 'active' : ''}`} onClick={() => setCallInspectTab(it.id)}>
                    {it.label}
                  </button>
                ))}
              </div>

              {callInspectTab === 'overview' && (
                <div className="col" style={{ gap: 12 }}>
                  <div className="grid-2" style={{ gap: 12 }}>
                    <ScalarGrid title="1. 概览" data={{ platform: detail.platform || 'qq', chatKey: chatLabel(detail.chatKey), status: detail.status, startedAt: detail.startedAt, endedAt: detail.endedAt, model: detail.model, vendor: detail.vendor }} />
                    <ScalarGrid title="2. 注入与触发" data={{ persona: detail.persona, triggerKind: detail.triggerKind, triggerReason: detail.triggerReason, contextTier: detail.contextTier, promptChars: detail.promptChars, conversationMode: detail.conversationMode }} />
                  </div>
                  <ScalarGrid title="3. Token 汇总" data={typeof detail.usage === 'object' ? detail.usage : { usage: detail.usage }} />
                  {callsArr.length > 0 && (
                    <section className="f-card col" style={{ gap: 6 }}>
                      <h3 className="f-card-title" style={{ margin: 0 }}>4. 逐轮 Token 与耗时表</h3>
                      {callsArr.map((cu, i) => (
                        <div key={i} className="f-list-row row-between">
                          <strong>第 {cu.round ?? i + 1} 轮 · {cu.model || detail.model || '—'}</strong>
                          <span className="caption mono">
                            入 {km(cu.promptTokens)} / 出 {km(cu.completionTokens)}
                            {cu.cachedTokens ? ` · 缓存 ${km(cu.cachedTokens)}` : ''}
                            {cu.durationMs ? ` · ${(cu.durationMs / 1000).toFixed(2)}s` : ''}
                          </span>
                        </div>
                      ))}
                    </section>
                  )}
                  <section className="f-card col" style={{ gap: 6 }}>
                    <h3 className="f-card-title" style={{ margin: 0 }}>5. 触发内容</h3>
                    <div style={{ whiteSpace: 'pre-wrap', fontSize: 13 }}>{decodeHtml(detail.triggerText || detail.triggerSummary || detail.trigger || '（空）')}</div>
                  </section>
                </div>
              )}

              {callInspectTab === 'input' && (
                <div className="col" style={{ gap: 12 }}>
                  {Array.isArray(detail.inputTools) && detail.inputTools.length > 0 && (
                    <section className="f-card col" style={{ gap: 6 }}>
                      <h3 className="f-card-title" style={{ margin: 0 }}>可用工具声明 ({detail.inputTools.length})</h3>
                      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                        {detail.inputTools.map((tl, i) => (
                          <span key={i} className="f-pill mono">{tl.function?.name || tl.name || 'tool'}</span>
                        ))}
                      </div>
                    </section>
                  )}
                  <section className="f-card col" style={{ gap: 6 }}>
                    <h3 className="f-card-title" style={{ margin: 0 }}>System Prompt ({String(detail.systemPrompt || '').length} 字)</h3>
                    <pre style={{ margin: 0, maxHeight: 320, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 12, padding: 10, borderRadius: 8, background: 'var(--colorNeutralBackground2)' }}>
                      {detail.systemPrompt || '（无系统提示词）'}
                    </pre>
                  </section>
                  <section className="f-card col" style={{ gap: 6 }}>
                    <h3 className="f-card-title" style={{ margin: 0 }}>User Prompt / 注入上下文 ({String(detail.userPrompt || '').length} 字)</h3>
                    <pre style={{ margin: 0, maxHeight: 320, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 12, padding: 10, borderRadius: 8, background: 'var(--colorNeutralBackground2)' }}>
                      {detail.userPrompt || '（无用户提示词）'}
                    </pre>
                  </section>
                </div>
              )}

              {callInspectTab === 'thinking' && (
                <div className="col" style={{ gap: 10 }}>
                  {!thinkingTurns.length ? (
                    <section className="f-card"><div className="caption">本次调用未包含思考链或模型输出。</div></section>
                  ) : thinkingTurns.map((tr) => (
                    <section key={tr.idx} className="f-card col" style={{ gap: 8 }}>
                      <div className="row-between">
                        <h3 className="f-card-title" style={{ margin: 0 }}>模型回复 #{tr.idx}</h3>
                        <span className="f-pill">{tr.reasoning ? `思考 ${tr.reasoning.length} 字` : '无思考链'}</span>
                      </div>
                      {tr.reasoning && (
                        <div className="col" style={{ gap: 4 }}>
                          <span className="caption" style={{ color: 'var(--colorBrandForeground1)', fontWeight: 600 }}>思考过程（reasoning_content）</span>
                          <pre style={{ margin: 0, maxHeight: 320, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 12, padding: 10, borderRadius: 8, background: 'var(--colorNeutralBackground2)' }}>
                            {tr.reasoning}
                          </pre>
                        </div>
                      )}
                      {tr.content && (
                        <div className="col" style={{ gap: 4 }}>
                          <span className="caption" style={{ fontWeight: 600 }}>输出正文</span>
                          <div style={{ whiteSpace: 'pre-wrap', fontSize: 13 }}>{tr.content}</div>
                        </div>
                      )}
                    </section>
                  ))}
                </div>
              )}

              {callInspectTab === 'tools' && (
                <div className="col" style={{ gap: 12 }}>
                  <section className="f-card col" style={{ gap: 6 }}>
                    <h3 className="f-card-title" style={{ margin: 0 }}>实际发出消息 ({sentArr.length})</h3>
                    {!sentArr.length ? <div className="caption">未发出可见消息。</div> : sentArr.map((it, i) => (
                      <div key={i} className="f-list-row" style={{ whiteSpace: 'pre-wrap', fontSize: 13 }}>
                        {i + 1}. {typeof it === 'string' ? it : (it.text || JSON.stringify(it))}
                      </div>
                    ))}
                  </section>
                  <section className="f-card col" style={{ gap: 6 }}>
                    <h3 className="f-card-title" style={{ margin: 0 }}>工具调用与返回流 ({toolSteps.length})</h3>
                    {!toolSteps.length ? <div className="caption">本次调用未调用工具。</div> : toolSteps.map((st, i) => (
                      <div key={i} className="f-list-row col" style={{ alignItems: 'stretch', gap: 4 }}>
                        <strong style={{ fontSize: 12 }}>{st.kind === 'call' ? '▶ 调用工具' : '◀ 工具返回'}：{st.name}</strong>
                        <pre style={{ margin: 0, maxHeight: 180, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 11, padding: 8, borderRadius: 6, background: 'var(--colorNeutralBackground2)' }}>
                          {st.body}
                        </pre>
                      </div>
                    ))}
                  </section>
                </div>
              )}

              {callInspectTab === 'json' && (
                <section className="f-card col" style={{ gap: 8 }}>
                  <div className="row-between">
                    <h3 className="f-card-title" style={{ margin: 0 }}>完整原始 JSON ({rawJsonStr.length} 字符)</h3>
                    <button className="f-btn sm primary" onClick={() => { navigator.clipboard?.writeText(rawJsonStr); notify('已复制原始 JSON'); }}>复制全文</button>
                  </div>
                  <pre style={{ margin: 0, maxHeight: 540, overflow: 'auto', fontSize: 12, padding: 12, borderRadius: 8, background: 'var(--colorNeutralBackground2)' }}>
                    {rawJsonStr}
                  </pre>
                </section>
              )}
            </div>
          );
        })() : (
          <section className="f-card col" style={{ gap: 8 }}>
            {liveActivity && (
              <div className="f-card accent-border" style={{ padding: '8px 12px' }}>
                <strong>🟢 实时活动中：</strong>{liveActivity}
              </div>
            )}
            <div className="row-between">
              <h3 className="f-card-title" style={{ margin: 0 }}>🧾 模型调用与思考追踪（第 {Math.floor(callsPage.offset / 20) + 1} 页 · 本页 {callsPage.sessions.length} 条）</h3>
              <div className="row" style={{ gap: 6 }}>
                <button className="f-btn sm" disabled={busy || callsPage.offset <= 0} onClick={() => loadTab('calls', { offset: Math.max(0, callsPage.offset - 20) })}>上一页</button>
                <button className="f-btn sm" disabled={busy || !callsPage.hasMore} onClick={() => loadTab('calls', { offset: callsPage.nextOffset })}>下一页</button>
              </div>
            </div>
            {callsPage.sessions.length === 0 ? (
              <div className="caption">暂无调用明细记录。</div>
            ) : callsPage.sessions.map((s, idx) => (
              <button
                key={s.id || idx}
                className="f-list-row row-between"
                style={{ width: '100%', background: 'transparent', border: 'none', textAlign: 'left', cursor: 'pointer', gap: 10 }}
                onClick={() => openDeepCall(s)}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="row" style={{ gap: 6, alignItems: 'center' }}>
                    <span className="f-pill">{s.platform || 'qq'}</span>
                    <strong>{s.status || 'done'} · {decodeHtml(chatLabel(s.chatKey))}</strong>
                  </div>
                  <div className="caption">{decodeHtml(String(s.trigger || '').slice(0, 70))}</div>
                </div>
                <span className="caption mono">
                  {when(s.startedAt)} · {s.rounds ?? 1} 轮
                  {s.durationMs ? ` · ${(s.durationMs / 1000).toFixed(1)}s` : ''} · {s.model || '—'} →
                </span>
              </button>
            ))}
          </section>
        )
      )}

      {/* ================== 3b. 群友人物档案 ================== */}
      {tab === 'dossier' && (
        <MemberDossierPanel peerId={peerId} botId={botId} platform={platform} initialActorId={dossierActorId} />
      )}

      {/* ================== 4. 待对账与纠偏 ================== */}
      {tab === 'reconcile' && (
        <div className="col" style={{ gap: 12 }}>
          <section className="f-card col" style={{ gap: 8 }}>
            <div className="row-between">
              <h3 className="f-card-title" style={{ margin: 0 }}>
                ⚖️ 待对账会话（待确认 {reconcileRows.reduce((a, c) => a + Number(c.held || 0), 0)} 条 · 失败 {reconcileRows.reduce((a, c) => a + Number(c.failed || 0), 0)} 条）
              </h3>
            </div>
            {reconcileNote && <div className="f-card accent-border" style={{ padding: '6px 10px' }}>{reconcileNote}</div>}
            {reconcileRows.length === 0 ? (
              <div className="caption">所有会话均干净，没有待对账或发送失败的记录。</div>
            ) : reconcileRows.map((c, idx) => (
              <div key={c.key || c.chatKey || idx} className="f-list-row row-between" style={{ gap: 10 }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <strong>{decodeHtml(c.chatName || chatLabel(c.key || c.chatKey))}</strong>
                  <div className="caption">待确认 {c.held ?? 0} · 失败 {c.failed ?? 0} · 共 {c.total ?? 0} 条 · {ago(c.lastTs)}</div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <button className="f-btn sm" disabled={busy || !Number(c.held || 0)} onClick={() => reconcileChatAction(c, 'resolve-held')}>解锁（不重发）</button>
                  <button className="f-btn primary sm" disabled={busy || !Number(c.failed || 0)} onClick={() => reconcileChatAction(c, 'retry-failed')}>重试失败（补发 {c.failed ?? 0} 条）</button>
                </div>
              </div>
            ))}
            <div className="caption" style={{ marginTop: 4 }}>
              说明：「解锁」仅标为已发送不再阻塞后续回复；「重试失败」会真正向群/私聊补发，过时消息建议直接解锁。
            </div>
          </section>
        </div>
      )}

      {/* ================== 5. 异常与主机状态（4 子分面） ================== */}
      {tab === 'ops' && (
        <div className="col" style={{ gap: 12 }}>
          <div className="segmented" role="tablist" style={{ alignSelf: 'flex-start' }}>
            {[
              { id: 'obs', label: '观测资产' },
              { id: 'incidents', label: '归一化异常' },
              { id: 'usage', label: '7 天用量' },
              { id: 'skills', label: '已加载技能' }
            ].map((s) => (
              <button key={s.id} role="tab" aria-selected={opsSub === s.id} className={`segmented-btn ${opsSub === s.id ? 'active' : ''}`} onClick={() => setOpsSub(s.id)}>
                {s.label}
              </button>
            ))}
          </div>

          {opsSub === 'obs' && (
            <div className="col" style={{ gap: 12 }}>
              <div className="grid-2" style={{ gap: 12 }}>
                <ScalarGrid title="🖼️ 贴纸资产" data={assetsOverview?.stickers} />
                <ScalarGrid title="🗣️ 群梗黑话" data={{ active: assetsOverview?.slang?.active, total: assetsOverview?.slang?.total, ...(assetsOverview?.slang?.counts || {}) }} />
                <ScalarGrid title="🧠 记忆与画像" data={assetsOverview?.memory} />
                <ScalarGrid title="🪪 身份与试点状态" data={{ ...(assetsOverview?.identity || {}), identityPilot: pilots.identity?.status?.state || pilots.identity?.ok, slangPilot: pilots.slang?.status?.state || pilots.slang?.ok, incidentPilot: pilots.incident?.status?.state || pilots.incident?.ok }} />
              </div>

              <div className="grid-2" style={{ gap: 12 }}>
                <section className="f-card col" style={{ gap: 8 }}>
                  <div className="row-between">
                    <h3 className="f-card-title" style={{ margin: 0 }}>🧹 手动选择性遗忘（先预览后清理）</h3>
                    <span className="f-pill">默认永久保留</span>
                  </div>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <select className="f-select" style={{ width: 'auto' }} value={forgetKind} onChange={(e) => { setForgetKind(e.target.value); setForgetRes(null); }}>
                      <option value="time-range">按时间段（近 N 小时）</option>
                      <option value="filter-low">清理已归档 / 低显著旧卡片</option>
                      <option value="filter-learn">回滚近 7 天自我学习批次</option>
                      <option value="person">按 QQ 号清理自动印象</option>
                      <option value="chat">按会话清理（group:群号）</option>
                    </select>
                    {(forgetKind === 'time-range' || forgetKind === 'person' || forgetKind === 'chat') && (
                      <input
                        className="f-input"
                        style={{ flex: 1, minWidth: 140 }}
                        value={forgetArg}
                        onChange={(e) => setForgetArg(e.target.value)}
                        placeholder={forgetKind === 'time-range' ? '小时数（如 24 或 168）' : (forgetKind === 'person' ? '输入 QQ 号' : '输入 group:123456')}
                      />
                    )}
                    <button
                      className="f-btn sm"
                      disabled={busy}
                      onClick={async () => {
                        const payload = forgetKind === 'time-range'
                          ? { kind: 'time-range', recentHours: Math.max(1, Number(forgetArg) || 24) }
                          : forgetKind === 'filter-low'
                            ? { kind: 'filter', preset: 'archived-low-salience' }
                            : forgetKind === 'filter-learn'
                              ? { kind: 'filter', preset: 'recent-learning-batches', days: 7 }
                              : forgetKind === 'person'
                                ? { kind: 'person', userId: forgetArg.trim(), level: 'auto-only' }
                                : { kind: 'chat', chatKey: forgetArg.trim() };
                        try {
                          const r = await callPeerConsole(peerId, `api/memory/forget/preview${botId ? `?botId=${encodeURIComponent(botId)}` : ''}`, { method: 'POST', body: payload });
                          setForgetRes({ payload, result: r });
                        } catch (err) { notify(`预演失败：${err.message}`); }
                      }}
                    >
                      预演统计
                    </button>
                  </div>
                  {forgetRes && (
                    <div className="f-list-row row-between" style={{ gap: 8 }}>
                      <div className="caption">
                        命中 {forgetRes.result?.totalMatched || 0} 条：
                        {Object.entries(forgetRes.result?.breakdown || {}).filter(([, v]) => v?.matched > 0).map(([k, v]) => `${k} ${v.matched}`).join('、') || '无命中'}
                      </div>
                      <button
                        className="f-btn primary sm"
                        disabled={busy || !(forgetRes.result?.totalMatched > 0)}
                        onClick={async () => {
                          try {
                            const r = await callPeerConsole(peerId, `api/memory/forget/execute${botId ? `?botId=${encodeURIComponent(botId)}` : ''}`, {
                              method: 'POST',
                              body: { ...forgetRes.payload, confirm: true }
                            });
                            setForgetRes(null);
                            notify(`已选择性遗忘 ${r?.totalDeleted || 0} 条记录`);
                            loadTab('ops', { opsSub: 'obs' });
                          } catch (err) { notify(`清理失败：${err.message}`); }
                        }}
                      >
                        确认执行清理
                      </button>
                    </div>
                  )}
                </section>

                <section className="f-card col" style={{ gap: 8 }}>
                  <div className="row-between">
                    <h3 className="f-card-title" style={{ margin: 0 }}>🧬 自我学习灰度批次（48h 观察 & 一键回滚）</h3>
                    <span className="f-pill">{learningBatches.length} 批</span>
                  </div>
                  {!learningBatches.length ? (
                    <div className="caption">暂无自动生成的学习批次（睡眠期复盘产生 A/B 级改进后将显示在此，支持随时一键回滚与 14 天冷却）。</div>
                  ) : learningBatches.slice(0, 6).map((b) => (
                    <div key={b.batchId} className="f-list-row row-between" style={{ gap: 8 }}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="row" style={{ gap: 6 }}>
                          <span className={`f-pill ${b.status === 'rolled_back' ? 'warn' : (b.status === 'graduated' ? 'ok' : '')}`}>
                            {b.status === 'rolled_back' ? '已回滚' : (b.status === 'graduated' ? '已转正' : '灰度中')}
                          </span>
                          <strong>[{b.tier}级] {b.summary || b.batchId}</strong>
                        </div>
                        <div className="caption">{b.scopeKey || 'global'} · {ago(b.createdAt)}{b.rollbackReason ? ` · ${b.rollbackReason}` : ''}</div>
                      </div>
                      {b.status !== 'rolled_back' && (
                        <button
                          className="f-btn sm"
                          disabled={busy}
                          onClick={async () => {
                            try {
                              await callPeerConsole(peerId, `api/learning/rollback${botId ? `?botId=${encodeURIComponent(botId)}` : ''}`, {
                                method: 'POST',
                                body: { batchId: b.batchId, reason: 'dashboard_manual_rollback' }
                              });
                              notify(`已一键回滚批次 ${b.batchId}（14 天内不重复写入）`);
                              loadTab('ops', { opsSub: 'obs' });
                            } catch (err) { notify(`回滚失败：${err.message}`); }
                          }}
                        >
                          一键回滚
                        </button>
                      )}
                    </div>
                  ))}
                </section>
              </div>
            </div>
          )}

          {opsSub === 'incidents' && (
            <section className="f-card col" style={{ gap: 10 }}>
              <div className="row-between">
                <div>
                  <h3 className="f-card-title" style={{ margin: 0 }}>🚨 归一化聊天与 AI 运行错误</h3>
                  <div className="caption">
                    {incidentsData?.summary?.openGroups ?? (incidentsData?.groups?.length || 0)} 组待处理 · 累计 {incidentsData?.summary?.openHits ?? 0} 次 · 严重 {incidentsData?.summary?.criticalHits ?? 0} 次
                  </div>
                </div>
                <button className="f-btn sm" disabled={busy || !Number(incidentsData?.summary?.openHits || incidentsData?.groups?.length || 0)} onClick={() => bulkArchiveIncidents(null, 'acknowledge')}>
                  一键归档历史堆积
                </button>
              </div>
              {!(incidentsData?.groups?.length) ? (
                <div className="caption">当前无待处理归一化异常。</div>
              ) : incidentsData.groups.map((g, i) => (
                <div key={g.semanticCode || g.id || i} className="f-list-row row-between" style={{ alignItems: 'flex-start', gap: 10 }}>
                  <div style={{ minWidth: 0, flex: 1, cursor: 'pointer' }} onClick={() => setSelectedIncident(selectedIncident === g ? null : g)}>
                    <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <span className={`f-pill ${g.severity === 'critical' || g.severity === 'error' ? 'err' : 'warn'}`}>{g.severity || 'warn'}</span>
                      <strong>{g.titleZh || g.title || g.semanticCode}</strong>
                      <span className="f-pill">×{g.totalHits ?? g.totalCount ?? 1}</span>
                      <span className="caption">{ago(g.lastAt)}</span>
                    </div>
                    <div className="caption">{g.semanticCode} · {g.latestMessage || g.message || ''}</div>
                    {selectedIncident === g && (g.adviceZh || g.advice) && (
                      <div className="caption" style={{ marginTop: 4, color: 'var(--colorBrandForeground1)' }}>
                        建议处理：{g.adviceZh || g.advice}
                      </div>
                    )}
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    <button className="f-btn sm" disabled={busy} onClick={() => bulkArchiveIncidents(g, 'acknowledge')}>确认</button>
                    <button className="f-btn primary sm" disabled={busy} onClick={() => bulkArchiveIncidents(g, 'resolve')}>已解决</button>
                  </div>
                </div>
              ))}
            </section>
          )}

          {opsSub === 'usage' && (
            <section className="f-card col" style={{ gap: 8 }}>
              <div className="row-between">
                <h3 className="f-card-title" style={{ margin: 0 }}>📊 近 7 天渠道与模型用量</h3>
                <span className="f-pill ok">合计 ¥{Number(usageBreakdown?.totals?.cost || 0).toFixed(2)}</span>
              </div>
              {!(usageBreakdown?.rows?.length) ? (
                <div className="caption">近 7 天暂无用量明细。</div>
              ) : usageBreakdown.rows.map((r, i) => (
                <div key={r.key || i} className="f-list-row row-between">
                  <div>
                    <strong>{r.key || '（未标注）'}</strong>
                    <div className="caption">
                      ¥{Number(r.cost || 0).toFixed(3)} · {r.runs ?? 0} 次 · 缓存命中 {Number(r.cacheHitRate || 0) <= 1 ? Math.round(Number(r.cacheHitRate || 0) * 100) : Math.round(Number(r.cacheHitRate || 0))}%
                    </div>
                  </div>
                  <strong className="mono">{km(r.totalTokens)} tok</strong>
                </div>
              ))}
            </section>
          )}

          {opsSub === 'skills' && (
            <section className="f-card col" style={{ gap: 8 }}>
              <h3 className="f-card-title" style={{ margin: 0 }}>✨ 已加载技能（{skillsList.length} 个 · 已启用 {skillsList.filter((s) => s.enabled).length}）</h3>
              {skillsList.length === 0 ? (
                <div className="caption">暂无技能。</div>
              ) : skillsList.map((sk, i) => (
                <div key={sk.id || i} className="f-list-row row-between">
                  <div>
                    <strong>{sk.name || sk.id}</strong> <span className="caption">v{sk.version || '1.0'} · {sk.source || 'local'}</span>
                    <div className="caption">{sk.description || ''}</div>
                  </div>
                  <span className={`f-pill ${sk.enabled ? 'ok' : ''}`}>{sk.enabled ? '已启用' : '未启用'}</span>
                </div>
              ))}
            </section>
          )}
        </div>
      )}

      {/* ================== 6. 运行控制与实时指标 ================== */}
      {tab === 'control' && (
        <div className="col" style={{ gap: 12 }}>
          <div className="row-between">
            <span className="caption">实时协议端心跳、主机资源、时间控制、人类化与健康指标（已去除违背 P6 的上游自更新卡片）</span>
            <button className="f-btn primary sm" disabled={busy} onClick={runHealthCheck}>🧪 立即执行深度体检</button>
          </div>
          <div className="grid-2" style={{ gap: 12 }}>
            <ScalarGrid title="📡 运行状态" badge={isQqScope
              ? (controlData.status?.onebot?.connected
                ? ((controlData.status?.onebot?.self?.userId || controlData.status?.onebot?.self?.user_id) ? 'QQ 在线' : '已连未验身')
                : '核心在线 · QQ 未登录')
              : (controlData.status?.paused ? '已暂停' : '核心运行中')} data={{
              ...(isQqScope ? {
                qqConnected: controlData.status?.onebot?.connected,
                selfId: controlData.status?.onebot?.self?.userId || controlData.status?.onebot?.self?.user_id || '未登录 QQ',
                onebotError: controlData.status?.onebot?.error || '无',
                lastHeartbeatAt: controlData.status?.onebot?.lastHeartbeatAt,
                lastEventAt: controlData.status?.onebot?.lastEventAt,
              } : {}),
              paused: controlData.status?.paused,
              mode: controlData.status?.orchestrator?.mode,
              model: controlData.status?.orchestrator?.model,
              maxConcurrentRuns: controlData.status?.orchestrator?.maxConcurrentRuns,
              version: controlData.status?.version
            }} />
            <ScalarGrid title="🖥️ 主机资源" badge={controlData.host?.hostname || ''} data={controlData.host} />
            <ScalarGrid title="⏰ 时间控制" badge={controlData.timeControl?.timeZone || ''} data={controlData.timeControl} />
            <ScalarGrid title="🧑 人类化状态" data={controlData.humanize} />
            <ScalarGrid title="💚 健康体检" data={controlData.health} />
          </div>
        </div>
      )}

      {/* ================== 7. 亲密度与心情（3 子分面） ================== */}
      {tab === 'intimacy' && (
        <div className="col" style={{ gap: 12 }}>
          <div className="segmented" role="tablist" style={{ alignSelf: 'flex-start' }}>
            {[
              { id: 'rank', label: '熟人榜' },
              { id: 'person', label: '查一个人 & 补记事件' },
              { id: 'mood', label: '心情与精力调节' }
            ].map((s) => (
              <button key={s.id} role="tab" aria-selected={intSub === s.id} className={`segmented-btn ${intSub === s.id ? 'active' : ''}`} onClick={() => setIntSub(s.id)}>
                {s.label}
              </button>
            ))}
          </div>

          {intSub === 'rank' && (
            <section className="f-card col" style={{ gap: 6 }}>
              <h3 className="f-card-title" style={{ margin: 0 }}>💗 亲密度熟人榜（{intimacyList.length} 人 · 点击任意一人查看明细与补记事件）</h3>
              {intimacyList.length === 0 ? (
                <div className="caption">暂无上榜记录。</div>
              ) : intimacyList.map((r, i) => (
                <button
                  key={r.uin || i}
                  className="f-list-row row-between"
                  style={{ width: '100%', background: 'transparent', border: 'none', textAlign: 'left', cursor: 'pointer' }}
                  onClick={() => queryPerson(r.uin)}
                >
                  <div>
                    <strong>{decodeHtml(r.displayName || r.uin)}（{r.uin}）</strong>
                    <div className="caption">{Math.round(Number(r.score || 0))} 分 · {r.relationshipState || r.tier || '熟人'} · 聊过 {r.messageCount ?? 0} 句 · 活跃 {r.activeDays ?? 0} 天</div>
                  </div>
                  <span className="f-pill">#{r.rank ?? i + 1}</span>
                </button>
              ))}
            </section>
          )}

          {intSub === 'person' && (
            <div className="col" style={{ gap: 12 }}>
              <section className="f-card row" style={{ gap: 8 }}>
                <input
                  className="f-input mono"
                  style={{ flex: 1 }}
                  placeholder="输入 QQ 号或跨平台 ID（如 bilibili:12345）"
                  value={personQuery}
                  onChange={(e) => setPersonQuery(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') queryPerson(); }}
                />
                <button className="f-btn primary sm" disabled={busy} onClick={() => queryPerson()}>查询此人</button>
              </section>

              {personData && (
                <>
                  <ScalarGrid title="👤 单人关系明细" badge={personQuery} data={{
                    platform: (personData.info || personData).platformLabel || 'QQ',
                    displayName: (personData.info || personData).displayName,
                    score: `${Math.round(Number((personData.info || personData).score || 0))} / 100`,
                    state: (personData.info || personData).relationshipState || (personData.info || personData).tier,
                    baseScore: (personData.info || personData).baseScore,
                    eventDelta: (personData.info || personData).eventDelta,
                    messageCount: (personData.info || personData).messageCount,
                    activeDays: (personData.info || personData).activeDays
                  }} />

                  <section className="f-card col" style={{ gap: 8 }}>
                    <h3 className="f-card-title" style={{ margin: 0 }}>✍️ 手工补记一条互动事件</h3>
                    <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                      <select className="f-select" style={{ width: 200 }} value={eventKind} onChange={(e) => setEventKind(e.target.value)}>
                        {EVENT_KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
                      </select>
                      <input className="f-input" style={{ flex: 1, minWidth: 180 }} placeholder="事由说明（可选）" value={eventNote} onChange={(e) => setEventNote(e.target.value)} />
                      <button className="f-btn primary sm" disabled={busy} onClick={submitIntimacyEvent}>补记</button>
                    </div>
                  </section>

                  <section className="f-card col" style={{ gap: 6 }}>
                    <h3 className="f-card-title" style={{ margin: 0 }}>📜 近期加减分事件（{(personData.events || []).length} 条）</h3>
                    {!(personData.events?.length) ? (
                      <div className="caption">暂无事件记录。</div>
                    ) : personData.events.slice(0, 25).map((ev, i) => (
                      <div key={i} className="f-list-row row-between">
                        <div>
                          <strong>{ev.label || ev.kind}</strong>
                          <div className="caption">{when(ev.ts) || ev.day} {ev.note ? `· ${decodeHtml(ev.note)}` : ''}</div>
                        </div>
                        <span className={`f-pill ${Number(ev.weight || 0) > 0 ? 'ok' : (Number(ev.weight || 0) < 0 ? 'err' : '')}`}>
                          {Number(ev.weight || 0) === 0 ? '中性' : `${Number(ev.weight) > 0 ? '+' : ''}${ev.weight}`}
                        </span>
                      </div>
                    ))}
                  </section>
                </>
              )}
            </div>
          )}

          {intSub === 'mood' && (
            <div className="col" style={{ gap: 12 }}>
              <section className="f-card col" style={{ gap: 10 }}>
                <h3 className="f-card-title" style={{ margin: 0 }}>🎛️ 当前心情/精力与快捷调节</h3>
                {moodData?.global && (
                  <div className="grid-2" style={{ gap: 12 }}>
                    <ProgressBar label="当前心情" value={moodData.global.mood} rightText={`${Math.round(Number(moodData.global.mood || 0))} · ${moodTier(moodData.global.mood)}`} tone="ok" />
                    <ProgressBar label="当前精力" value={moodData.global.energy} rightText={`${Math.round(Number(moodData.global.energy || 0))} / 100`} />
                  </div>
                )}
                <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                  <button className="f-btn primary sm" disabled={busy} onClick={() => doMoodNudge(10, 0, '桌面端哄一哄')}>🍬 哄一哄（心情 +10）</button>
                  <button className="f-btn sm" disabled={busy} onClick={() => doMoodNudge(0, 20, '桌面端充能休息')}>🔋 休息充能（精力 +20）</button>
                  <button className="f-btn sm" disabled={busy} onClick={() => doMoodSet(55, 75, '恢复平静（55/75）')}>🍃 恢复平静（55 · 75）</button>
                </div>
                <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span className="caption">精准微调：心情</span>
                  <input className="f-input mono" style={{ width: 72 }} type="number" min={0} max={100} value={customMood} onChange={(e) => setCustomMood(Number(e.target.value))} />
                  <span className="caption">精力</span>
                  <input className="f-input mono" style={{ width: 72 }} type="number" min={0} max={100} value={customEnergy} onChange={(e) => setCustomEnergy(Number(e.target.value))} />
                  <button className="f-btn sm" disabled={busy} onClick={() => doMoodSet(customMood, customEnergy, `心情 ${customMood} / 精力 ${customEnergy}`)}>应用数值</button>
                </div>
              </section>

              <section className="f-card col" style={{ gap: 6 }}>
                <h3 className="f-card-title" style={{ margin: 0 }}>📜 最近心情变化记录（{moodLogs.length} 条）</h3>
                {moodLogs.length === 0 ? (
                  <div className="caption">暂无心情变化记录。</div>
                ) : moodLogs.slice(0, 30).map((row, i) => {
                  const dm = Number(row.dMood ?? row.d_mood ?? 0);
                  const de = Number(row.dEnergy ?? row.d_energy ?? 0);
                  return (
                    <div key={i} className="f-list-row row-between">
                      <div>
                        <strong>{decodeHtml(chatLabel(row.scope || row.chatKey || 'global'))}{row.uin ? ` · ${row.uin}` : ''} · {row.kind || '变动'}</strong>
                        <div className="caption">{when(row.ts || row.at || row.time || row.createdAt)}{row.note ? ` · ${decodeHtml(row.note)}` : ''}</div>
                      </div>
                      <span className="caption mono">心情 {dm >= 0 ? `+${dm}` : dm} · 精力 {de >= 0 ? `+${de}` : de}</span>
                    </div>
                  );
                })}
              </section>
            </div>
          )}
        </div>
      )}

      {/* ================== 8. 好友申请与身份库（3 子分面纯只读） ================== */}
      {tab === 'people' && (
        <div className="col" style={{ gap: 12 }}>
          <div className="segmented" role="tablist" style={{ alignSelf: 'flex-start' }}>
            {[
              { id: 'known', label: '认识的人' },
              { id: 'requests', label: '好友申请' },
              { id: 'proposals', label: '派发机会' }
            ].map((s) => (
              <button key={s.id} role="tab" aria-selected={peopleSub === s.id} className={`segmented-btn ${peopleSub === s.id ? 'active' : ''}`} onClick={() => setPeopleSub(s.id)}>
                {s.label}
              </button>
            ))}
          </div>

          {peopleSub === 'known' && (
            <section className="f-card col" style={{ gap: 6 }}>
              <h3 className="f-card-title" style={{ margin: 0 }}>👥 认识的人（{peopleKnown.length} 人 · 好友 {peopleKnown.filter((p) => p.isFriend).length}）</h3>
              {peopleKnown.length === 0 ? (
                <div className="caption">身份库暂无人物记录。</div>
              ) : peopleKnown.map((p, i) => (
                <div key={p.userId || i} className="col" style={{ borderBottom: '1px solid var(--colorNeutralStroke2, rgba(128,128,128,0.15))', padding: '6px 0' }}>
                  <div className="row-between" style={{ cursor: 'pointer' }} onClick={() => setSelectedPerson(selectedPerson === p ? null : p)}>
                    <div>
                      <strong>{decodeHtml(p.primaryName || p.userId)}</strong>{' '}
                      <span className={`f-pill ${p.isFriend ? 'ok' : ''}`}>{p.isFriend ? '好友' : '非好友'}</span>
                      <div className="caption">{p.userId} · 消息 {p.messageCount ?? 0} · 群 {p.chatCount ?? 0}</div>
                    </div>
                    <span className="caption">{ago(p.lastSeenAt)}</span>
                  </div>
                  {selectedPerson === p && (
                    <div className="caption" style={{ marginTop: 6, paddingLeft: 8 }}>
                      首见：{when(p.firstSeenAt)} · 别名：{(p.aliases || []).slice(0, 5).map((a) => typeof a === 'string' ? a : a?.alias).filter(Boolean).join(' / ') || '无'} · 记忆：全局 {p.globalMemoryCount ?? 0} / 当前 {p.currentMemoryCount ?? 0} / 其他 {p.otherContextMemoryCount ?? 0}
                    </div>
                  )}
                </div>
              ))}
            </section>
          )}

          {peopleSub === 'requests' && (
            <section className="f-card col" style={{ gap: 6 }}>
              <h3 className="f-card-title" style={{ margin: 0 }}>📩 被动好友申请记录（{friendRequests.length}）</h3>
              {friendRequests.length === 0 ? (
                <div className="caption">没有好友申请记录。</div>
              ) : friendRequests.map((r, i) => (
                <div key={r.id || i} className="f-list-row row-between">
                  <div>
                    <strong>{decodeHtml(r.primaryName || r.nickname || r.userId || `申请 #${i + 1}`)}</strong>
                    <div className="caption">{Object.entries(r).filter(([k, v]) => k !== 'id' && v != null && typeof v !== 'object').slice(0, 6).map(([k, v]) => `${k}=${decodeHtml(String(v)).slice(0, 24)}`).join(' · ')}</div>
                  </div>
                  <span className="caption">{ago(r.createdAt || r.ts)}</span>
                </div>
              ))}
            </section>
          )}

          {peopleSub === 'proposals' && (
            <section className="f-card col" style={{ gap: 6 }}>
              <h3 className="f-card-title" style={{ margin: 0 }}>✨ 好友派发与结交机会（{friendProposals.length}）</h3>
              {friendProposals.length === 0 ? (
                <div className="caption">暂无派发记录。</div>
              ) : friendProposals.map((r, i) => (
                <div key={r.id || i} className="f-list-row row-between">
                  <div>
                    <strong>{decodeHtml(r.primaryName || r.nickname || r.userId || `派发 #${i + 1}`)}</strong>
                    <div className="caption">{Object.entries(r).filter(([k, v]) => k !== 'id' && v != null && typeof v !== 'object').slice(0, 6).map(([k, v]) => `${k}=${decodeHtml(String(v)).slice(0, 24)}`).join(' · ')}</div>
                  </div>
                  <span className="caption">{ago(r.createdAt || r.ts)}</span>
                </div>
              ))}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
