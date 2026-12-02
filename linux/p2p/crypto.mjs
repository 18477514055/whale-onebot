/**
 * [layer: shell-linux] 纯 Node.js 端到端加密与配对原语（100% 字节级兼容 Android RemoteCrypto.java）。
 *
 * 包含：
 * - EC P-256 (secp256r1) 身份密钥、91B X.509 SPKI <-> 33B SEC1 压缩点编解码；
 * - Base32 26 字符稳定 deviceId 与 16 位 hex 指纹；
 * - ECDH、ECDSA-SHA256 (DER)、RFC 5869 HKDF-SHA256、AES-256-GCM 确定性 12B Nonce；
 * - 纯 JS BigInt BIP-340 Schnorr (secp256k1) 签名与验签（兼容 Nostr 公共中继）；
 * - whale-pair://v1?... 60 秒一次性配对 URI 编解码（与 Android 手机扫码/粘贴完全互通）。
 */
import crypto from 'node:crypto';

export const DEFAULT_RELAYS = Object.freeze([
  'mqtts://broker-cn.emqx.io:8883',
  'mqtts://broker.emqx.io:8883',
  'mqtts://broker.hivemq.com:8883',
  'wss://relay.primal.net',
  'wss://nos.lol',
  'wss://nostr.bitcoiner.social'
]);

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

// P-256 (secp256r1) 参数（与 RemoteCrypto.java 严格一致）
const P256_P = 0xFFFFFFFF00000001000000000000000000000000FFFFFFFFFFFFFFFFFFFFFFFFn;
const P256_A = P256_P - 3n;
const P256_B = 0x5AC635D8AA3A93E7B3EBBD55769886BC651D06B0CC53B0F63BCE3C3E27D2604Bn;
const P256_SQRT_EXP = (P256_P + 1n) >> 2n;
const P256_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');

// secp256k1 参数（用于 BIP-340 Schnorr / Nostr）
const SECP_P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
const SECP_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const SECP_GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
const SECP_GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;
const SECP_SQRT_EXP = (SECP_P + 1n) >> 2n;

export const randomBytes = (n) => crypto.randomBytes(n);
export const b64UrlEncode = (buf) => Buffer.from(buf).toString('base64url');
export const b64UrlDecode = (str) => Buffer.from(String(str || ''), 'base64url');
export const hex = (buf) => Buffer.from(buf).toString('hex');
export const unhex = (str) => Buffer.from(String(str || ''), 'hex');

export function sha256(...parts) {
  const h = crypto.createHash('sha256');
  for (const p of parts) {
    if (p != null && p.length) h.update(typeof p === 'string' ? Buffer.from(p, 'utf8') : p);
  }
  return h.digest();
}

export function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data).digest();
}

export function equalsConstTime(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function base32(buf, maxChars = 26) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of buf) {
    buffer = (buffer << 8) | (byte & 0xFF);
    bits += 8;
    while (bits >= 5 && out.length < maxChars) {
      bits -= 5;
      out += B32[(buffer >>> bits) & 31];
    }
    if (out.length >= maxChars) break;
  }
  if (bits > 0 && out.length < maxChars) {
    out += B32[(buffer << (5 - bits)) & 31];
  }
  return out;
}

function mod(a, m) {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modPow(base, exp, m) {
  let res = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) res = (res * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return res;
}

function modInv(a, m) {
  let t = 0n, newT = 1n;
  let r = m, newR = mod(a, m);
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  if (r > 1n) throw new Error('Not invertible');
  return t < 0n ? t + m : t;
}

function bytesToBigInt(buf) {
  return BigInt('0x' + Buffer.from(buf).toString('hex'));
}

function bigIntToBytes32(v) {
  return Buffer.from(v.toString(16).padStart(64, '0'), 'hex');
}

// ------------------------------------------------------------------ EC P-256 身份与 ECDH

export function generateEcKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pubSpki = publicKey.export({ type: 'spki', format: 'der' });
  const privPkcs8 = privateKey.export({ type: 'pkcs8', format: 'der' });
  return {
    publicKey,
    privateKey,
    pubSpki,
    privPkcs8,
    pubB64: b64UrlEncode(pubSpki),
    privB64: b64UrlEncode(privPkcs8),
    deviceId: deviceIdOf(pubSpki),
    fingerprint: fingerprintOf(pubSpki)
  };
}

export function decodePublicKey(spkiDer) {
  return crypto.createPublicKey({ key: Buffer.from(spkiDer), format: 'der', type: 'spki' });
}

export function decodePrivateKey(pkcs8Der) {
  return crypto.createPrivateKey({ key: Buffer.from(pkcs8Der), format: 'der', type: 'pkcs8' });
}

