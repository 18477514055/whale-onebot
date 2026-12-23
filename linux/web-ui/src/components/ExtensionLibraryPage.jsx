import React, {useCallback, useEffect, useRef, useState} from 'react';
import {deviceExtensions, remoteDeviceExtensions} from '../api.js';
import {emitSettingSaved, subscribeSettingSaved} from '../utils/tabSync.js';
import './extensionLibrary.css';

const groups = {plugins:'插件',mcp:'MCP',skills:'技能'};
const actions = {add:'加入扩展库',remove:'移出扩展库',configure:'保存模板',apply:'选用扩展'};
const keyOf = e => `${e.kind}/${e.id}`;

function entries(library) {
  const merged = new Map(library.catalog.map(row=>[keyOf(row),row]));
  for (const saved of library.items) {
    const row = merged.get(keyOf(saved));
    const stale = !row || saved.sha256 !== row.sha256 || saved.version !== row.version;
    merged.set(keyOf(saved),{...(stale ? {title:saved.id,blocked:'目录已更新或条目已撤回。请移出后重新核对。'} : row),...saved,saved:true});
  }
  return [...merged.values()];
}

function Template({row,busy,change}) {
  const [timeout,setTimeoutValue] = useState(row.timeoutMs);
  const [quota,setQuota] = useState(row.maxCallsPerMinute);
  const op = row.saved ? 'configure' : 'add';
  return <form className="ext-controls" onSubmit={e=>{
    e.preventDefault(); change(op,row,{timeoutMs:Number(timeout),maxCallsPerMinute:Number(quota)});
  }}>
    <label>超时（毫秒）<input type="number" required min={1000} max={120000} className="f-input" value={timeout}
      disabled={busy} onChange={e=>setTimeoutValue(e.target.value)} /></label>
    <label>每分钟调用上限<input type="number" required min={1} max={120} className="f-input" value={quota}
      disabled={busy} onChange={e=>setQuota(e.target.value)} /></label>
    <button type="submit" className="f-btn" disabled={busy}>{actions[op]}</button>
  </form>;
}

function Destination({bots, peerId, onChoose, busy}) {
  const [selected,setSelected] = useState('');
  const eligible = bots.filter(b => b.peerId === peerId && b.peerConnected === true && b.coreId && b.coreMode !== 'external');
  const bot = eligible.find(b=>b.id === selected);
  return <div className="ext-controls">
    <label>目标机器人<select className="f-select" disabled={busy} value={bot?.id || ''} onChange={e=>setSelected(e.target.value)}>
      <option value="">{eligible.length ? '请选择目标设备上的机器人' : '当前设备暂无内置机器人'}</option>
      {eligible.map(b=><option key={b.id} value={b.id}>{b.name || b.id}（{b.id}）{b.agentRunning?'':' · 核心未启动'}</option>)}
    </select></label>
    <button className="f-btn primary" disabled={busy || !bot} onClick={()=>onChoose(bot)}>去机器人选用</button>
  </div>;
}

