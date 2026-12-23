// 所有入口只产出规范化后的两份纯文本。来源里的额外文件绝不落盘，也不会成为运行时命令。
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { isIP } from 'node:net';
import { DATA_DIR } from '../core/config.js';
import { validateFetchUrl, isPrivateIp } from '../llm/safe-fetch.js';
import { checkSkillText, digest, getSkillRegistry, normalizeManifest, readBounded, singleManifest,
  SKILL_ID_RE, SKILL_LIMITS, skillUserDir, validateSkillDir } from './registry.js';

const MAX_INDEX = 256 * 1024;
const MAX_PACKAGE = 512 * 1024;
const MAX_FILE = 128 * 1024;
const MAX_FILES = 8;
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const parse = text => {
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw Error('技能 JSON 格式有误'); }
};

export function safeFileName(name) {
  return /^(?:[a-z0-9_-][a-z0-9_.-]{0,63}\/){0,3}[a-z0-9_-][a-z0-9_.-]{0,75}\.[a-z0-9]{1,10}$/i.test(name)
    && !/(?:^|\/)(?:aux|con|nul|prn|com[1-9]|lpt[1-9]|credentials?|secrets?|config|cookies?|tokens?|id_rsa)(?:\.|\/)|\.(?:pem|key|p12|env|crt|sqlite|db)$|\.\./i.test(name);
}

export function decodePackage(files, fallbackId, source) {
  if (!record(files) || Object.keys(files).length > MAX_FILES) throw Error('技能包最多 8 个文件');
  let bytes = 0;
  const names = new Set();
  for (const [name, text] of Object.entries(files)) {
    if (!safeFileName(name) || names.has(name.toLowerCase())) throw Error('文件名不安全或重复');
    names.add(name.toLowerCase());
    if (typeof text !== 'string') throw Error('文件内容必须是文本');
    const size = Buffer.byteLength(text);
    bytes += size;
    if (size > (name === 'skill.json' ? SKILL_LIMITS.maxManifestBytes : MAX_FILE) || bytes > MAX_PACKAGE) throw Error('技能文件超过大小上限');
    checkSkillText(text);
  }
  const raw = Object.hasOwn(files, 'skill.json') ? parse(files['skill.json'])
    : singleManifest(String(files['SKILL.md'] || '').replace(/^\uFEFF/, ''), fallbackId);
  if (!record(raw)) throw Error('skill.json 必须是对象');
  checkSkillText(JSON.stringify(raw));
  const doc = raw.instructions || 'SKILL.md';
  if (typeof doc !== 'string' || !Object.hasOwn(files, doc)) throw Error('缺少技能正文 SKILL.md');
  if (Object.keys(files).some(name => name !== 'skill.json' && !/\.md$/i.test(name))) raw.quarantined = true;
  const skill = normalizeManifest(raw, '.', files[doc].replace(/^\uFEFF/, ''));
  if (fallbackId && fallbackId !== skill.id) throw Error('技能 id 与选择项不一致');
  const { id, name, description, version, requestedTools, triggers, quarantined, instructions } = skill;
  const manifest = { id, name, description, version, allowedTools: requestedTools, triggers, quarantined };
  const sha256 = digest(JSON.stringify([source, manifest, Object.keys(files).sort().map(k => [k, digest(files[k])])]));
  return { ok: true, manifest, instructions, quarantined, source, sha256, bytes, fileNames: Object.keys(files) };
}

function plainFiles({ manifest, instructions }) {
  return { 'skill.json': JSON.stringify(manifest, null, 2), 'SKILL.md': instructions };
}

export function exportSkill(id) {
  const skill = getSkillRegistry().get(id);
  if (!skill || skill.quarantined) throw Error('技能不存在或仍待隔离授权');
  const { name, version, description, requestedTools, triggers, instructions } = skill;
  const files = plainFiles({ manifest: { id: skill.id, name, version, description, allowedTools: requestedTools, triggers }, instructions });
  decodePackage(files, skill.id, 'export');
  return { ok: true, files, sha256: skill.sha256 };
}

function directory(root, create) {
  if (create) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(root).isDirectory() || path.relative(fs.realpathSync(root), path.resolve(root))) throw Error('技能目录不允许链接或重定向');
  return root;
}