export function loadEcKeyPairFromB64(pubB64, privB64) {
  const pubSpki = b64UrlDecode(pubB64);
  const privPkcs8 = b64UrlDecode(privB64);
  return {
    publicKey: decodePublicKey(pubSpki),
    privateKey: decodePrivateKey(privPkcs8),
    pubSpki,
    privPkcs8,
    pubB64,
    privB64,
    deviceId: deviceIdOf(pubSpki),
    fingerprint: fingerprintOf(pubSpki)
  };
}

export function deviceIdOf(pubSpki) {
  return base32(sha256(pubSpki), 26);
}

export function fingerprintOf(pubSpki) {
  return hex(sha256(pubSpki)).slice(0, 16);
}

export function compressP256PublicKey(x509) {
  const buf = Buffer.from(x509);
  if (buf.length !== 91 || buf[26] !== 0x04) {
    throw new Error('Unexpected P-256 X.509 SPKI encoding');
  }
  const out = Buffer.alloc(33);
  out[0] = (buf[90] & 1) === 0 ? 0x02 : 0x03;
  buf.copy(out, 1, 27, 59);
  return out;
}

export function decompressP256PublicKey(comp33) {
  const buf = Buffer.from(comp33);
  if (buf.length !== 33 || (buf[0] !== 0x02 && buf[0] !== 0x03)) {
    throw new Error('Invalid compressed P-256 point');
  }
  const xBytes = buf.subarray(1, 33);
  const x = bytesToBigInt(xBytes);
  if (x >= P256_P) throw new Error('x out of P-256 field');
  const rhs = mod(modPow(x, 3n, P256_P) + P256_A * x + P256_B, P256_P);
  let y = modPow(rhs, P256_SQRT_EXP, P256_P);
  if (mod(y * y, P256_P) !== rhs) throw new Error('Point not on P-256');
  const wantOdd = buf[0] === 0x03;
  if ((y & 1n) === 1n !== wantOdd) y = P256_P - y;
  const yBytes = bigIntToBytes32(y);
  return Buffer.concat([P256_SPKI_PREFIX, Buffer.from([0x04]), xBytes, yBytes]);
}

export function ecdh(privateKey, publicKey) {
  return crypto.diffieHellman({ privateKey, publicKey });
}

export function signEcdsa(privateKey, msg) {
  return crypto.sign('sha256', Buffer.from(msg), { key: privateKey, dsaEncoding: 'der' });
}

export function verifyEcdsa(publicKey, msg, sigDer) {
  try {
    return crypto.verify('sha256', Buffer.from(msg), { key: publicKey, dsaEncoding: 'der' }, Buffer.from(sigDer));
  } catch {
    return false;
  }
}

export function hkdfSha256(ikm, salt, info, len) {
  const actualSalt = salt && salt.length ? Buffer.from(salt) : Buffer.alloc(32);
  const infoBuf = info ? (typeof info === 'string' ? Buffer.from(info, 'utf8') : Buffer.from(info)) : Buffer.alloc(0);
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(ikm), actualSalt, infoBuf, len));
}

// ------------------------------------------------------------------ AES-256-GCM 帧加密

export function makeNonce(base4, seqBigInt) {
  const iv = Buffer.alloc(12);
  Buffer.from(base4).copy(iv, 0, 0, 4);
  iv.writeBigInt64BE(BigInt(seqBigInt), 4);
  return iv;
}

export function aesGcmEncrypt(key32, iv12, aad, plain) {
  const cipher = crypto.createCipheriv('aes-256-gcm', key32, iv12);
  if (aad && aad.length) cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(Buffer.from(plain)), cipher.final()]);
  const tag = cipher.getAuthTag();
  // 与 Java AES/GCM/NoPadding 对齐：密文末尾直接拼接 16 字节 AuthTag
  return Buffer.concat([ct, tag]);
}

