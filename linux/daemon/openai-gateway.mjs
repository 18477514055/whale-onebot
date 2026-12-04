// 桌面端本地 OpenAI 兼容模型提供商网关（Q14 / Q15 / Q16）
//
// 安全与性能硬约束：
// 1. 严格仅绑定回环地址 127.0.0.1，禁止暴露到局域网/公网；
// 2. 默认关闭（enabled: false），用户在桌面设置中手动开启并可自定义固定端口与 API Key；
// 3. 每个本机机器人映射为一个标准模型 ID：`whale/<botId>`；
// 4. 专用无 30s 超时的流式透明代理，完整透传 SSE 流与 tool_calls，客户端断连立即中止上游。

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';

const DEFAULT_PORT = 41919;

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS'
  });
  res.end(body);
}

function readRawBody(req, maxBytes = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        return reject(new Error('Request body too large'));
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export class LocalOpenAiGateway {
  constructor({ stateDir, supervisor, log = () => {} } = {}) {
    this.stateDir = stateDir || '';
    this.configFile = stateDir ? path.join(stateDir, 'llm-gateway.json') : '';
    this.supervisor = supervisor || null;
    this.log = log;
    this.server = null;
    this.listeningPort = 0;
    this.lastError = '';
    this.config = this._loadConfig();
  }

  _loadConfig() {
    const def = { enabled: false, port: DEFAULT_PORT, apiKey: '' };
    if (!this.configFile) return def;
    try {
      if (fs.existsSync(this.configFile)) {
        const raw = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
        const port = Number(raw?.port);
        return {
          enabled: raw?.enabled === true,
          port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_PORT,
          apiKey: String(raw?.apiKey || '').trim()
        };
      }
    } catch { /* ignore */ }
    return def;
  }

  _saveConfig() {
    if (!this.configFile) return;
    fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
    fs.writeFileSync(this.configFile, JSON.stringify(this.config, null, 2) + '\n', 'utf8');
  }

  listModels() {
    const bots = this.supervisor?.registry?.list?.() || [];
    return bots.map((b) => ({
      id: `whale/${b.id}`,
      object: 'model',
      created: Math.floor((Number(b.createdAt) || Date.now()) / 1000),
      owned_by: 'whale-onebot',
      bot_id: b.id,
      display_name: b.name || b.id,
      agent_port: Number(b.agentPort) || 0,
      running: Boolean(this.supervisor?.isRunning?.(b.id) ?? b.agentPort)
    }));
  }

  status() {
    const port = this.listeningPort || this.config.port || DEFAULT_PORT;
    return {
      enabled: this.config.enabled === true,
      running: Boolean(this.server && this.server.listening),
      host: '127.0.0.1',
      port,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      hasApiKey: Boolean(this.config.apiKey),
      apiKeyPreview: this.config.apiKey ? `${this.config.apiKey.slice(0, 6)}...${this.config.apiKey.slice(-4)}` : '',
      lastError: this.lastError,
      models: this.listModels()
    };
  }

  _checkAuth(req) {
    const key = String(this.config.apiKey || '').trim();
    if (!key) return true;
    const hdr = String(req.headers.authorization || '').trim();
    const token = hdr.toLowerCase().startsWith('bearer ') ? hdr.slice(7).trim() : hdr;
    return safeEqual(token, key);
  }

  _resolveBot(modelId) {
    const bots = this.supervisor?.registry?.list?.() || [];
    if (!bots.length) return null;
    const raw = String(modelId || '').trim();
    const cleanId = raw.startsWith('whale/') ? raw.slice('whale/'.length) : raw;
    if (cleanId && cleanId !== 'default') {
      const hit = bots.find((b) => b.id === cleanId || b.name === cleanId);
      if (hit) return hit;
    }
    return this.supervisor?.registry?.getActive?.() || bots[0];
  }

  async _handleRequest(req, res) {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const p = urlObj.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'authorization, content-type',
        'access-control-allow-methods': 'GET, POST, OPTIONS'
      });
      return res.end();
    }

    if (p === '/healthz' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, service: 'whale-local-llm-gateway', models: this.listModels().length });
    }

    if (!this._checkAuth(req)) {
      return sendJson(res, 401, {
        error: { message: 'Invalid API key', type: 'authentication_error', code: 'invalid_api_key' }
      });
    }

    if ((p === '/v1/models' || p === '/models') && req.method === 'GET') {
      return sendJson(res, 200, {
        object: 'list',
        data: this.listModels()
      });
    }

    if ((p === '/v1/chat/completions' || p === '/chat/completions') && req.method === 'POST') {
      let rawBuf;
      let body;
      try {
        rawBuf = await readRawBody(req);
        body = JSON.parse(rawBuf.toString('utf8') || '{}');
      } catch (err) {
        return sendJson(res, 400, { error: { message: `Invalid JSON body: ${err.message}`, type: 'invalid_request_error' } });
      }

      const bot = this._resolveBot(body?.model);
      if (!bot || !bot.agentPort) {
        return sendJson(res, 404, {
          error: {
            message: `未找到可用的本机机器人（model=${String(body?.model || '')}）。请先在桌面端创建并启动该机器人核心。`,
            type: 'invalid_request_error'
          }
        });
      }

      // 专用无 30s 超时的流式透明代理（完整支持长推理 SSE 流与 tool_calls 透传）
      await new Promise((resolve) => {
        const upstream = http.request({
          hostname: '127.0.0.1',
          port: Number(bot.agentPort),
          path: '/api/openai/v1/chat/completions',
          method: 'POST',
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'content-length': Buffer.byteLength(rawBuf)
          },
          timeout: 0
        }, (upRes) => {
          const outHeaders = {
            ...upRes.headers,
            'access-control-allow-origin': '*'
          };
          res.writeHead(upRes.statusCode || 502, outHeaders);
          res.flushHeaders?.();
          upRes.pipe(res);
          upRes.on('end', resolve);
          upRes.on('error', () => {
            if (!res.writableEnded) res.end();
            resolve();
          });
        });

        const onClientClose = () => {
          if (!upstream.destroyed) upstream.destroy();
          resolve();
        };
        req.once('close', onClientClose);

        upstream.on('error', (err) => {
          req.off('close', onClientClose);
          if (!res.headersSent) {
            sendJson(res, 503, {
              error: {
                message: `机器人「${bot.name || bot.id}」核心未运行或端口 ${bot.agentPort} 不可达（${err.code || err.message}），请先在桌面端启动该机器人。`,
                type: 'service_unavailable'
              }
            });
          } else if (!res.writableEnded) {
            res.end();
          }
          resolve();
        });

        upstream.write(rawBuf);
        upstream.end();
      });
      return;
    }

    return sendJson(res, 404, {
      error: { message: `Unsupported path: ${req.method} ${p}`, type: 'invalid_request_error' }
    });
  }

  async start() {
    if (this.server && this.server.listening) return this.status();
    this.lastError = '';
    const port = Number(this.config.port) || DEFAULT_PORT;
    const srv = http.createServer((req, res) => {
      this._handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: { message: String(err?.message ?? err), type: 'server_error' } });
        }
      });
    });
    // 关闭 Node 默认请求超时，避免长上下文流式推理被中断
    srv.requestTimeout = 0;
    srv.headersTimeout = 0;
    try {
      await new Promise((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(port, '127.0.0.1', () => {
          srv.removeListener('error', reject);
          resolve();
        });
      });
      this.server = srv;
      const addr = srv.address();
      this.listeningPort = (addr && typeof addr === 'object') ? addr.port : port;
      return this.status();
    } catch (err) {
      this.lastError = err?.message || String(err);
      throw err;
    }
  }

  async stop() {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.listeningPort = 0;
    await new Promise((resolve) => srv.close(() => resolve()));
  }

  async configure(patch = {}) {
    const prevPort = this.config.port;
    const prevEnabled = this.config.enabled;

    if (typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled;
    if (patch.port !== undefined) {
      const p = Number(patch.port);
      if (!Number.isInteger(p) || p < 1024 || p > 65535) {
        throw new Error('端口号必须为 1024~65535 之间的整数');
      }
      this.config.port = p;
    }
    if (patch.regenerateKey === true) {
      this.config.apiKey = `whale-sk-${crypto.randomBytes(18).toString('hex')}`;
    } else if (typeof patch.apiKey === 'string') {
      this.config.apiKey = patch.apiKey.trim();
    }
    this._saveConfig();

    const needRestart = this.config.enabled && (this.config.port !== prevPort || !this.server?.listening);
    if (!this.config.enabled && (prevEnabled || this.server)) {
      await this.stop();
    } else if (needRestart) {
      await this.stop();
      await this.start();
    }
    return {
      ...this.status(),
      ...(patch.regenerateKey === true ? { generatedApiKey: this.config.apiKey } : {})
    };
  }
}