function Library({peerId,tabId,peers=[],onSelectPeer,target,allBots=[],onChooseBot,onManage,onApplied,hasDraft}) {
  const [library,setLibrary] = useState(null);
  const [group,setGroup] = useState('all');
  const [savedOnly,setSavedOnly] = useState(false);
  const [search,setSearch] = useState('');
  const [busy,setBusy] = useState('');
  const [message,setMessage] = useState('');
  const [error,setError] = useState('');
  const active = useRef(null);
  const isLocal = peerId === 'local';
  const device = isLocal ? '本机' : (peers.find(p=>p.peerId===peerId)?.name || peerId);
  const fetchExt = useCallback((change, signal) => (
    isLocal ? deviceExtensions('local', change, signal) : remoteDeviceExtensions(peerId, change, signal)
  ), [isLocal, peerId]);

  const load = useCallback(async()=>{
    if (active.current) return;
    const ctrl = new AbortController(); active.current=ctrl;
    setBusy(isLocal ? '正在读取本机扩展库…' : `正在通过 P2P 读取远端设备 (${peerId}) 扩展库…`); setError(''); setMessage('');
    try {
      const data = await fetchExt(null, ctrl.signal);
      if (!ctrl.signal.aborted) setLibrary(data);
    } catch (e) {
      if (!ctrl.signal.aborted) {setLibrary(null);setError(`扩展库读取失败：${e.message}`);}
    } finally {
      if (active.current === ctrl) {active.current=null; setBusy('');}
    }
  },[fetchExt, isLocal, peerId]);
  useEffect(()=>{
    load();
    const off=subscribeSettingSaved(event=>{
      if (event.scope === 'extension-library' && event.tabId !== tabId && event.peerId === peerId) {
        if (target) load(); else setError('其他标签页更新了扩展库，请刷新后再编辑。');
      }
    });
    return ()=>{off(); active.current?.abort(); active.current=null;};
  },[load,peerId,tabId,Boolean(target)]);

  async function change(op,row,options={}) {
    if (active.current || !library || library.peerId !== peerId || (op === 'apply' && (!target || hasDraft || (!isLocal && !library.supportsApply)))) return;
    const detail = row.kind === 'mcp' ? `${row.url || row.id}\n超时 ${options.timeoutMs ?? row.timeoutMs} 毫秒，每分钟最多 ${options.maxCallsPerMinute ?? row.maxCallsPerMinute} 次。`
      : `版本 ${row.version}\nSHA-256：${row.sha256}`;
    const effect = target ? `目标：${device} / ${target.name}（${target.botId}）\n${row.kind === 'mcp' ? '仅追加停用的服务，不连接、不改总开关。' : '将通过该机器人的索引下载并核验，安装后需单独启用。'}同名不覆盖，不复制凭据或授权。`
      : op === 'remove' ? `仅移出「${device}」的扩展库，已选用的机器人不受影响。` : `仅保存到「${device}」的扩展库，不修改任何机器人。`;
    if (!window.confirm(`确认${actions[op]}？\n${groups[row.kind]}：${row.title}（${row.id}）\n${detail}\n${effect}`)) return;
    const ctrl = new AbortController(); active.current=ctrl;
    setBusy(target ? `正在为「${target.name}」核验并选用 ${row.title}…` : `正在保存「${device}」的扩展库…`); setError(''); setMessage('');
    try {
      // Only the target's shipped catalog resolves addresses and package hashes.
      const payload = {...(isLocal ? {peerId:'local'} : {}),op,kind:row.kind,id:row.id,revision:library.revision,
        confirm:true,...options,...(target ? {botId:target.botId,coreId:target.coreId} : {})};
      const result = await fetchExt(payload, ctrl.signal);
      if (ctrl.signal.aborted) return;
      if (target) {
        if (result.ok!==true || result.botId!==target.botId || result.kind!==row.kind || result.id!==row.id) throw new Error('回执不符，请检查已装列表');
        setMessage(`「${target.name}」已选用 ${row.title}。请到${groups[row.kind]}管理页单独配置和启用。`);
        await onApplied?.();
      } else {
        setLibrary(result);
        setMessage(`${row.title}：${actions[op]}成功，未修改机器人。`);
        emitSettingSaved({scope:'extension-library',peerId,tabId,summary:actions[op]});
      }
    } catch (e) { if (!ctrl.signal.aborted) setError(`${actions[op]}未完成：${e.message}`); }
    finally { if (active.current === ctrl) {active.current=null; setBusy('');} }
  }

  const all = library ? entries(library) : [];
  const rows = all.filter(row=>!(target || savedOnly) || row.saved);
  const visible = rows.filter(row=>(group === 'all' || group === row.kind) &&
    [row.id,row.title,row.description].join(' ').toLowerCase().includes(search.trim().toLowerCase()));
  const disabled = Boolean(busy);
  const Heading = target ? 'h2' : 'h1';
  return <div className="ext-library">
    <header className="command-bar">
      <div>
        <Heading className="command-title">{target ? `为「${target.name}」选用扩展` : '扩展库'}</Heading>
        <p>{target ? `只显示「${device}」已入库的扩展。选用时核对目标，不覆盖同名项。`
          : '随附市场目录只用于选择。入库不等于安装；凭据、启用状态和权限留在各机器人。'}</p>
      </div>
      <div className="ext-controls">
        {!target && peers.length > 1 && onSelectPeer && (
          <select className="f-select" style={{width:'auto'}} value={peerId} disabled={disabled} onChange={e=>onSelectPeer(e.target.value)} aria-label="切换扩展库设备">
            {peers.filter(p=>p.peerId!=='local-wsl2' && (p.connected || p.peerId===peerId)).map(p=><option key={p.peerId} value={p.peerId}>{p.name} ({p.peerId}){p.connected?'':' · 离线'}</option>)}
          </select>
        )}
        {target && <button className="f-btn" disabled={disabled} onClick={onManage}>配置设备扩展库</button>}
        <button className="f-btn" disabled={disabled} onClick={load}>刷新扩展库</button>
      </div>
    </header>
    {error && <div role="alert">{error}</div>}
    {(busy || message) && <div role="status">{busy || message}</div>}
    {library && <>
      {!isLocal && !library.supportsApply ? <p role="status">此版本只支持远程管理扩展库，请在目标设备本机为机器人选用。</p> :
        !target && <Destination bots={allBots} peerId={peerId} onChoose={onChooseBot} busy={disabled} />}
      <section className="f-card" aria-label={target?'可选扩展':'设备扩展目录'}>
        <div className="ext-controls">
          <div className="segmented" role="group" aria-label="扩展类型">
            {Object.entries({all:'全部',...groups}).map(([key,label])=><button key={key} className={`segmented-btn ${group===key?'active':''}`}
              aria-pressed={group===key} disabled={disabled} onClick={()=>setGroup(key)}>{label} {key==='all'?rows.length:rows.filter(r=>r.kind===key).length}</button>)}
          </div>
          <label>搜索扩展<input type="search" className="f-input" value={search} onChange={e=>setSearch(e.target.value)} /></label>
          {!target && <label><input type="checkbox" checked={savedOnly} onChange={e=>setSavedOnly(e.target.checked)} /> 仅已入库（{library.items.length}）</label>}
        </div>
        {!visible.length && <p>{!rows.length ? '尚未入库。请先在目标设备的扩展库选择插件、MCP 或技能。' : '没有匹配项，请更换类型或清空搜索。'}</p>}
        {visible.map(row=><article className="f-list-row ext-entry" key={keyOf(row)}>
          <div>
            <strong>{row.title}</strong> <span className="f-pill">{groups[row.kind]}</span> {row.saved && !target && <b>已入库</b>}
            <p>{row.description}</p>
            <small>{row.id}{row.version && ` · v${row.version}`}{row.url && ` · ${row.url}`}</small>
            {row.blocked && <p>{row.blocked}</p>}
            {row.kind==='mcp' && !row.blocked && (target ? <p>停用模板 · 超时 {row.timeoutMs} 毫秒 · 每分钟 {row.maxCallsPerMinute} 次</p> :
              <Template key={`${row.saved}:${row.timeoutMs}:${row.maxCallsPerMinute}`} row={row} busy={disabled} change={change} />)}
          </div>
          {target ? (!row.blocked && (isLocal || library.supportsApply) && <button className="f-btn" disabled={disabled || hasDraft} onClick={()=>change('apply',row)}>选用到此机器人</button>) :
            row.saved ? <button className="f-btn subtle" disabled={disabled} onClick={()=>change('remove',row)}>移出扩展库</button> :
              !row.blocked && row.kind!=='mcp' && <button className="f-btn" disabled={disabled} onClick={()=>change('add',row)}>加入扩展库</button>}
        </article>)}
      </section>
    </>}
  </div>;
}

export default function ExtensionLibraryPage(props) {
  const [selectedPeer, setSelectedPeer] = useState(props.peerId || 'local');
  const activePeerId = props.target ? (props.peerId || 'local') : selectedPeer;
  if (activePeerId === 'local-wsl2') return <div role="status">请从 WSL 2 的本机控制台管理扩展库，或配对后选择该设备。</div>;
  if (!['127.0.0.1','localhost'].includes(location.hostname) || window.top !== window) {
    return <div role="status">请直接打开电脑上的本机控制台（127.0.0.1）管理本机或已配对的扩展库。</div>;
  }
  return <Library key={activePeerId} {...props} peerId={activePeerId} onSelectPeer={setSelectedPeer} />;
}
