/**
 * [layer: shell-linux] 100% 兼容手机端 CoreArchive.java 的 `.whalebackup` 二进制编解码与跨端导入导出。
 *
 * 严格遵循 Android CoreArchive.java 线缆格式（Whale.Core.Backup.1）：
 *   [put(MAGIC)][put(version)][put(name)][put(persona)]
 *   [int32BE platforms.length][...put(platform)]
 *   [int32BE rows.length][...put(type), put(first), put(second), put(value)]
 *   [32B SHA-256(全部前序字节)]
 * 且内置与 Android 一致的 PRIVATE 凭据正则防线，绝不把 API Key / Cookie / Token / 密码打进备份！
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CORE_BACKUP_MAGIC = 'Whale.Core.Backup.1';
const MAX_LIMIT = 16 * 1024 * 1024;
const MAX_FIELD = 1024 * 1024;
const MAX_ROWS = 12000;

const PRIVATE_PATTERN = /(?:\b(?:sk-[a-z0-9_-]{12,}|AIza[\w-]{30,}|Bearer\s+[\w./+=-]{5,})|-----BEGIN [^\n]*PRIVATE KEY-----|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|authorization|SESSDATA|bili_jct|cookie|client[_-]?secret|session[_-]?id)[\s"']*[:=]\s*["']?[^\s"',}]+)/i;

export const ALLOWED_BOOL_SETTINGS = new Set([
  'knowledge.enabled', 'livingMemory.enabled', 'livingMemory.shadowSemantic',
  'livingMemory.allowPrivate', 'livingMemory.allowGlobal',
  'memory.consolidateEnabled', 'memory.handoffEnabled', 'memory.useChatModel',
  'memory.visibility.hidePrivateInGroup', 'memory.privateSharedContext',
  'memory.crossScopeSharedContext', 'memory.episodic.enabled', 'memory.proactiveRecall.enabled',
  'humanize.enabled', 'humanize.respectPersonaCard', 'humanize.shape.enabled',
  'humanize.actions.enabled', 'humanize.replyDelay.enabled', 'humanize.antiAi.enabled',
  'humanize.antiAi.blockSevere', 'humanize.personaState.enabled', 'humanize.relationship.enabled',
  'proactive.enabled', 'proactive.groupEnabled', 'proactive.privateEnabled',
  'proactive.followUpEnabled', 'proactive.selfWakeEnabled'
]);
export const ALLOWED_DEC_SETTINGS = new Set(['proactive.probability']);
export const ALLOWED_TEXT_SETTINGS = new Set([
  'persona.botName', 'persona.selfNickname', 'persona.roleText',
  'persona.customRules', 'persona.behaviorProfile', 'persona.participation'
]);

function check(cond, msg = '备份格式、内容或范围不受支持') {
  if (!cond) throw new Error(msg);
}

function checkText(s, max) {
  check(typeof s === 'string' && s.length <= max && !s.includes('\0'), '备份字段不合法或超长');
  check(!PRIVATE_PATTERN.test(s), '备份内容命中凭据/密钥防线，已拒绝');
}

function encodeString(s) {
  const b = Buffer.from(s, 'utf8');
  const len = Buffer.alloc(4);
  len.writeInt32BE(b.length, 0);
  return Buffer.concat([len, b]);
}

function encodeInt(n) {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n, 0);
  return b;
}

export function encodeCoreArchive({ version = '1.2.30', name = 'WhaleBot', persona = '', platforms = ['qq'], rows = [] }) {
  checkText(name, 120);
  checkText(persona, 32000);
  check(name.trim().length > 0 && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,79}$/.test(version), '无效的版本或机器人名');
  const cleanPlats = [...new Set(platforms.filter((p) => p === 'qq' || p === 'bilibili'))];
  check(cleanPlats.length > 0 && cleanPlats.length <= 2, '平台列表无效');
  check(rows.length <= MAX_ROWS, '备份记录数超限');

  const parts = [
    encodeString(CORE_BACKUP_MAGIC),
    encodeString(version),
    encodeString(name),
    encodeString(persona),
    encodeInt(cleanPlats.length),
    ...cleanPlats.map(encodeString),
    encodeInt(rows.length)
  ];

  for (const r of rows) {
    check(Array.isArray(r) && r.length === 4);
    checkText(String(r[0]), 24);
    checkText(String(r[1]), 640);
    checkText(String(r[2]), 64);
    checkText(String(r[3]), MAX_FIELD);
    parts.push(encodeString(String(r[0])), encodeString(String(r[1])), encodeString(String(r[2])), encodeString(String(r[3])));
  }

  const body = Buffer.concat(parts);
  check(body.length < MAX_LIMIT, '备份体积超限');
  const digest = crypto.createHash('sha256').update(body).digest();
  return Buffer.concat([body, digest]);
}

export function decodeCoreArchive(buf) {
  const data = Buffer.from(buf);
  check(data.length > 36, '备份文件过短');
  const body = data.subarray(0, data.length - 32);
  const trailer = data.subarray(data.length - 32);
  const actualHash = crypto.createHash('sha256').update(body).digest();
  check(crypto.timingSafeEqual(actualHash, trailer), '备份文件 SHA-256 校验失败');

  let pos = 0;
  const readInt = () => {
    check(pos + 4 <= body.length);
    const v = body.readInt32BE(pos);
    pos += 4;
    return v;
  };
  const readStr = (maxBytes) => {
    const n = readInt();
    check(n >= 0 && n <= maxBytes && pos + n <= body.length);
    const s = body.subarray(pos, pos + n).toString('utf8');
    pos += n;
    return s;
  };

  const magic = readStr(64);
  check(magic === CORE_BACKUP_MAGIC, `未知备份魔数：${magic}`);
  const version = readStr(80);
  const name = readStr(512);
  const persona = readStr(128000);
  const pCount = readInt();
  check(pCount > 0 && pCount <= 2);
  const platforms = [];
  for (let i = 0; i < pCount; i++) platforms.push(readStr(16));
  const rowCount = readInt();
  check(rowCount >= 0 && rowCount <= MAX_ROWS);
  const rows = [];
  for (let i = 0; i < rowCount; i++) {
    const t = readStr(24);
    const f1 = readStr(640);
    const f2 = readStr(64);
    const val = readStr(MAX_FIELD);
    checkText(val, MAX_FIELD);
    rows.push([t, f1, f2, val]);
  }
  check(pos === body.length, '备份文件存在多余尾部字节');
  return { magic, version, name, persona, platforms, rows, sha256: actualHash.toString('hex') };
}

function getNested(obj, dottedPath) {
  const parts = dottedPath.split('.');
  let cur = obj;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || !(part in cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function setNested(obj, dottedPath, value) {
  const parts = dottedPath.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

export async function exportBackup({ dataDir, outputFile, coreVersion = '1.2.30', botName = 'WhaleBot', platforms = ['qq'] }) {
  const cfgPath = path.join(dataDir, 'config.json');
  const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
  const name = String(cfg?.persona?.botName || botName || 'WhaleBot').slice(0, 120);
  const persona = String(cfg?.persona?.roleText || '').slice(0, 32000);
  const rows = [];

  for (const key of [...ALLOWED_BOOL_SETTINGS, ...ALLOWED_DEC_SETTINGS, ...ALLOWED_TEXT_SETTINGS]) {
    const val = getNested(cfg, key);
    if (val === undefined || val === null) continue;
    const strVal = String(val);
    if (PRIVATE_PATTERN.test(strVal)) continue;
    rows.push(['setting', key, '', strVal]);
  }

  // 若存在 durable.sqlite 且当前 Node 支持 node:sqlite，导出 people / persona / documents
  const dbPath = path.join(dataDir, 'durable.sqlite');
  if (fs.existsSync(dbPath)) {
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        for (const r of db.prepare('SELECT platform, id, value FROM people').all()) {
          rows.push(['person', String(r.platform), String(r.id), String(r.value)]);
        }
        for (const r of db.prepare('SELECT id, value FROM persona').all()) {
          rows.push(['persona', String(r.id), '', String(r.value)]);
        }
        for (const r of db.prepare('SELECT name, mtime, content FROM documents').all()) {
          rows.push(['doc', String(r.name), String(r.mtime), String(r.content)]);
        }
      } finally {
        db.close();
      }
    } catch {}
  }

  const bin = encodeCoreArchive({ version: coreVersion, name, persona, platforms, rows });
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  fs.writeFileSync(outputFile, bin);
  return {
    outputFile,
    bytes: bin.length,
    rowCount: rows.length,
    sha256: bin.subarray(bin.length - 32).toString('hex')
  };
}

export async function importBackup({ archiveFile, dataDir }) {
  const bin = fs.readFileSync(archiveFile);
  const parsed = decodeCoreArchive(bin);
  fs.mkdirSync(dataDir, { recursive: true });

  const cfgPath = path.join(dataDir, 'config.json');
  const existing = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
  const people = [];
  const personas = [];
  const docs = [];

  for (const [rawType, f1, f2, val] of parsed.rows) {
    const base = rawType.split('@')[0];
    if (base === 'setting') {
      if (ALLOWED_BOOL_SETTINGS.has(f1)) setNested(existing, f1, val === 'true');
      else if (ALLOWED_DEC_SETTINGS.has(f1)) setNested(existing, f1, Number(val));
      else if (ALLOWED_TEXT_SETTINGS.has(f1)) setNested(existing, f1, val);
    } else if (base === 'person') {
      people.push({ platform: f1, id: f2, value: val });
    } else if (base === 'persona') {
      personas.push({ id: f1, value: val });
    } else if (base === 'doc') {
      docs.push({ name: f1, mtime: Number(f2) || Date.now(), content: val });
    }
  }

  if (!existing.persona || typeof existing.persona !== 'object') existing.persona = {};
  if (!existing.persona.botName) existing.persona.botName = parsed.name;
  if (!existing.persona.roleText && parsed.persona) existing.persona.roleText = parsed.persona;
  fs.writeFileSync(cfgPath, JSON.stringify(existing, null, 2), 'utf8');

  if (people.length || personas.length || docs.length) {
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const dbPath = path.join(dataDir, 'durable.sqlite');
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS ownership(id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS people(platform TEXT, id TEXT, value TEXT NOT NULL, PRIMARY KEY(platform, id));
          CREATE TABLE IF NOT EXISTS persona(id TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS documents(name TEXT PRIMARY KEY, content TEXT NOT NULL, bytes INTEGER NOT NULL, mtime INTEGER NOT NULL);
        `);
        const insPerson = db.prepare('INSERT OR REPLACE INTO people(platform,id,value) VALUES(?,?,?)');
        for (const x of people) insPerson.run(x.platform, x.id, x.value);
        const insPersona = db.prepare('INSERT OR REPLACE INTO persona(id,value) VALUES(?,?)');
        for (const x of personas) insPersona.run(x.id, x.value);
        const insDoc = db.prepare('INSERT OR REPLACE INTO documents(name,content,bytes,mtime) VALUES(?,?,?,?)');
        for (const x of docs) insDoc.run(x.name, x.content, Buffer.byteLength(x.content, 'utf8'), x.mtime);
      } finally {
        db.close();
      }
    } catch {}
  }

  return {
    version: parsed.version,
    name: parsed.name,
    platforms: parsed.platforms,
    restoredSettings: parsed.rows.filter((r) => r[0].startsWith('setting')).length,
    restoredPeople: people.length,
    restoredPersonas: personas.length,
    restoredDocs: docs.length,
    sha256: parsed.sha256
  };
}