// 受管 worker 各自有独立数据目录。设备只共享显式发布的、按内容寻址的包，不共享配置、授权或凭据。
const androidLayout = /^\/(?:agent\/data|opt\/whale\/(?:instance-data|bindings))(?:\/|$)/.test(DATA_DIR);
const poolDir = path.resolve(process.env.WHALE_SKILL_POOL_DIR || (androidLayout ? '/opt/whale/skill-pool' : path.join(DATA_DIR, 'skill-pool')));

function poolPackage(poolId) {
  if (!/^[a-f0-9]{64}$/.test(poolId)) throw Error('资源编号无效');
  const raw = readBounded(path.join(directory(poolDir, false), poolId + '.json'), MAX_PACKAGE);
  if (digest(raw) !== poolId) throw Error('共享包摘要不匹配');
  return decodePackage(parse(raw), '', 'pool:' + poolId);
}

export function listPool() {
  if (!fs.existsSync(poolDir)) return { ok: true, skills: [] };
  const skills = [];
  for (const file of fs.readdirSync(directory(poolDir, false)).filter(f => /^[a-f0-9]{64}\.json$/.test(f)).slice(0, SKILL_LIMITS.maxSkills)) {
    const poolId = file.slice(0, -5);
    try { skills.push({ ...poolPackage(poolId).manifest, poolId }); } catch { /* 不列出被篡改的条目 */ }
  }
  return { ok: true, skills };
}

export function publishSkill({ id, confirm, expectedSha256 }) {
  if (confirm !== true) throw Error('共享正文前需要确认');
  const { files, sha256 } = exportSkill(id);
  if (expectedSha256 !== sha256) throw Error('内容已变化，请重新确认共享');
  const text = JSON.stringify(files);
  const poolId = digest(text);
  const target = path.join(directory(poolDir, true), poolId + '.json');
  if (!fs.existsSync(target)) {
    if (fs.readdirSync(poolDir).length >= SKILL_LIMITS.maxSkills) throw Error('设备资源池已满');
    fs.writeFileSync(target, text, { flag: 'wx', mode: 0o600 });
  }
  poolPackage(poolId);
  return { ok: true, poolId };
}

function publicUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 1024 || /[?#\\\s%]|(?:^|\/)\.\.(?:\/|$)/.test(raw)) throw Error('请提供不含参数、凭据及上级路径的公开 HTTPS 地址');
  checkSkillText(raw);
  let url;
  try { url = new URL(raw); } catch { throw Error('地址无效'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !url.hostname.includes('.') || isIP(url.hostname)
    || /(?:\.|^)(?:localhost|local|internal|lan|home|arpa)\.?$/i.test(url.hostname) || url.hostname.endsWith('.')) throw Error('只允许公网 HTTPS 标准端口');
  return url;
}

// 对临时指定的源不继承 allowPrivateIndex、代理凭据或 Cookie，解析后固定地址，禁止重定向与压缩。
async function publicText(url, maxBytes, signal) {
  const { ip } = await validateFetchUrl(url.href, { allowPrivate: false });
  if (isPrivateIp(ip)) throw Error('不允许访问内网地址');
  return new Promise((resolve, reject) => {
    const req = https.get({ hostname: ip, servername: url.hostname, path: url.pathname, signal, agent: false,
      headers: { host: url.hostname, 'accept-encoding': 'identity', 'user-agent': 'WhaleOneBot-Skills' } }, res => {
      if (res.statusCode !== 200 || !['identity', undefined].includes(res.headers['content-encoding'])) {
        res.destroy(); reject(Error('技能源需要直接返回未压缩的 HTTP 200')); return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) { res.destroy(Error('技能源响应过大')); return; }
        chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        try { resolve(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks))); }
        catch { reject(Error('请使用 UTF-8 文本')); }
      });
    });
    req.on('error', reject);
  });
}

function githubUrl(raw) {
  const url = publicUrl(raw);
  if (url.hostname === 'github.com') {
    const hit = /^\/([\w.-]+\/[\w.-]+)\/(blob|tree)\/([\w.-]+)(\/[\w./-]+)?$/.exec(url.pathname);
    if (!hit) throw Error('请使用 GitHub 文件或目录链接');
    url.hostname = 'raw.githubusercontent.com';
    url.pathname = `/${hit[1]}/${hit[3]}${hit[4] || ''}`.replace(/\/$/, '') + (hit[2] === 'tree' ? '/SKILL.md' : '');
  }
  if (url.hostname !== 'raw.githubusercontent.com' || !/^\/[\w.-]+\/[\w.-]+\/[\w.-]+\/(?:[\w.-]+\/)*SKILL\.md$/.test(url.pathname)) throw Error('仅接收公开 GitHub SKILL.md');
  return url;
}

