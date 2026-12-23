// Device-level selections, not an install directory. Persist only references to
// shipped catalog entries and bounded numeric defaults. Grants stay on each bot.
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';

export class LibraryError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
export function libraryOnlyRoute(route) {
  try {
    const decoded = decodeURIComponent(route.split('?')[0]).replaceAll('\\','/');
    const normalized = new URL('http://localhost/' + decoded).pathname.replace(/\/{2,}/g,'/');
    return /\/(?:extension-library|mcp\/select)(?:\/|$)/i.test(normalized);
  } catch { return true; }
}
function check(value, message = '扩展库参数无效', status) {
  if (!value) throw new LibraryError(message, status);
}
const digest = text => createHash('sha256').update(text).digest('hex');
const validId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,70}$/i.test(id);
const validHash = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const kinds = ['plugins','mcp','skills'];
const same = (a,b) => a.kind === b.kind && a.id === b.id;
const shape = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).every(k=>keys.includes(k)) && keys.every(k=>Object.hasOwn(obj,k));
const limits = ({timeoutMs,maxCallsPerMinute}) => {
  check(Number.isInteger(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 120000, 'MCP 超时应为 1000–120000 毫秒');
  check(Number.isInteger(maxCallsPerMinute) && maxCallsPerMinute >= 1 && maxCallsPerMinute <= 120, 'MCP 每分钟调用上限应为 1–120');
  return {timeoutMs,maxCallsPerMinute};
};

function readJson(root, ...parts) {
  const file = path.join(root,...parts);
  const stat = fs.lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && stat.size <= 2 * 1024 * 1024 && fs.realpathSync(file) === file,
    '扩展库文件异常，未读取或覆盖', 409);
  return JSON.parse(fs.readFileSync(file,'utf8'));
}

// Match the agent's packageHash, not the SHA of an individual skill file.
function skillHash(files) {
  const names = Object.keys(files).sort();
  check(names.includes('SKILL.md') && names.every(n=>validHash(files[n].sha256)));
  return digest(names.map(n=>`${n}:${files[n].sha256}`).join('\n'));
}

function catalogEntry(kind, row) {
  check(validId(row.id));
  const item = {kind,id:row.id,title:String(row.title || row.name || row.id).slice(0,120),
    description:String(row.description || '').slice(0,500)};
  if (kind !== 'mcp') {
    check(typeof row.version === 'string' && /^[a-z0-9.+_-]{1,64}$/i.test(row.version));
    const sha256 = kind === 'plugins' ? row.sha256 : skillHash(row.files);
    check(validHash(sha256));
    // Same incomplete login bundle rejected by the runtime's plugin index.
    if (kind === 'plugins' && sha256 === '0d5c0b3f6a7de6040128eee12c9219f352295e64b1f7783eeca28bd08c3f2f58') {
      return {...item,blocked:'此版本缺少登录依赖，等待完整归档'};
    }
    return {...item,version:row.version,sha256};
  }
  const config = row.config;
  if (!['http','sse'].includes(config?.transport)) return {...item,blocked:'本地进程须在机器人内单独配置'};
  let url;
  try { url = new URL(config.url); } catch { /* unsupported template */ }
  // Only public, credential-free endpoint templates from the shipped snapshot.
  // Never cache a bot's actual URL, authorization headers, args, or environment.
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      url.hostname === 'example.com' || !/^\/mcp\/?$/.test(url.pathname) || config.id !== row.id ||
      Object.values(config.headers || {}).some(Boolean)) {
    return {...item,blocked:'请在机器人内单独填写地址或凭据'};
  }
  const endpoint = {transport:config.transport,url:url.href};
  return {...item,...endpoint,sha256:digest(JSON.stringify(endpoint)),...limits(config)};
}

function readCatalog(root) {
  const catalog = [];
  for (const kind of kinds) {
    const index = readJson(root,'market',kind,'index.json');
    const rows = index[kind === 'mcp' ? 'servers' : kind];
    check(Array.isArray(rows) && rows.length <= 512, '随附市场目录异常', 409);
    for (const row of rows) {
      const item = catalogEntry(kind,row);
      check(!catalog.some(e=>same(e,item)), '随附市场目录有重复条目', 409);
      catalog.push(item);
    }
  }
  return catalog;
}

