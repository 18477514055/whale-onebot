import React, {useEffect, useRef, useState} from 'react';
import {callDesktopChat} from '../api.js';
import './desktopChat.css';

const permissions = {read:'只读', limited:'有限', full:'完全'};
const states = {pending:'待确认，未执行', confirmed:'已确认，准备中', ready:'候选已生成，未应用',
  cancelled:'已取消', failed:'生成失败', deployed:'已安装', rolled_back:'已回退'};
const progress = {begin:'正在核验本机核心…', list:'正在读取话题…', view:'正在读取消息…',
  create:'正在创建话题…', send:'正在等待本体回复…', propose:'正在创建任务卡…', decide:'正在处理任务…',
  invite:'正在生成一次邀请码…', revoke:'正在撤回邀请码…', join:'正在加入房间…', leave:'正在离开房间…', forget:'正在移除好友…'};
const hints = {400:'请检查输入内容和长度。', 401:'请先登录本机控制台。', 403:'授权已失效，请重新申请本机授权。',
  404:'找不到话题或任务，请刷新列表。', 409:'话题状态有变化或主机不可达，请刷新核对。',
  412:'未能核验正在运行的本机核心。请启动所选内置机器人，并检查实例和端口。',
  428:'等待本机终端确认。请执行下方命令，再进入聊天。', 429:'请求较多，请稍后刷新。'};
const privateRoom = room => room?.humanCount === 1 && room.everMulti === false && room.joined === false;
const members = room => `${room.humanCount} 位用户 · ${privateRoom(room) ? '私有话题，可建任务' : room.joined ? '来宾，仅聊天' : '仅聊天'}`;
const time = at => new Date(at).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});

function Task({task, busy, roomBusy, decide}) {
  const pending = task.status === 'pending';
  const known = Object.hasOwn(permissions,task.permission);
  const grant = known ? permissions[task.permission] : '未知';
  return <article className="desktop-task">
    <strong>工作任务 · {Object.hasOwn(states,task.status) ? states[task.status] : '状态未知'}</strong>
    <div className="desktop-chat-text">{task.title}</div>
    <small>{grant}权限 · {task.summary}</small>
    {task.artifact && <details><summary>查看候选文本</summary><div className="desktop-chat-text">{task.artifact}</div></details>}
    {(pending || task.status === 'confirmed' || task.status === 'ready' || task.status === 'deployed') && <div className="desktop-chat-row">
      {(pending || task.status === 'confirmed') && <button className="f-btn" disabled={busy} onClick={()=>decide('cancel')}>取消任务</button>}
      {pending && known && task.title && task.title !== '[已隐藏敏感内容]' &&
        <button className="f-btn" disabled={busy || roomBusy} onClick={()=>{
          if (window.confirm(`确认以${grant}权限生成候选？不会自动部署、替换或重启。\n\n${task.title}`)) decide('confirm');
        }}>确认生成候选</button>}
      {task.status === 'ready' && <button className="f-btn primary" disabled={busy || roomBusy} onClick={()=>{
        if (window.confirm(`确认独立安装此技能候选到当前机器人？（安装后支持一键回退）\n\n${task.title}`)) decide('deploy');
      }}>安装技能候选</button>}
      {task.status === 'deployed' && <button className="f-btn" disabled={busy || roomBusy} onClick={()=>{
        if (window.confirm(`确认回退并撤销此已安装技能候选？\n\n${task.title}`)) decide('rollback');
      }}>撤销已装技能</button>}
    </div>}
  </article>;
}

