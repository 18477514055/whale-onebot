#!/usr/bin/env node
// 签名滚动指针（P14「元数据可滚动」）的签发与校验工具。
// 对应实现：android/app/src/com/whaleonebot/install/SignedChannel.java
//   CHANNEL = https://github.com/18477514055/whale-onebot/releases/download/core-channel-v1/channel.json
//   verify(): payload = b64(JSON{url,sha256,sequence,expires})，signature = b64(SHA256withRSA(payload))
//             要求 RSA >= 3072、url 以 /release-index.json 结尾且属官方 Release 域、sequence > 0
//
// 用法：
//   node scripts/release-channel.mjs keygen --out android/keys/release-channel-key.pem
//   node scripts/release-channel.mjs sign --key android/keys/release-channel-key.pem \
//        --url https://github.com/.../download/v1.2.8/release-index.json \
//        --sha256 <index sha256> --sequence 1 --days 180 --out dist/release-v1.2.8/channel.json
//   node scripts/release-channel.mjs verify --key android/keys/release-channel-key.pem --file dist/release-v1.2.8/channel.json
//   node scripts/release-channel.mjs pin --key android/keys/release-channel-key.pem --sequence 1
//        （只打印要贴进 core-release-pin.json 的 channelPublicKey / minSequence）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ORIGIN = 'https://github.com/18477514055/whale-onebot/releases/download/';
const MIN_BITS = 3072;

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}
const cmd = process.argv[2];

function loadPrivate(file) {
  const pem = fs.readFileSync(file, 'utf8');
  return crypto.createPrivateKey(pem);
}
function spkiB64(key) {
  const pub = key.type === 'private' ? crypto.createPublicKey(key) : key;
  return pub.export({ type: 'spki', format: 'der' }).toString('base64');
}

if (cmd === 'keygen') {
  const out = arg('out', 'android/keys/release-channel-key.pem');
  if (fs.existsSync(out)) {
    console.error(`拒绝覆盖已存在的私钥：${out}（丢了就等于把滚动指针废掉，请先确认）`);
    process.exit(2);
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  fs.writeFileSync(out.replace(/\.pem$/, '.pub.txt'), spki + '\n');
  const bits = publicKey.asymmetricKeyDetails.modulusLength;
  console.log(`已生成 RSA-${bits} 密钥：${out}（私钥，勿外泄；已 gitignore）`);
  console.log(`公钥 SPKI(base64)：\n${spki}`);
  process.exit(bits >= MIN_BITS ? 0 : 3);
} else if (cmd === 'sign') {
  const key = loadPrivate(arg('key', 'android/keys/release-channel-key.pem'));
  const url = arg('url');
  const sha256 = arg('sha256');
  const sequence = Number(arg('sequence', '1'));
  const days = Number(arg('days', '180'));
  const out = arg('out');
  if (!url || !sha256 || !out) {
    console.error('用法：sign --key <pem> --url <index url> --sha256 <hex> --sequence N [--days D] --out <file>');
    process.exit(2);
  }
  const problems = [];
  if (!url.startsWith(ORIGIN)) problems.push(`url 不在官方 Release 域：${url}`);
  if (!url.endsWith('/release-index.json')) problems.push('url 必须以 /release-index.json 结尾');
  if (!/^[0-9a-f]{64}$/.test(sha256)) problems.push('sha256 必须是 64 位小写十六进制');
  if (!(sequence > 0)) problems.push('sequence 必须 > 0');
  if (problems.length) {
    for (const p of problems) console.error('✗ ' + p);
    process.exit(2);
  }
  // 键序固定，保证同一输入产生同一 payload（便于人工核对 / 重放检测）。
  const payload = JSON.stringify({ url, sha256, sequence, expires: Math.floor(Date.now() / 1000) + days * 86400 });
  const signature = crypto.sign('sha256', Buffer.from(payload, 'utf8'), key).toString('base64');
  const envelope = JSON.stringify(
    { payload: Buffer.from(payload, 'utf8').toString('base64'), signature },
    null,
    2,
  );
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, envelope + '\n', 'utf8');
  const bits = crypto.createPublicKey(key).asymmetricKeyDetails.modulusLength;
  console.log(`已签发：${out}`);
  console.log(`  payload : ${payload}`);
  console.log(`  密钥位数: ${bits}`);
  process.exit(bits >= MIN_BITS ? 0 : 3);
} else if (cmd === 'verify') {
  const keyFile = arg('key', 'android/keys/release-channel-key.pem');
  const file = arg('file');
  const spki = arg('spki') || (() => {
    const pubTxt = keyFile.replace(/\.pem$/, '.pub.txt');
    if (fs.existsSync(pubTxt)) return fs.readFileSync(pubTxt, 'utf8').trim();
    return spkiB64(loadPrivate(keyFile));
  })();
  const pub = crypto.createPublicKey({ key: Buffer.from(spki, 'base64'), format: 'der', type: 'spki' });
  const problems = [];
  const bits = pub.asymmetricKeyDetails.modulusLength;
  if (bits < MIN_BITS) problems.push(`密钥只有 ${bits} 位，低于 3072`);
  const env = JSON.parse(fs.readFileSync(file, 'utf8'));
  const payload = Buffer.from(String(env.payload), 'base64');
  const sig = Buffer.from(String(env.signature), 'base64');
  if (!crypto.verify('sha256', payload, pub, sig)) problems.push('签名不匹配');
  let target = {};
  try {
    target = JSON.parse(payload.toString('utf8'));
  } catch (e) {
    problems.push('payload 不是 JSON：' + e.message);
  }
  if (!String(target.url || '').startsWith(ORIGIN)) problems.push('url 不在官方 Release 域');
  if (!String(target.url || '').endsWith('/release-index.json')) problems.push('url 不以 /release-index.json 结尾');
  if (!(Number(target.sequence) > 0)) problems.push('sequence 必须 > 0');
  if (!/^[0-9a-f]{64}$/.test(String(target.sha256 || ''))) problems.push('sha256 格式不对');
  const daysLeft = Math.floor((Number(target.expires) - Date.now() / 1000) / 86400);
  if (daysLeft <= 0) problems.push('已过期');
  console.log(`密钥位数 ${bits}`);
  console.log(`payload ${JSON.stringify(target)}`);
  console.log(`距过期 ${daysLeft} 天`);
  if (problems.length) {
    for (const p of problems) console.log('✗ ' + p);
    process.exit(1);
  }
  console.log('✓ 签名与字段全部合规');
} else if (cmd === 'pin') {
  const keyFile = arg('key', 'android/keys/release-channel-key.pem');
  const sequence = Number(arg('sequence', '1'));
  const spki = spkiB64(loadPrivate(keyFile));
  console.log(JSON.stringify({ channelPublicKey: spki, minSequence: sequence }, null, 2));
} else {
  console.error('用法：keygen | sign | verify | pin');
  process.exit(2);
}
