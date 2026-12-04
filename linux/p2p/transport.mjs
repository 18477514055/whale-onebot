/**
 * [layer: shell-linux] 纯 Node.js 端到端加密多路复用传输层（100% 字节级兼容 Android RemoteTransport.java & StunClient.java）。
 *
 * 完整支持：
 * - TcpFrameChannel（[4B uint32BE len][packet]）；
 * - UdpReliableChannel（WUDP 0x57554450 分片重组 + ACK 重传 + NAT 打洞）；
 * - RFC 5389 STUN 公网端点探测（XOR-MAPPED-ADDRESS）；
 * - 双向 ECDSA + 临时 ECDH + HKDF-SHA256 + AES-256-GCM 握手（handshakeAsClient / handshakeAsServer）；
 * - 多路复用 RPC（支持 GZIP 响应压缩 status=2）、RTT 心跳 PING/PONG、以及 64KB 分块 SHA-256 双向流式文件传输。
 */
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import zlib from 'node:zlib';
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  b64UrlDecode,
  b64UrlEncode,
  decodePublicKey,
  deviceIdOf,
  ecdh,
  generateEcKeyPair,
  hex,
  hkdfSha256,
  hmacSha256,
  makeNonce,
  randomBytes,
  sha256,
  signEcdsa,
  verifyEcdsa
} from './crypto.mjs';

export const T_HELLO = 1;
export const T_AUTH = 2;
export const T_PING = 3;
export const T_PONG = 4;
export const T_RPC_REQ = 5;
export const T_RPC_RES = 6;
export const T_EVENT = 7;
export const T_STREAM_OPEN = 8;
export const T_STREAM_CHUNK = 9;
export const T_STREAM_END = 10;
export const T_STREAM_ERR = 11;
export const T_CLOSE = 12;

export const MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const STREAM_CHUNK_SIZE = 65536;

// ------------------------------------------------------------------ TCP 帧通道

export class TcpFrameChannel {
  constructor(socket) {
    this.socket = socket;
    this.socket.setNoDelay(true);
    this._buf = Buffer.alloc(0);
    this._queue = [];
    this._waiters = [];
    this._closed = false;
    this._closeErr = null;
    this._label = `${socket.remoteAddress || ''}:${socket.remotePort || ''}`;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => this._fail(err));
    socket.on('close', () => this._fail(new Error('TCP connection closed')));
  }

  _onData(chunk) {
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
    while (this._buf.length >= 4) {
      const len = this._buf.readUInt32BE(0);
      if (len <= 0 || len > MAX_FRAME_BYTES) {
        this._fail(new Error(`Bad frame length: ${len}`));
        this.close();
        return;
      }
      if (this._buf.length < 4 + len) break;
      const pkt = Buffer.from(this._buf.subarray(4, 4 + len));
      this._buf = this._buf.subarray(4 + len);
      if (this._waiters.length) {
        const w = this._waiters.shift();
        w.resolve(pkt);
      } else {
        this._queue.push(pkt);
      }
    }
  }

  _fail(err) {
    if (this._closed) return;
    this._closed = true;
    this._closeErr = err;
    while (this._waiters.length) {
      this._waiters.shift().reject(err);
    }
  }

  writePacket(packet) {
    if (this._closed) return Promise.reject(new Error('TCP channel closed'));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(packet.length, 0);
    const frame = Buffer.concat([header, Buffer.from(packet)]);
    return new Promise((resolve, reject) => {
      this.socket.write(frame, (err) => (err ? reject(err) : resolve()));
    });
  }

  readPacket() {
    if (this._queue.length) return Promise.resolve(this._queue.shift());
    if (this._closed) return Promise.reject(this._closeErr || new Error('EOF'));
    return new Promise((resolve, reject) => {
      this._waiters.push({ resolve, reject });
    });
  }

  close() {
    this._fail(new Error('Channel closed'));
    try { this.socket.destroy(); } catch {}
  }

  remoteLabel() {
    return `tcp://${this._label}`;
  }
}

export function connectTcpChannel(host, port, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sock.destroy();
        reject(new Error(`TCP connect timeout ${host}:${port}`));
      }
    }, timeoutMs);
    sock.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(new TcpFrameChannel(sock));
    });
    sock.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

// ------------------------------------------------------------------ WUDP 可靠打洞通道（与 Android UdpReliableChannel 字节一致）

const WUDP_MAGIC = 0x57554450; // "WUDP"
const K_DATA = 1;
const K_ACK = 2;
const K_PUNCH = 3;
const FRAG_MTU = 1100;

export class UdpReliableChannel {
  constructor(socket, peerHost, peerPort, ownsSocket = true) {
    this.socket = socket;
    this.peerHost = peerHost;
    this.peerPort = peerPort;
    this.ownsSocket = ownsSocket;
    this._closed = false;
    this._txSeq = 1;
    this._nextExpectedSeq = 1;
    this._acks = new Map();
    this._reassembly = new Map();
    this._outOfOrder = new Map();
    this._rxQueue = [];
    this._waiters = [];

    this._onMsg = (msg) => this._handleDatagram(msg);
    socket.on('message', this._onMsg);
  }