function History({room,name,request,busy}) {
  const feed = useRef(null);
  const entries = [...room.messages,...(privateRoom(room) ? room.tasks.slice().reverse() : [])].sort((a,b)=>a.at-b.at);
  useEffect(()=>{feed.current.scrollTop=feed.current.scrollHeight;},[room.id,entries.length]);
  return <div ref={feed} className="desktop-chat-feed" role="log" aria-label="话题消息" tabIndex={0}>
    {!entries.length && <p>{privateRoom(room) ? '直接发消息即可。识别到工作请求会先生成任务卡，等你确认。' : '这个话题仅可聊天。需要工作时，请另建私有话题。'}</p>}
    {entries.map((item,i)=>{
      if (item.id) return <Task key={item.id} task={item} busy={busy} roomBusy={room.busy}
        decide={decision=>request('decide',{roomId:room.id,taskId:item.id,decision})} />;
      const mine = item.role === 'user' && !item.author;
      const label = item.author ? `成员：${item.author}` : mine ? '我' : item.role === 'assistant' ? name : '系统';
      return <article key={`${item.at}-${i}`} className={mine?'desktop-message mine':'desktop-message'}>
        <small><bdi>{label}</bdi>　{time(item.at)}</small>
        <div className="desktop-chat-text">{item.text}</div>
      </article>;
    })}
  </div>;
}