export function aesGcmDecrypt(key32, iv12, aad, cipherWithTag) {
  const buf = Buffer.from(cipherWithTag);
  if (buf.length < 16) throw new Error('AES-GCM ciphertext too short');
  const ct = buf.subarray(0, buf.length - 16);
  const tag = buf.subarray(buf.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key32, iv12);
  if (aad && aad.length) decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

// ------------------------------------------------------------------ 公共信令密文封装

export function deriveSignalTopic(sharedSecret) {
  return hex(hmacSha256(sharedSecret, Buffer.from('whale-rendezvous-topic-v1', 'utf8')));
}

export function encryptSignalPayload(sharedSecret, plainJson) {
  const key = hkdfSha256(sharedSecret, null, 'whale-signal-key-v1', 32);
  const iv = randomBytes(12);
  const ct = aesGcmEncrypt(key, iv, Buffer.from('whale-sig-v1', 'utf8'), Buffer.from(String(plainJson), 'utf8'));
  return b64UrlEncode(Buffer.concat([iv, ct]));
}

export function decryptSignalPayload(sharedSecret, encoded) {
  const pack = b64UrlDecode(encoded);
  if (pack.length <= 28) throw new Error('Signal payload too short');
  const iv = pack.subarray(0, 12);
  const ct = pack.subarray(12);
  const key = hkdfSha256(sharedSecret, null, 'whale-signal-key-v1', 32);
  return aesGcmDecrypt(key, iv, Buffer.from('whale-sig-v1', 'utf8'), ct).toString('utf8');
}

// ------------------------------------------------------------------ BIP-340 Schnorr (secp256k1)

function taggedHash(tag, ...parts) {
  const th = sha256(Buffer.from(tag, 'utf8'));
  return sha256(th, th, ...parts);
}

const SECP_G = { x: SECP_GX, y: SECP_GY, inf: false };
const SECP_INF = { x: 0n, y: 0n, inf: true };

function secpAdd(p1, p2) {
  if (p1.inf) return p2;
  if (p2.inf) return p1;
  if (p1.x === p2.x) {
    if (p1.y !== p2.y || p1.y === 0n) return SECP_INF;
    const lam = mod(3n * p1.x * p1.x * modInv(2n * p1.y, SECP_P), SECP_P);
    const x3 = mod(lam * lam - 2n * p1.x, SECP_P);
    const y3 = mod(lam * (p1.x - x3) - p1.y, SECP_P);
    return { x: x3, y: y3, inf: false };
  }
  const lam = mod((p2.y - p1.y) * modInv(p2.x - p1.x, SECP_P), SECP_P);
  const x3 = mod(lam * lam - p1.x - p2.x, SECP_P);
  const y3 = mod(lam * (p1.x - x3) - p1.y, SECP_P);
  return { x: x3, y: y3, inf: false };
}

function secpMul(k, pt) {
  let n = mod(k, SECP_N);
  let r = SECP_INF;
  let addend = pt;
  while (n > 0n) {
    if (n & 1n) r = secpAdd(r, addend);
    addend = secpAdd(addend, addend);
    n >>= 1n;
  }
  return r;
}

function liftX(xBytes) {
  const x = bytesToBigInt(xBytes);
  if (x >= SECP_P) return null;
  const c = mod(modPow(x, 3n, SECP_P) + 7n, SECP_P);
  let y = modPow(c, SECP_SQRT_EXP, SECP_P);
  if (mod(y * y, SECP_P) !== c) return null;
  if ((y & 1n) === 1n) y = SECP_P - y;
  return { x, y, inf: false };
}

export function schnorrPubKey(secKey32) {
  const d0 = bytesToBigInt(secKey32);
  if (d0 <= 0n || d0 >= SECP_N) throw new Error('Invalid secp256k1 secret key');
  const P = secpMul(d0, SECP_G);
  return bigIntToBytes32(P.x);
}

export function schnorrSign(secKey32, msg32, auxRand32 = randomBytes(32)) {
  const d0 = bytesToBigInt(secKey32);
  if (d0 <= 0n || d0 >= SECP_N) throw new Error('Invalid secp256k1 secret key');
  const P = secpMul(d0, SECP_G);
  const d = (P.y & 1n) === 1n ? SECP_N - d0 : d0;
  const dBytes = bigIntToBytes32(d);
  const pBytes = bigIntToBytes32(P.x);
  const auxHash = taggedHash('BIP0340/aux', auxRand32);
  const t = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) t[i] = dBytes[i] ^ auxHash[i];
  const rand = taggedHash('BIP0340/nonce', t, pBytes, msg32);
  const k0 = mod(bytesToBigInt(rand), SECP_N);
  if (k0 === 0n) throw new Error('Zero Schnorr nonce');
  const R = secpMul(k0, SECP_G);
  const k = (R.y & 1n) === 1n ? SECP_N - k0 : k0;
  const rBytes = bigIntToBytes32(R.x);
  const e = mod(bytesToBigInt(taggedHash('BIP0340/challenge', rBytes, pBytes, msg32)), SECP_N);
  const s = mod(k + e * d, SECP_N);
  return Buffer.concat([rBytes, bigIntToBytes32(s)]);
}