  sendPunchBurst(count = 5, intervalMs = 60) {
    const pkt = Buffer.alloc(13);
    pkt.writeUInt32BE(WUDP_MAGIC, 0);
    pkt[4] = K_PUNCH;
    let sent = 0;
    const tick = () => {
      if (this._closed || sent >= count) return;
      sent++;
      try { this.socket.send(pkt, this.peerPort, this.peerHost); } catch {}
      if (sent < count) setTimeout(tick, intervalMs);
    };
    tick();
  }

  _sendAck(seq) {
    const pkt = Buffer.alloc(13);
    pkt.writeUInt32BE(WUDP_MAGIC, 0);
    pkt[4] = K_ACK;
    pkt.writeInt32BE(seq, 5);
    try { this.socket.send(pkt, this.peerPort, this.peerHost); } catch {}
  }

  _handleDatagram(msg) {
    if (this._closed || msg.length < 13) return;
    if (msg.readUInt32BE(0) !== WUDP_MAGIC) return;
    const kind = msg[4];
    const seq = msg.readInt32BE(5);
    const idx = msg.readUInt16BE(9);
    const count = msg.readUInt16BE(11);
    if (kind === K_PUNCH) return;
    if (kind === K_ACK) {
      const ack = this._acks.get(seq);
      if (ack) {
        this._acks.delete(seq);
        ack();
      }
      return;
    }
    if (kind === K_DATA && count > 0 && idx < count && count <= 2048) {
      if (seq < this._nextExpectedSeq) {
        this._sendAck(seq);
        return;
      }
      const payload = Buffer.from(msg.subarray(13));
      let entry = this._reassembly.get(seq);
      if (!entry) {
        entry = { slots: new Array(count).fill(null), got: 0 };
        this._reassembly.set(seq, entry);
      }
      if (entry.slots.length === count && entry.slots[idx] === null) {
        entry.slots[idx] = payload;
        entry.got++;
        if (entry.got === count) {
          this._reassembly.delete(seq);
          this._sendAck(seq);
          this._deliverOrdered(seq, Buffer.concat(entry.slots));
        }
      }
    }
  }

  _deliverOrdered(seq, buf) {
    if (seq === this._nextExpectedSeq) {
      this._pushRx(buf);
      this._nextExpectedSeq++;
      while (this._outOfOrder.has(this._nextExpectedSeq)) {
        const next = this._outOfOrder.get(this._nextExpectedSeq);
        this._outOfOrder.delete(this._nextExpectedSeq);
        this._pushRx(next);
        this._nextExpectedSeq++;
      }
    } else if (seq > this._nextExpectedSeq && !this._outOfOrder.has(seq)) {
      this._outOfOrder.set(seq, buf);
    }
  }

  _pushRx(buf) {
    if (this._waiters.length) this._waiters.shift().resolve(buf);
    else this._rxQueue.push(buf);
  }

  async writePacket(packet) {
    if (this._closed) throw new Error('UDP channel closed');
    const buf = Buffer.from(packet);
    const seq = this._txSeq++;
    const frags = Math.max(1, Math.ceil(buf.length / FRAG_MTU));
    let acked = false;
    let ackResolve;
    const ackPromise = new Promise((r) => { ackResolve = r; });
    this._acks.set(seq, () => { acked = true; ackResolve(); });
    try {
      for (let attempt = 0; attempt < 10 && !this._closed; attempt++) {
        for (let idx = 0; idx < frags; idx++) {
          const off = idx * FRAG_MTU;
          const slice = buf.subarray(off, Math.min(buf.length, off + FRAG_MTU));
          const frame = Buffer.alloc(13 + slice.length);
          frame.writeUInt32BE(WUDP_MAGIC, 0);
          frame[4] = K_DATA;
          frame.writeInt32BE(seq, 5);
          frame.writeUInt16BE(idx, 9);
          frame.writeUInt16BE(frags, 11);
          slice.copy(frame, 13);
          this.socket.send(frame, this.peerPort, this.peerHost);
        }
        await Promise.race([
          ackPromise,
          new Promise((r) => setTimeout(r, 350 + attempt * 150))
        ]);
        if (acked) return;
      }
      throw new Error(`UDP send timeout seq=${seq}`);
    } finally {
      this._acks.delete(seq);
    }
  }

  readPacket() {
    if (this._rxQueue.length) return Promise.resolve(this._rxQueue.shift());
    if (this._closed) return Promise.reject(new Error('UDP channel closed'));
    return new Promise((resolve, reject) => this._waiters.push({ resolve, reject }));
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    this.socket.off('message', this._onMsg);
    while (this._waiters.length) this._waiters.shift().reject(new Error('UDP channel closed'));
    if (this.ownsSocket) {
      try { this.socket.close(); } catch {}
    }
  }

  remoteLabel() {
    return `udp://${this.peerHost}:${this.peerPort}`;
  }
}

// ------------------------------------------------------------------ RFC 5389 STUN

const STUN_BINDING_REQ = 0x0001;
const STUN_BINDING_RES = 0x0101;
const STUN_MAGIC = 0x2112A442;

