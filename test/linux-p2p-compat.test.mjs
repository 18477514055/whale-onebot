/**
 * [layer: shell-linux] M2 纯 Node.js 双向并发多节点 P2P 引擎全量兼容单测：
 * 覆盖 EC P-256 压缩公钥、whale-pair://v1 配对码、BIP-340 Schnorr / Nostr、MQTT 3.1.1、
 * STUN RFC 5389、WUDP 分片可靠传输、64KB SHA-256 双向流、单次配对防重放、78 项 RPC 对齐、
 * 以及 L25 单主控同时并发操控 3 台设备（模拟 Android + Linux + Windows）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  b64UrlEncode,
  compressP256PublicKey,
  decompressP256PublicKey,
  deriveSignalTopic,
  encodePairUri,
  encryptSignalPayload,
  decryptSignalPayload,
  generateEcKeyPair,
  parsePairUri,
  randomBytes,
  schnorrPubKey,
  schnorrSign,
  schnorrVerify
} from '../linux/p2p/crypto.mjs';
import {
  UdpReliableChannel,
  buildStunBindingRequest,
  parseStunBindingResponse
} from '../linux/p2p/transport.mjs';
import {
  buildSignedNostrEvent,
  verifyAndDecryptNostrEvent,
  encodeMqttConnect,
  encodeMqttPublish,
  parseMqttPackets,
  parseMqttPublish,
  PKT_CONNECT,
  PKT_PUBLISH
} from '../linux/p2p/signaling.mjs';
import { WhaleLinuxDaemon } from '../linux/daemon/host-daemon.mjs';
import { P2pHostServer, ALL_SUPPORTED_RPCS } from '../linux/p2p/host-server.mjs';
import { ControllerPool } from '../linux/p2p/controller-pool.mjs';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const makeTmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test('EC P-256 91B SPKI <-> 33B SEC1 compression & whale-pair://v1 URI parity', () => {
  const kp = generateEcKeyPair();
  assert.equal(kp.pubSpki.length, 91);
  const comp = compressP256PublicKey(kp.pubSpki);
  assert.equal(comp.length, 33);
  const restored = decompressP256PublicKey(comp);
  assert.ok(restored.equals(kp.pubSpki));

  const secret = randomBytes(24);
  const uri = encodePairUri({
    deviceId: kp.deviceId,
    deviceName: 'Debian-WSL2-Node',
    pubKeyB64: kp.pubB64,
    pairSecretB64: b64UrlEncode(secret),
    lanEndpoint: '192.168.1.20:41988',
    expiresAt: Date.now() + 60_000,
    osTag: 'linux'
  });
  assert.match(uri, /^whale-pair:\/\/v1\?pkc=/);
  const parsed = parsePairUri(uri);
  assert.equal(parsed.deviceId, kp.deviceId);
  assert.equal(parsed.pubKeyB64, kp.pubB64);
  assert.equal(parsed.lanEndpoint, '192.168.1.20:41988');
  assert.equal(parsed.os, 'linux');
  assert.equal(parsed.isExpired(), false);
});

test('BIP-340 Schnorr + Nostr kind 25050 + MQTT 3.1.1 + STUN RFC 5389 wire vectors', () => {
  const sec = randomBytes(32);
  const pub = schnorrPubKey(sec);
  const msg = randomBytes(32);
  const sig = schnorrSign(sec, msg);
  assert.equal(schnorrVerify(pub, msg, sig), true);
  sig[0] ^= 0xff;
  assert.equal(schnorrVerify(pub, msg, sig), false);

  const shared = randomBytes(32);
  const topic = deriveSignalTopic(shared);
  const plain = JSON.stringify({ lan: '10.0.0.5:41988', ts: Date.now() });
  assert.equal(decryptSignalPayload(shared, encryptSignalPayload(shared, plain)), plain);

  const ev = buildSignedNostrEvent(sec, topic, shared, plain);
  assert.equal(ev.kind, 25050);
  assert.equal(verifyAndDecryptNostrEvent(ev, shared), plain);

  // MQTT 3.1.1 framing
  const rawMqtt = Buffer.concat([
    encodeMqttConnect('wob_test', 25),
    encodeMqttPublish(`wob/v1/${topic}`, Buffer.from('cipher-body'), 1, 7)
  ]);
  const { packets } = parseMqttPackets(rawMqtt);
  assert.equal(packets.length, 2);
  assert.equal(packets[0].type, PKT_CONNECT);
  assert.equal(packets[1].type, PKT_PUBLISH);
  const pubPkt = parseMqttPublish(packets[1]);
  assert.equal(pubPkt.packetId, 7);
  assert.equal(pubPkt.payload.toString('utf8'), 'cipher-body');

  // STUN XOR-MAPPED-ADDRESS
  const { txId } = buildStunBindingRequest();
  const stunResp = Buffer.alloc(32);
  stunResp.writeUInt16BE(0x0101, 0);
  stunResp.writeUInt16BE(12, 2);
  stunResp.writeUInt32BE(0x2112A442, 4);
  txId.copy(stunResp, 8);
  stunResp.writeUInt16BE(0x0020, 20);
  stunResp.writeUInt16BE(8, 22);
  stunResp[25] = 1;
  stunResp.writeUInt16BE(41988 ^ 0x2112, 26);
  const ip = [203, 0, 113, 42];
  stunResp[28] = ip[0] ^ 0x21;
  stunResp[29] = ip[1] ^ 0x12;
  stunResp[30] = ip[2] ^ 0xA4;
  stunResp[31] = ip[3] ^ 0x42;
  const ep = parseStunBindingResponse(stunResp, txId, 'stun.test:3478');
  assert.equal(ep.host, '203.0.113.42');
  assert.equal(ep.port, 41988);
});

test('WUDP reliable multi-fragment loopback transmission over real UDP sockets', async () => {
  const sA = dgram.createSocket('udp4');
  const sB = dgram.createSocket('udp4');
  await new Promise((r) => sA.bind(0, '127.0.0.1', r));
  await new Promise((r) => sB.bind(0, '127.0.0.1', r));
  const chA = new UdpReliableChannel(sA, '127.0.0.1', sB.address().port, true);
  const chB = new UdpReliableChannel(sB, '127.0.0.1', sA.address().port, true);
  try {
    const bigPayload = randomBytes(4500); // spans 5 WUDP fragments
    const recvPromise = chB.readPacket();
    await chA.writePacket(bigPayload);
    const received = await recvPromise;
    assert.ok(received.equals(bigPayload));
  } finally {
    chA.close();
    chB.close();
  }
});

test('ALL_SUPPORTED_RPCS covers 100% of Android RemoteHostDispatcher 78 RPC methods', () => {
  const javaSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'android', 'app', 'src', 'com', 'whaleonebot', 'ui', 'RemoteHostDispatcher.java'),
    'utf8'
  );
  const javaCases = [...javaSrc.matchAll(/case\s+"([^"]+)"\s*:/g)].map((m) => m[1]);
  assert.ok(javaCases.length >= 74);
  const supported = new Set(ALL_SUPPORTED_RPCS);
  const missing = javaCases.filter((c) => !supported.has(c));
  assert.deepEqual(missing, [], `Missing RPC methods in Linux host-server: ${missing.join(', ')}`);
});

test('L25 Concurrent Multi-Peer Control: 1 ControllerPool simultaneously driving 3 nodes (Android + Linux + Windows) + GZIP RPC + 64KB SHA-256 stream + replay defense', async () => {
  const dirs = [makeTmp('whale-p2p-ctrl-'), makeTmp('whale-p2p-n1-'), makeTmp('whale-p2p-n2-'), makeTmp('whale-p2p-n3-')];
  const nodes = [];
  const ctrlIdentity = generateEcKeyPair();
  const pool = new ControllerPool({ stateDir: dirs[0], identity: ctrlIdentity, deviceName: 'Master-PC', myOs: 'linux' });

  try {
    const specs = [
      { dir: dirs[1], name: 'Redmi-Phone', os: 'android' },
      { dir: dirs[2], name: 'Debian-Server', os: 'linux' },
      { dir: dirs[3], name: 'Win11-Desktop', os: 'windows' }
    ];
    const tickets = [];
    for (const sp of specs) {
      const daemon = new WhaleLinuxDaemon({ repoRoot: REPO_ROOT, host: '127.0.0.1', port: 0, whaleHome: sp.dir });
      const p2pHost = new P2pHostServer({ daemon, host: '127.0.0.1', port: 0, deviceName: sp.name });
      await p2pHost.start();
      daemon.attachP2P({ p2pHost });
      nodes.push({ daemon, p2pHost, spec: sp });
      const t = p2pHost.createPairingTicket();
      tickets.push({ ...t, localEndpoint: `127.0.0.1:${p2pHost.listenPort}`, os: sp.os });
    }

    // 1. 并发配对并长连全部 3 台不同系统节点
    const paired = await Promise.all(tickets.map((t) =>
      pool.pairAndConnect({ uri: t.uri, endpointOverride: t.localEndpoint, os: t.os })
    ));
    assert.equal(paired.length, 3);
    assert.equal(pool.listPeers().filter((p) => p.connected).length, 3);
    assert.deepEqual(pool.listPeers().map((p) => p.os).sort(), ['android', 'linux', 'windows']);

    // 2. 验证 60 秒一次性配对票据单次消费防重放（陌生客户端复用同一 URI 必须被拒）
    const roguePool = new ControllerPool({ stateDir: makeTmp('whale-p2p-rogue-'), identity: generateEcKeyPair(), deviceName: 'Rogue' });
    await assert.rejects(
      () => roguePool.pairAndConnect({ uri: tickets[0].uri, endpointOverride: tickets[0].localEndpoint }),
      /未配对|拒绝/
    );
    roguePool.closeAll();

    // 3. 并发跨 3 台设备同时下发不同配置与快照 RPC（互不串线）
    const [snap0, snap1, snap2] = await Promise.all(paired.map((p) => pool.callRpc(p.peerId, 'system.snapshot', {})));
    assert.equal(snap0.deviceName, 'Redmi-Phone');
    assert.equal(snap1.deviceName, 'Debian-Server');
    assert.equal(snap2.deviceName, 'Win11-Desktop');

    // 测试大载荷 GZIP 压缩 RPC（config.save / config.load > 512B 触发 status=2 GZIP）
    const bigConfig = { persona: '测试人格'.repeat(120), botName: 'Node-1-Special' };
    await pool.callRpc(paired[1].peerId, 'config.save', { config: bigConfig });
    const loaded = await pool.callRpc(paired[1].peerId, 'config.load', {});
    assert.equal(loaded.config.botName, 'Node-1-Special');

    // 4. 测试 64KB+ SHA-256 加密流式上传/下载
    let uploadedBytes = 0;
    nodes[0].p2pHost._handleUploadStream = async (_id, _meta, buf) => { uploadedBytes = buf.length; };
    nodes[0].p2pHost._handleDownloadStream = async () => Buffer.alloc(150_000, 0x5a);
    const sess0 = await pool.ensureSession(paired[0].peerId);
    const upRes = await sess0.uploadStream({ kind: 'test' }, Buffer.alloc(140_000, 0x33));
    assert.equal(upRes.bytes, 140_000);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(uploadedBytes, 140_000);

    const dnRes = await sess0.downloadStream({ kind: 'test' });
    assert.equal(dnRes.data.length, 150_000);
    assert.equal(dnRes.data[0], 0x5a);

    // 5. 断开再重连已配对节点（免配对码直接凭证重连）
    pool.disconnectPeer(paired[2].peerId);
    assert.equal(pool.listPeers().find((p) => p.peerId === paired[2].peerId).connected, false);
    const reconnected = await pool.connectPeer(paired[2].peerId);
    assert.equal(reconnected.connected, true);

    // 6. 验证新版 botsJson BotStore v3 互通格式、bots.create / bots.setActive 与 login.password / submitCaptcha / safeLogout RPC
    const snapV3 = await pool.callRpc(paired[1].peerId, 'system.snapshot', {});
    assert.equal(typeof snapV3.botsJson, 'string');
    const botsDoc = JSON.parse(snapV3.botsJson);
    assert.equal(botsDoc.schemaVersion, 3);
    assert.ok(Array.isArray(botsDoc.bots) && botsDoc.bots.length >= 1);
    assert.ok(Array.isArray(botsDoc.coreInstances) && botsDoc.coreInstances.length >= 1);
    const createdRpc = await pool.callRpc(paired[1].peerId, 'bots.create', {
      name: 'p2p-new-bot',
      platforms: ['qq', 'bili']
    });
    assert.ok(createdRpc.bot && createdRpc.bot.id);
    await pool.callRpc(paired[1].peerId, 'bots.setActive', { botId: createdRpc.bot.id });
    const snapAfterCreate = await pool.callRpc(paired[1].peerId, 'system.snapshot', {});
    const botsDocAfter = JSON.parse(snapAfterCreate.botsJson);
    const p2pBot = botsDocAfter.bots.find((b) => b.id === createdRpc.bot.id);
    assert.ok(p2pBot && p2pBot.platforms.includes('bilibili'));
    const pwdRpc = await pool.callRpc(paired[1].peerId, 'login.password', {
      uin: '100000001',
      password: 'dummy-password-for-rpc-test',
      force: true,
      requestId: 'req-p2p-1'
    });
    assert.equal(pwdRpc.ok, false);
    assert.equal(pwdRpc.error, 'password_login_removed');
    const capRpc = await pool.callRpc(paired[1].peerId, 'login.submitCaptcha', { ticket: 'tkt_abc', randStr: '@xyz' });
    assert.equal(capRpc.ok, false);
    assert.equal(capRpc.error, 'password_login_removed');
  } finally {
    pool.closeAll();
    for (const n of nodes) {
      await n.p2pHost.stop();
      await n.daemon.stop();
    }
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
});
