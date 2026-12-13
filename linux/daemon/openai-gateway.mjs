// 桌面端本地 OpenAI 兼容模型提供商网关 v2（Q3 / Q4 / Q5 / Q6 / Q7）
//
// 核心能力：
// 1. 严格仅绑定回环地址 127.0.0.1，禁止暴露到局域网/公网；
// 2. 支持全局设置 + 按已连接机器人（本机 / WSL2 / 远端电脑 / 远端手机）独立设置；
// 3. 路径隔离共享监听端口：
//    - 全局入口：http://127.0.0.1:<port>/v1
//    - 单机器人专属入口：http://127.0.0.1:<port>/bots/<slug>/v1
// 4. 权限与启停规则（Q5 / Q6）：
//    - 独立启用的机器人（followGlobal: false && enabled: true）不受全局总开关关闭影响；
//    - 配置独立 API Key 后强隔离：拒绝走全局入口，必须走专属 BaseURL + 独立 Key；
//    - 处于「跟随全局」模式时，单机器人页仍可展示专属 BaseURL 并生成独立 API Key（其余参数跟随全局不生效）；
// 5. 全端流式转发（Q7）：本机/WSL2 直连无超时 SSE；远端节点优先走 P2P 加密流（openai_chat_stream）真 SSE 逐字透传，
//    旧版远端自动平滑降级到长超时 console_http（180s）。

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';

const DEFAULT_PORT = 41929;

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

