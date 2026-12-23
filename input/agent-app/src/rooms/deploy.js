import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getConfig } from '../core/config.js';
import { decodePackage, installPackage } from '../skills/exchange.js';
import { checkSkillText, digest, getSkillRegistry, grantScopeId, readBounded, SKILL_LIMITS, skillUserDir } from '../skills/registry.js';

// The room store owns approval and status. Only its persisted task supplies data;
// neither an id in the model response nor the title can select an existing skill.
function candidate(task) {
  const { id: job, title, artifact, permission } = task;
  if (typeof job !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(job)
    || !['limited', 'full'].includes(permission) || typeof title !== 'string' || !/技能|skill/i.test(title)
    || typeof artifact !== 'string' || artifact.length > 12000 || !artifact.trim()) throw Error('仅支持已确认的文本技能任务');
  const id = 'room-' + job;
  const text = artifact.trim();
  for (const value of [title, text]) {
    const normalized = value.normalize('NFKC');
    checkSkillText(normalized);
    if (/(?:api\s+key|口令|令牌|凭据|私钥|访问码|密码|密钥)["']?\s*(?:[:=]|为|是)\s*\S|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i.test(normalized)) throw Error('疑似含凭据，请先移除敏感内容');
  }
  // Accept only a shallow display header, not arbitrary front matter. Never
  // forward a model-provided manifest, dependency list, tool grant or script.
  if (text.startsWith('---')) {
    const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
    if (!header || !text.slice(header[0].length).trim() || header[1].split(/\r?\n/).some(line => !/^(name|description|version):[ \t]*\S/.test(line))) {
      throw Error('技能头仅允许名称、说明和版本');
    }
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|```|~~~|#!|<\/?[a-z]|javascript:|\$\(|\b(?:require|eval|exec|import|print|alert)\s*\(|\b(?:process|child_process|Deno|console)\s*\./i.test(text)
    || /["']?\b(?:(?:allowed[-_]?)?tools?|scripts?|hooks?|command|entrypoint|execute|bin|main|(?:dev)?dependencies|requires?|runtime|permissions?)["']?\s*[:=]/i.test(text)
    || /^\s*(?:import|export|function|const|let|var|def|class|from|bash|sh|node|python\d*|powershell|pwsh|curl|npm|pip)\s/im.test(text)) {
    throw Error('仅支持无脚本、无工具、无依赖的文本流程');
  }
  const preview = decodePackage({ 'SKILL.md': text }, id, 'room');
  if (preview.quarantined || preview.manifest.allowedTools.length) throw Error('技能非纯文本流程');
  // Distinguish our installation from a later import of identical Markdown.
  preview.manifest.roomTask = digest(JSON.stringify([grantScopeId, job, title, permission, artifact]));
  const root = path.resolve(skillUserDir());
  for (const dir of [path.dirname(root), root]) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || path.relative(fs.realpathSync(dir), dir))) throw Error('技能目录不能重定向');
  }
  return { id, preview, root, target: path.join(root, id) };
}

// Refuse stale references rather than modifying unrelated configuration.
function assertDisabled(id) {
  const cfg = getConfig().skills || {};
  if ([cfg.enabledIds, ...Object.values(cfg.perChat || {})].some(list => Array.isArray(list) && list.some(v => String(v).trim() === id))
    || Object.hasOwn(cfg.toolGrants || {}, id)) throw Error('技能已有启用或授权记录，请先检查技能设置');
}

function verifyFiles(dir, preview) {
  const files = { 'SKILL.md': preview.instructions, 'skill.json': JSON.stringify(preview.manifest, null, 2) };
  if (!fs.lstatSync(dir).isDirectory() || path.relative(fs.realpathSync(dir), dir) || fs.readdirSync(dir).length !== 2) throw Error('技能目录已变化');
  for (const [name, expected] of Object.entries(files)) {
    const file = path.join(dir, name);
    const bytes = Buffer.byteLength(expected);
    if (fs.lstatSync(file).size !== bytes || readBounded(file, bytes) !== expected) throw Error('技能内容已变化');
  }
}

export function deploySkill(task) {
  if (!/^SKILL\.md 草稿(?: · |$)/.test(task.summary)) throw Error('仅支持技能草稿');
  const { id, preview, target } = candidate(task);
  assertDisabled(id);
  const registry = getSkillRegistry();
  const current = registry.reload();
  if (current.length >= SKILL_LIMITS.maxSkills || registry.get(id) || fs.lstatSync(target, { throwIfNoEntry: false })) throw Error('技能已存在或容量已满');
  // installPackage validates in staging and reverts on a post-install error.
  installPackage(preview, () => { assertDisabled(id); verifyFiles(target, preview); });
  return { id };
}

export function rollbackSkill(task) {
  const { id, preview, root, target } = candidate(task);
  assertDisabled(id);
  verifyFiles(target, preview);
  const registry = getSkillRegistry();
  registry.reload();
  const current = registry.get(id);
  if (current?.source !== 'user' || current.dir !== target || registry.errors.some(e => e.id === id)) throw Error('技能来源已变化');
  // Detach atomically; keep a recoverable copy until the registry confirms
  // absence. Never recursively delete a directory that someone may have edited.
  const backup = path.join(root, '.room-revert-' + randomUUID());
  fs.renameSync(target, backup);
  try {
    registry.reload();
    if (registry.get(id)) throw Error('技能仍在使用');
    verifyFiles(backup, preview);
  } catch (error) {
    if (!fs.lstatSync(target, { throwIfNoEntry: false })) fs.renameSync(backup, target);
    registry.reload();
    throw error;
  }
  try {
    fs.unlinkSync(path.join(backup, 'SKILL.md'));
    fs.unlinkSync(path.join(backup, 'skill.json'));
    fs.rmdirSync(backup);
  } catch { /* Unloaded; retain any inaccessible files under the hidden backup. */ }
  return { id };
}
