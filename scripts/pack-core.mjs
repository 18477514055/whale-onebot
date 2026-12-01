#!/usr/bin/env node
// [layer: tooling] 打「内置核心」包 bot-core-<ver>.zip（P14 里那个可独立发布的 core 部件）。
//
// 结构沿用 1.2.16 起的既有形状（App 侧 install/CoreInstaller.java 按此校验）：
//   payload/package.json        payload/prices.json
//   payload/roles/**            payload/schemas/**
//   payload/skills/**           payload/src/**
//   manifest.json               ← 根，{schemaVersion:1,id,version,headless,fileCount,files:[{path,bytes,sha256}]}
//
// 三条硬约束（踩过才知道）：
//   1. 所有 entry 用 deflate，**不写目录项**（1.2.16 实测 297 entries = 296 payload + 1 manifest，0 目录）；
//   2. 路径一律**正斜杠**——Compress-Archive 写出来的反斜杠会让安装端永远就绪不了；
//   3. `manifest.files[].path` 是**相对 payload 的路径**，不带 `payload/` 前缀。
//
// 用法：
//   node scripts/pack-core.mjs --ver 1.2.27 --out dist/release-v1.2.27
//   node scripts/pack-core.mjs --ver 1.2.27 --src input/agent-app --stamp 2026-12-01T20:00:00Z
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

// payload 只收这些顶层条目；data/ 是运行期数据，绝不进包。
const INCLUDE = ['package.json', 'prices.json', 'roles', 'schemas', 'skills', 'src'];

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ---- CRC32（ZIP 必需，Node 没内置） ----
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

// ---- 收集文件 ----
function walk(dir, rel, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const abs = path.join(dir, ent.name);
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isSymbolicLink()) throw new Error(`拒绝符号链接：${abs}`);
    if (ent.isDirectory()) walk(abs, r, out);
    else if (ent.isFile()) out.push({ abs, rel: r });
    else throw new Error(`拒绝非常规文件：${abs}`);
  }
  return out;
}

const payloadFiles = [];
for (const name of INCLUDE) {
  const abs = path.join(srcDir, name);
  if (!fs.existsSync(abs)) throw new Error(`缺少 payload 条目：${abs}`);
  const st = fs.statSync(abs);
  if (st.isDirectory()) walk(abs, name, payloadFiles);
  else payloadFiles.push({ abs, rel: name });
}
payloadFiles.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

// ---- manifest.json ----
const manifest = {
  schemaVersion: 1,
  id: 'whale-builtin-core',
  version: ver,
  headless: true,
  fileCount: payloadFiles.length,
  files: payloadFiles.map((f) => {
    const bytes = fs.readFileSync(f.abs);
    return { path: f.rel, bytes: bytes.length, sha256: sha256(bytes) };
  }),
};
const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');

// ---- 写 ZIP ----
const entries = [
  ...payloadFiles.map((f) => ({ name: `payload/${f.rel}`, data: fs.readFileSync(f.abs) })),
  { name: 'manifest.json', data: manifestBytes },
];

const locals = [];
const centrals = [];
let offset = 0;
for (const e of entries) {
  const nameBuf = Buffer.from(e.name, 'utf8');
  const deflated = zlib.deflateRawSync(e.data, { level: 9 });
  const crc = crc32(e.data);

  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);       // version needed
  lfh.writeUInt16LE(0, 6);        // flags
  lfh.writeUInt16LE(8, 8);        // method = deflate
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
  cdh.writeUInt16LE(20, 4);       // version made by
  cdh.writeUInt16LE(20, 6);       // version needed
  cdh.writeUInt16LE(0, 8);        // flags
  cdh.writeUInt16LE(8, 10);       // method
  cdh.writeUInt16LE(DOS_TIME, 12);
  cdh.writeUInt16LE(DOS_DATE, 14);
  cdh.writeUInt32LE(crc, 16);
  cdh.writeUInt32LE(deflated.length, 20);
  cdh.writeUInt32LE(e.data.length, 24);
  cdh.writeUInt16LE(nameBuf.length, 28);
  cdh.writeUInt16LE(0, 30);       // extra
  cdh.writeUInt16LE(0, 32);       // comment
  cdh.writeUInt16LE(0, 34);       // disk
  cdh.writeUInt16LE(0, 36);       // internal attr
  cdh.writeUInt32LE(0, 38);       // external attr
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
  version: ver,
  bytes: zip.length,
  fileCount: manifest.fileCount,
  entries: entries.length,
  sha256: sha256(zip),
  manifestSha256: sha256(manifestBytes),
}, null, 2));
