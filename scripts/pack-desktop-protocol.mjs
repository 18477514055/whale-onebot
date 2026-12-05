#!/usr/bin/env node
// [layer: tooling] 打「桌面协议端」包 whale-desktop-protocol-<ver>.zip。
//
// 口径与历史产物一致（见 dist 里 1.0.6 的包结构）：
//   payload/qq-onebot/LICENSE
//   payload/qq-onebot/THIRD_PARTY_NOTICES.md
//   payload/qq-onebot/package.json
//   payload/qq-onebot/src/**            ← 协议端整棵树（不含 platforms，避免把平台后端重复打进去）
//
// 硬约束（硬事实 4）：条目按名排序、mtime 固定 1980-01-01、统一正斜杠、external_attr 为常规文件。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const root = path.resolve(import.meta.dirname, '..');
const ver = arg('version', arg('ver'));
const outDir = path.resolve(arg('out', path.join(root, 'dist', `desktop-protocol-v${ver}`)));
if (!ver) { console.error('用法: pack-desktop-protocol.mjs --version 1.0.7 [--out DIR]'); process.exit(2); }

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const entries = new Map();

function addTree(destPrefix, srcDir, skip = () => false) {
  if (!fs.existsSync(srcDir)) return;
  for (const e of fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(srcDir, e.name);
    const rel = destPrefix + '/' + e.name;
    if (skip(rel, e)) continue;
    if (e.isDirectory()) { addTree(rel, full, skip); continue; }
    if (e.isFile()) entries.set(rel, full);
  }
}

addTree('payload/qq-onebot/src', path.join(root, 'src'));
for (const f of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'package.json']) {
  const p = path.join(root, f);
  if (fs.existsSync(p)) entries.set('payload/qq-onebot/' + f, p);
}
if (!entries.size) { console.error('✗ 没有收集到任何文件'); process.exit(1); }

// component.json：与历史产物同形（files 为 path → sha256）
const files = {};
for (const rel of [...entries.keys()].sort()) files[rel] = sha256(fs.readFileSync(entries.get(rel)));
const component = {
  schemaVersion: 1, id: 'desktop-protocol', kind: 'desktopProtocol', version: ver, abi: 1, files,
};

function makeZip(items) {
  const local = [], central = [];
  let offset = 0;
  for (const { name, data } of items) {
    const nameBuf = Buffer.from(name, 'utf8');
    let crcTable = makeZip._t;
    if (!crcTable) {
      crcTable = makeZip._t = new Int32Array(256);
      for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c; }
    }
    let c2 = -1;
    for (let i = 0; i < data.length; i++) c2 = (c2 >>> 8) ^ crcTable[(c2 ^ data[i]) & 0xFF];
    const crc = (c2 ^ -1) >>> 0;
    const comp = zlib.deflateRawSync(data, { level: 9 });

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(8, 8); lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x0021, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    local.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10); ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0x0021, 14);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE((0o100644 << 16) >>> 0, 38); ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }
  const cdStart = offset, cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(items.length, 8); end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(cdStart, 16);
  return Buffer.concat([...local, cd, end]);
}

const items = [
  { name: 'component.json', data: Buffer.from(JSON.stringify(component, null, 2) + '\n', 'utf8') },
  ...[...entries.keys()].sort().map((rel) => ({ name: rel, data: fs.readFileSync(entries.get(rel)) })),
].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `whale-desktop-protocol-${ver}.zip`);
const buf = makeZip(items);
fs.writeFileSync(outFile, buf);
console.log(JSON.stringify({
  version: ver, file: path.relative(root, outFile).replaceAll('\\', '/'),
  entries: items.length, bytes: buf.length, sha256: sha256(buf),
}, null, 1));
