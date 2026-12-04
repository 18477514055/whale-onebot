/**
 * [layer: shell-linux] 并发多节点 P2P 主控连接池（实现 L25：单台电脑同时分页面操控多台 Android / Linux / Windows / 本机）。
 *
 * 架构要点：
 * - 持久化已配对远端设备表 <stateDir>/p2p-peers.json（含 deviceId、名称、OS 类型 android|linux|windows、公钥、端点列表、共享信令密钥）；
 * - 维护并发连接表 Map<peerId, { session, rttMs, snapshot, lastError }>，每个节点完全独立心跳、独立加密通道、独立多路复用 RPC；
 * - 浏览器打开 N 个独立标签页（?peer=<id>）或分屏同时操控多台设备时，互不串线、互不阻塞！
 */
import fs from 'node:fs';
import path from 'node:path';
import { b64UrlDecode, b64UrlEncode, parsePairUri } from './crypto.mjs';
import { connectTcpChannel, handshakeAsClient } from './transport.mjs';

function parseHostPort(endpoint) {
  const s = String(endpoint || '').trim();
  if (!s) return null;
  if (s.startsWith('[')) {
    const close = s.indexOf(']');
    if (close < 0) return null;
    const host = s.slice(1, close);
    const port = Number(s.slice(close + 2) || 41988);
    return host && port > 0 ? { host, port } : null;
  }
  const idx = s.lastIndexOf(':');
  if (idx <= 0) return null;
  const host = s.slice(0, idx);
  const port = Number(s.slice(idx + 1));
  return host && port > 0 ? { host, port } : null;
}

/**
 * 一条 endpoint 字段里可能塞了多个候选地址（逗号分隔，例如
 * `192.168.1.7:41988,100.64.0.103:41988` —— 手机端配对码会把 LAN + Tailscale 一起上报）。
 * 逐个解析，保持原顺序；非法片段直接丢弃，绝不把整串当成一个 host（那会拼出
 * `192.168.1.7:41988,100.64.0.103` 这种不存在的地址，重连必然失败）。
 */
function parseEndpoints(endpoint) {
  return String(endpoint || '')
    .split(',')
    .map((piece) => parseHostPort(piece))
    .filter(Boolean);
}