export function schnorrVerify(pubKey32, msg32, sig64) {
  if (!pubKey32 || pubKey32.length !== 32 || !msg32 || msg32.length !== 32 || !sig64 || sig64.length !== 64) {
    return false;
  }
  const P = liftX(pubKey32);
  if (!P) return false;
  const rBytes = sig64.subarray(0, 32);
  const r = bytesToBigInt(rBytes);
  const s = bytesToBigInt(sig64.subarray(32, 64));
  if (r >= SECP_P || s >= SECP_N) return false;
  const e = mod(bytesToBigInt(taggedHash('BIP0340/challenge', rBytes, pubKey32, msg32)), SECP_N);
  const R = secpAdd(secpMul(s, SECP_G), secpMul(mod(SECP_N - e, SECP_N), P));
  if (R.inf || (R.y & 1n) === 1n) return false;
  return R.x === r;
}

// ------------------------------------------------------------------ 配对二维码 URI 编解码（与 Android PairPayload 100% 互通）

export function encodePairUri({
  deviceId,
  deviceName = 'Linux Node',
  pubKeyB64,
  pairSecretB64,
  lanEndpoint = '',
  ipv6Endpoint = '',
  stunEndpoint = '',
  relays = DEFAULT_RELAYS,
  expiresAt = Date.now() + 60_000,
  osTag = 'linux'
}) {
  const parts = [];
  const shortName = String(deviceName || '').slice(0, 16);
  let compressedOk = false;
  try {
    const comp = compressP256PublicKey(b64UrlDecode(pubKeyB64));
    parts.push(`pkc=${encodeURIComponent(b64UrlEncode(comp))}`);
    compressedOk = true;
  } catch {}
  if (!compressedOk) {
    parts.push(`id=${encodeURIComponent(deviceId || '')}`);
    parts.push(`pk=${encodeURIComponent(pubKeyB64 || '')}`);
  }
  parts.push(`s=${encodeURIComponent(pairSecretB64 || '')}`);
  if (shortName) parts.push(`n=${encodeURIComponent(shortName)}`);
  if (lanEndpoint) parts.push(`lan=${lanEndpoint}`);
  if (ipv6Endpoint) parts.push(`v6=${ipv6Endpoint}`);
  if (stunEndpoint) parts.push(`pub=${stunEndpoint}`);
  const sameRelays = Array.isArray(relays) && relays.length === DEFAULT_RELAYS.length
    && relays.every((v, i) => v === DEFAULT_RELAYS[i]);
  if (Array.isArray(relays) && relays.length && !sameRelays) {
    parts.push(`r=${encodeURIComponent(relays.join(','))}`);
  }
  if (osTag) parts.push(`os=${encodeURIComponent(osTag)}`);
  parts.push(`e=${Math.floor(expiresAt / 1000)}`);
  return `whale-pair://v1?${parts.join('&')}`;
}

export function parsePairUri(raw) {
  const text = String(raw || '').trim();
  const idx = text.indexOf('whale-pair://v1?');
  if (idx < 0) throw new Error('不是有效的 WhaleOneBot 配对码');
  let query = text.slice(idx + 'whale-pair://v1?'.length);
  const ws = query.search(/[\s\r\n]/);
  if (ws > 0) query = query.slice(0, ws);
  const kv = {};
  for (const item of query.split('&')) {
    const eq = item.indexOf('=');
    if (eq <= 0) continue;
    try {
      kv[item.slice(0, eq)] = decodeURIComponent(item.slice(eq + 1).replace(/\+/g, ' '));
    } catch {
      kv[item.slice(0, eq)] = item.slice(eq + 1);
    }
  }
  const sec = kv.s || '';
  if (!sec) throw new Error('配对码缺少必要密钥字段');
  let pkBytes;
  let pubKeyB64;
  if (kv.pkc) {
    pkBytes = decompressP256PublicKey(b64UrlDecode(kv.pkc));
    pubKeyB64 = b64UrlEncode(pkBytes);
  } else if (kv.pk) {
    pkBytes = b64UrlDecode(kv.pk);
    pubKeyB64 = kv.pk;
  } else {
    throw new Error('配对码缺少公钥字段');
  }
  const derivedId = deviceIdOf(pkBytes);
  if (kv.id && kv.id !== derivedId) throw new Error('配对码设备指纹与公钥不匹配');
  const relays = kv.r ? kv.r.split(',').map((s) => s.trim()).filter(Boolean) : [...DEFAULT_RELAYS];
  const expiresAt = kv.e ? Number(kv.e) * 1000 : (kv.exp ? Number(kv.exp) : 0);
  return {
    deviceId: derivedId,
    deviceName: kv.n || '远端设备',
    pubKeyB64,
    pubSpki: pkBytes,
    pairSecretB64: sec,
    pairSecret: b64UrlDecode(sec),
    lanEndpoint: kv.lan || '',
    ipv6Endpoint: kv.v6 || '',
    stunEndpoint: kv.pub || '',
    os: kv.os || 'android',
    relays,
    expiresAt,
    isExpired: (now = Date.now()) => expiresAt > 0 && now > expiresAt
  };
}