export const DEFAULT_STUN_SERVERS = Object.freeze([
  'stun.chat.bilibili.com:3478',
  'stun.cloudflare.com:3478',
  'stun.syncthing.net:3478',
  'stun.l.google.com:19302'
]);

export function buildStunBindingRequest(txId12 = randomBytes(12)) {
  const buf = Buffer.alloc(20);
  buf.writeUInt16BE(STUN_BINDING_REQ, 0);
  buf.writeUInt16BE(0, 2);
  buf.writeUInt32BE(STUN_MAGIC, 4);
  Buffer.from(txId12).copy(buf, 8, 0, 12);
  return { packet: buf, txId: Buffer.from(txId12) };
}

export function parseStunBindingResponse(buf, expectedTxId12, serverUsed = '') {
  if (!buf || buf.length < 20) return null;
  if (buf.readUInt16BE(0) !== STUN_BINDING_RES || buf.readUInt32BE(4) !== STUN_MAGIC) return null;
  const txId = buf.subarray(8, 20);
  if (expectedTxId12 && !txId.equals(expectedTxId12)) return null;
  const end = Math.min(buf.length, 20 + buf.readUInt16BE(2));
  let pos = 20;
  let fallback = null;
  while (pos + 4 <= end) {
    const attrType = buf.readUInt16BE(pos);
    const attrLen = buf.readUInt16BE(pos + 2);
    const valStart = pos + 4;
    if (valStart + attrLen > end) break;
    if (attrType === 0x0020 || attrType === 0x0001) {
      const xor = attrType === 0x0020;
      const fam = buf[valStart + 1];
      let port = buf.readUInt16BE(valStart + 2);
      if (xor) port ^= (STUN_MAGIC >>> 16);
      if (fam === 0x01 && attrLen >= 8) {
        const ip = Buffer.from(buf.subarray(valStart + 4, valStart + 8));
        if (xor) {
          ip[0] ^= (STUN_MAGIC >>> 24) & 0xFF;
          ip[1] ^= (STUN_MAGIC >>> 16) & 0xFF;
          ip[2] ^= (STUN_MAGIC >>> 8) & 0xFF;
          ip[3] ^= STUN_MAGIC & 0xFF;
        }
        const ep = { host: `${ip[0]}.${ip[1]}.${ip[2]}.${ip[3]}`, port, serverUsed };
        if (xor) return ep;
        fallback = ep;
      }
    }
    pos = valStart + ((attrLen + 3) & ~3);
  }
  return fallback;
}

export async function discoverStunEndpoint(socket, servers = DEFAULT_STUN_SERVERS, perServerTimeoutMs = 1500) {
  for (const entry of servers) {
    const idx = entry.lastIndexOf(':');
    if (idx <= 0) continue;
    const host = entry.slice(0, idx);
    const port = Number(entry.slice(idx + 1));
    const { packet, txId } = buildStunBindingRequest();
    const res = await new Promise((resolve) => {
      const timer = setTimeout(() => { socket.off('message', onMsg); resolve(null); }, perServerTimeoutMs);
      const onMsg = (msg) => {
        const parsed = parseStunBindingResponse(msg, txId, entry);
        if (parsed) {
          clearTimeout(timer);
          socket.off('message', onMsg);
          resolve(parsed);
        }
      };
      socket.on('message', onMsg);
      try { socket.send(packet, port, host); } catch {
        clearTimeout(timer);
        socket.off('message', onMsg);
        resolve(null);
      }
    });
    if (res) return res;
  }
  return null;
}

// ------------------------------------------------------------------ 加密多路复用会话（与 RemoteTransport.Session 100% 互通）

function wrapPlain(type, payloadBuf) {
  return Buffer.concat([Buffer.from([type]), payloadBuf]);
}

export class P2pSession {
  constructor({
    channel,
    peerDeviceId,
    peerName,
    peerOs = 'unknown',
    permission = 'full',
    txKey,
    txSalt,
    rxKey,
    rxSalt,
    rpcHandler = null,
    streamReceiver = null,
    onDisconnected = null
  }) {
    this.channel = channel;
    this.peerDeviceId = peerDeviceId;
    this.peerName = peerName;
    this.peerOs = peerOs;
    this.permission = permission;
    this._txKey = txKey;
    this._txSalt = txSalt;
    this._rxKey = rxKey;
    this._rxSalt = rxSalt;
    this._rpcHandler = rpcHandler;
    this._streamReceiver = streamReceiver;
    this._onDisconnected = onDisconnected;

    this._txSeq = 1n;
    this._lastRxSeq = 0n;
    this._nextReqId = 1;
    this._closed = false;
    this._writeChain = Promise.resolve();
    this.lastActivityAt = Date.now();
    this._pendingRpcs = new Map();
    this._pendingPings = new Map();
    this._incomingStreams = new Map();
  }

  isOpen() {
    return !this._closed;
  }

  remoteLabel() {
    return this.channel.remoteLabel();
  }

  startReader() {
    this._readLoop().catch(() => {});
  }