function sanitizeSlug(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function defaultSlug(peerId, botId) {
  const p = peerId === 'local' ? 'local' : sanitizeSlug(peerId).slice(0, 12);
  const b = sanitizeSlug(botId) || 'bot';
  return `${p}--${b}`;
}

function maskKey(k) {
  const s = String(k || '').trim();
  if (!s) return '';
  if (s.length <= 10) return `${s.slice(0, 3)}***`;
  return `${s.slice(0, 8)}...${s.slice(-4)}`;
}

export class LocalOpenAiGateway {
  constructor({ stateDir, supervisor, controllerPool = null, deployManager = null, peerBotCache = null, log = () => {} } = {}) {
    this.stateDir = stateDir || '';
    this.configFile = stateDir ? path.join(stateDir, 'llm-gateway.json') : '';
    this.supervisor = supervisor || null;
    this.controllerPool = controllerPool;
    this.deployManager = deployManager;
    this.peerBotCache = peerBotCache || new Map();
    this.log = log;
    this.server = null;
    this.listeningPort = 0;
    this.lastError = '';
    this.config = this._loadConfig();
  }

  attachRuntime({ controllerPool, deployManager, peerBotCache } = {}) {
    if (controllerPool !== undefined) this.controllerPool = controllerPool;
    if (deployManager !== undefined) this.deployManager = deployManager;
    if (peerBotCache !== undefined) this.peerBotCache = peerBotCache;
  }

  _loadConfig() {
    const def = {
      schemaVersion: 2,
      enabled: false,
      port: DEFAULT_PORT,
      apiKey: '',
      globalOptions: {
        workPartition: true,
        allowStreaming: true
      },
      bots: {}
    };
    if (!this.configFile) return def;
    try {
      if (fs.existsSync(this.configFile)) {
        const raw = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
        const port = Number(raw?.port);
        const bots = {};
        if (raw?.bots && typeof raw.bots === 'object') {
          for (const [k, v] of Object.entries(raw.bots)) {
            if (!v || typeof v !== 'object') continue;
            bots[k] = {
              followGlobal: v.followGlobal !== false,
              enabled: v.enabled !== false,
              apiKey: String(v.apiKey || '').trim(),
              slug: sanitizeSlug(v.slug || ''),
              workPartition: v.workPartition !== false,
              allowStreaming: v.allowStreaming !== false
            };
          }
        }
        return {
          schemaVersion: 2,
          enabled: raw?.enabled === true,
          port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_PORT,
          apiKey: String(raw?.apiKey || '').trim(),
          globalOptions: {
            workPartition: raw?.globalOptions?.workPartition !== false,
            allowStreaming: raw?.globalOptions?.allowStreaming !== false
          },
          bots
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

  /** 只要全局总开关开启，或存在任意关闭「跟随全局」且独立启用的机器人，网关监听即保持运行（Q5）。 */
  shouldListen() {
    if (this.config.enabled === true) return true;
    for (const cfg of Object.values(this.config.bots || {})) {
      if (cfg && cfg.followGlobal === false && cfg.enabled === true) return true;
    }
    return false;
  }

  /** 汇总所有已连接/缓存的机器人（本机 + WSL2 + 远端已配对手机/电脑）。 */
  _discoverAllBots() {
    const out = [];
    const seen = new Set();

    // 1. 本机机器人（修复原有调用不存在的 supervisor.registry.list() 的 Bug）
    const localBots = typeof this.supervisor?.listBots === 'function'
      ? this.supervisor.listBots()
      : (this.supervisor?.registry?.list?.() || []);
    const localHostName = `${os.hostname()}（本机）`;
    const localOs = process.platform === 'win32' ? 'windows' : 'linux';
    for (const b of localBots) {
      if (!b?.id) continue;
      const key = `local:${b.id}`;
      seen.add(key);
      const agentRunning = Boolean(
        b?.runtime?.agent?.running
        || this.supervisor?._isRunning?.(b.id, 'agent')
        || this.supervisor?.isRunning?.(b.id)
      );
      out.push({
        botKey: key,
        peerId: 'local',
        peerName: localHostName,
        peerOs: localOs,
        peerConnected: true,
        isLocal: true,
        botId: b.id,
        name: b.name || b.id,
        agentPort: Number(b.agentPort) || 0,
        createdAt: Number(b.createdAt) || Date.now(),
        running: agentRunning
      });
    }

    // 2. 本机 WSL2 节点缓存机器人
    if (this.deployManager?.wslBridge?.port) {
      const cachedWsl = this.peerBotCache?.get?.('local-wsl2');
      for (const b of cachedWsl?.bots || []) {
        if (!b?.id) continue;
        const key = `local-wsl2:${b.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          botKey: key,
          peerId: 'local-wsl2',
          peerName: '本机 WSL 2',
          peerOs: 'linux',
          peerConnected: true,
          isLocal: false,
          botId: b.id,
          name: b.name || b.id,
          agentPort: Number(b.agentPort) || 0,
          createdAt: Number(b.createdAt) || Date.now(),
          running: Boolean(b?.runtime?.agent?.running || b.agentRunning)
        });
      }
    }

    // 3. 远端已配对设备（手机 / 远端电脑）的机器人
    const peers = this.controllerPool ? this.controllerPool.listPeers() : [];
    for (const p of peers) {
      const cached = this.peerBotCache?.get?.(p.peerId);
      const list = cached?.bots || [];
      for (const b of list) {
        if (!b?.id) continue;
        const key = `${p.peerId}:${b.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          botKey: key,
          peerId: p.peerId,
          peerName: p.name || p.peerId,
          peerOs: p.os || 'android',
          peerConnected: Boolean(p.connected),
          isLocal: false,
          botId: b.id,
          name: b.name || b.id,
          agentPort: Number(b.agentPort) || 0,
          createdAt: Number(b.createdAt) || Date.now(),
          running: Boolean(p.connected && (b?.runtime?.agent?.running || b.agentRunning))
        });
      }
    }

    // 4. 已保存独立配置但设备暂时离线未入缓存的机器人（不丢配置）
    for (const [key, cfg] of Object.entries(this.config.bots || {})) {
      if (seen.has(key)) continue;
      const idx = key.indexOf(':');
      if (idx <= 0) continue;
      const peerId = key.slice(0, idx);
      const botId = key.slice(idx + 1);
      const peerRec = peers.find((p) => p.peerId === peerId);
      out.push({
        botKey: key,
        peerId,
        peerName: peerRec?.name || (peerId === 'local' ? localHostName : peerId),
        peerOs: peerRec?.os || (peerId === 'local' ? localOs : 'android'),
        peerConnected: peerId === 'local' ? true : Boolean(peerRec?.connected),
        isLocal: peerId === 'local',
        botId,
        name: botId,
        agentPort: 0,
        createdAt: Date.now(),
        running: false,
        _fromConfigOnly: true
      });
    }

    return out;
  }

  _botEntryView(bot) {
    const port = this.listeningPort || this.config.port || DEFAULT_PORT;
    const rawCfg = this.config.bots?.[bot.botKey] || {};
    const followGlobal = rawCfg.followGlobal !== false;
    const enabled = rawCfg.enabled !== false;
    const ownKey = String(rawCfg.apiKey || '').trim();
    const slug = sanitizeSlug(rawCfg.slug || '') || defaultSlug(bot.peerId, bot.botId);
    const modelId = bot.peerId === 'local' ? `whale/${bot.botId}` : `whale/${bot.peerId}/${bot.botId}`;
    const effectiveEnabled = followGlobal ? (this.config.enabled === true) : enabled;
    const effectiveWorkPartition = followGlobal ? this.config.globalOptions.workPartition : (rawCfg.workPartition !== false);
    const effectiveAllowStreaming = followGlobal ? this.config.globalOptions.allowStreaming : (rawCfg.allowStreaming !== false);
    const keySource = ownKey ? 'dedicated' : (this.config.apiKey ? 'global' : 'none');

    return {
      botKey: bot.botKey,
      peerId: bot.peerId,
      peerName: bot.peerName,
      peerOs: bot.peerOs,
      peerConnected: bot.peerConnected,
      isLocal: bot.isLocal,
      botId: bot.botId,
      displayName: bot.name || bot.botId,
      modelId,
      slug,
      baseUrl: `http://127.0.0.1:${port}/bots/${slug}/v1`,
      running: bot.running,
      agentPort: bot.agentPort,
      followGlobal,
      enabled,
      effectiveEnabled,
      workPartition: rawCfg.workPartition !== false,
      allowStreaming: rawCfg.allowStreaming !== false,
      effectiveWorkPartition,
      effectiveAllowStreaming,
      hasDedicatedKey: Boolean(ownKey),
      apiKeyPreview: ownKey ? maskKey(ownKey) : (this.config.apiKey ? maskKey(this.config.apiKey) : ''),
      keySource,
      stronglyIsolated: Boolean(ownKey)
    };
  }

  listModels({ includeStronglyIsolated = false } = {}) {
    const bots = this._discoverAllBots();
    const out = [];
    for (const b of bots) {
      const view = this._botEntryView(b);
      if (!includeStronglyIsolated && view.stronglyIsolated) continue;
      if (!includeStronglyIsolated && !view.followGlobal && !view.enabled) continue;
      out.push({
        id: view.modelId,
        object: 'model',
        created: Math.floor((Number(b.createdAt) || Date.now()) / 1000),
        owned_by: 'whale-onebot',
        bot_id: b.botId,
        peer_id: b.peerId,
        peer_name: b.peerName,
        display_name: view.displayName,
        agent_port: b.agentPort,
        running: b.running,
        dedicated_base_url: view.baseUrl
      });
    }
    return out;
  }

  status() {
    const port = this.listeningPort || this.config.port || DEFAULT_PORT;
    const bots = this._discoverAllBots().map((b) => this._botEntryView(b));
    return {
      schemaVersion: 2,
      enabled: this.config.enabled === true,
      running: Boolean(this.server && this.server.listening),
      shouldListen: this.shouldListen(),
      host: '127.0.0.1',
      port,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      hasApiKey: Boolean(this.config.apiKey),
      apiKeyPreview: maskKey(this.config.apiKey),
      globalOptions: { ...this.config.globalOptions },
      lastError: this.lastError,
      models: this.listModels({ includeStronglyIsolated: false }),
      bots
    };
  }

  _extractBearer(req) {
    const hdr = String(req.headers.authorization || '').trim();
    return hdr.toLowerCase().startsWith('bearer ') ? hdr.slice(7).trim() : hdr;
  }

  _checkKey(req, expectedKey) {
    const key = String(expectedKey || '').trim();
    if (!key) return true;
    return safeEqual(this._extractBearer(req), key);
  }

  _resolveBotByModel(modelId) {
    const bots = this._discoverAllBots();
    if (!bots.length) return null;
    const raw = String(modelId || '').trim();
    if (raw && raw !== 'default') {
      // 1) 精确匹配 whale/<peerId>/<botId> 或 whale/<botId>
      for (const b of bots) {
        const v = this._botEntryView(b);
        if (raw === v.modelId || raw === b.botKey || raw === v.slug) return b;
      }
      // 2) 兼容去掉 whale/ 前缀匹配本机 botId 或名字
      const cleanId = raw.startsWith('whale/') ? raw.slice('whale/'.length) : raw;
      const localHit = bots.find((b) => b.peerId === 'local' && (b.botId === cleanId || b.name === cleanId));
      if (localHit) return localHit;
      const anyHit = bots.find((b) => b.botId === cleanId || b.name === cleanId);
      if (anyHit) return anyHit;
    }
    const activeLocal = this.supervisor?.getBot?.();
    if (activeLocal?.id) {
      const found = bots.find((b) => b.peerId === 'local' && b.botId === activeLocal.id);
      if (found) return found;
    }
    return bots.find((b) => b.peerId === 'local') || bots[0];
  }

  _resolveBotBySlug(slug) {
    const clean = sanitizeSlug(slug);
    if (!clean) return null;
    const bots = this._discoverAllBots();
    for (const b of bots) {
      const v = this._botEntryView(b);
      if (v.slug === clean || sanitizeSlug(b.botId) === clean) return b;
    }
    return null;
  }

  _readLocalAgentConsoleToken(botId) {
    try {
      const bot = this.supervisor?.getBot?.(botId);
      if (!bot) return '';
      const bp = this.supervisor?.botPaths?.(bot);
      const cfgFile = bp?.dataDir ? path.join(bp.dataDir, 'config.json') : '';
      if (cfgFile && fs.existsSync(cfgFile)) {
        const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
        return String(cfg?.server?.token || '').trim();
      }
    } catch {}
    return '';
  }

  async _proxyLocalHttp(req, res, { port, path: targetPath, rawBuf, displayName, consoleToken = '' }) {
    const reqHeaders = {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(rawBuf)
    };
    if (consoleToken) {
      reqHeaders['x-console-token'] = consoleToken;
      reqHeaders.authorization = `Bearer ${consoleToken}`;
    }
    const gwMode = String(req.headers?.['x-whale-gateway-mode'] || '').trim();
    if (gwMode) reqHeaders['x-whale-gateway-mode'] = gwMode;
    await new Promise((resolve) => {
      const upstream = http.request({
        hostname: '127.0.0.1',
        port: Number(port),
        path: targetPath,
        method: 'POST',
        headers: reqHeaders,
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
              message: `机器人「${displayName}」核心未运行或端口 ${port} 不可达（${err.code || err.message}），请先启动该机器人。`,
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
  }

  async _proxyRemoteP2p(req, res, { bot, rawBuf }) {
    if (!this.controllerPool) {
      return sendJson(res, 503, {
        error: { message: '远端 P2P 连接池未初始化，无法代理远端机器人请求', type: 'service_unavailable' }
      });
    }
    const bodyStr = rawBuf.toString('utf8');
    // 优先走 P2P 加密流通道（openai_chat_stream）实现真 SSE 逐字流式透传（Q7）
    const streamResult = await new Promise((resolve) => {
      let headerDone = false;
      let headerBuf = Buffer.alloc(0);
      let cancelStream = null;
      let finished = false;
      const done = (r) => {
        if (finished) return;
        finished = true;
        req.off('close', onClose);
        resolve(r);
      };
      const onClose = () => {
        try { cancelStream?.(); } catch {}
        done({ ok: true, aborted: true });
      };
      req.once('close', onClose);

      this.controllerPool.openDownloadStream(bot.peerId, {
        kind: 'openai_chat_stream',
        botId: bot.botId,
        body: bodyStr
      }, {
        timeoutMs: 0,
        onChunk: (chunk) => {
          if (finished) return;
          if (!headerDone) {
            headerBuf = Buffer.concat([headerBuf, chunk]);
            const nl = headerBuf.indexOf(0x0a);
            if (nl < 0) return;
            const line = headerBuf.subarray(0, nl).toString('utf8').trim();
            const rest = headerBuf.subarray(nl + 1);
            headerDone = true;
            let status = 200;
            let contentType = 'application/json; charset=utf-8';
            try {
              const meta = JSON.parse(line);
              if (Number.isInteger(meta?.status)) status = meta.status;
              if (meta?.contentType) contentType = String(meta.contentType);
            } catch {}
            res.writeHead(status, {
              'content-type': contentType,
              'cache-control': 'no-cache',
              'access-control-allow-origin': '*'
            });
            res.flushHeaders?.();
            if (rest.length) res.write(rest);
          } else {
            res.write(chunk);
          }
        },
        onEnd: () => {
          if (headerDone && !res.writableEnded) res.end();
          done({ ok: true, headerDone });
        },
        onErr: (errMsg) => {
          if (!headerDone) {
            done({ ok: false, fallbackEligible: /不支持的下载流类型|Unsupported download stream/i.test(String(errMsg || '')), error: String(errMsg || '') });
          } else {
            if (!res.writableEnded) res.end();
            done({ ok: true, headerDone: true });
          }
        }
      }).then((handle) => {
        cancelStream = handle?.cancel || null;
      }).catch((err) => {
        done({ ok: false, fallbackEligible: /不支持的下载流类型|Unsupported download stream/i.test(String(err?.message || '')), error: String(err?.message || err) });
      });
    });

    if (streamResult.ok) return;
    if (!streamResult.fallbackEligible) {
      return sendJson(res, 503, {
        error: {
          message: `远端机器人「${bot.name || bot.botId}（${bot.peerName}）」调用失败：${streamResult.error || '远端不可达'}`,
          type: 'service_unavailable'
        }
      });
    }

    // 自动平滑降级到长超时 console_http（兼容尚未升级的旧版手机 APK / 远端桌面）
    try {
      const rpcRes = await this.controllerPool.callRpc(bot.peerId, 'console_http', {
        method: 'POST',
        path: '/api/openai/v1/chat/completions',
        botId: bot.botId,
        body: bodyStr
      }, 180000);
      const status = Number(rpcRes?.status || 200);
      const text = typeof rpcRes?.body === 'string' ? rpcRes.body : JSON.stringify(rpcRes?.body ?? rpcRes ?? {});
      const ct = String(rpcRes?.contentType || 'application/json; charset=utf-8');
      res.writeHead(status, {
        'content-type': ct,
        'access-control-allow-origin': '*'
      });
      res.end(text);
    } catch (err) {
      return sendJson(res, 503, {
        error: {
          message: `远端机器人「${bot.name || bot.botId}」降级调用失败：${err?.message || err}`,
          type: 'service_unavailable'
        }
      });
    }
  }

  async _dispatchChatCompletion(req, res, { bot, view, bodyObj }) {
    const effectiveBody = { ...bodyObj };
    if (!view.effectiveAllowStreaming) {
      effectiveBody.stream = false;
    }
    if (effectiveBody.whale_work_partition === undefined) {
      effectiveBody.whale_work_partition = view.effectiveWorkPartition;
    }
    const rawBuf = Buffer.from(JSON.stringify(effectiveBody), 'utf8');

    if (bot.peerId === 'local') {
      if (!bot.agentPort) {
        return sendJson(res, 503, {
          error: { message: `本机机器人「${bot.name || bot.botId}」缺少 agentPort，请先启动该机器人。`, type: 'service_unavailable' }
        });
      }
      return this._proxyLocalHttp(req, res, {
        port: bot.agentPort,
        path: '/api/openai/v1/chat/completions',
        rawBuf,
        displayName: bot.name || bot.botId,
        consoleToken: this._readLocalAgentConsoleToken(bot.botId)
      });
    }

    if (bot.peerId === 'local-wsl2') {
      const wslPort = this.deployManager?.wslBridge?.port;
      if (!wslPort) {
        return sendJson(res, 503, {
          error: { message: '本机 WSL 2 桥接未运行，请先启动 WSL 2 节点。', type: 'service_unavailable' }
        });
      }
      return this._proxyLocalHttp(req, res, {
        port: wslPort,
        path: `/api/console/openai/v1/chat/completions?botId=${encodeURIComponent(bot.botId)}`,
        rawBuf,
        displayName: `${bot.name || bot.botId}（WSL 2）`
      });
    }

    return this._proxyRemoteP2p(req, res, { bot, rawBuf });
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
      return sendJson(res, 200, {
        ok: true,
        service: 'whale-local-llm-gateway',
        schemaVersion: 2,
        globalEnabled: this.config.enabled === true,
        bots: this._discoverAllBots().length
      });
    }

    // 1) 单机器人专属路径隔离路由：/bots/<slug>/v1/models | /bots/<slug>/v1/chat/completions
    const botMatch = p.match(/^\/bots\/([^/]+)(?:\/v1)?\/(models|chat\/completions)$/);
    if (botMatch) {
      const slug = decodeURIComponent(botMatch[1]);
      const endpoint = botMatch[2];
      const bot = this._resolveBotBySlug(slug);
      if (!bot) {
        return sendJson(res, 404, {
          error: { message: `未找到标识为 ${slug} 的机器人`, type: 'invalid_request_error' }
        });
      }
      const view = this._botEntryView(bot);
      if (!view.effectiveEnabled) {
        return sendJson(res, 503, {
          error: {
            message: view.followGlobal
              ? '该机器人处于「跟随全局」模式，但全局本地模型网关未开启'
              : `机器人「${view.displayName}」的独立网关开关未开启`,
            type: 'service_unavailable'
          }
        });
      }
      const rawCfg = this.config.bots?.[bot.botKey] || {};
      const expectedKey = String(rawCfg.apiKey || '').trim() || String(this.config.apiKey || '').trim();
      if (!this._checkKey(req, expectedKey)) {
        return sendJson(res, 401, {
          error: { message: 'Invalid API key for this bot endpoint', type: 'authentication_error', code: 'invalid_api_key' }
        });
      }

      if (endpoint === 'models' && req.method === 'GET') {
        return sendJson(res, 200, {
          object: 'list',
          data: [{
            id: view.modelId,
            object: 'model',
            created: Math.floor((Number(bot.createdAt) || Date.now()) / 1000),
            owned_by: 'whale-onebot',
            bot_id: bot.botId,
            peer_id: bot.peerId,
            peer_name: bot.peerName,
            display_name: view.displayName,
            running: bot.running
          }]
        });
      }

      if (endpoint === 'chat/completions' && req.method === 'POST') {
        let body;
        try {
          const rawBuf = await readRawBody(req);
          body = JSON.parse(rawBuf.toString('utf8') || '{}');
        } catch (err) {
          return sendJson(res, 400, { error: { message: `Invalid JSON body: ${err.message}`, type: 'invalid_request_error' } });
        }
        return this._dispatchChatCompletion(req, res, { bot, view, bodyObj: body });
      }
    }

    // 2) 全局入口：/v1/models | /v1/chat/completions
    if (!this.config.enabled) {
      return sendJson(res, 503, {
        error: { message: '全局本地模型网关未开启（若机器人已独立开启，请使用该机器人的专属 BaseURL）', type: 'service_unavailable' }
      });
    }

    if (!this._checkKey(req, this.config.apiKey)) {
      return sendJson(res, 401, {
        error: { message: 'Invalid API key', type: 'authentication_error', code: 'invalid_api_key' }
      });
    }

    if ((p === '/v1/models' || p === '/models') && req.method === 'GET') {
      return sendJson(res, 200, {
        object: 'list',
        data: this.listModels({ includeStronglyIsolated: false })
      });
    }

    if ((p === '/v1/chat/completions' || p === '/chat/completions') && req.method === 'POST') {
      let body;
      try {
        const rawBuf = await readRawBody(req);
        body = JSON.parse(rawBuf.toString('utf8') || '{}');
      } catch (err) {
        return sendJson(res, 400, { error: { message: `Invalid JSON body: ${err.message}`, type: 'invalid_request_error' } });
      }

      const bot = this._resolveBotByModel(body?.model);
      if (!bot) {
        return sendJson(res, 404, {
          error: {
            message: `未找到可用的机器人（model=${String(body?.model || '')}）。请确认机器人已连接并启动。`,
            type: 'invalid_request_error'
          }
        });
      }
      const view = this._botEntryView(bot);
      // 独立 Key 强隔离（Q5）：配置了独立 API Key 的机器人禁止通过全局入口绕过鉴权
      if (view.stronglyIsolated) {
        return sendJson(res, 403, {
          error: {
            message: `机器人「${view.displayName}」已配置独立 API Key（强隔离），请改用其专属 BaseURL（${view.baseUrl}）与独立 Key 访问。`,
            type: 'permission_error',
            code: 'dedicated_key_required'
          }
        });
      }
      if (!view.effectiveEnabled) {
        return sendJson(res, 503, {
          error: { message: `机器人「${view.displayName}」已停用本地网关接入`, type: 'service_unavailable' }
        });
      }

      return this._dispatchChatCompletion(req, res, { bot, view, bodyObj: body });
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
    let generatedApiKey = '';
    let generatedBotKey = '';
    let generatedBotTarget = '';

    const wasEnabled = this.config.enabled === true;
    if (typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled;
    // 首次启用网关且尚未设置全局 Key 时，自动生成随机 Key 防跨站无密盗刷（用户仍可显式传入空串清空）
    if (!wasEnabled && this.config.enabled === true && !this.config.apiKey && patch.apiKey === undefined && patch.regenerateKey !== true) {
      this.config.apiKey = `whale-sk-${crypto.randomBytes(18).toString('hex')}`;
      generatedApiKey = this.config.apiKey;
    }
    if (patch.port !== undefined) {
      const p = Number(patch.port);
      if (!Number.isInteger(p) || p < 1024 || p > 65535) {
        throw new Error('端口号必须为 1024~65535 之间的整数');
      }
      this.config.port = p;
    }
    if (patch.globalOptions && typeof patch.globalOptions === 'object') {
      if (typeof patch.globalOptions.workPartition === 'boolean') {
        this.config.globalOptions.workPartition = patch.globalOptions.workPartition;
      }
      if (typeof patch.globalOptions.allowStreaming === 'boolean') {
        this.config.globalOptions.allowStreaming = patch.globalOptions.allowStreaming;
      }
    }
    if (patch.regenerateKey === true) {
      this.config.apiKey = `whale-sk-${crypto.randomBytes(18).toString('hex')}`;
      generatedApiKey = this.config.apiKey;
    } else if (typeof patch.apiKey === 'string') {
      this.config.apiKey = patch.apiKey.trim();
    }

    // 单机器人独立配置更新（支持跟随全局开关 + 随时生成专属 API Key）
    if (patch.botAction && typeof patch.botAction === 'object') {
      const ba = patch.botAction;
      const botKey = String(ba.botKey || '').trim();
      if (!botKey || !botKey.includes(':')) {
        throw new Error('缺少有效的 botKey（格式：<peerId>:<botId>）');
      }
      if (!this.config.bots || typeof this.config.bots !== 'object') this.config.bots = {};
      const cur = this.config.bots[botKey] || {
        followGlobal: true,
        enabled: true,
        apiKey: '',
        slug: '',
        workPartition: true,
        allowStreaming: true
      };
      if (typeof ba.followGlobal === 'boolean') cur.followGlobal = ba.followGlobal;
      if (typeof ba.enabled === 'boolean') cur.enabled = ba.enabled;
      if (typeof ba.workPartition === 'boolean') cur.workPartition = ba.workPartition;
      if (typeof ba.allowStreaming === 'boolean') cur.allowStreaming = ba.allowStreaming;
      if (typeof ba.slug === 'string') cur.slug = sanitizeSlug(ba.slug);
      if (ba.regenerateBotKey === true) {
        cur.apiKey = `whale-bot-${crypto.randomBytes(18).toString('hex')}`;
        generatedBotKey = cur.apiKey;
        generatedBotTarget = botKey;
      } else if (ba.clearBotKey === true) {
        cur.apiKey = '';
      } else if (typeof ba.apiKey === 'string') {
        cur.apiKey = ba.apiKey.trim();
      }
      this.config.bots[botKey] = cur;
    }

    this._saveConfig();

    const wantListen = this.shouldListen();
    const needRestart = wantListen && (this.config.port !== prevPort || !this.server?.listening);
    if (!wantListen && this.server) {
      await this.stop();
    } else if (needRestart) {
      await this.stop();
      await this.start();
    }

    return {
      ...this.status(),
      ...(generatedApiKey ? { generatedApiKey } : {}),
      ...(generatedBotKey ? { generatedBotKey, generatedBotTarget } : {})
    };
  }
}
