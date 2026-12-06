#!/usr/bin/env node
// [layer: tooling] 打「内置核心」包 bot-core-<ver>.zip（与 Android ModuleArchive.java / scripts/bot-modules.py 100% 对齐）。
//
// 结构硬契约（ModuleArchive.java checkCentral / filemap / scope / unpack）：
//   payload/LICENSE               payload/THIRD_PARTY_NOTICES.md
//   payload/package.json          payload/prices.json
//   payload/roles/**              payload/schemas/**
//   payload/skills/**             payload/src/** (严格排除 src/platform-modules/**)
//   manifest.json                 ← 根，{schemaVersion:1,id:"core",version,abi:1,requiresCoreAbi:null,kind:"core",files:{path:sha256}}
//
// 硬约束：
//   1. central directory external_attr 必须包含 Unix 常规文件模式 (0100644 << 16)，versionMadeBy=3 (Unix)；
//   2. 不写目录项，只写正斜杠常规文件；
//   3. manifest.files 必须是 { "<path>": "<sha256>" } 映射且 id="core"、kind="core"、abi=1、requiresCoreAbi=null。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

const root = path.resolve(import.meta.dirname, '..');
const ver = arg('ver');
if (!ver) {
  console.error('✗ 缺 --ver');
  process.exit(2);
}
const srcDir = path.resolve(root, arg('src', 'input/agent-app'));
const outDir = path.resolve(root, arg('out', `dist/release-v${ver}`));
const stamp = arg('stamp', '2026-12-01T20:00:00Z');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new Error('--stamp 不是合法时间');
  const time = ((d.getUTCHours() & 31) << 11) | ((d.getUTCMinutes() & 63) << 5) | ((d.getUTCSeconds() / 2) & 31);
  const date = (((d.getUTCFullYear() - 1980) & 127) << 9) | (((d.getUTCMonth() + 1) & 15) << 5) | (d.getUTCDate() & 31);
  return { time, date };
}
const { time: DOS_TIME, date: DOS_DATE } = dosDateTime(stamp);

function isAllowedCoreRelPath(rel) {
  if (!rel || rel.length >= 420) return false;
  if (rel.toLowerCase().startsWith('src/platform-modules/')) return false;
  for (const part of rel.split('/')) {
    if (!part || part.startsWith('.') || part.endsWith('.')) return false;
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(part)) return false;
    if (/^(node_modules|sessions|data|logs|backups|cache|home)$/i.test(part)) return false;
  }
  return (
    /^(LICENSE|THIRD_PARTY_NOTICES\.md|package\.json|prices\.json)$/.test(rel) ||
    /^src\/.+\.(js|mjs)$/.test(rel) ||
    /^schemas\/.+\.json$/.test(rel) ||
    /^(skills|roles)\/.+\.(md|json)$/.test(rel) ||
    /^ui\/.+\.(html|css|js|svg|md)$/.test(rel)
  );
}

// ---- 收集文件（对齐 bot-modules.py 与 ModuleArchive.scope） ----
const fileMap = new Map(); // rel -> Buffer

function walk(dir, rel) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const abs = path.join(dir, ent.name);
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (r === 'src/platform-modules') continue;
    if (ent.isSymbolicLink()) throw new Error(`拒绝符号链接：${abs}`);
    if (ent.isDirectory()) walk(abs, r);
    else if (ent.isFile()) {
      if (!isAllowedCoreRelPath(r)) continue;
      const buf = fs.readFileSync(abs);
      if (r === 'src/onebot/local-account-guard.js') {
        const txt = buf.toString('utf8');
        if (/EXPECTED_ACCOUNT_ID\s*=\s*['"][1-9]\d{5,15}['"]/.test(txt)) {
          throw new Error(`拒绝打包：${r} 存在硬编码 QQ 号，必须通过 WHALE_STANDALONE_SELF_ID 运行时解析`);
        }
      }
      fileMap.set(r, buf);
    } else {
      throw new Error(`拒绝非常规文件：${abs}`);
    }
  }
}

for (const tree of ['roles', 'schemas', 'skills', 'src', 'ui']) {
  const abs = path.join(srcDir, tree);
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) walk(abs, tree);
}

const pricesAbs = path.join(srcDir, 'prices.json');
if (!fs.existsSync(pricesAbs)) throw new Error(`缺少 ${pricesAbs}`);
fileMap.set('prices.json', fs.readFileSync(pricesAbs));

const pkgAbs = path.join(srcDir, 'package.json');
if (!fs.existsSync(pkgAbs)) throw new Error(`缺少 ${pkgAbs}`);
const pkgRaw = JSON.parse(fs.readFileSync(pkgAbs, 'utf8'));
const slimPkg = {};
for (const k of ['name', 'version', 'type', 'engines', 'dependencies', 'license']) {
  if (pkgRaw[k] !== undefined) slimPkg[k] = pkgRaw[k];
}
fileMap.set('package.json', Buffer.from(JSON.stringify(slimPkg) + '\n', 'utf8'));

