#!/usr/bin/env node
/**
 * 发行物终审（P7–P11 里「不发布也能查」的部分）。
 *
 * 用法：node scripts/audit-release-assets.mjs <资产目录>
 * 例：  node scripts/audit-release-assets.mjs .tmp/release-1.1.5-assets
 *
 * 查什么（每项都给出 PASS/FAIL，退出码即结论）：
 *   ① SHA256SUMS 覆盖全部资产且每条 sha256 都对得上
 *   ② APK 内置 pin = release-index.json 的 sha256；pin 指向本版本 tag
 *   ③ APK：versionCode / versionName / 无 debuggable（P1）/ release 签名证书
 *   ④ 核心 zip：带「收到视频」与「B 站私信」两处修复（按符号出现次数核，不是看文件名）
 *   ⑤ 环境包：sha/bytes 与索引一致；确实**不含** QQ 协议端（对外口径）；关键可执行文件在
 *
 * 为什么要有它：以前每次「发行物内容对不对」都是临场敲命令，还因为 Windows 的 \r 误判过一次
 * （见台账第 153 轮的订正）。把它固化成脚本，下个版本一条命令就能复核。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const DIR = path.resolve(process.argv[2] ?? '');
if (!process.argv[2] || !fs.existsSync(DIR)) {
  console.error('usage: node scripts/audit-release-assets.mjs <asset dir>');
  process.exit(2);
}

const rows = [];
const ok = (n, x = '') => rows.push(`PASS  ${n}${x ? '  ' + x : ''}`);
const bad = (n, x = '') => rows.push(`FAIL  ${n}${x ? '  ' + x : ''}`);
const sha = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const py = (code) => execFileSync('python', ['-c', code], { encoding: 'utf8' });

const files = fs.readdirSync(DIR);
const assets = files.filter((n) => n !== 'SHA256SUMS');
const apk = assets.find((n) => n.endsWith('.apk'));
const core = assets.find((n) => /^bot-core-.*\.zip$/.test(n));
const env = assets.find((n) => n.startsWith('whale-environment'));
const indexFile = path.join(DIR, 'release-index.json');

// ① SHA256SUMS
const sums = new Map();
for (const row of fs.readFileSync(path.join(DIR, 'SHA256SUMS'), 'utf8').split('\n')) {
  const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(row.trim());
  if (m) sums.set(m[2].trim(), m[1]);
}
let matched = 0;
for (const name of assets) {
  const want = sums.get(name);
  if (!want) { bad(`SUMS 覆盖 ${name}`, '缺条目'); continue; }
  if (sha(path.join(DIR, name)) === want) matched++;
  else bad(`SHA256 ${name}`, '与 SUMS 不一致');
}
if (matched === assets.length) ok('SHA256SUMS 覆盖且匹配全部资产', `${assets.length} 个`);

// ② pin ↔ 索引
if (!apk || !fs.existsSync(indexFile)) { bad('APK / release-index.json 存在'); }
else {
  const indexSha = sha(indexFile);
  const pin = JSON.parse(py(`import zipfile,sys;sys.stdout.write(zipfile.ZipFile(r'${path.join(DIR, apk)}').read('assets/core-release-pin.json').decode('utf8'))`));
  if (pin.sha256 === indexSha) ok('APK 内置 pin = 本索引 sha256', indexSha.slice(0, 12));
  else bad('APK 内置 pin = 本索引 sha256', `${pin.sha256.slice(0, 12)} != ${indexSha.slice(0, 12)}`);
  const tag = String(pin.url).split('/download/')[1]?.split('/')[0] ?? '?';
  if (assets.some((n) => n.includes(tag.replace(/^v/, '')))) ok('pin 指向的 tag 与资产版本一致', tag);
  else bad('pin 指向的 tag 与资产版本一致', tag);

  // ③ APK 元数据
  const aapt = path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'build-tools', '36.0.0', 'aapt2.exe');
  try {
    const badging = execFileSync(aapt, ['dump', 'badging', path.join(DIR, apk)], { encoding: 'utf8' });
    const vc = /versionCode='(\d+)'/.exec(badging)?.[1] ?? '?';
    const vn = /versionName='([^']+)'/.exec(badging)?.[1] ?? '?';
    ok('APK versionCode/versionName', `${vc} / ${vn}`);
    if (/debuggable/.test(badging)) bad('APK 无 debuggable（P1）');
    else ok('APK 无 debuggable（P1）');
    const verified = execFileSync('java', ['-jar', path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'build-tools', '36.0.0', 'lib', 'apksigner.jar'),
      'verify', '--print-certs', path.join(DIR, apk)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    ok('APK 签名证书', /SHA-256 digest:\s*([0-9a-f]{16})/i.exec(verified)?.[1] ?? '?');
  } catch (e) {
    bad('APK 元数据/签名', String(e.message).slice(0, 120));
  }
}

// ④ 核心 zip 内容（按符号核，不是看文件名）
if (core) {
  const counts = py(`
import zipfile
z = zipfile.ZipFile(r'${path.join(DIR, core)}')
names = z.namelist()
def grab(sfx):
    for n in names:
        if n.endswith(sfx):
            return z.read(n).decode('utf8', 'replace')
    return ''
t = grab('src/tools/tools-core.js')
e = grab('bili-behavior/engine.mjs')
print('|'.join(str(v) for v in [len(names), t.count('framesFromLocalVideo'),
    t.count('get_message_videos'), t.count('retryMediaViaProtocol'),
    e.count('readCooldownUntil'), e.count('dm_replied')]))
`).trim().split('|').map(Number);
  const [n, frames, videos, retry, cooldown, replied] = counts;
  if (frames > 0 && videos > 0 && retry > 0) ok('核心包带「收到视频」修复', `framesFromLocalVideo×${frames} get_message_videos×${videos} retryMediaViaProtocol×${retry}`);
  else bad('核心包带「收到视频」修复', `frames=${frames} videos=${videos} retry=${retry}`);
  if (cooldown > 0 && replied > 0) ok('核心包带 B 站私信修复', `readCooldownUntil×${cooldown} dm_replied×${replied}`);
  else bad('核心包带 B 站私信修复', `cooldown=${cooldown} replied=${replied}`);
  ok('核心包条目数', String(n));
} else bad('核心 zip 存在');

// ⑤ 环境包
if (env) {
  const raw = fs.readFileSync(indexFile, 'utf8');
  const at = raw.indexOf('"environment"');
  const window = at >= 0 ? raw.slice(at, at + 600) : '';
  const wantSha = /"sha256"\s*:\s*"([0-9a-f]{64})"/.exec(window)?.[1] ?? null;
  const wantBytes = /"bytes"\s*:\s*(\d+)/.exec(window)?.[1] ?? null;
  const envSha = sha(path.join(DIR, env));
  const bytes = fs.statSync(path.join(DIR, env)).size;
  if (wantSha === envSha) ok('环境包 sha = 索引', envSha.slice(0, 12));
  else bad('环境包 sha = 索引', `${envSha.slice(0, 12)} vs ${wantSha?.slice(0, 12) ?? '?'}`);
  if (wantBytes && Number(wantBytes) === bytes) ok('环境包 bytes = 索引', `${bytes} B`);
  else bad('环境包 bytes = 索引', `${bytes} vs ${wantBytes ?? '?'}`);
  // bsdtar（Windows 自带）列条目；不依赖 python tarfile，避免再被 \r 坑
  const listing = execFileSync('tar', ['-tzf', path.join(DIR, env)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n').map((s) => s.replace(/\r$/, '')).filter(Boolean);
  const qq = listing.filter((n) => n.includes('qq-onebot')).length;
  const bridge = listing.filter((n) => n.includes('native-bridge')).length;
  const bili = listing.filter((n) => n.includes('bili-protocol')).length;
  if (qq === 0 && bridge === 0) ok('环境包不含 QQ 协议端（对外口径成立）', `条目 ${listing.length} / bili-protocol ${bili}`);
  else bad('环境包不含 QQ 协议端', `qq-onebot=${qq} native-bridge=${bridge}`);
  const hasBash = listing.some((n) => n === 'bin/bash' || n.endsWith('/bin/bash'));
  const hasNode = listing.some((n) => n.endsWith('usr/bin/node') || n.endsWith('usr/local/node/bin/node'));
  if (hasBash && hasNode) ok('环境包关键可执行文件在', 'bash + node');
  else bad('环境包关键可执行文件在', `bash=${hasBash} node=${hasNode}`);
} else bad('环境包存在');

console.log(rows.join('\n'));
const fails = rows.filter((r) => r.startsWith('FAIL')).length;
console.log(`\n${fails === 0 ? '✓ 发行物终审全过' : `✗ ${fails} 项未过`}（${rows.filter((r) => r.startsWith('PASS')).length} 项通过，共 ${rows.length} 项）`);
process.exit(fails === 0 ? 0 : 1);
