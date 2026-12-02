/**
 * [layer: shell-linux] 纯 Node.js 双协议零知识加密信令客户端（MQTT 3.1.1 over TLS + Nostr NIP-01 kind 25050）。
 * 100% 字节级兼容 Android MqttSignaling.java 与 NostrSignaling.java（零第三方依赖）。
 */
import net from 'node:net';
import tls from 'node:tls';
import {
  DEFAULT_RELAYS,
  decryptSignalPayload,
  deriveSignalTopic,
  encryptSignalPayload,
  hex,
  randomBytes,
  schnorrPubKey,
  schnorrSign,
  schnorrVerify,
  sha256,
  unhex
} from './crypto.mjs';

export const KIND_EPHEMERAL_SIGNAL = 25050;
export const MQTT_TOPIC_PREFIX = 'wob/v1/';

export const PKT_CONNECT = 1;
export const PKT_CONNACK = 2;
export const PKT_PUBLISH = 3;
export const PKT_PUBACK = 4;
export const PKT_SUBSCRIBE = 8;
export const PKT_SUBACK = 9;
export const PKT_PINGREQ = 12;
export const PKT_PINGRESP = 13;
export const PKT_DISCONNECT = 14;

export const mqttTopicFor = (topicHex) => `${MQTT_TOPIC_PREFIX}${topicHex}`;

function encodeUtf8Field(str) {
  const b = Buffer.from(str, 'utf8');
  const out = Buffer.alloc(2 + b.length);
  out.writeUInt16BE(b.length, 0);
  b.copy(out, 2);
  return out;
}

function encodeRemainingLength(len) {
  const bytes = [];
  let x = len;
  do {
    let digit = x & 0x7F;
    x >>>= 7;
    if (x > 0) digit |= 0x80;
    bytes.push(digit);
  } while (x > 0);
  return Buffer.from(bytes);
}

export function mqttFrame(type, flags, bodyBuf) {
  const b = Buffer.from(bodyBuf || []);
  return Buffer.concat([
    Buffer.from([((type & 0x0F) << 4) | (flags & 0x0F)]),
    encodeRemainingLength(b.length),
    b
  ]);
}

export function encodeMqttConnect(clientId, keepAliveSec = 25) {
  const body = Buffer.concat([
    encodeUtf8Field('MQTT'),
    Buffer.from([4, 0x02, (keepAliveSec >>> 8) & 0xFF, keepAliveSec & 0xFF]),
    encodeUtf8Field(clientId)
  ]);
  return mqttFrame(PKT_CONNECT, 0, body);
}

export function encodeMqttSubscribe(packetId, topic, qos = 1) {
  const pid = Buffer.alloc(2);
  pid.writeUInt16BE(packetId & 0xFFFF, 0);
  return mqttFrame(PKT_SUBSCRIBE, 0x02, Buffer.concat([pid, encodeUtf8Field(topic), Buffer.from([qos & 3])]));
}

export function encodeMqttPublish(topic, payloadBuf, qos = 1, packetId = 1) {
  const parts = [encodeUtf8Field(topic)];
  if (qos > 0) {
    const pid = Buffer.alloc(2);
    pid.writeUInt16BE(packetId & 0xFFFF, 0);
    parts.push(pid);
  }
  parts.push(Buffer.from(payloadBuf));
  return mqttFrame(PKT_PUBLISH, (qos & 3) << 1, Buffer.concat(parts));
}

export function encodeMqttPubAck(packetId) {
  const pid = Buffer.alloc(2);
  pid.writeUInt16BE(packetId & 0xFFFF, 0);
  return mqttFrame(PKT_PUBACK, 0, pid);
}

export function parseMqttPackets(buf) {
  const packets = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset];
    const type = (b0 >>> 4) & 0x0F;
    const flags = b0 & 0x0F;
    let mult = 1, val = 0, pos = offset + 1, done = false;
    for (let i = 0; i < 4 && pos < buf.length; i++, pos++) {
      const b = buf[pos];
      val += (b & 0x7F) * mult;
      if ((b & 0x80) === 0) { done = true; pos++; break; }
      mult <<= 7;
    }
    if (!done || pos + val > buf.length) break;
    packets.push({ type, flags, body: buf.subarray(pos, pos + val) });
    offset = pos + val;
  }
  return { packets, rest: buf.subarray(offset) };
}