export default function DesktopChat({botId, name}) {
  const [challenge,setChallenge] = useState('');
  const [page,setPage] = useState(null);
  const [draft,setDraft] = useState('');
  const [work,setWork] = useState(false);
  const [permission,setPermission] = useState('limited');
  const [busy,setBusy] = useState('');
  const [problem,setProblem] = useState('');
  const [inviteInfo,setInviteInfo] = useState(null);
  const [joinCode,setJoinCode] = useState('');
  const [joinName,setJoinName] = useState('');
  const [joinPermanent,setJoinPermanent] = useState(false);
  const pending = useRef(null);
  const inflight = useRef(null);
  const room = page?.room;
  const taskMode = work && privateRoom(room);
  const max = !room ? 80 : taskMode ? 2000 : 6000;
  const local = window.top === window && location.protocol === 'http:' && location.hostname === '127.0.0.1'
    && /^[a-z0-9][a-z0-9_-]{0,70}$/i.test(botId);

  function clearDraft() {
    setDraft(''); setWork(false); setPermission('limited'); pending.current=null;
  }
  function lock(message='') {
    inflight.current?.abort(); inflight.current=null;
    setChallenge(''); setBusy(''); setPage(null); setProblem(message); clearDraft();
  }
  useEffect(()=>{
    const hide = ()=>lock();
    window.addEventListener('pagehide',hide);
    return ()=>{
      window.removeEventListener('pagehide',hide);
      inflight.current?.abort();
      if (challenge) callDesktopChat({botId,challenge,op:'lock'}).catch(()=>{});
    };
  },[botId,challenge]);
  useEffect(()=>{
    if (!challenge) return;
    const timer = setTimeout(()=>lock('本机授权时间已到，请重新申请。'), page ? Math.max(0,page.expiresAt-Date.now()) : 120000);
    return ()=>clearTimeout(timer);
  },[challenge,page?.expiresAt]);

  async function request(op, payload={}) {
    if (inflight.current || !local) return;
    const ctrl = new AbortController(); inflight.current=ctrl;
    setBusy(progress[op]); setProblem('');
    try {
      const next = await callDesktopChat({botId,challenge,op,...payload},ctrl.signal);
      if (ctrl.signal.aborted) return;
      if (next?.ok !== true) throw new Error();
      if (op === 'begin') {
        if (!/^[a-f0-9]{32}$/.test(next.challenge)) throw new Error();
        setChallenge(next.challenge); return;
      }
      if (op === 'invite') {
        setInviteInfo(next.invite || null);
        return;
      }
      if (op === 'revoke') {
        setInviteInfo(null);
        return;
      }
      if (op === 'leave') {
        setInviteInfo(null);
        clearDraft();
        inflight.current = null;
        return await request('list');
      }
      if (op === 'forget') {
        setPage(cur => cur ? {...cur, friends: next.friends || []} : cur);
        return;
      }
      if (op === 'join') {
        setJoinCode('');
        setJoinName('');
        setJoinPermanent(false);
      }
      if (room?.id !== next.room?.id || op === 'send' || op === 'propose') clearDraft();
      if (!privateRoom(next.room)) setWork(false);
      setPage(next);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      const message = hints[err.status] || '未收到有效响应，请刷新核对。没有自动重发。';
      if ([401,403,412].includes(err.status)) lock(message);
      else setProblem(message);
    } finally {
      if (inflight.current === ctrl) {inflight.current=null; setBusy('');}
    }
  }
  function navigate(next) {
    if (draft.trim() && !window.confirm('切换话题将放弃未发送的草稿，继续吗？')) return;
    if (next) request('view',{roomId:next.id}); else request('list');
  }
  function submit(e) {
    e.preventDefault();
    const text = draft.trim();
    if (!text || text.length > max || text.includes('\0')) return setProblem(`请输入 1–${max} 个字符。`);
    if (!room) return request('create',{title:text});
    if (room.busy) return;
    const signature = JSON.stringify([room.id,text,taskMode ? permission : '']);
    if (pending.current?.signature !== signature) pending.current={signature,id:crypto.randomUUID()};
    const args = {roomId:room.id,requestId:pending.current.id};
    if (taskMode) request('propose',{...args,title:text,permission}); else request('send',{...args,text});
  }

  if (!local) return <div className="f-card" role="status">请直接从运行机器人的电脑打开 127.0.0.1 上的控制台，不能通过转发或嵌入页面进入。</div>;
  return <section className="f-card desktop-chat" aria-label="本机本体聊天">
    <div className="desktop-chat-row">
      {room && <button className="f-btn" disabled={!!busy} onClick={()=>navigate()}>全部话题</button>}
      <h2>{room?.title || (page ? '本机话题' : '本机主人授权')}</h2>
      {page && <button className="f-btn" disabled={!!busy} onClick={()=>room ? request('view',{roomId:room.id}) : request('list')}>刷新</button>}
      {challenge && <button className="f-btn" onClick={()=>lock()}>{page?'锁定聊天':'取消授权'}</button>}
    </div>
    {problem && <div role="alert">{problem}</div>}
    <div role="status">{busy || (page && `${room ? members(room)+' · ' : ''}本机授权至 ${time(page.expiresAt)}`)}</div>
    {!challenge ? <>
      <div>先启动「{name}」的内置核心，再在本机终端确认本次请求。无需登录聊天平台，远控配对不授予聊天权限。</div>
      <button className="f-btn primary" disabled={!!busy} onClick={()=>request('begin')}>申请本机授权</button>
    </> : !page ? <>
      <div>请在运行机器人的电脑上，用同一系统账户和 WHALE_HOME，在程序根目录内执行下面的命令。仅确认自己发起的请求。</div>
      <code>node linux/daemon/host-daemon.mjs approve-chat {botId} {challenge} {location.port}</code>
      <small>请在 2 分钟内完成确认并进入聊天。授权最多持续 15 分钟，离开本体聊天后需重新申请。</small>
      <button className="f-btn primary" disabled={!!busy} onClick={()=>request('list')}>已确认，进入聊天</button>
    </> : <>
      {room && <div className="desktop-chat-row" style={{flexWrap:'wrap',gap:8}}>
        {!room.joined && <button className="f-btn sm" disabled={!!busy} onClick={()=>request('invite',{roomId:room.id})}>生成一次邀请码</button>}
        {inviteInfo?.code && <button className="f-btn sm" disabled={!!busy} onClick={()=>request('revoke',{roomId:room.id})}>撤回邀请</button>}
        {room.joined && <button className="f-btn sm" disabled={!!busy} onClick={()=>{if(window.confirm('确认离开此纯聊房间？')) request('leave',{roomId:room.id});}}>离开房间</button>}
      </div>}
      {inviteInfo?.code && <div className="f-card" style={{padding:'8px 12px'}}>
        <strong>一次性 TLS 房间邀请码（仅允许纯聊，不含工作权限）：</strong>
        <div className="row" style={{gap:8,marginTop:4}}>
          <code style={{wordBreak:'break-all',fontSize:12,flex:1}}>{inviteInfo.code}</code>
          <button className="f-btn sm" type="button" onClick={()=>navigator.clipboard?.writeText(inviteInfo.code)}>复制</button>
        </div>
      </div>}
      {room && <History room={room} name={name} request={request} busy={!!busy} />}
      {room?.busy && <div role="status">上一条请求仍在处理，请稍后刷新。</div>}
      <form onSubmit={submit} autoComplete="off">
        <label>{!room?'新话题名称':taskMode?'任务目标':'消息'}
          {!room ? <input className="f-input" value={draft} onChange={e=>setDraft(e.target.value)} maxLength={max} disabled={!!busy} />
            : <textarea rows={3} className="f-textarea" value={draft} onChange={e=>setDraft(e.target.value)} maxLength={max}
                disabled={!!busy} onKeyDown={e=>{
                  if (!e.nativeEvent.isComposing && (e.ctrlKey || e.metaKey) && e.key === 'Enter') e.currentTarget.form.requestSubmit();
                }} />}
        </label>
        <div className="desktop-chat-row">
          {privateRoom(room) && <button className="f-btn" type="button" disabled={!!busy} onClick={()=>{setWork(!taskMode);setPermission('limited');}}>{taskMode?'回到聊天':'新任务'}</button>}
          {taskMode && <label>工作权限 <select className="f-select" value={permission} onChange={e=>setPermission(e.target.value)} disabled={!!busy}>
            {Object.entries(permissions).map(([key,value])=><option key={key} value={key}>{value}</option>)}
          </select></label>}
          {room && <small>{taskMode?'建卡不执行，需另行确认。':'Ctrl / ⌘ + Enter 发送'}</small>}
          <button type="submit" className="f-btn primary" disabled={!!busy || room?.busy}>{!room?'创建话题':taskMode?'创建任务卡':'发送'}</button>
        </div>
      </form>
      {!room && <>
        <div className="f-card" style={{padding:'10px 12px',marginTop:8}}>
          <strong>加入他人纯聊房间（邀请码 WROOM1...）</strong>
          <div className="row" style={{gap:8,marginTop:6,flexWrap:'wrap'}}>
            <input className="f-input" style={{flex:2,minWidth:180}} placeholder="粘贴 WROOM1. 邀请码" value={joinCode} onChange={e=>setJoinCode(e.target.value)} disabled={!!busy} />
            <input className="f-input" style={{flex:1,minWidth:110}} placeholder="我的显示名（可选）" value={joinName} onChange={e=>setJoinName(e.target.value)} disabled={!!busy} />
            <label className="row" style={{gap:4}}><input type="checkbox" checked={joinPermanent} onChange={e=>setJoinPermanent(e.target.checked)} disabled={!!busy} /><span>保存好友</span></label>
            <button className="f-btn sm primary" type="button" disabled={!!busy || !joinCode.trim()} onClick={()=>request('join',{code:joinCode.trim(),name:joinName.trim(),permanent:joinPermanent})}>加入纯聊</button>
          </div>
        </div>
        {page.rooms.length ? <div className="desktop-chat-list">
          {page.rooms.map(item=><button className="f-btn subtle" key={item.id} disabled={!!busy} onClick={()=>{setInviteInfo(null);navigate(item);}}>
            <strong>{item.title}</strong><small>{members(item)}</small>
          </button>)}
        </div> : <p>还没有话题。起个名字，开始和机器人聊天。</p>}
        {Array.isArray(page.friends) && page.friends.length > 0 && <div className="f-card" style={{padding:'10px 12px',marginTop:8}}>
          <strong>已配对好友（{page.friends.length}）</strong>
          {page.friends.map(f=><div key={f.peer} className="row-between" style={{marginTop:6}}>
            <span>{f.name || f.peer}</span>
            <button className="f-btn sm subtle" type="button" disabled={!!busy} onClick={()=>{if(window.confirm(`确认移除好友「${f.name || f.peer}」？`)) request('forget',{peer:f.peer});}}>遗忘好友</button>
          </div>)}
        </div>}
      </>}
    </>}
  </section>;
}