const selectionKeys = kind => ['kind','id','sha256',...(kind === 'mcp' ? ['timeoutMs','maxCallsPerMinute'] : ['version'])];
function selection(item, options) {
  const {id,kind,sha256,version} = item;
  return {kind,id,sha256,...(kind === 'mcp' ? limits(options) : {version})};
}
function loadSelections(root) {
  let stored;
  try { stored = readJson(root,'extension-library.json'); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const valid = shape(stored,['schema','items']) && stored.schema === 1 && Array.isArray(stored.items) && stored.items.length <= 1536;
  check(valid,'扩展库已损坏，未覆盖',409);
  const result = [];
  for (const item of stored.items) {
    check(item && kinds.includes(item.kind) && shape(item,selectionKeys(item.kind)) && validId(item.id) && validHash(item.sha256)
      && (item.kind === 'mcp' || (typeof item.version === 'string' && /^[a-z0-9.+_-]{1,64}$/i.test(item.version)))
      && !result.some(e=>same(e,item)), '扩展库条目异常，未覆盖',409);
    result.push(selection(item,item));
  }
  return result;
}

export class ExtensionLibrary {
  #home; #repo; #applying = new Set();
  constructor(home,repoRoot) { this.#home=home; this.#repo=repoRoot; }
  read() {
    const catalog = readCatalog(fs.realpathSync(this.#repo));
    const items = loadSelections(fs.realpathSync(this.#home));
    const revision = digest(JSON.stringify([catalog,items]));
    return {ok:true,peerId:'local',revision,catalog,items};
  }
  async change(body, callAgent) {
    const {op,kind,id,botId,coreId} = body || {};
    check(body?.peerId === 'local', '仅支持本机扩展库',403);
    check(['add','remove','configure','apply'].includes(op) && kinds.includes(kind) && validId(id) && body.confirm === true);
    const configure = kind === 'mcp' && (op === 'add' || op === 'configure');
    check(shape(body,['peerId','op','kind','id','revision','confirm',...(configure ? ['timeoutMs','maxCallsPerMinute'] : []),
      ...(op === 'apply' ? ['botId','coreId'] : [])]));
    const {catalog,items,revision} = this.read();
    check(body.revision === revision,'扩展库有变化，请刷新再确认',409);
    const entry = catalog.find(item=>same(item,body));
    const pos = items.findIndex(item=>same(item,body));
    check(op === 'add' ? pos < 0 : pos >= 0,'条目不存在或已入库，请刷新',409);
    if (op !== 'remove') {
      check(entry && !entry.blocked && (pos < 0 || (entry.sha256 === items[pos].sha256 && entry.version === items[pos].version)),
        '条目不受支持或快照已变，请核对后重新入库',409);
    }
    if (op === 'apply') {
      check(validId(botId) && validId(coreId));
      check(!this.#applying.has(botId),'当前机器人正在选用扩展，请稍后刷新',409);
      this.#applying.add(botId);
      try {
        const request = (route, payload) => {
          if (payload) check(this.read().revision === revision,'扩展库有变化，请刷新再确认',409);
          return callAgent(botId,coreId,route,payload);
        };
        await installSelection({...entry,...items[pos]}, botId, request);
        return {ok:true,kind,id,botId};
      } finally { this.#applying.delete(botId); }
    }
    if (op === 'remove') items.splice(pos,1);
    else if (op === 'add') items.push(selection(entry,body));
    else { check(configure); items[pos]=selection(entry,body); }
    const file = path.join(fs.realpathSync(this.#home),'extension-library.json');
    const temp = file+'.'+randomUUID();
    try {
      fs.writeFileSync(temp,JSON.stringify({schema:1,items},null,2),{flag:'wx',mode:0o600});
      fs.renameSync(temp,file);
    } finally { try { fs.unlinkSync(temp); } catch {} }
    return this.read();
  }
}

async function installSelection(item, botId, request) {
  const {id,kind,sha256,version} = item;
  const absent = list => check(Array.isArray(list) && !list.some(r=>r.id === id && r.installed !== false),
    '同名条目已存在或已装列表不可用，请到机器人内管理',409);
  const target = doc => check(doc.botId === botId && typeof doc.scopeId === 'string' && doc.scopeId,
    '运行端不支持实例核验，请先更新核心',409);
  const mismatch = '机器人当前索引与库内版本不一致，未安装';
  let result;
  if (kind === 'plugins') {
    const index = await request('/api/plugins/index');
    check(index.pinnedInstall === true && index.stale === false,'需要支持固定版本安装的核心和最新插件索引',409);
    const rows = index.plugins?.filter(row=>row.id === id);
    check(rows?.length === 1 && rows[0].compatible === true && rows[0].version === version && rows[0].sha256 === sha256,mismatch,409);
    absent((await request('/api/plugins')).plugins);
    result = await request('/api/plugins/install',{id,expectedSha256:sha256,expectedVersion:version,confirm:true});
    check(result.id === id && !result.upgraded,'插件结果不匹配，请刷新已装列表',409);
  } else if (kind === 'skills') {
    const current = await request('/api/skills');
    target(current); absent(current.skills);
    const preview = await request(`/api/skills/market/preview?full=1&id=${encodeURIComponent(id)}`);
    target(preview);
    check(preview.scopeId === current.scopeId && preview.stale === false && preview.entry?.id === id &&
      preview.entry.sha256 === sha256 && preview.entry.version === version && current.revision,mismatch,409);
    const fresh = await request('/api/skills');
    target(fresh); absent(fresh.skills);
    check(fresh.scopeId === current.scopeId && current.revision === fresh.revision,'机器人技能状态已变化，请刷新',409);
    result = await request('/api/skills/market/install',{id,scopeId:current.scopeId,revision:current.revision,expectedSha256:sha256,confirm:true});
    check(result.skill?.id === id && !result.updated,'技能结果不匹配，请刷新已装列表',409);
  } else {
    const current = await request('/api/mcp');
    check(current.managed === false,'请在本机机器人本体选择服务',403);
    target(current); absent(current.status);
    const server = {id,transport:item.transport,url:item.url,...limits(item),enabled:false,toolMounting:'meta'};
    result = await request('/api/mcp/select',{botId,scopeId:current.scopeId,server,confirm:true});
    target(result);
    check(result.scopeId === current.scopeId && result.id === id && result.enabled === false,'MCP 结果不匹配，请刷新已装列表',409);
  }
  check(result.ok === true,'未收到成功回执，请核对机器人已装列表',502);
}