export function parseMqttPublish(pkt) {
  if (!pkt || pkt.type !== PKT_PUBLISH || pkt.body.length < 2) throw new Error('Invalid PUBLISH');
  const qos = (pkt.flags >>> 1) & 3;
  const tLen = pkt.body.readUInt16BE(0);
  let pos = 2;
  const topic = pkt.body.subarray(pos, pos + tLen).toString('utf8');
  pos += tLen;
  let packetId = 0;
  if (qos > 0) {
    packetId = pkt.body.readUInt16BE(pos);
    pos += 2;
  }
  return { topic, qos, packetId, payload: Buffer.from(pkt.body.subarray(pos)) };
}

// ------------------------------------------------------------------ Nostr NIP-01 + BIP-340 Schnorr 事件编解码

export function buildSignedNostrEvent(secKey32, topicHex, sharedSecret, plainPayloadJson, createdAtSec = Math.floor(Date.now() / 1000)) {
  const pubHex = hex(schnorrPubKey(secKey32));
  const cipherB64 = encryptSignalPayload(sharedSecret, plainPayloadJson);
  const canonical = JSON.stringify([0, pubHex, createdAtSec, KIND_EPHEMERAL_SIGNAL, [['t', topicHex]], cipherB64]);
  const idBytes = sha256(Buffer.from(canonical, 'utf8'));
  const idHex = hex(idBytes);
  const sigHex = hex(schnorrSign(secKey32, idBytes, randomBytes(32)));
  return {
    id: idHex,
    pubkey: pubHex,
    created_at: createdAtSec,
    kind: KIND_EPHEMERAL_SIGNAL,
    tags: [['t', topicHex]],
    content: cipherB64,
    sig: sigHex
  };
}

export function verifyAndDecryptNostrEvent(eventObj, sharedSecret) {
  try {
    const ev = typeof eventObj === 'string' ? JSON.parse(eventObj) : eventObj;
    if (!ev?.id || !ev?.pubkey || !ev?.sig || !ev?.content) return null;
    if (!schnorrVerify(unhex(ev.pubkey), unhex(ev.id), unhex(ev.sig))) return null;
    return decryptSignalPayload(sharedSecret, ev.content);
  } catch {
    return null;
  }
}

export async function publishMqttBeacon(relayUrl, sharedSecret, plainPayloadJson, timeoutMs = 4000) {
  const u = new URL(relayUrl);
  const isTls = ['mqtts:', 'ssl:', 'tls:'].includes(u.protocol);
  const host = u.hostname;
  const port = Number(u.port || (isTls ? 8883 : 1883));
  const topic = mqttTopicFor(deriveSignalTopic(sharedSecret));
  const payload = Buffer.from(encryptSignalPayload(sharedSecret, plainPayloadJson), 'utf8');

  return await new Promise((resolve) => {
    const sock = isTls
      ? tls.connect({ host, port, servername: host })
      : net.createConnection({ host, port });
    let buf = Buffer.alloc(0);
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.end(mqttFrame(PKT_DISCONNECT, 0, Buffer.alloc(0))); } catch {}
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.once(isTls ? 'secureConnect' : 'connect', () => {
      sock.write(encodeMqttConnect(`wob_${hex(randomBytes(6))}`, 25));
    });
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const parsed = parseMqttPackets(buf);
      buf = parsed.rest;
      for (const pkt of parsed.packets) {
        if (pkt.type === PKT_CONNACK && pkt.body[1] === 0) {
          sock.write(encodeMqttPublish(topic, payload, 1, 1));
        } else if (pkt.type === PKT_PUBACK) {
          finish(true);
        }
      }
    });
    sock.on('error', () => finish(false));
  });
}

export async function publishSignalBeacon(relays, sharedSecret, plainPayloadJson, timeoutMs = 4000) {
  const pool = (Array.isArray(relays) && relays.length ? relays : DEFAULT_RELAYS)
    .filter((u) => /^mqtts?:\/\//i.test(u));
  if (!pool.length) return false;
  const results = await Promise.all(pool.map((u) => publishMqttBeacon(u, sharedSecret, plainPayloadJson, timeoutMs)));
  return results.some(Boolean);
}