export async function previewExternal(body, fetchText = publicText) {
  if (['markdown', 'files', 'poolId', 'url', 'indexUrl'].filter(k => Object.hasOwn(body, k)).length !== 1) throw Error('请选择一个技能来源');
  if (Object.hasOwn(body, 'poolId')) return poolPackage(body.poolId);
  if (Object.hasOwn(body, 'markdown')) return decodePackage({ 'SKILL.md': body.markdown }, body.id, 'local');
  if (Object.hasOwn(body, 'files')) return decodePackage(body.files, body.id, 'local');
  const signal = AbortSignal.timeout(18000);
  if (Object.hasOwn(body, 'url')) {
    const url = githubUrl(body.url);
    return decodePackage({ 'SKILL.md': await fetchText(url, SKILL_LIMITS.maxInstructionsBytes, signal) }, body.id, url.href);
  }
  const index = publicUrl(body.indexUrl);
  if (!SKILL_ID_RE.test(body.id || '')) throw Error('请填写索引内的技能 id');
  const entries = parse(await fetchText(index, MAX_INDEX, signal))?.skills;
  const item = Array.isArray(entries) && entries.slice(0, 200).find(s => s?.id === body.id);
  if (!record(item?.files) || Object.keys(item.files).length > MAX_FILES) throw Error('索引缺少有效文件列表');
  const files = Object.create(null);
  let remaining = MAX_PACKAGE;
  for (const [name, meta] of Object.entries(item.files)) {
    const target = meta?.url || meta?.path;
    if (!safeFileName(name) || typeof target !== 'string' || !/^[a-f0-9]{64}$/i.test(meta?.sha256 || '') || /[?#\\\s%]|(?:^|\/)\.\.(?:\/|$)/.test(target)) throw Error('索引文件路径或摘要无效');
    const url = publicUrl(new URL(target, index).href);
    if (url.origin !== index.origin) throw Error('自定义索引仅允许同源文件');
    const text = await fetchText(url, Math.min(MAX_FILE, remaining), signal);
    if (digest(text) !== meta.sha256.toLowerCase()) throw Error('索引文件摘要不匹配');
    remaining -= Buffer.byteLength(text);
    files[name] = text;
  }
  return decodePackage(files, item.id, index.href);
}

export function installPackage(preview, resetAccess) {
  const registry = getSkillRegistry();
  const { id } = preview.manifest;
  if (typeof id !== 'string' || !SKILL_ID_RE.test(id) || typeof resetAccess !== 'function') throw Error('安装参数不完整');
  const userDir = directory(path.resolve(skillUserDir()), true);
  const current = registry.get(id);
  if (current?.source === 'builtin') throw Error('不能覆盖内置技能');
  const target = path.join(userDir, id);
  if ((current && current.dir !== target) || (!current && fs.existsSync(target))) throw Error('存在同名目录或技能，请先手动检查');
  if (current) {
    directory(target, false);
    if (fs.readdirSync(target).some(f => !['skill.json', 'SKILL.md'].includes(f))) throw Error('该目录还有其他文件，请先备份并移走');
    if (validateSkillDir(target).sha256 !== current.sha256) throw Error('本地技能已变化，请重新扫描');
  }
  const temp = fs.mkdtempSync(path.join(userDir, '.tmp-'));
  const backup = temp + '-old';
  let moved = false, placed = false;
  try {
    for (const [name, text] of Object.entries(plainFiles(preview))) fs.writeFileSync(path.join(temp, name), text, { flag: 'wx', mode: 0o600 });
    const validated = validateSkillDir(temp);
    if (validated.id !== id) throw Error('预览与安装内容不一致');
    if (current) { fs.renameSync(target, backup); moved = true; }
    fs.renameSync(temp, target);
    placed = true;
    registry.reload();
    const installed = registry.get(id);
    if (installed?.dir !== target || installed.sha256 !== validated.sha256) throw Error('安装后未能加载');
    resetAccess(id);
  } catch (error) {
    if (placed) fs.renameSync(target, temp);
    if (moved) fs.renameSync(backup, target);
    registry.reload();
    throw error;
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  if (moved) { try { fs.rmSync(backup, { recursive: true, force: true }); } catch { /* 已提交，保留隐藏备份 */ } }
  return { ok: true, updated: Boolean(current), skill: registry.list().find(s => s.id === id), sourceUrl: preview.source };
}