const licenseAbs = fs.existsSync(path.join(srcDir, 'LICENSE'))
  ? path.join(srcDir, 'LICENSE')
  : path.join(root, 'third-party/qq-agent-plus/LICENSE');
if (!fs.existsSync(licenseAbs)) throw new Error(`缺少 LICENSE：${licenseAbs}`);
fileMap.set('LICENSE', fs.readFileSync(licenseAbs));

const noticesAbs = fs.existsSync(path.join(srcDir, 'THIRD_PARTY_NOTICES.md'))
  ? path.join(srcDir, 'THIRD_PARTY_NOTICES.md')
  : path.join(root, 'THIRD_PARTY_NOTICES.md');
if (!fs.existsSync(noticesAbs)) throw new Error(`缺少 THIRD_PARTY_NOTICES.md：${noticesAbs}`);
fileMap.set('THIRD_PARTY_NOTICES.md', fs.readFileSync(noticesAbs));

if (!fileMap.has('src/core/platform-modules.js')) {
  throw new Error('缺少核心必备入口：src/core/platform-modules.js');
}

const sortedKeys = [...fileMap.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const manifestFiles = {};
for (const rel of sortedKeys) {
  const buf = fileMap.get(rel);
  if (buf.includes(0)) throw new Error(`拒绝含 NUL 字节的非文本文件：${rel}`);
  manifestFiles[rel] = sha256(buf);
}

// ---- manifest.json（与 ModuleArchive.filemap 精确一致） ----
const manifest = {
  abi: 1,
  files: manifestFiles,
  id: 'core',
  kind: 'core',
  requiresCoreAbi: null,
  schemaVersion: 1,
  version: ver,
};
const manifestBytes = Buffer.from(JSON.stringify(manifest) + '\n', 'utf8');

// ---- 写 ZIP（Unix regular file attr + deflate level 9 + 按条目名排序） ----
const entries = [
  { name: 'manifest.json', data: manifestBytes },
  ...sortedKeys.map((rel) => ({ name: `payload/${rel}`, data: fileMap.get(rel) })),
].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

const UNIX_REGULAR_FILE_ATTR = ((0o100000 | 0o644) << 16) >>> 0;
const VERSION_MADE_BY_UNIX = (3 << 8) | 20;

const locals = [];
const centrals = [];
let offset = 0;
for (const e of entries) {
  const nameBuf = Buffer.from(e.name, 'utf8');
  const deflated = zlib.deflateRawSync(e.data, { level: 9 });
  const crc = crc32(e.data);

  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(0, 6);
  lfh.writeUInt16LE(8, 8);
  lfh.writeUInt16LE(DOS_TIME, 10);
  lfh.writeUInt16LE(DOS_DATE, 12);
  lfh.writeUInt32LE(crc, 14);
  lfh.writeUInt32LE(deflated.length, 18);
  lfh.writeUInt32LE(e.data.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  lfh.writeUInt16LE(0, 28);
  locals.push(lfh, nameBuf, deflated);

  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(VERSION_MADE_BY_UNIX, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(0, 8);
  cdh.writeUInt16LE(8, 10);
  cdh.writeUInt16LE(DOS_TIME, 12);
  cdh.writeUInt16LE(DOS_DATE, 14);
  cdh.writeUInt32LE(crc, 16);
  cdh.writeUInt32LE(deflated.length, 20);
  cdh.writeUInt32LE(e.data.length, 24);
  cdh.writeUInt16LE(nameBuf.length, 28);
  cdh.writeUInt16LE(0, 30);
  cdh.writeUInt16LE(0, 32);
  cdh.writeUInt16LE(0, 34);
  cdh.writeUInt16LE(0, 36);
  cdh.writeUInt32LE(UNIX_REGULAR_FILE_ATTR, 38);
  cdh.writeUInt32LE(offset, 42);
  centrals.push(cdh, nameBuf);

  offset += lfh.length + nameBuf.length + deflated.length;
}

const centralBuf = Buffer.concat(centrals);
const eocd = Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50, 0);
eocd.writeUInt16LE(0, 4);
eocd.writeUInt16LE(0, 6);
eocd.writeUInt16LE(entries.length, 8);
eocd.writeUInt16LE(entries.length, 10);
eocd.writeUInt32LE(centralBuf.length, 12);
eocd.writeUInt32LE(offset, 16);
eocd.writeUInt16LE(0, 20);

const zip = Buffer.concat([...locals, centralBuf, eocd]);
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `bot-core-${ver}.zip`);
fs.writeFileSync(outFile, zip);
fs.writeFileSync(path.join(outDir, `bot-core-${ver}.manifest.json`), manifestBytes);

console.log(JSON.stringify({
  file: path.relative(root, outFile),
  id: manifest.id,
  version: ver,
  abi: manifest.abi,
  kind: manifest.kind,
  requiresCoreAbi: manifest.requiresCoreAbi,
  schemaVersion: manifest.schemaVersion,
  bytes: zip.length,
  fileCount: sortedKeys.length,
  entries: entries.length,
  sha256: sha256(zip),
  manifestSha256: sha256(manifestBytes),
}, null, 2));
