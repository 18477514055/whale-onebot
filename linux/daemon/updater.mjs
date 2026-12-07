/**
 * [layer: shell-linux] 与 Android SignedChannel.java / ModuleArchive.java 同源的 RSA-3072 验签通道与核心原子更新器。
 *
 * - 直接复用 android/app/assets/core-release-pin.json 的 RSA-3072 公钥与 minSequence 防回滚约束；
 * - 验证 channel.json（SHA256withRSA 签名、sequence 单调递增、未过期、仅放行可信 Release 域名）；
 * - 支持对符合新打包格式（scripts/pack-core.mjs）的 bot-core-*.zip 执行清单 SHA-256 校验 + 原子代际目录切换（generations/<ver> + active.json）+ 一键回退。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/** 零依赖纯 Node.js ZIP 解析解压器（兼容 STORE=0 与 DEFLATE=8，绝不依赖系统 python3 / unzip）。 */
export function extractZipPureNode(zipBuf, destDir) {
  const buf = Buffer.from(zipBuf);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Invalid ZIP: EOCD signature not found');
  const totalEntries = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  fs.mkdirSync(destDir, { recursive: true });
  const rootResolved = path.resolve(destDir);

  for (let n = 0; n < totalEntries; n++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('Invalid ZIP central directory entry');
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    const outPath = path.resolve(rootResolved, name);
    if (!outPath.startsWith(rootResolved + path.sep)) throw new Error(`Zip Slip blocked: ${name}`);

    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('Invalid ZIP local file header');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    let plain;
    if (method === 0) plain = comp;
    else if (method === 8) plain = zlib.inflateRawSync(comp);
    else throw new Error(`Unsupported ZIP compression method: ${method}`);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, plain);
  }
}

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1));
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/** 零依赖纯 Node.js ZIP 打包器（用于测试与无 python/zip 环境）。 */
export function createZipPureNode(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const plain = Buffer.from(data);
    const comp = zlib.deflateRawSync(plain);
    const sum = crc32(plain);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(sum, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(plain.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE((3 << 8) | 20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(sum, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(plain.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cd, eocd]);
}

const TRUSTED_RELEASE_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'raw.githubusercontent.com',
  'gh-proxy.com',
  'hk.gh-proxy.org',
  'cdn.gh-proxy.org',
  'edgeone.gh-proxy.org'
]);

export function loadCoreReleasePin(repoRoot, { platform = 'android' } = {}) {
  // ★ D297：两端各有自己的 pin，绝不共用一个 —— 否则电脑端会读到手机端索引，
  //   更新清单里混进 APK / 环境包等无关条目。
  const pinFile = platform === 'desktop'
    ? path.join(repoRoot, 'desktop', 'release-pin.json')
    : path.join(repoRoot, 'android', 'app', 'assets', 'core-release-pin.json');
  if (!fs.existsSync(pinFile)) {
    throw new Error(`Missing release pin for platform=${platform}: ${pinFile}`);
  }
  return JSON.parse(fs.readFileSync(pinFile, 'utf8'));
}

/** 电脑端的渠道路径写在 pin 里（Android 那边是硬编码在 SignedChannel.java）。 */
export function channelUrlOf(pin) {
  if (pin && typeof pin.channelUrl === 'string' && pin.channelUrl) return pin.channelUrl;
  // 兜底：Android 的口径
  return 'https://github.com/18477514055/whale-onebot/releases/download/core-channel-v1/channel.json';
}

/**
 * 抓取渠道指针的原始字节（失败即抛，不做静默降级）。
 *
 * ★ 2026-12-04 修：必须显式 `cache: 'no-store'` + 一个 cache-buster 查询参数。
 *   GitHub Releases 的下载地址走 CDN，渠道文件是**可变元数据**（P14 §三.6 允许滚动前进），
 *   但 CDN 不会因为 asset 被 --clobber 覆盖就立刻刷新 —— 实测：滚到 sequence=2 之后，
 *   不带参数仍然拿到 sequence=1 的旧 payload，导致验签读到旧的 ISO 字符串 expires 而报
 *   「Signed release pointer expired」，看起来像签名坏了，其实是拿了个旧文件。
 *   客户端如果长期读旧指针，就等于渠道永远滚不动。
 */
const DEFAULT_MIRROR_PREFIXES = [
  'https://gh-proxy.org/',
  'https://gh-proxy.com/',
  'https://ghfast.top/',
  'https://hk.gh-proxy.org/',
  'https://cdn.gh-proxy.org/'
];

function buildCandidateFetchUrls(officialUrl, networkOptions = null) {
  const bust = new URL(officialUrl);
  bust.searchParams.set('_ts', String(Date.now()));
  const raw = bust.toString();
  const out = [];
  const add = (u) => { if (u && !out.includes(u)) out.push(u); };
  const custom = String(networkOptions?.customMirror || '').trim();
  const preset = String(networkOptions?.mirrorPreset || 'auto').trim().toLowerCase();
  const normPrefix = (p) => (p ? (p.endsWith('/') ? p : `${p}/`) : '');
  if (custom && /^https?:\/\//i.test(custom)) add(`${normPrefix(custom)}${raw}`);
  if (preset === 'official') {
    add(raw);
    for (const m of DEFAULT_MIRROR_PREFIXES) add(`${m}${raw}`);
  } else if (preset === 'china' || preset === 'mirror') {
    for (const m of DEFAULT_MIRROR_PREFIXES) add(`${m}${raw}`);
    add(raw);
  } else {
    add(raw);
    for (const m of DEFAULT_MIRROR_PREFIXES) add(`${m}${raw}`);
  }
  return out;
}

export async function fetchChannelPointer(channelUrl, { fetchImpl = globalThis.fetch, timeoutMs = 15000, networkOptions = null } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('No fetch implementation available');
  if (!isTrustedReleaseUrl(channelUrl)) throw new Error(`Untrusted channel URL: ${channelUrl}`);
  const urls = buildCandidateFetchUrls(channelUrl, networkOptions);
  let lastErr = null;
  for (let i = 0; i < urls.length; i++) {
    const targetUrl = urls[i];
    const perTimeout = i === 0 && urls.length > 1 ? Math.min(timeoutMs, 5000) : timeoutMs;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), perTimeout);
    try {
      const res = await fetchImpl(targetUrl, {
        signal: ctl.signal,
        redirect: 'follow',
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' }
      });
      if (!res.ok) throw new Error(`Channel unavailable: HTTP ${res.status}`);
      const text = await res.text();
      if (!text || text.length > 64 * 1024) throw new Error('Channel payload size out of bounds');
      return JSON.parse(text);
    } catch (e) {
      lastErr = e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('Channel unavailable');
}

/** 抓索引原始字节并核 SHA-256（支持国内镜像自动容灾，始终强校验 SHA-256 完整性）。 */
export async function fetchIndexVerified(indexUrl, expectedSha256, { fetchImpl = globalThis.fetch, timeoutMs = 20000, networkOptions = null } = {}) {
  if (!isTrustedReleaseUrl(indexUrl)) throw new Error(`Untrusted release URL: ${indexUrl}`);
  const urls = buildCandidateFetchUrls(indexUrl, networkOptions);
  let lastErr = null;
  for (let i = 0; i < urls.length; i++) {
    const targetUrl = urls[i];
    const perTimeout = i === 0 && urls.length > 1 ? Math.min(timeoutMs, 6000) : timeoutMs;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), perTimeout);
    try {
      const res = await fetchImpl(targetUrl, {
        signal: ctl.signal,
        redirect: 'follow',
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' }
      });
      if (!res.ok) throw new Error(`Index unavailable: HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 8 * 1024 * 1024) throw new Error('Index payload too large');
      const got = crypto.createHash('sha256').update(buf).digest('hex');
      if (got.toLowerCase() !== String(expectedSha256).toLowerCase()) {
        throw new Error(`Index SHA-256 mismatch: expected ${expectedSha256}, got ${got}`);
      }
      return JSON.parse(buf.toString('utf8'));
    } catch (e) {
      lastErr = e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('Index unavailable');
}

export function isTrustedReleaseUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'https:') return false;
    return TRUSTED_RELEASE_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * 验证 SignedChannel 滚动指针（与 Android SignedChannel.verify 完全一致的 canonical JSON + SHA256withRSA）。
 */
export function verifySignedChannelPointer(envelopeOrPayload, publicKeySpkiBase64, { minSequence = 1, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  if (!envelopeOrPayload || typeof envelopeOrPayload !== 'object') throw new Error('Invalid channel pointer');
  const { sequence, expires, url, sha256, signature } = envelopeOrPayload;
  if (!Number.isInteger(sequence) || sequence < minSequence) {
    throw new Error(`Channel pointer sequence rollback/invalid (${sequence} < ${minSequence})`);
  }
  if (!Number.isFinite(expires) || expires <= nowSec) {
    throw new Error('Signed release pointer expired');
  }
  if (!isTrustedReleaseUrl(url)) {
    throw new Error(`Untrusted release URL: ${url}`);
  }
  if (!/^[a-f0-9]{64}$/i.test(String(sha256 || ''))) {
    throw new Error('Invalid release index SHA-256');
  }
  if (!signature || typeof signature !== 'string') {
    throw new Error('Missing release channel signature');
  }

  // ★ 2026-12-02 修：此前这里重建的规范串是
  //   `{schemaVersion, sequence, expires, url, sha256}`，而签名端（release-channel.mjs）
  //   签的是 `{url, sha256, sequence, expires}` —— 键序与字段都不同，
  //   ⇒ **在真实渠道上永远验签失败**（只跟自家的 signChannelPointerForTest 自洽过）。
  //   现在优先按**原始 payload 字节**验（与 Android SignedChannel.java 一致）；
  //   只有在拿到已解码对象时才按生产键序重建。
  const rawPayload = typeof envelopeOrPayload?.payload === 'string' ? envelopeOrPayload.payload : null;
  let verifiedBytes;
  if (rawPayload) {
    verifiedBytes = Buffer.from(rawPayload, 'base64');
  } else {
    verifiedBytes = Buffer.from(JSON.stringify({ url, sha256, sequence, expires }), 'utf8');
  }

  const pubKey = crypto.createPublicKey({
    key: Buffer.from(publicKeySpkiBase64, 'base64'),
    format: 'der',
    type: 'spki'
  });
  const ok = crypto.verify('sha256', verifiedBytes, pubKey, Buffer.from(signature, 'base64'));
  if (!ok) throw new Error('Release channel signature verification failed');
  return { sequence, expires, url, sha256 };
}

/**
 * 测试用签发器。★ 必须与 release-channel.mjs 的生产键序 `{url, sha256, sequence, expires}` 一致，
 * 否则又会变成「自己跟自己对」。
 */
export function signChannelPointerForTest(payload, privateKeyPem) {
  const canonical = JSON.stringify({
    url: payload.url,
    sha256: payload.sha256,
    sequence: payload.sequence,
    expires: payload.expires
  });
  const sig = crypto.sign('sha256', Buffer.from(canonical, 'utf8'), privateKeyPem).toString('base64');
  return { ...payload, signature: sig };
}

/**
 * 把渠道信封 `{payload, signature}` 解成可供验签/读取的对象。
 * 与 Android `SignedChannel.fetchOne` 的行为一致：先验签，再信 payload 内容。
 */
export function decodeChannelEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object') throw new Error('Invalid channel envelope');
  const { payload, signature } = envelope;
  if (typeof payload !== 'string' || typeof signature !== 'string') {
    throw new Error('Invalid channel envelope: payload/signature must be strings');
  }
  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
  } catch {
    throw new Error('Invalid channel payload (not base64 JSON)');
  }
  return { ...decoded, signature, payload };
}

export class LinuxCoreUpdater {
  constructor({ whaleHome, repoRoot }) {
    this.whaleHome = path.resolve(whaleHome);
    this.repoRoot = path.resolve(repoRoot);
    this.generationsDir = path.join(this.whaleHome, 'cores', 'generations');
    this.activeMetaPath = path.join(this.whaleHome, 'cores', 'active.json');
    this.networkOptions = { mirrorPreset: 'auto', customMirror: '', proxyUrl: '' };
  }

  /** 接收桌面设置的 GitHub 镜像与外网下载代理配置（仅用于外网更新元数据与包下载，绝不影响 QQ 通道）。 */
  setNetworkOptions(opts = {}) {
    this.networkOptions = { ...this.networkOptions, ...(opts || {}) };
  }

  getActiveMeta() {
    try {
      if (fs.existsSync(this.activeMetaPath)) {
        return JSON.parse(fs.readFileSync(this.activeMetaPath, 'utf8'));
      }
    } catch {}
    const pkgPath = path.join(this.repoRoot, 'input', 'agent-app', 'package.json');
    const ver = fs.existsSync(pkgPath) ? (JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || '1.2.30') : '1.2.30';
    return { activeVersion: ver, previousVersion: null, activeDir: path.join(this.repoRoot, 'input', 'agent-app') };
  }

  /**
   * ★ D297：真正抓渠道 + 验签 + 抓索引（此前只返回 pin 元数据，等于没做检查）。
   * 每一步失败都**就地返回结构化错误**，不抛 —— 离线机器不该因此崩。
   */
  async checkUpdates({ fetchImpl, nowSec = Math.floor(Date.now() / 1000) } = {}) {
    const active = this.getActiveMeta();
    const base = {
      currentVersion: active.activeVersion,
      previousVersion: active.previousVersion,
      canRollback: Boolean(active.previousVersion),
      platform: 'desktop',
    };

    let pin;
    try {
      pin = loadCoreReleasePin(this.repoRoot, { platform: 'desktop' });
    } catch (e) {
      return { ...base, ok: false, stage: 'pin', error: e.message };
    }
    base.minSequence = pin.minSequence;
    base.channelUrl = channelUrlOf(pin);
    base.channelPublicKeyFingerprint = crypto
      .createHash('sha256')
      .update(Buffer.from(pin.channelPublicKey, 'base64'))
      .digest('hex')
      .slice(0, 16);

    let pointer;
    try {
      // 渠道文件是信封 {payload, signature}，必须先解码再验签
      pointer = decodeChannelEnvelope(await fetchChannelPointer(base.channelUrl, { fetchImpl, networkOptions: this.networkOptions }));
    } catch (e) {
      return { ...base, ok: false, stage: 'channel', error: e.message };
    }

    let target;
    try {
      target = verifySignedChannelPointer(pointer, pin.channelPublicKey, { minSequence: pin.minSequence, nowSec });
    } catch (e) {
      return { ...base, ok: false, stage: 'verify', error: e.message };
    }
    base.sequence = target.sequence;
    base.expires = target.expires;
    base.indexUrl = target.url;

    let index;
    try {
      index = await fetchIndexVerified(target.url, target.sha256, { fetchImpl, networkOptions: this.networkOptions });
    } catch (e) {
      return { ...base, ok: false, stage: 'index', error: e.message };
    }

    // 电脑端更新器管的就是「核心」；desktopProtocol 顺带报出，给控制台自身更新用
    const cores = index?.components?.core;
    const latestCore = Array.isArray(cores) && cores.length ? cores[0] : null;
    const dps = index?.components?.desktopProtocol;
    const latestDp = Array.isArray(dps) && dps.length ? dps[0] : null;

    return {
      ...base,
      ok: true,
      indexPlatform: index?.platform || null,
      latestCoreVersion: latestCore?.version || null,
      coreUpdateAvailable: Boolean(latestCore && latestCore.version !== active.activeVersion),
      core: latestCore,
      desktopProtocol: latestDp,
    };
  }

  /**
   * 校验并原子安装 bot-core-*.zip（验证 manifest.json 每文件 SHA-256 后切代际，失败零污染）。
   */
  async applyCoreArchive({ zipPath, expectedSha256 } = {}) {
    if (!zipPath || !fs.existsSync(zipPath)) throw new Error('Core archive zip not found');
    const zipBytes = fs.readFileSync(zipPath);
    const actualZipSha = crypto.createHash('sha256').update(zipBytes).digest('hex');
    if (expectedSha256 && actualZipSha.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new Error(`Core archive SHA-256 mismatch: expected ${expectedSha256}, got ${actualZipSha}`);
    }

    const stageDir = path.join(this.generationsDir, `.stage-${Date.now()}`);
    fs.mkdirSync(stageDir, { recursive: true });
    try {
      extractZipPureNode(zipBytes, stageDir);

      const manifestPath = path.join(stageDir, 'manifest.json');
      if (!fs.existsSync(manifestPath)) throw new Error('Incomplete module manifest: manifest.json missing');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest.id !== 'core' || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
        throw new Error('Manifest differs from catalog (expected id=core and files map)');
      }

      // 逐文件核验 SHA-256
      for (const [rel, meta] of Object.entries(manifest.files)) {
        if (rel.includes('..') || path.isAbsolute(rel)) throw new Error(`Invalid manifest path: ${rel}`);
        const full = path.join(stageDir, rel);
        if (!fs.existsSync(full)) throw new Error(`Missing listed file: ${rel}`);
        const expected = typeof meta === 'string' ? meta : meta?.sha256;
        if (expected) {
          const got = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
          if (got.toLowerCase() !== expected.toLowerCase()) {
            throw new Error(`Manifest digest mismatch for ${rel}`);
          }
        }
      }

      const ver = String(manifest.version || `gen-${Date.now()}`);
      const finalDir = path.join(this.generationsDir, ver);
      fs.rmSync(finalDir, { recursive: true, force: true });
      fs.renameSync(stageDir, finalDir);

      const prev = this.getActiveMeta();
      const nextMeta = {
        activeVersion: ver,
        previousVersion: prev.activeVersion !== ver ? prev.activeVersion : prev.previousVersion,
        previousDir: prev.activeVersion !== ver ? prev.activeDir : prev.previousDir,
        activeDir: finalDir,
        installedAt: Date.now(),
        archiveSha256: actualZipSha
      };
      fs.mkdirSync(path.dirname(this.activeMetaPath), { recursive: true });
      const tmpMeta = `${this.activeMetaPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpMeta, JSON.stringify(nextMeta, null, 2));
      fs.renameSync(tmpMeta, this.activeMetaPath);
      return nextMeta;
    } catch (err) {
      fs.rmSync(stageDir, { recursive: true, force: true });
      throw err;
    }
  }

  rollback() {
    const cur = this.getActiveMeta();
    if (!cur.previousVersion || !cur.previousDir || !fs.existsSync(cur.previousDir)) {
      throw new Error('没有可回退的上一代核心');
    }
    const next = {
      activeVersion: cur.previousVersion,
      activeDir: cur.previousDir,
      previousVersion: cur.activeVersion,
      previousDir: cur.activeDir,
      rolledBackAt: Date.now()
    };
    fs.writeFileSync(this.activeMetaPath, JSON.stringify(next, null, 2));
    return next;
  }
}