  sendEncrypted(type, plainBuf) {
    const task = this._writeChain.then(async () => {
      if (this._closed) throw new Error('Session closed');
      const seq = this._txSeq++;
      const iv = makeNonce(this._txSalt, seq);
      const aad = Buffer.alloc(9);
      aad[0] = type;
      aad.writeBigInt64BE(seq, 1);
      const ct = aesGcmEncrypt(this._txKey, iv, aad, plainBuf);
      const packet = Buffer.concat([aad, ct]);
      await this.channel.writePacket(packet);
      this.lastActivityAt = Date.now();
    });
    this._writeChain = task.catch(() => {});
    return task;
  }

  async ping(timeoutMs = 4000) {
    if (this._closed) return -1;
    const id = `p${this._nextReqId++}`;
    const sentAt = Date.now();
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._pendingPings.delete(id);
        resolve(-1);
      }, timeoutMs);
      this._pendingPings.set(id, () => {
        clearTimeout(timer);
        this._pendingPings.delete(id);
        resolve(Math.max(1, Date.now() - sentAt));
      });
      this.sendEncrypted(T_PING, Buffer.from(id, 'utf8')).catch(() => {
        clearTimeout(timer);
        this._pendingPings.delete(id);
        resolve(-1);
      });
    });
  }

  async callRpc(method, paramsObjOrJson = '{}', timeoutMs = 15000) {
    if (this._closed) throw new Error('远程连接已断开');
    const reqId = `r${this._nextReqId++}`;
    const idBytes = Buffer.from(reqId, 'utf8');
    const mBytes = Buffer.from(method, 'utf8');
    const paramsStr = typeof paramsObjOrJson === 'string' ? paramsObjOrJson : JSON.stringify(paramsObjOrJson ?? {});
    const pBytes = Buffer.from(paramsStr, 'utf8');
    const body = Buffer.alloc(6 + idBytes.length + mBytes.length + pBytes.length);
    let off = 0;
    body.writeUInt16BE(idBytes.length, off); off += 2;
    idBytes.copy(body, off); off += idBytes.length;
    body.writeUInt16BE(mBytes.length, off); off += 2;
    mBytes.copy(body, off); off += mBytes.length;
    body.writeUInt16BE(1, off); off += 2; // bit0=1: accept GZIP
    pBytes.copy(body, off);

    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingRpcs.delete(reqId);
        reject(new Error(`远端响应超时（${method}）`));
      }, timeoutMs);
      this._pendingRpcs.set(reqId, {
        resolve: (val) => { clearTimeout(timer); this._pendingRpcs.delete(reqId); resolve(val); },
        reject: (err) => { clearTimeout(timer); this._pendingRpcs.delete(reqId); reject(err); }
      });
      this.sendEncrypted(T_RPC_REQ, body).catch((err) => {
        clearTimeout(timer);
        this._pendingRpcs.delete(reqId);
        reject(err);
      });
    });
  }

  /** 主动向对端上传二进制流（64KB 分块 + SHA-256 完整性校验），兼容 Android onUploadStream。 */
  async uploadStream(metaObjOrJson, dataBufferOrIterable, onProgress) {
    const streamId = `u${this._nextReqId++}`;
    const idBytes = Buffer.from(streamId, 'utf8');
    const metaStr = typeof metaObjOrJson === 'string' ? metaObjOrJson : JSON.stringify(metaObjOrJson ?? {});
    const metaBytes = Buffer.from(metaStr, 'utf8');
    const open = Buffer.alloc(3 + idBytes.length + metaBytes.length);
    open[0] = 1; // dir=1 upload
    open.writeUInt16BE(idBytes.length, 1);
    idBytes.copy(open, 3);
    metaBytes.copy(open, 3 + idBytes.length);
    await this.sendEncrypted(T_STREAM_OPEN, open);

    const hash = crypto.createHash('sha256');
    let sent = 0;
    const chunks = Buffer.isBuffer(dataBufferOrIterable) ? [dataBufferOrIterable] : dataBufferOrIterable;
    for await (const rawChunk of chunks) {
      const buf = Buffer.from(rawChunk);
      for (let off = 0; off < buf.length; off += STREAM_CHUNK_SIZE) {
        const part = buf.subarray(off, Math.min(buf.length, off + STREAM_CHUNK_SIZE));
        hash.update(part);
        const ch = Buffer.alloc(2 + idBytes.length + part.length);
        ch.writeUInt16BE(idBytes.length, 0);
        idBytes.copy(ch, 2);
        part.copy(ch, 2 + idBytes.length);
        await this.sendEncrypted(T_STREAM_CHUNK, ch);
        sent += part.length;
        if (onProgress) onProgress(sent);
      }
    }
    const sha = hash.digest('hex');
    const shaBytes = Buffer.from(sha, 'utf8');
    const end = Buffer.alloc(2 + idBytes.length + shaBytes.length);
    end.writeUInt16BE(idBytes.length, 0);
    idBytes.copy(end, 2);
    shaBytes.copy(end, 2 + idBytes.length);
    await this.sendEncrypted(T_STREAM_END, end);
    return { sha256: sha, bytes: sent };
  }

  /** 向对端发起下载流请求并逐块回调（用于远端大模型 SSE 实时流式透传等场景）。 */
  async openDownloadStream(metaObjOrJson, { onChunk, onEnd, onErr, timeoutMs = 0 } = {}) {
    const streamId = `d${this._nextReqId++}`;
    const idBytes = Buffer.from(streamId, 'utf8');
    const metaStr = typeof metaObjOrJson === 'string' ? metaObjOrJson : JSON.stringify(metaObjOrJson ?? {});
    const metaBytes = Buffer.from(metaStr, 'utf8');

    const hash = crypto.createHash('sha256');
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      this._incomingStreams.delete(streamId);
    };
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try { onErr?.('流式下载超时'); } catch {}
      }, timeoutMs);
    }
    this._incomingStreams.set(streamId, {
      onChunk: (data) => {
        if (settled) return;
        hash.update(data);
        try { onChunk?.(data); } catch {}
      },
      onEnd: (expectedSha) => {
        if (settled) return;
        settled = true;
        cleanup();
        const actualSha = hash.digest('hex');
        if (expectedSha && expectedSha.toLowerCase() !== actualSha.toLowerCase()) {
          try { onErr?.('流完整性校验失败（SHA-256 不一致）'); } catch {}
          return;
        }
        try { onEnd?.(actualSha); } catch {}
      },
      onErr: (errMsg) => {
        if (settled) return;
        settled = true;
        cleanup();
        try { onErr?.(errMsg || '远端流式传输失败'); } catch {}
      }
    });

    const open = Buffer.alloc(3 + idBytes.length + metaBytes.length);
    open[0] = 2; // dir=2 download
    open.writeUInt16BE(idBytes.length, 1);
    idBytes.copy(open, 3);
    metaBytes.copy(open, 3 + idBytes.length);
    await this.sendEncrypted(T_STREAM_OPEN, open);
    return {
      streamId,
      cancel: () => {
        if (settled) return;
        settled = true;
        cleanup();
      }
    };
  }

  /** 向对端发起下载流请求并校验 SHA-256，返回完整 Buffer 与摘要。 */
  async downloadStream(metaObjOrJson, timeoutMs = 60000) {
    const streamId = `d${this._nextReqId++}`;
    const idBytes = Buffer.from(streamId, 'utf8');
    const metaStr = typeof metaObjOrJson === 'string' ? metaObjOrJson : JSON.stringify(metaObjOrJson ?? {});
    const metaBytes = Buffer.from(metaStr, 'utf8');

    const chunks = [];
    const hash = crypto.createHash('sha256');
    const donePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._incomingStreams.delete(streamId);
        reject(new Error('流式下载超时'));
      }, timeoutMs);
      this._incomingStreams.set(streamId, {
        onChunk: (data) => { hash.update(data); chunks.push(data); },
        onEnd: (expectedSha) => {
          clearTimeout(timer);
          this._incomingStreams.delete(streamId);
          const actualSha = hash.digest('hex');
          if (expectedSha && expectedSha.toLowerCase() !== actualSha.toLowerCase()) {
            return reject(new Error('文件完整性校验失败（SHA-256 不一致）'));
          }
          resolve({ data: Buffer.concat(chunks), sha256: actualSha });
        },
        onErr: (errMsg) => {
          clearTimeout(timer);
          this._incomingStreams.delete(streamId);
          reject(new Error(errMsg || '远端流式传输失败'));
        }
      });
    });

    const open = Buffer.alloc(3 + idBytes.length + metaBytes.length);
    open[0] = 2; // dir=2 download
    open.writeUInt16BE(idBytes.length, 1);
    idBytes.copy(open, 3);
    metaBytes.copy(open, 3 + idBytes.length);
    await this.sendEncrypted(T_STREAM_OPEN, open);
    return await donePromise;
  }

  async _readLoop() {
    let reason = '连接关闭';
    try {
      while (!this._closed) {
        const raw = await this.channel.readPacket();
        if (raw.length < 9 + 16) throw new Error('Encrypted frame too short');
        const type = raw[0];
        const seq = raw.readBigInt64BE(1);
        if (seq <= this._lastRxSeq) throw new Error(`Replay frame seq=${seq}`);
        this._lastRxSeq = seq;
        const ct = raw.subarray(9);
        const iv = makeNonce(this._rxSalt, seq);
        const aad = raw.subarray(0, 9);
        const plain = aesGcmDecrypt(this._rxKey, iv, aad, ct);
        this.lastActivityAt = Date.now();
        this._dispatch(type, plain);
      }
    } catch (err) {
      reason = err?.message || '连接断开';
    } finally {
      this._closeInternal(reason);
    }
  }

  _dispatch(type, plain) {
    if (type === T_PING) {
      this.sendEncrypted(T_PONG, plain).catch(() => {});
    } else if (type === T_PONG) {
      const id = plain.toString('utf8');
      const cb = this._pendingPings.get(id);
      if (cb) cb();
    } else if (type === T_RPC_REQ) {
      this._handleIncomingRpc(plain);
    } else if (type === T_RPC_RES) {
      this._handleIncomingRpcRes(plain);
    } else if (type === T_STREAM_OPEN) {
      this._handleStreamOpen(plain);
    } else if (type === T_STREAM_CHUNK) {
      const idLen = plain.readUInt16BE(0);
      const id = plain.subarray(2, 2 + idLen).toString('utf8');
      const data = Buffer.from(plain.subarray(2 + idLen));
      this._incomingStreams.get(id)?.onChunk(data);
    } else if (type === T_STREAM_END) {
      const idLen = plain.readUInt16BE(0);
      const id = plain.subarray(2, 2 + idLen).toString('utf8');
      const sha = plain.subarray(2 + idLen).toString('utf8');
      this._incomingStreams.get(id)?.onEnd(sha);
    } else if (type === T_STREAM_ERR) {
      const idLen = plain.readUInt16BE(0);
      const id = plain.subarray(2, 2 + idLen).toString('utf8');
      const err = plain.subarray(2 + idLen).toString('utf8');
      this._incomingStreams.get(id)?.onErr(err);
    } else if (type === T_CLOSE) {
      this._closeInternal('对端主动断开');
    }
  }

  _handleIncomingRpc(plain) {
    let off = 0;
    const idLen = plain.readUInt16BE(off); off += 2;
    const idBytes = plain.subarray(off, off + idLen); off += idLen;
    const mLen = plain.readUInt16BE(off); off += 2;
    const method = plain.subarray(off, off + mLen).toString('utf8'); off += mLen;
    const flags = plain.readUInt16BE(off); off += 2;
    const acceptGzip = (flags & 1) !== 0;
    const paramsStr = plain.subarray(off).toString('utf8');

    (async () => {
      let ok = false;
      let body = '{}';
      try {
        if (!this._rpcHandler) throw new Error('No RPC handler attached');
        const res = await this._rpcHandler(method, paramsStr, this);
        body = typeof res === 'string' ? res : JSON.stringify(res ?? {});
        ok = true;
      } catch (err) {
        body = err?.message || String(err);
      }
      try {
        let rb = Buffer.from(body, 'utf8');
        let status = ok ? 1 : 0;
        if (ok && acceptGzip && rb.length >= 512) {
          const gz = zlib.gzipSync(rb);
          if (gz.length < rb.length) {
            rb = gz;
            status = 2;
          }
        }
        const out = Buffer.alloc(3 + idBytes.length + rb.length);
        out[0] = status;
        out.writeUInt16BE(idBytes.length, 1);
        idBytes.copy(out, 3);
        rb.copy(out, 3 + idBytes.length);
        await this.sendEncrypted(T_RPC_RES, out);
      } catch {}
    })();
  }

  _handleIncomingRpcRes(plain) {
    const status = plain[0];
    let ok = status === 1 || status === 2;
    const idLen = plain.readUInt16BE(1);
    const reqId = plain.subarray(3, 3 + idLen).toString('utf8');
    let bodyBytes = plain.subarray(3 + idLen);
    if (status === 2) {
      try { bodyBytes = zlib.gunzipSync(bodyBytes); } catch { ok = false; }
    }
    const text = bodyBytes.toString('utf8');
    const pending = this._pendingRpcs.get(reqId);
    if (!pending) return;
    if (ok) pending.resolve(text);
    else pending.reject(new Error(text || '远端执行失败'));
  }

  _handleStreamOpen(plain) {
    if (!this._streamReceiver) return;
    const dir = plain[0];
    const idLen = plain.readUInt16BE(1);
    const idBytes = plain.subarray(3, 3 + idLen);
    const streamId = idBytes.toString('utf8');
    const metaJson = plain.subarray(3 + idLen).toString('utf8');

    const sendErr = (msg) => {
      const eb = Buffer.from(String(msg || 'stream error'), 'utf8');
      const pkt = Buffer.alloc(2 + idBytes.length + eb.length);
      pkt.writeUInt16BE(idBytes.length, 0);
      idBytes.copy(pkt, 2);
      eb.copy(pkt, 2 + idBytes.length);
      this.sendEncrypted(T_STREAM_ERR, pkt).catch(() => {});
    };

    if (dir === 1 && typeof this._streamReceiver.onUploadStream === 'function') {
      const chunks = [];
      const hash = crypto.createHash('sha256');
      this._incomingStreams.set(streamId, {
        onChunk: (d) => { hash.update(d); chunks.push(d); },
        onEnd: async (expectedSha) => {
          this._incomingStreams.delete(streamId);
          try {
            const actualSha = hash.digest('hex');
            if (expectedSha && expectedSha.toLowerCase() !== actualSha.toLowerCase()) {
              throw new Error('Upload SHA-256 mismatch');
            }
            await this._streamReceiver.onUploadStream(streamId, metaJson, Buffer.concat(chunks), this);
          } catch (e) {
            sendErr(e?.message || e);
          }
        },
        onErr: () => { this._incomingStreams.delete(streamId); }
      });
    } else if (dir === 2 && typeof this._streamReceiver.onDownloadStream === 'function') {
      (async () => {
        try {
          const hash = crypto.createHash('sha256');
          let wroteViaStream = false;
          const writer = {
            write: async (chunk) => {
              const partBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              if (!partBuf.length) return;
              wroteViaStream = true;
              for (let off = 0; off < partBuf.length; off += STREAM_CHUNK_SIZE) {
                const part = partBuf.subarray(off, Math.min(partBuf.length, off + STREAM_CHUNK_SIZE));
                hash.update(part);
                const ch = Buffer.alloc(2 + idBytes.length + part.length);
                ch.writeUInt16BE(idBytes.length, 0);
                idBytes.copy(ch, 2);
                part.copy(ch, 2 + idBytes.length);
                await this.sendEncrypted(T_STREAM_CHUNK, ch);
              }
            }
          };
          const ret = await this._streamReceiver.onDownloadStream(streamId, metaJson, this, writer);
          if (!wroteViaStream && ret != null) {
            const buf = Buffer.from(ret);
            for (let off = 0; off < buf.length; off += STREAM_CHUNK_SIZE) {
              const part = buf.subarray(off, Math.min(buf.length, off + STREAM_CHUNK_SIZE));
              hash.update(part);
              const ch = Buffer.alloc(2 + idBytes.length + part.length);
              ch.writeUInt16BE(idBytes.length, 0);
              idBytes.copy(ch, 2);
              part.copy(ch, 2 + idBytes.length);
              await this.sendEncrypted(T_STREAM_CHUNK, ch);
            }
          }
          const shaBytes = Buffer.from(hash.digest('hex'), 'utf8');
          const end = Buffer.alloc(2 + idBytes.length + shaBytes.length);
          end.writeUInt16BE(idBytes.length, 0);
          idBytes.copy(end, 2);
          shaBytes.copy(end, 2 + idBytes.length);
          await this.sendEncrypted(T_STREAM_END, end);
        } catch (e) {
          sendErr(e?.message || e);
        }
      })();
    }
  }

  close() {
    if (!this._closed) {
      this.sendEncrypted(T_CLOSE, Buffer.alloc(0)).catch(() => {});
    }
    this._closeInternal('本地关闭');
  }

  _closeInternal(reason) {
    if (this._closed) return;
    this._closed = true;
    this.channel.close();
    for (const p of this._pendingRpcs.values()) p.reject(new Error(`连接已断开：${reason}`));
    this._pendingRpcs.clear();
    for (const cb of this._pendingPings.values()) cb();
    this._pendingPings.clear();
    for (const s of this._incomingStreams.values()) s.onErr(`连接已断开：${reason}`);
    this._incomingStreams.clear();
    if (this._onDisconnected) {
      try { this._onDisconnected(this, reason); } catch {}
    }
  }
}

