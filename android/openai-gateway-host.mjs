#!/usr/bin/env node
/**
 * [layer: shell-android] 手机 Android 端独立 OpenAI 兼容本地/局域网模型网关服务（默认端口 41929，Q11）。
 *
 * - 零 QQ 登录依赖：只要手机端内置机器人核心（127.0.0.1:41907）在跑，即可将机器人作为标准 OpenAI 模型提供方，
 *   供局域网内的 Cursor / OpenWebUI / DSH / 手机第三方客户端直接调用；
 * - 配置文件：/opt/whale/gateway-config.json（支持 enabled / port / lanExposed / apiKey / gatewayMode / agentPort）；
 * - 当 lanExposed=true（绑定 0.0.0.0）时强制校验 Authorization: Bearer <apiKey>，严禁明文公网无鉴权暴露。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const CFG_FILE = path.resolve(process.env.WHALE_GATEWAY_CONFIG || '/opt/whale/gateway-config.json');
const AGENT_DATA_DIR = path.resolve(process.env.WHALE_AGENT_DATA_DIR || '/agent/data');

function readJsonSafe(file, fallback = {}) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8')) || fallback;
  } catch {
    return fallback;
  }
}

function loadGatewayConfig() {
  const raw = readJsonSafe(CFG_FILE, {});
  const apiKey = String(raw.apiKey || '').trim() || `wh-mob-${crypto.randomBytes(16).toString('hex')}`;
  const cfg = {
    enabled: raw.enabled !== false,
    port: Math.max(1024, Math.min(65535, Number(raw.port) || 41929)),
    lanExposed: Boolean(raw.lanExposed),
    apiKey,
    gatewayMode: raw.gatewayMode === 'companion' ? 'companion' : 'work',
    agentPort: Math.max(1024, Math.min(65535, Number(raw.agentPort) || Number(process.env.WHALE_AGENT_PORT) || 41907))
  };
  if (!raw.apiKey) {
    try {
      fs.mkdirSync(path.dirname(CFG_FILE), { recursive: true });
      fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
    } catch {}
  }
  return cfg;
}

function readAgentToken() {
  try {
    const cfg = readJsonSafe(path.join(AGENT_DATA_DIR, 'config.json'), {});
    return String(cfg?.server?.token || '').trim();
  } catch {
    return '';
  }
}

function sendJson(res, code, obj) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type, x-whale-gateway-mode',
    'access-control-allow-methods': 'GET, POST, OPTIONS'
  });
  res.end(JSON.stringify(obj));
}

function checkBearer(req, expectedKey) {
  const auth = String(req.headers.authorization || '').trim();
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (!m) return false;
  const given = Buffer.from(m[1].trim(), 'utf8');
  const expect = Buffer.from(String(expectedKey || ''), 'utf8');
  if (given.length !== expect.length || given.length === 0) return false;
  return crypto.timingSafeEqual(given, expect);
}

const initCfg = loadGatewayConfig();
const bindHost = initCfg.lanExposed ? '0.0.0.0' : '127.0.0.1';

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type, x-whale-gateway-mode',
      'access-control-allow-methods': 'GET, POST, OPTIONS'
    });
    return res.end();
  }
  const cfg = loadGatewayConfig();
  const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
  const p = urlObj.pathname;

  if (p === '/healthz') {
    return sendJson(res, 200, { ok: true, port: cfg.port, lanExposed: cfg.lanExposed, gatewayMode: cfg.gatewayMode, agentPort: cfg.agentPort });
  }
  if (!checkBearer(req, cfg.apiKey)) {
    return sendJson(res, 401, { error: { message: 'Invalid API Key (Authorization: Bearer <key> required)', type: 'authentication_error' } });
  }

  const agentToken = readAgentToken();
  const forwardHeaders = {
    'content-type': 'application/json; charset=utf-8',
    'x-whale-gateway-mode': String(req.headers['x-whale-gateway-mode'] || cfg.gatewayMode || 'work')
  };
  if (agentToken) {
    forwardHeaders['x-console-token'] = agentToken;
    forwardHeaders.authorization = `Bearer ${agentToken}`;
  }

  if (p === '/v1/models' && req.method === 'GET') {
    const up = http.request({
      hostname: '127.0.0.1',
      port: cfg.agentPort,
      path: '/api/openai/v1/models',
      method: 'GET',
      headers: forwardHeaders,
      timeout: 8000
    }, (upRes) => {
      res.writeHead(upRes.statusCode || 502, {
        'content-type': upRes.headers['content-type'] || 'application/json; charset=utf-8',
        'access-control-allow-origin': '*'
      });
      upRes.pipe(res);
    });
    up.on('error', (err) => sendJson(res, 503, { error: { message: `内置机器人核心未运行或不可达 (${err.message})`, type: 'service_unavailable' } }));
    up.end();
    return;
  }

  if (p === '/v1/chat/completions' && req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = Buffer.concat(chunks);
    forwardHeaders['content-length'] = Buffer.byteLength(bodyBuf);
    const up = http.request({
      hostname: '127.0.0.1',
      port: cfg.agentPort,
      path: '/api/openai/v1/chat/completions',
      method: 'POST',
      headers: forwardHeaders,
      timeout: 0
    }, (upRes) => {
      res.writeHead(upRes.statusCode || 502, {
        ...upRes.headers,
        'access-control-allow-origin': '*'
      });
      res.flushHeaders?.();
      upRes.pipe(res);
    });
    up.on('error', (err) => {
      if (!res.headersSent) {
        sendJson(res, 503, { error: { message: `内置机器人核心未运行或不可达 (${err.message})`, type: 'service_unavailable' } });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
    up.write(bodyBuf);
    up.end();
    return;
  }

  return sendJson(res, 404, { error: { message: 'Not Found', type: 'invalid_request_error' } });
});

server.listen(initCfg.port, bindHost, () => {
  console.log(`[whale-mobile-gateway] listening on http://${bindHost}:${initCfg.port} -> agent 127.0.0.1:${initCfg.agentPort} (mode=${initCfg.gatewayMode})`);
});
process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
process.on('SIGINT', () => { server.close(() => process.exit(0)); });
