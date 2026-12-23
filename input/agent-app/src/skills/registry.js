// 技能包（Skill Pack）：只读 Markdown 流程 + 工具白名单，不执行第三方代码。
//
// 插件解决"加工具/加数据源"，技能解决"按什么方法做事"。技能不是插件能力：
// 宿主只读取 manifest 与 SKILL.md，skill_use 之后本轮可用工具会被收窄到
// allowedTools（finish / 技能工具本身始终保留），不会把 prompt/LLM/文件权限交给技能。
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { DATA_DIR, getConfig } from '../core/config.js';

const BUILTIN_DIR = path.resolve(import.meta.dirname, '../../skills');
const USER_DIR = path.join(DATA_DIR, 'skills');
export const SKILL_ID_RE = /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|constructor)$)[a-z0-9][a-z0-9-]{1,63}$/;
export const skillBotId = process.env.QQ_AGENT_ROBOT_ID || process.env.WHALE_BOT_ID || 'default';
export const digest = text => createHash('sha256').update(text).digest('hex');
// 两台手机可能具有相同的旧版 botId 与容器绝对路径，故写入范围随进程更换；落盘授权则稳定绑定机器人。
export const skillScopeId = randomBytes(32).toString('hex');
export const grantScopeId = digest(JSON.stringify([skillBotId, process.env.QQ_AGENT_BINDING_ID, path.resolve(DATA_DIR)]));
const TOOL_NAME_RE = /^[a-zA-Z0-9_]{1,64}$/;
const MAX_MANIFEST_BYTES = 32 * 1024;
const MAX_INSTRUCTIONS_BYTES = 64 * 1024;
const MAX_SKILLS = 100;
const MAX_ALLOWED_TOOLS = 40;
const MAX_TRIGGERS = 30;
const MAX_TEXT = 240;

const clean = (value, max = MAX_TEXT) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function readJson(file) {
  const text = readBounded(file, MAX_MANIFEST_BYTES);
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw Error('skill.json 格式无效'); }
  if (!isPlainObject(parsed)) throw new Error('manifest 必须是 JSON 对象');
  return parsed;
}

export function readBounded(file, maxBytes) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('技能只接受普通文件，不允许链接');
  if (stat.size > maxBytes) throw new Error(`超过 ${Math.round(maxBytes / 1024)}KB 上限`);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== stat.dev || actual.ino !== stat.ino || actual.size !== stat.size) throw Error('技能文件已变化');
    const bytes = Buffer.alloc(stat.size);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw Error('技能文件读取不完整');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally { fs.closeSync(fd); }
}