// ------------------------------------------------------------------ 双向认证握手（与 Android handshakeAsClient / handshakeAsServer 字节级一致）

export async function handshakeAsClient({
  channel,
  myIdentity,
  myDeviceName,
  myOs = 'linux',
  expectedPeerDeviceId,
  expectedPeerPubSpki,
  pairSecret = null,
  rpcHandler = null,
  streamReceiver = null,
  onDisconnected = null
}) {
  const eph = generateEcKeyPair();
  const clientNonce = randomBytes(16);
  const transcript = sha256(
    Buffer.from('whale-hs-v1', 'utf8'),
    myIdentity.pubSpki,
    expectedPeerPubSpki,
    eph.pubSpki,
    clientNonce
  );
  const sig = signEcdsa(myIdentity.privateKey, transcript);
  const pairHmacB64 = pairSecret ? b64UrlEncode(hmacSha256(pairSecret, transcript)) : '';

  const helloJson = JSON.stringify({
    id: myIdentity.deviceId,
    name: myDeviceName,
    os: myOs,
    pk: b64UrlEncode(myIdentity.pubSpki),
    eph: b64UrlEncode(eph.pubSpki),
    nonce: b64UrlEncode(clientNonce),
    sig: b64UrlEncode(sig),
    pair: pairHmacB64
  });
  await channel.writePacket(wrapPlain(T_HELLO, Buffer.from(helloJson, 'utf8')));

  const respRaw = await channel.readPacket();
  if (respRaw.length < 2 || respRaw[0] !== T_AUTH) throw new Error('远端握手响应格式错误');
  const auth = JSON.parse(respRaw.subarray(1).toString('utf8'));
  if (String(auth.ok) !== '1') throw new Error(`远端拒绝连接：${auth.err || '未授权'}`);

  const srvPub = b64UrlDecode(auth.pk);
  if (auth.id !== expectedPeerDeviceId || !srvPub.equals(Buffer.from(expectedPeerPubSpki))) {
    throw new Error('远端公钥与已配对记录不匹配（已拦截）');
  }
  const srvEph = b64UrlDecode(auth.eph);
  const srvNonce = b64UrlDecode(auth.nonce);
  const srvSig = b64UrlDecode(auth.sig);
  const fullTranscript = sha256(transcript, srvEph, srvNonce);
  if (!verifyEcdsa(decodePublicKey(srvPub), fullTranscript, srvSig)) {
    throw new Error('远端身份签名验证失败');
  }

  const ecdhSecret = ecdh(eph.privateKey, decodePublicKey(srvEph));
  const master = hkdfSha256(ecdhSecret, fullTranscript, 'whale-session-v1', 72);
  const c2sKey = master.subarray(0, 32);
  const s2cKey = master.subarray(32, 64);
  const c2sSalt = master.subarray(64, 68);
  const s2cSalt = master.subarray(68, 72);
  const persistentSecret = hkdfSha256(
    ecdh(myIdentity.privateKey, decodePublicKey(srvPub)),
    null,
    'whale-pair-shared-v1',
    32
  );

  const session = new P2pSession({
    channel,
    peerDeviceId: auth.id,
    peerName: auth.name || auth.id,
    peerOs: auth.os || 'android',
    permission: auth.perm || 'full',
    txKey: c2sKey,
    txSalt: c2sSalt,
    rxKey: s2cKey,
    rxSalt: s2cSalt,
    rpcHandler,
    streamReceiver,
    onDisconnected
  });
  session.startReader();
  return {
    session,
    peerDeviceId: auth.id,
    peerName: auth.name || auth.id,
    peerOs: auth.os || 'android',
    peerPubKeyB64: auth.pk,
    permission: auth.perm || 'full',
    sharedSecret: persistentSecret
  };
}

