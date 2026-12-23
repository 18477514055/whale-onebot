#!/usr/bin/env node
// [layer: tooling] 打「平台后端」包 platform-<platform>-<ver>.zip。
//
// 与历史产物保持同一口径（见 dist 里 1.2.39 的包结构）：
//   component.json                                ← {schemaVersion,id,kind,platform,version,abi,files:{path:sha256}}
//   payload/opt/whale/<container-*.mjs 等>        ← 容器侧脚本（仅 qq 平台）
//   payload/qq-onebot/src/bridge/**               ← QQ 原生桥（仅 qq 平台）
//   payload/qq-onebot/src/platforms/<p>/**        ← 各平台后端源码
//
// 硬约束（硬事实 4）：条目按名排序、mtime 固定 1980-01-01、统一正斜杠、external_attr 为常规文件。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const root = path.resolve(import.meta.dirname, '..');
const ver = arg('ver');
const platform = arg('platform');
const outDir = path.resolve(arg('out', path.join(root, 'dist', `backends-v${ver}`)));
if (!ver || !platform) { console.error('用法: pack-platform-backend.mjs --ver 1.2.40 --platform qq|bilibili|douyin [--out DIR]'); process.exit(2); }
if (!['qq', 'bilibili', 'douyin'].includes(platform)) { console.error('未知平台: ' + platform); process.exit(2); }

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// 收集条目：路径（包内）→ 绝对路径
const entries = new Map();

function addFile(destRel, srcAbs) {
  if (!fs.existsSync(srcAbs)) return false;
  entries.set(destRel, srcAbs);
  return true;
}
function addTree(destPrefix, srcDir, filter = () => true) {
  if (!fs.existsSync(srcDir)) return;
  for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const full = path.join(srcDir, e.name);
    if (e.isDirectory()) { addTree(destPrefix + '/' + e.name, full, filter); continue; }
    if (!e.isFile()) continue;
    const rel = destPrefix + '/' + e.name;
    if (filter(rel, full)) addFile(rel, full);
  }
}

// 1) 平台后端源码
addTree(`payload/qq-onebot/src/platforms/${platform}`, path.join(root, 'src', 'platforms', platform));

// 2) QQ 平台额外带原生桥与容器侧脚本
if (platform === 'qq') {
  addTree('payload/qq-onebot/src/bridge', path.join(root, 'src', 'bridge'));
  for (const f of ['container-bot.mjs', 'container-login.mjs', 'container-watchdog.mjs',
    'container-health-writer.mjs', 'binding-host.mjs', 'bili-protocol-host.mjs']) {
    addFile('payload/opt/whale/' + f, path.join(root, 'android', f));
  }
  addTree('payload/opt/whale/health', path.join(root, 'android', 'health'));
}
// 3) 其它平台把宿主侧桥接一起带上（bilibili/douyin 的协议端与媒体层都在 src/platforms 下，已含）

if (!entries.size) { console.error('✗ 没有收集到任何文件'); process.exit(1); }

// 计算 files 映射
const files = {};
const sorted = [...entries.keys()].sort();
for (const rel of sorted) {
  files[rel] = sha256(fs.readFileSync(entries.get(rel)));
}

const component = {
  schemaVersion: 1,
  id: `backend-${platform}`,
  kind: 'backend',
  platform,
  version: ver,
  abi: 1,
  files,
};

// 确定性 zip 写出
function dosDateTime() {
  // 1980-01-01 00:00:00 → DOS time 0x0000, date 0x0021
  return { time: 0x0000, date: 0x0021 };
}
function makeZip(items) {
  const { time, date } = dosDateTime();
  const local = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of items) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = zlib.crc32 ? zlib.crc32(data) : (() => {
      // Node < 22 无 zlib.crc32，回退实现
      let c, crcTable = makeZip._t;
      if (!crcTable) {
        crcTable = makeZip._t = new Int32Array(256);
        for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c; }
      }
      let c2 = -1;
      for (let i = 0; i < data.length; i++) c2 = (c2 >>> 8) ^ crcTable[(c2 ^ data[i]) & 0xFF];
      return (c2 ^ -1) >>> 0;
    })();
    const comp = zlib.deflateRawSync(data, { level: 9 });

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);           // version needed
    lh.writeUInt16LE(0x0800, 6);       // flags: UTF-8
    lh.writeUInt16LE(8, 8);            // method: deflate
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc >>> 0, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    local.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(time, 12);
    ch.writeUInt16LE(date, 14);
    ch.writeUInt32LE(crc >>> 0, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external_attr: 常规文件 0644
    ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + comp.length;
  }
  const cdStart = offset;
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(items.length, 8);
  end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(cdStart, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...local, cd, end]);
}

const items = [
  { name: 'component.json', data: Buffer.from(JSON.stringify(component, null, 2) + '\n', 'utf8') },
  ...sorted.map((rel) => ({ name: rel, data: fs.readFileSync(entries.get(rel)) })),
].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `platform-${platform}-${ver}.zip`);
const buf = makeZip(items);
fs.writeFileSync(outFile, buf);

console.log(JSON.stringify({
  platform, version: ver, file: path.relative(root, outFile).replaceAll('\\', '/'),
  entries: items.length, bytes: buf.length, sha256: sha256(buf),
}, null, 1));