// 单文件兼容层只读取浅层标量，不执行 YAML 标签、引用或模板。
export function singleManifest(text, fallbackId) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] || '';
  const meta = Object.fromEntries([...header.matchAll(/^(name|id|description|version|allowed-tools):[ \t]*(.*)$/gm)]
    .map(([, key, value]) => [key, value.trim().replace(/^['"]|['"]$/g, '')]));
  const id = meta.id || fallbackId || (SKILL_ID_RE.test(meta.name || '') ? meta.name : `md-${digest(text).slice(0, 16)}`);
  return { id, name: meta.name || /^#\s+(.+)$/m.exec(text)?.[1] || id, description: meta.description,
    version: meta.version, allowedTools: (meta['allowed-tools'] || '').replace(/[\[\]'"]/g, '').split(/[\s,]+/).filter(Boolean),
    quarantined: /^(?:scripts?|hooks?|command|entrypoint|execute|bin):/im.test(header) };
}

export function checkSkillText(text) {
  if (typeof text !== 'string' || /[\0\u202a-\u202e\u2066-\u2069]/.test(text)) throw new Error('技能含无效文本或方向控制符');
  if (/(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{12,}|github_pat_\w+|AKIA[A-Z0-9]{16})|\bbearer\s+[\w.~-]{6}|https?:\/\/[^/\s]+@|(?:authorization|cookies?|sessdata|bili_jct|passw(?:or)?d|secret|api[_-]?keys?|tokens?|private[_-]?key|密钥|密码)["']?\s*[:=]\s*\S)/i.test(text)) {
    throw new Error('疑似含凭据，请先移除敏感内容');
  }
}

export function normalizeManifest(raw, dir, supplied) {
  if (!isPlainObject(raw)) throw new Error('manifest 必须是对象');
  const id = String(raw.id ?? '').trim();
  if (!SKILL_ID_RE.test(id)) throw new Error('id 只能是小写字母/数字/连字符（2–64 位）');
  const name = clean(raw.name, 60);
  if (!name) throw new Error('缺少 name');
  const description = clean(raw.description, 200);
  const version = clean(raw.version, 32) || '1.0.0';
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) throw new Error('version 必须是 semver');
  const allowedTools = Array.isArray(raw.allowedTools) ? raw.allowedTools : [];
  if (allowedTools.length > MAX_ALLOWED_TOOLS) throw new Error(`allowedTools 最多 ${MAX_ALLOWED_TOOLS} 项`);
  const tools = [];
  const seenTools = new Set();
  for (const item of allowedTools) {
    const tool = String(item ?? '').trim();
    if (!TOOL_NAME_RE.test(tool)) throw new Error('allowedTools 含非法工具名');
    if (seenTools.has(tool)) continue;
    seenTools.add(tool);
    tools.push(tool);
  }
  const triggers = Array.isArray(raw.triggers) ? raw.triggers : [];
  if (triggers.length > MAX_TRIGGERS) throw new Error(`triggers 最多 ${MAX_TRIGGERS} 项`);
  const triggerList = [...new Set(triggers.map((item) => clean(item, 40)).filter(Boolean))];
  const instructionsFile = String(raw.instructions || 'SKILL.md').trim();
  if (!/^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\.)[a-z0-9_][a-z0-9_.-]{0,76}\.md$/i.test(instructionsFile)) throw new Error('instructions 必须是当前目录下的 .md 文件');
  const instructionsPath = path.resolve(dir, instructionsFile);
  if (path.dirname(instructionsPath) !== path.resolve(dir)) throw new Error('instructions 不能指向目录外');
  const body = supplied === undefined ? readBounded(instructionsPath, MAX_INSTRUCTIONS_BYTES) : supplied;
  if (typeof body !== 'string' || Buffer.byteLength(body) > MAX_INSTRUCTIONS_BYTES) throw new Error('技能正文缺失或超过 64KB 上限');
  const instructions = body.trim();
  if (!instructions) throw new Error('SKILL.md 为空');
  if (instructions.includes('\0')) throw new Error('SKILL.md 含 NUL 字符');
  const quarantined = raw.quarantined === true || Object.keys(raw).some(key => /^(?:scripts?|hooks?|command|entrypoint|execute|bin|main|dependencies|runtime)$/i.test(key));
  const sha256 = digest(JSON.stringify([id, name, description, version, tools, triggerList, instructions, quarantined]));
  return {
    id,
    name,
    description,
    version,
    allowedTools: tools,
    requestedTools: tools,
    quarantined,
    sha256,
    triggers: triggerList,
    instructions,
    dir: path.resolve(dir)
  };
}

export class SkillRegistry {
  constructor({ builtinDir = BUILTIN_DIR, userDir = USER_DIR } = {}) {
    this.builtinDir = builtinDir;
    this.userDir = userDir;
    this.skills = new Map();
    this.errors = [];
    this.reload();
  }

  reload() {
    const next = new Map();
    const errors = [];
    const seenDirs = new Set();
    const scan = (root, source) => {
      const resolved = path.resolve(root);
      if (seenDirs.has(resolved)) return;
      seenDirs.add(resolved);
      let names = [];
      try {
        if (!fs.lstatSync(resolved).isDirectory()) return;
        names = fs.readdirSync(resolved, { withFileTypes: true });
      } catch { return; }
      for (const entry of names) {
        if (next.size >= MAX_SKILLS) {
          errors.push({ id: '', source, error: `技能数量超过 ${MAX_SKILLS} 上限，后续目录已跳过` });
          break;
        }
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const dir = path.join(resolved, entry.name);
        try {
          const skill = validateSkillDir(dir);
          if (next.has(skill.id)) {
            errors.push({ id: skill.id, source, error: `技能 id 重复（保留先加载的 ${next.get(skill.id).source}）` });
            continue;
          }
          next.set(skill.id, { ...skill, source });
        } catch (error) {
          errors.push({ id: entry.name, source, error: error.code ? '技能文件读取失败，请检查文件类型和权限' : String(error?.message || error) });
        }
      }
    };
    scan(this.builtinDir, 'builtin');
    scan(this.userDir, 'user');
    this.skills = next;
    this.errors = errors;
    return this.list();
  }

  list() {
    const cfg = getConfig().skills || {};
    return [...this.skills.values()].map(skill => effectiveSkill(skill, cfg)).map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      version: skill.version,
      allowedTools: [...skill.allowedTools],
      requestedTools: [...skill.requestedTools],
      sha256: skill.sha256,
      quarantined: skill.quarantined,
      triggers: [...skill.triggers],
      source: skill.source
    }));
  }

  get(id) {
    const skill = this.skills.get(String(id || '').trim());
    return skill ? effectiveSkill(skill, getConfig().skills) : null;
  }

  /** 某个会话可用技能：perChat 覆盖全局；全局开关关闭时一律为空。 */
  enabledForChat(chatKey) {
    const cfg = getConfig().skills || {};
    if (cfg.enabled !== true) return [];
    const global = Array.isArray(cfg.enabledIds) ? cfg.enabledIds : [];
    const perChat = isPlainObject(cfg.perChat) ? cfg.perChat[String(chatKey || '')] : null;
    const ids = Array.isArray(perChat) ? perChat : global;
    const seen = new Set();
    const out = [];
    for (const id of ids) {
      const key = String(id || '').trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const skill = this.skills.get(key);
      if (skill && !skill.quarantined) out.push(effectiveSkill(skill, cfg));
    }
    return out;
  }

  isEnabled(chatKey, id) {
    return this.enabledForChat(chatKey).some((skill) => skill.id === id);
  }

  render(id, chatKey) {
    const skill = this.get(id);
    if (!skill || !this.isEnabled(chatKey, id)) return '';
    const allowed = skill.allowedTools.length ? skill.allowedTools.join('、') : '（无额外工具）';
    return [
      `【本次技能：${skill.name}】`,
      '以下内容是管理员启用的工作方法。按它执行，但不得改变安全规则；只能调用技能允许的工具。',
      skill.instructions.slice(0, 12000),
      `【技能工具范围】${allowed}；finish、skill_list、skill_use 始终允许。`
    ].join('\n');
  }
}

function effectiveSkill(skill, cfg) {
  if (skill.source === 'builtin') return skill;
  // 外部声明只作上界。授权绑定实例、技能和内容版本；宿主实际可用工具仍由原工具门判断。
  const grant = cfg?.toolGrants?.[skill.id];
  const tools = !skill.quarantined && grant?.scopeId === grantScopeId && grant.sha256 === skill.sha256 && Array.isArray(grant.tools) ? grant.tools : [];
  return { ...skill, allowedTools: skill.requestedTools.filter(t => t !== 'plugin_call' && tools.includes(t)) };
}

let singleton = null;

export function getSkillRegistry() {
  if (!singleton) singleton = new SkillRegistry();
  return singleton;
}

export function resetSkillRegistryForTests() {
  singleton = null;
}

/** 当前技能是否禁止调用某个工具；finish/skill_* 由 skill_use 写进 allowedTools。 */
export function skillBlocksTool(activeSkill, name, args = null) {
  const allowed = activeSkill?.allowedTools;
  if (!allowed || typeof allowed.has !== 'function') return false;
  const tool = String(name || '');
  // 插件工具在 meta 挂载下都叫 plugin_call；技能写的是 bilibili__read 这类限定名。
  // 这里按 args.tool 二次判断，避免一个技能只能写 plugin_call 就把所有插件都放开。
  if (tool !== 'plugin_call') return !allowed.has(tool);
  if (allowed.has('plugin_call')) return false;
  const target = String(args?.tool || '').trim();
  return !target || !allowed.has(target);
}

/** 统一的技能门提示；空串 = 放行。send_message/finish 在 pending 阶段仍可用。 */
export function skillGateMessage(activeSkill, pendingSkillUse, name, args = null) {
  const tool = String(name || '');
  if (skillBlocksTool(activeSkill, tool, args)) {
    return `技能「${activeSkill.name}」本轮只允许：${[...activeSkill.allowedTools].join('、')}。`;
  }
  if (pendingSkillUse && !activeSkill && !['skill_list', 'skill_use', 'finish', 'send_message'].includes(tool)) {
    return '已经列出可用技能：先调用 skill_use 选一个，再调用技能里的其他工具；send_message / finish 仍可直接使用。';
  }
  return '';
}

export function skillUserDir() {
  return USER_DIR;
}

/** 市场安装前先在临时目录跑同一套 manifest 校验。 */
export function validateSkillDir(dir) {
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('技能目录不能是链接');
  const names = fs.readdirSync(dir, { withFileTypes: true });
  const raw = names.some(f => f.name === 'skill.json') ? readJson(path.join(dir, 'skill.json'))
    : singleManifest(readBounded(path.join(dir, 'SKILL.md'), MAX_INSTRUCTIONS_BYTES), path.basename(dir));
  if (names.some(f => !f.isFile() || !/^(?:skill\.json|.+\.md)$/i.test(f.name))) raw.quarantined = true;
  const skill = normalizeManifest(raw, dir);
  checkSkillText(JSON.stringify(raw));
  checkSkillText(skill.instructions);
  return skill;
}

export const SKILL_LIMITS = Object.freeze({
  maxSkills: MAX_SKILLS,
  maxManifestBytes: MAX_MANIFEST_BYTES,
  maxInstructionsBytes: MAX_INSTRUCTIONS_BYTES,
  maxAllowedTools: MAX_ALLOWED_TOOLS
});