export async function handshakeAsServer({
  channel,
  myIdentity,
  myDeviceName,
  myOs = 'linux',
  authenticate,
  rpcHandler = null,
  streamReceiver = null,
  onDisconnected = null
}) {
  const sendErr = async (err) => {
    try {
      await channel.writePacket(wrapPlain(T_AUTH, Buffer.from(JSON.stringify({ ok: '0', err }), 'utf8')));
    } catch {}
  };
  const helloRaw = await channel.readPacket();
  if (helloRaw.length < 2 || helloRaw[0] !== T_HELLO) throw new Error('客户端握手包格式错误');
  const hello = JSON.parse(helloRaw.subarray(1).toString('utf8'));
  if (!hello.id || !hello.pk || !hello.eph || !hello.nonce || !hello.sig) {
    await sendErr('握手字段不完整');
    throw new Error('Missing hello fields');
  }
  const cliPub = b64UrlDecode(hello.pk);
  if (hello.id !== deviceIdOf(cliPub)) {
    await sendErr('设备指纹与公钥不匹配');
    throw new Error('Bad client deviceId');
  }
  const cliEph = b64UrlDecode(hello.eph);
  const cliNonce = b64UrlDecode(hello.nonce);
  const cliSig = b64UrlDecode(hello.sig);
  const pairHmac = hello.pair ? b64UrlDecode(hello.pair) : null;

  const transcript = sha256(
    Buffer.from('whale-hs-v1', 'utf8'),
    cliPub,
    myIdentity.pubSpki,
    cliEph,
    cliNonce
  );
  if (!verifyEcdsa(decodePublicKey(cliPub), transcript, cliSig)) {
    await sendErr('客户端签名验证失败');
    throw new Error('Bad client signature');
  }
  const decision = await authenticate({
    clientDeviceId: hello.id,
    clientName: hello.name || '控制端',
    clientOs: hello.os || 'android',
    clientPubSpki: cliPub,
    clientPubB64: hello.pk,
    transcript,
    pairHmac
  });
  if (!decision?.allowed) {
    await sendErr(decision?.error || '未授权');
    throw new Error(`Client denied: ${decision?.error || 'unauthorized'}`);
  }

  const srvEph = generateEcKeyPair();
  const srvNonce = randomBytes(16);
  const fullTranscript = sha256(transcript, srvEph.pubSpki, srvNonce);
  const srvSig = signEcdsa(myIdentity.privateKey, fullTranscript);

  const authJson = JSON.stringify({
    ok: '1',
    id: myIdentity.deviceId,
    name: myDeviceName,
    os: myOs,
    pk: b64UrlEncode(myIdentity.pubSpki),
    eph: b64UrlEncode(srvEph.pubSpki),
    nonce: b64UrlEncode(srvNonce),
    sig: b64UrlEncode(srvSig),
    perm: decision.permission || 'full'
  });
  await channel.writePacket(wrapPlain(T_AUTH, Buffer.from(authJson, 'utf8')));

  const ecdhSecret = ecdh(srvEph.privateKey, decodePublicKey(cliEph));
  const master = hkdfSha256(ecdhSecret, fullTranscript, 'whale-session-v1', 72);
  const c2sKey = master.subarray(0, 32);
  const s2cKey = master.subarray(32, 64);
  const c2sSalt = master.subarray(64, 68);
  const s2cSalt = master.subarray(68, 72);
  const persistentSecret = hkdfSha256(
    ecdh(myIdentity.privateKey, decodePublicKey(cliPub)),
    null,
    'whale-pair-shared-v1',
    32
  );

  // 服务端发送用 s2c，接收用 c2s（与 RemoteTransport.java 第 524 行完全一致）
  const session = new P2pSession({
    channel,
    peerDeviceId: hello.id,
    peerName: hello.name || hello.id,
    peerOs: hello.os || 'android',
    permission: decision.permission || 'full',
    txKey: s2cKey,
    txSalt: s2cSalt,
    rxKey: c2sKey,
    rxSalt: c2sSalt,
    rpcHandler,
    streamReceiver,
    onDisconnected
  });
  session.startReader();
  return {
    session,
    peerDeviceId: hello.id,
    peerName: hello.name || hello.id,
    peerOs: hello.os || 'android',
    peerPubKeyB64: hello.pk,
    permission: decision.permission || 'full',
    sharedSecret: persistentSecret
  };
}