function dedupeEndpoints(list) {
  const seen = new Set();
  const out = [];
  for (const ep of list) {
    if (!ep) continue;
    const key = `${ep.host}:${ep.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ep);
  }
  return out;
}

/** 认证类失败（公钥/签名/未配对/被拒）不是"换个地址再试"能解决的，必须立刻终止。 */
const FATAL_HANDSHAKE_ERR = /拒绝|公钥|签名|未配对/;

export class ControllerPool {
  constructor({ stateDir, identity, deviceName = 'Whale Controller', myOs = 'linux' }) {
    this.stateDir = path.resolve(stateDir);
    this.peersFile = path.join(this.stateDir, 'p2p-peers.json');
    this.identity = identity;
    this.deviceName = deviceName;
    this.myOs = myOs;
    this.records = this._loadRecords(); // peerId -> persisted metadata
    this.active = new Map(); // peerId -> { session, rttMs, transport, connectedAt, lastError }
  }

  _loadRecords() {
    try {
      if (fs.existsSync(this.peersFile)) {
        return JSON.parse(fs.readFileSync(this.peersFile, 'utf8')) || {};
      }
    } catch {}
    return {};
  }

  _saveRecords() {
    fs.mkdirSync(path.dirname(this.peersFile), { recursive: true });
    const tmp = `${this.peersFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.records, null, 2));
    fs.renameSync(tmp, this.peersFile);
  }

  listPeers() {
    return Object.values(this.records).map((rec) => {
      const live = this.active.get(rec.deviceId);
      const connected = Boolean(live?.session?.isOpen());
      return {
        peerId: rec.deviceId,
        deviceId: rec.deviceId,
        name: rec.name,
        os: rec.os || 'android',
        isLocal: false,
        connected,
        rttMs: connected ? (live.rttMs ?? null) : null,
        transport: connected ? live.transport : 'offline',
        lanEndpoint: rec.lanEndpoint || '',
        ipv6Endpoint: rec.ipv6Endpoint || '',
        lastError: live?.lastError || '',
        pairedAt: rec.pairedAt || 0,
        lastConnectedAt: rec.lastConnectedAt || 0
      };
    });
  }

  /** 使用 60 秒 whale-pair://v1 URI（或手动参数）配对并立即建立并发加密长连。 */
  async pairAndConnect({ uri, endpointOverride, os: osOverride } = {}) {
    const parsed = parsePairUri(uri);
    if (parsed.isExpired()) {
      throw new Error('配对码已过期（超过 60 秒），请在被控端重新生成');
    }
    const candidates = dedupeEndpoints([
      ...parseEndpoints(endpointOverride),
      ...parseEndpoints(parsed.lanEndpoint),
      ...parseEndpoints(parsed.ipv6Endpoint),
      ...parseEndpoints(parsed.stunEndpoint)
    ]);
    if (!candidates.length) {
      throw new Error('配对码中未找到可直连的 LAN/IPv6/公网端点');
    }

    let lastErr = null;
    for (const ep of candidates) {
      try {
        const ch = await connectTcpChannel(ep.host, ep.port, 5000);
        const hs = await handshakeAsClient({
          channel: ch,
          myIdentity: this.identity,
          myDeviceName: this.deviceName,
          myOs: this.myOs,
          expectedPeerDeviceId: parsed.deviceId,
          expectedPeerPubSpki: parsed.pubSpki,
          pairSecret: parsed.pairSecret,
          onDisconnected: (_sess, reason) => {
            const cur = this.active.get(parsed.deviceId);
            if (cur) cur.lastError = reason;
          }
        });
        const rttMs = await hs.session.ping(3000);
        // 记录全部候选地址（本次成功的排最前），下次重连按序尝试，不会因为首选地址失效而失联。
        const orderedEndpoints = dedupeEndpoints([ep, ...candidates]);
        const rec = {
          deviceId: parsed.deviceId,
          name: hs.peerName || parsed.deviceName,
          os: osOverride || hs.peerOs || parsed.os || 'android',
          pubKeyB64: parsed.pubKeyB64,
          lanEndpoint: orderedEndpoints
            .filter((e) => !e.host.includes(':'))
            .map((e) => `${e.host}:${e.port}`)
            .join(','),
          ipv6Endpoint: parsed.ipv6Endpoint || '',
          relays: parsed.relays,
          sharedSecretB64: b64UrlEncode(hs.sharedSecret),
          pairedAt: Date.now(),
          lastConnectedAt: Date.now()
        };
        this.records[parsed.deviceId] = rec;
        this._saveRecords();
        const prev = this.active.get(parsed.deviceId);
        if (prev?.session) prev.session.close();
        this.active.set(parsed.deviceId, {
          session: hs.session,
          rttMs: rttMs >= 0 ? rttMs : null,
          transport: ch.remoteLabel(),
          connectedAt: Date.now(),
          lastError: ''
        });
        return this.listPeers().find((p) => p.peerId === parsed.deviceId);
      } catch (err) {
        if (FATAL_HANDSHAKE_ERR.test(err?.message || '')) throw err;
        lastErr = err;
      }
    }
    throw lastErr || new Error('无法连接到远端设备');
  }

  /** 重连已配对的指定节点（不影响连接池中其他并发在线节点）。 */
  async connectPeer(peerId) {
    const rec = this.records[peerId];
    if (!rec) throw new Error(`Peer not found: ${peerId}`);
    const existing = this.active.get(peerId);
    if (existing?.session?.isOpen()) {
      return this.listPeers().find((p) => p.peerId === peerId);
    }
    const candidates = dedupeEndpoints([
      ...parseEndpoints(rec.lanEndpoint),
      ...parseEndpoints(rec.ipv6Endpoint),
      ...parseEndpoints(rec.stunEndpoint),
      ...parseEndpoints(rec.endpoint)
    ]);
    let lastErr = null;
    for (const ep of candidates) {
      try {
        const ch = await connectTcpChannel(ep.host, ep.port, 5000);
        const hs = await handshakeAsClient({
          channel: ch,
          myIdentity: this.identity,
          myDeviceName: this.deviceName,
          myOs: this.myOs,
          expectedPeerDeviceId: rec.deviceId,
          expectedPeerPubSpki: b64UrlDecode(rec.pubKeyB64),
          pairSecret: null,
          onDisconnected: (_sess, reason) => {
            const cur = this.active.get(peerId);
            if (cur) cur.lastError = reason;
          }
        });
        const rttMs = await hs.session.ping(3000);
        rec.name = hs.peerName || rec.name;
        rec.os = hs.peerOs || rec.os;
        rec.lastConnectedAt = Date.now();
        this._saveRecords();
        this.active.set(peerId, {
          session: hs.session,
          rttMs: rttMs >= 0 ? rttMs : null,
          transport: ch.remoteLabel(),
          connectedAt: Date.now(),
          lastError: ''
        });
        return this.listPeers().find((p) => p.peerId === peerId);
      } catch (err) {
        if (FATAL_HANDSHAKE_ERR.test(err?.message || '')) throw err;
        lastErr = err;
      }
    }
    throw lastErr || new Error(`无法重连远端设备 ${rec.name}`);
  }

  disconnectPeer(peerId) {
    const cur = this.active.get(peerId);
    if (cur?.session) cur.session.close();
    this.active.delete(peerId);
  }

  forgetPeer(peerId) {
    this.disconnectPeer(peerId);
    delete this.records[peerId];
    this._saveRecords();
  }

  async ensureSession(peerId) {
    const cur = this.active.get(peerId);
    if (cur?.session?.isOpen()) return cur.session;
    await this.connectPeer(peerId);
    const next = this.active.get(peerId);
    if (!next?.session?.isOpen()) throw new Error(`Peer ${peerId} offline`);
    return next.session;
  }

  async callRpc(peerId, method, params = {}, timeoutMs = 15000) {
    const sess = await this.ensureSession(peerId);
    const raw = await sess.callRpc(method, params, timeoutMs);
    try { return JSON.parse(raw); } catch { return { raw }; }
  }

  async uploadStream(peerId, metaObjOrJson, dataBuffer, onProgress) {
    const sess = await this.ensureSession(peerId);
    return await sess.uploadStream(metaObjOrJson, dataBuffer, onProgress);
  }

  async downloadStream(peerId, metaObjOrJson, timeoutMs = 120000) {
    const sess = await this.ensureSession(peerId);
    return await sess.downloadStream(metaObjOrJson, timeoutMs);
  }

  async openDownloadStream(peerId, metaObjOrJson, handlers = {}) {
    const sess = await this.ensureSession(peerId);
    return await sess.openDownloadStream(metaObjOrJson, handlers);
  }

  async pingPeer(peerId, timeoutMs = 3000) {
    const cur = this.active.get(peerId);
    if (!cur?.session?.isOpen()) return -1;
    const rtt = await cur.session.ping(timeoutMs);
    if (rtt >= 0) cur.rttMs = rtt;
    return rtt;
  }

  closeAll() {
    for (const cur of this.active.values()) {
      try { cur.session.close(); } catch {}
    }
    this.active.clear();
  }
}
