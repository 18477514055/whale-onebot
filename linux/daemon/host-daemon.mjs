#!/usr/bin/env node
/**
 * [layer: shell-linux] Whale OneBot Linux 宿主管家守护进程（Host Daemon + Multi-Device Multi-Page P2P Hub）。
 *
 * 核心能力（对齐 L1–L25）：
 * 1. 默认仅绑定 127.0.0.1:41909；若显式监听非回环地址（0.0.0.0/LAN），强制要求 Bearer Token 鉴权（来自 0600 保险箱）；
 * 2. 管理本机多机器人（QQ 协议端 / 内置 Agent 262 条 Headless API / B站 / 抖音）、凭据保险箱、官方 QQ .deb 免 root 安装、5 项健康自检与双轨健康档案；
 * 3. 可挂载 M2 双向对等 P2P 引擎（被控端 41988 监听 + 多节点并发主控池 ControllerPool），让单一浏览器同时分页面/分标签/分屏操控本机 + 多台 Android / Linux / Windows 节点；
 * 4. 托管 M3 React + Vite 多设备 Web SPA（linux/web-ui/dist/）与共享 141 项配置 Schema / 6 套主题。
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CredentialVault } from './vault.mjs';
import { BotSupervisor } from './bot-registry.mjs';
import { HealthArchiveEngine } from './health-archive.mjs';
import {
  detectLinuxNetwork,
  runLinuxDoctor,
  renderSystemdUnit,
  installUserSystemdService,
  uninstallUserSystemdService
} from './network-and-doctor.mjs';
import {
  findInstalledQqAppDir,
  fetchOfficialQqConfig,
  installOfficialQq,
  unpackDebRootless
} from './qq-client.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

function isLoopbackHost(host) {
  const h = String(host || '127.0.0.1').trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function sendJson(res, statusCode, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req, maxBytes = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        return reject(new Error('Payload too large'));
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readBody(req, 4 * 1024 * 1024);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

function proxyToLocalPort(req, res, port, targetPath) {
  return new Promise((resolve) => {
    const headers = { ...req.headers, host: `127.0.0.1:${port}` };
    delete headers['authorization'];
    const upstream = http.request({
      hostname: '127.0.0.1',
      port,
      path: targetPath,
      method: req.method,
      headers,
      timeout: 30000
    }, (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
      upRes.on('end', resolve);
    });
    upstream.on('error', (err) => {
      if (!res.headersSent) {
        sendJson(res, 503, { ok: false, error: `Local agent-app not reachable on 127.0.0.1:${port} (${err.code || err.message})` });
      }
      resolve();
    });
    upstream.on('timeout', () => {
      upstream.destroy(new Error('Upstream timeout'));
    });
    req.pipe(upstream);
  });
}

export class WhaleLinuxDaemon {
  constructor(options = {}) {
    this.repoRoot = path.resolve(options.repoRoot || REPO_ROOT);
    this.host = options.host || process.env.WHALE_HOST || '127.0.0.1';
    this.port = Number(options.port ?? process.env.WHALE_PORT ?? 41909);
    this.p2pPort = Number(options.p2pPort ?? process.env.WHALE_P2P_PORT ?? 41988);
    this.requireToken = !isLoopbackHost(this.host) || Boolean(options.requireToken);
    this.supervisor = new BotSupervisor({
      repoRoot: this.repoRoot,
      whaleHome: options.whaleHome || process.env.WHALE_HOME,
      nodeBin: options.nodeBin,
      nativeDir: options.nativeDir,
      agentAppDir: options.agentAppDir,
      onEvent: (ev) => this._handleSupervisorEvent(ev)
    });
    this.vault = new CredentialVault(this.supervisor.paths.secretsDir, { seed: options.vaultSeed });
    this.archive = new HealthArchiveEngine(path.join(this.supervisor.paths.stateDir, 'health-archive.json'));
    this.daemonToken = this.vault.getOrCreateToken('daemon:token');
    this.webDistDir = options.webDistDir || path.join(this.repoRoot, 'linux', 'web-ui', 'dist');
    this.p2pHost = options.p2pHost || null;
    this.controllerPool = options.controllerPool || null;
    this.backupInterop = options.backupInterop || null;
    this.updater = options.updater || null;
    this.deployManager = options.deployManager || null;
    this.server = null;
    this.startedAt = Date.now();
  }

  attachP2P({ p2pHost, controllerPool } = {}) {
    if (p2pHost) this.p2pHost = p2pHost;
    if (controllerPool) this.controllerPool = controllerPool;
  }

  attachM3({ backupInterop, updater } = {}) {
    if (backupInterop) this.backupInterop = backupInterop;
    if (updater) this.updater = updater;
  }

  attachDeployManager(deployManager) {
    this.deployManager = deployManager;
  }

  _handleSupervisorEvent(ev) {
    if (ev.type === 'process-exit' && ev.code && ev.code !== 0) {
      this.archive.recordEvent({
        botId: ev.botId,
        platform: ev.role === 'bili' ? 'bili' : 'qq',
        code: 'BOT_START_FAILED',
        message: `${ev.role} exited with code=${ev.code} signal=${ev.signal || ''}`
      });
    }
  }

  _checkAuth(req, urlObj) {
    if (!this.requireToken) return true;
    const auth = String(req.headers.authorization || '');
    if (auth === `Bearer ${this.daemonToken}`) return true;
    if (urlObj.searchParams.get('token') === this.daemonToken) return true;
    return false;
  }

  hostInfo() {
    const reg = this.supervisor.loadRegistry();
    return {
      ok: true,
      id: this.p2pHost?.identity?.deviceId || 'local',
      name: this.p2pHost?.deviceName || `${os.hostname()} (Linux)`,
      os: 'linux',
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      version: '1.3.0-linux-m3',
      whaleHome: this.supervisor.paths.home,
      host: this.host,
      port: this.port,
      p2pPort: this.p2pHost?.listenPort || this.p2pPort,
      p2pListening: Boolean(this.p2pHost?.listening),
      requireToken: this.requireToken,
      uptimeMs: Date.now() - this.startedAt,
      keepAliveMode: reg.keepAliveMode || 'standard',
      activeBotId: reg.activeBotId,
      botCount: reg.bots.length
    };
  }

  _loadJsonAsset(relPath, fallback) {
    try {
      const p = path.join(this.repoRoot, relPath);
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {}
    return fallback;
  }

  async _handleApi(req, res, urlObj) {
    const p = urlObj.pathname;
    const method = req.method || 'GET';

    // 鉴权（非回环暴露强制 Bearer Token）
    if (!this._checkAuth(req, urlObj)) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized: valid Bearer token required for non-loopback access' });
    }

    try {
      // 1. 宿主概览 & 5 项自检 & 网络 & 保险箱摘要
      if (p === '/api/host/info' && method === 'GET') {
        return sendJson(res, 200, this.hostInfo());
      }
      if (p === '/api/host/doctor' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          ...runLinuxDoctor({
            whaleHome: this.supervisor.paths.home,
            repoRoot: this.repoRoot,
            nativeDir: this.supervisor.nativeDir,
            nodeBin: this.supervisor.nodeBin
          })
        });
      }
      if (p === '/api/host/network' && method === 'GET') {
        return sendJson(res, 200, { ok: true, network: detectLinuxNetwork() });
      }
      if (p === '/api/host/vault' && method === 'GET') {
        return sendJson(res, 200, { ok: true, vault: this.vault.summary() });
      }
      if (p === '/api/host/schema' && method === 'GET') {
        const schema = this._loadJsonAsset('runtime-core/config-schema.json', { groups: [], totalItems: 0 });
        const themes = this._loadJsonAsset('runtime-core/themes.json', { defaultTheme: 'dawn', themes: [] });
        return sendJson(res, 200, { ok: true, schema, themes });
      }

      // 2. 保活模式与 systemd
      if (p === '/api/host/keepalive' && method === 'POST') {
        const body = await readJsonBody(req);
        const mode = this.supervisor.setKeepAliveMode(body.mode);
        return sendJson(res, 200, { ok: true, keepAliveMode: mode });
      }
      if (p === '/api/host/systemd/unit' && method === 'GET') {
        const unit = renderSystemdUnit({
          nodeBin: this.supervisor.nodeBin,
          daemonScript: __filename,
          whaleHome: this.supervisor.paths.home,
          host: this.host,
          port: this.port,
          p2pPort: this.p2pPort
        });
        return sendJson(res, 200, { ok: true, unit });
      }
      if (p === '/api/host/systemd/install' && method === 'POST') {
        const out = installUserSystemdService({
          nodeBin: this.supervisor.nodeBin,
          daemonScript: __filename,
          whaleHome: this.supervisor.paths.home,
          host: this.host,
          port: this.port,
          p2pPort: this.p2pPort
        });
        return sendJson(res, 200, { ok: true, ...out });
      }
      if (p === '/api/host/systemd/uninstall' && method === 'POST') {
        return sendJson(res, 200, { ok: true, ...uninstallUserSystemdService() });
      }

      // 3. 官方 QQ .deb 管理
      if (p === '/api/host/qq-client' && method === 'GET') {
        return sendJson(res, 200, { ok: true, qq: findInstalledQqAppDir(this.supervisor.paths.home) });
      }
      if (p === '/api/host/qq-client/official' && method === 'GET') {
        const cfg = await fetchOfficialQqConfig();
        return sendJson(res, 200, { ok: true, official: cfg });
      }
      if (p === '/api/host/qq-client/install' && method === 'POST') {
        const body = await readJsonBody(req);
        if (body.debPath) {
          const info = await unpackDebRootless(body.debPath, this.supervisor.paths.qqClientDir);
          return sendJson(res, 200, { ok: true, qq: info });
        }
        const info = await installOfficialQq(this.supervisor.paths.home, { arch: body.arch || process.arch });
        return sendJson(res, 200, { ok: true, qq: info });
      }

      // 4. 本机机器人 CRUD & 启停 & 日志
      if (p === '/api/host/bots' && method === 'GET') {
        const reg = this.supervisor.loadRegistry();
        return sendJson(res, 200, {
          ok: true,
          activeBotId: reg.activeBotId,
          keepAliveMode: reg.keepAliveMode,
          bots: this.supervisor.listBots(),
          cores: reg.cores
        });
      }
      if (p === '/api/host/bots' && method === 'POST') {
        const body = await readJsonBody(req);
        const bot = this.supervisor.createBot(body);
        return sendJson(res, 200, { ok: true, bot });
      }
      const botMatch = p.match(/^\/api\/host\/bots\/([^/]+)(?:\/(.+))?$/);
      if (botMatch) {
        const botId = decodeURIComponent(botMatch[1]);
        const sub = botMatch[2] || '';
        if (!sub && method === 'GET') {
          const st = this.supervisor.getBotStatus(botId);
          return st ? sendJson(res, 200, { ok: true, bot: st }) : sendJson(res, 404, { ok: false, error: 'Bot not found' });
        }
        if (!sub && method === 'PATCH') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, { ok: true, bot: this.supervisor.updateBot(botId, body) });
        }
        if (sub === 'activate' && method === 'POST') {
          return sendJson(res, 200, { ok: true, activeBotId: this.supervisor.setActiveBot(botId) });
        }
        if (sub === 'start' && method === 'POST') {
          const body = await readJsonBody(req);
          const role = body.role || 'agent';
          const out = {};
          if (role === 'agent' || role === 'all') out.agent = this.supervisor.startAgent(botId);
          if (role === 'qq' || role === 'all') out.qq = this.supervisor.startQq(botId, { autoLogin: Boolean(body.autoLogin) });
          if (role === 'bili' || role === 'all') out.bili = this.supervisor.startBili(botId);
          return sendJson(res, 200, { ok: true, started: out, bot: this.supervisor.getBotStatus(botId) });
        }
        if (sub === 'stop' && method === 'POST') {
          const body = await readJsonBody(req);
          const role = body.role || 'all';
          if (role === 'all') await this.supervisor.stopBot(botId);
          else await this.supervisor.stopRole(botId, role);
          return sendJson(res, 200, { ok: true, bot: this.supervisor.getBotStatus(botId) });
        }
        if (sub === 'logs' && method === 'GET') {
          const role = urlObj.searchParams.get('role') || 'agent';
          const limit = Number(urlObj.searchParams.get('limit') || 120);
          return sendJson(res, 200, { ok: true, lines: this.supervisor.getLogs(botId, role, limit) });
        }
        if (sub === 'qq/cmd' && method === 'POST') {
          const body = await readJsonBody(req);
          const action = String(body.action || body.cmd || '').trim();
          if (!action) return sendJson(res, 400, { ok: false, error: 'Missing action' });
          const sent = await this.supervisor.sendQqCommand(botId, { ...body, action });
          return sendJson(res, 200, { ok: true, sent, action, bot: this.supervisor.getBotStatus(botId) });
        }
      }

      // 5. 健康档案与诊断导出
      if (p === '/api/host/health-archive' && method === 'GET') {
        const botId = urlObj.searchParams.get('botId') || undefined;
        return sendJson(res, 200, { ok: true, ...this.archive.summary({ botId }) });
      }
      if (p === '/api/host/health-archive/annotate' && method === 'POST') {
        const body = await readJsonBody(req);
        const ev = this.archive.annotateEvent(body.eventId, body.labelId, body.note);
        return sendJson(res, 200, { ok: true, event: ev });
      }
      if (p === '/api/host/health-archive/export' && method === 'GET') {
        const active = this.supervisor.getBot();
        const bundle = this.archive.exportDesensitizedBundle({
          doctor: runLinuxDoctor({ whaleHome: this.supervisor.paths.home, repoRoot: this.repoRoot, nativeDir: this.supervisor.nativeDir }),
          bots: this.supervisor.listBots(),
          logs: active ? {
            agent: this.supervisor.getLogs(active.id, 'agent', 200),
            qq: this.supervisor.getLogs(active.id, 'qq', 200)
          } : {}
        });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="whale-linux-diag-${Date.now()}.json"`
        });
        return res.end(bundle);
      }

      // 6. CoreBackup & SignedChannel 更新（M3 挂载）
      if (p === '/api/host/backup/export' && method === 'POST') {
        if (!this.backupInterop) return sendJson(res, 501, { ok: false, error: 'Backup interop not attached' });
        const body = await readJsonBody(req);
        const bot = this.supervisor.getBot(body.botId);
        if (!bot) return sendJson(res, 404, { ok: false, error: 'Bot not found' });
        const bp = this.supervisor.botPaths(bot);
        const outFile = path.join(this.supervisor.paths.backupsDir, `${bot.id}-${Date.now()}.whalebackup`);
        const resInfo = await this.backupInterop.exportBackup({
          dataDir: bp.dataDir,
          outputFile: outFile,
          coreVersion: '1.2.30',
          botName: bot.name
        });
        return sendJson(res, 200, { ok: true, ...resInfo });
      }
      if (p === '/api/host/backup/import' && method === 'POST') {
        if (!this.backupInterop) return sendJson(res, 501, { ok: false, error: 'Backup interop not attached' });
        const body = await readJsonBody(req);
        const bot = this.supervisor.getBot(body.botId);
        if (!bot) return sendJson(res, 404, { ok: false, error: 'Bot not found' });
        const bp = this.supervisor.botPaths(bot);
        const resInfo = await this.backupInterop.importBackup({
          archiveFile: body.archiveFile,
          dataDir: bp.dataDir
        });
        return sendJson(res, 200, { ok: true, ...resInfo });
      }
      if (p === '/api/host/update/check' && method === 'GET') {
        if (!this.updater) return sendJson(res, 501, { ok: false, error: 'Updater not attached' });
        const result = await this.updater.checkUpdates();
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (p === '/api/host/update/apply' && method === 'POST') {
        if (!this.updater) return sendJson(res, 501, { ok: false, error: 'Updater not attached' });
        const body = await readJsonBody(req);
        const result = await this.updater.applyCoreArchive(body);
        return sendJson(res, 200, { ok: true, ...result });
      }

      // 6.5 M4：新用户 4 目标部署管理器 & 并列「一键新建机器人」与模型连通测试
      if (p === '/api/deploy/catalog' && method === 'GET') {
        if (!this.deployManager) {
          return sendJson(res, 200, { ok: true, hostPlatform: process.platform, onboarded: true, targets: [] });
        }
        return sendJson(res, 200, { ok: true, ...(await this.deployManager.getCatalog()) });
      }
      if (p === '/api/deploy/local-wsl2' && method === 'POST') {
        if (!this.deployManager) return sendJson(res, 501, { ok: false, error: 'Deploy manager not attached' });
        const body = await readJsonBody(req);
        const out = await this.deployManager.deployLocalWsl2(body);
        return sendJson(res, 200, out);
      }
      if (p === '/api/deploy/one-line-script' && method === 'POST') {
        if (!this.deployManager) return sendJson(res, 501, { ok: false, error: 'Deploy manager not attached' });
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, ...this.deployManager.getOneLineScript(body) });
      }
      if (p === '/api/deploy/ssh' && method === 'POST') {
        if (!this.deployManager) return sendJson(res, 501, { ok: false, error: 'Deploy manager not attached' });
        const body = await readJsonBody(req);
        const out = await this.deployManager.deployRemoteSsh(body, this.controllerPool);
        return sendJson(res, 200, out);
      }
      if (p === '/api/deploy/onboarded' && method === 'POST') {
        if (this.deployManager) this.deployManager.markOnboarded();
        return sendJson(res, 200, { ok: true });
      }
      if (p === '/api/wizard/test-llm' && method === 'POST') {
        const body = await readJsonBody(req);
        const baseUrl = String(body.baseUrl || '').trim().replace(/\/+$/, '');
        const apiKey = String(body.apiKey || '').trim();
        const model = String(body.model || '').trim();
        if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
          return sendJson(res, 400, { ok: false, error: '请输入合法的 http(s) Base URL' });
        }
        const headers = { 'Content-Type': 'application/json' };
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        const t0 = Date.now();
        try {
          const probeUrl = model ? `${baseUrl}/chat/completions` : `${baseUrl}/models`;
          const resp = await fetch(probeUrl, {
            method: model ? 'POST' : 'GET',
            headers,
            body: model ? JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 4 }) : undefined,
            signal: AbortSignal.timeout(12000)
          });
          const latencyMs = Date.now() - t0;
          if (!resp.ok) {
            const errTxt = (await resp.text()).slice(0, 220);
            return sendJson(res, 200, { ok: false, status: resp.status, latencyMs, error: `HTTP ${resp.status}: ${errTxt}` });
          }
          return sendJson(res, 200, { ok: true, status: resp.status, latencyMs, message: `连通成功（${latencyMs} ms）` });
        } catch (err) {
          return sendJson(res, 200, { ok: false, latencyMs: Date.now() - t0, error: err?.message || '连接失败' });
        }
      }
      if (p === '/api/wizard/create-bot' && method === 'POST') {
        const body = await readJsonBody(req);
        const targetPeerId = String(body.targetPeerId || 'local');
        // 若目标为免配对本机 WSL 2，直接走本机回环转发至 WSL 2 Daemon 执行创建
        if (targetPeerId === 'local-wsl2' && this.deployManager) {
          const wslPort = this.deployManager.wslBridge.port;
          const forwardPayload = JSON.stringify({ ...body, targetPeerId: 'local' });
          const r = await fetch(`http://127.0.0.1:${wslPort}/api/wizard/create-bot`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: forwardPayload
          });
          const data = await r.json();
          return sendJson(res, r.status, data);
        }
        // 若目标为已配对远程设备（Android 手机 / 远程 Linux / Windows），走加密 P2P 建机并写入人设与模型配置
        if (targetPeerId !== 'local') {
          if (!this.controllerPool) return sendJson(res, 501, { ok: false, error: 'P2P controller pool not attached' });
          const botName = String(body.name || '我的新机器人').trim();
          const platforms = Array.isArray(body.platforms) && body.platforms.length ? body.platforms : ['qq'];
          const createRes = await this.controllerPool.callRpc(targetPeerId, 'bots.create', {
            name: botName,
            persona: String(body.roleText || ''),
            platforms
          }, 15000);
          if (createRes?.ok === false) {
            return sendJson(res, 400, { ok: false, error: createRes.error || '远端创建机器人失败' });
          }
          const createdId = createRes.botId || createRes.activeBotId || createRes.bot?.id || '';
          try {
            const loaded = await this.controllerPool.callRpc(targetPeerId, 'config.load', { botId: createdId }, 10000);
            const curCfg = loaded?.config || (loaded?.json ? JSON.parse(loaded.json) : {});
            curCfg.persona = { ...(curCfg.persona || {}), botName, roleText: String(body.roleText || curCfg.persona?.roleText || '') };
            if (body.baseUrl || body.apiKey || body.model) {
              curCfg.llm = {
                ...(curCfg.llm || {}),
                provider: String(body.provider || 'openai-compatible'),
                baseUrl: String(body.baseUrl || curCfg.llm?.baseUrl || ''),
                apiKey: String(body.apiKey || curCfg.llm?.apiKey || ''),
                model: String(body.model || curCfg.llm?.model || '')
              };
              curCfg.api = {
                ...(curCfg.api || {}),
                baseUrl: String(body.baseUrl || curCfg.api?.baseUrl || ''),
                apiKey: String(body.apiKey || curCfg.api?.apiKey || ''),
                model: String(body.model || curCfg.api?.model || '')
              };
            }
            await this.controllerPool.callRpc(targetPeerId, 'config.save', {
              botId: createdId,
              config: curCfg,
              json: JSON.stringify(curCfg, null, 2)
            }, 10000);
          } catch {}
          if (body.autoStartAgent !== false) {
            try { await this.controllerPool.callRpc(targetPeerId, 'bots.start', { botId: createdId }, 10000); } catch {}
          }
          if (this.deployManager) this.deployManager.markOnboarded();
          return sendJson(res, 200, { ok: true, bot: createRes.bot || { id: createdId, name: botName } });
        }
        const botName = String(body.name || '我的新机器人').trim();
        const platforms = Array.isArray(body.platforms) && body.platforms.length ? body.platforms : ['qq'];
        const bot = this.supervisor.createBot({ name: botName, platforms });
        this.supervisor.setActiveBot(bot.id);
        const bp = this.supervisor.botPaths(bot);
        const cfgFile = path.join(bp.dataDir, 'config.json');
        const cfg = {
          persona: {
            botName,
            roleText: String(body.roleText || '你是一个自然、真诚、友善的聊天伙伴。')
          },
          llm: {
            provider: String(body.provider || 'openai-compatible'),
            baseUrl: String(body.baseUrl || ''),
            apiKey: String(body.apiKey || ''),
            model: String(body.model || '')
          },
          humanize: { enabled: true },
          livingMemory: { enabled: true }
        };
        fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
        fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2), 'utf8');
        let started = null;
        if (body.autoStartAgent !== false) {
          try { started = this.supervisor.startAgent(bot.id); } catch {}
        }
        if (this.deployManager) this.deployManager.markOnboarded();
        return sendJson(res, 200, { ok: true, bot: this.supervisor.getBotStatus(bot.id), started });
      }

      // 7. L25 多设备多节点并发 P2P 主控中心 API（同时操控本机 + 免配对 WSL2 + 多台手机 / Windows / Linux）
      if (p === '/api/peers' && method === 'GET') {
        const hostOs = process.platform === 'win32' ? 'windows' : (process.platform === 'linux' ? 'linux' : process.platform);
        const localPeer = {
          peerId: 'local',
          deviceId: this.p2pHost?.identity?.deviceId || 'local',
          name: `${os.hostname()}（本机${hostOs === 'windows' ? ' Windows' : ' Linux'}）`,
          os: hostOs,
          isLocal: true,
          controlMode: 'local',
          needsPairing: false,
          connected: true,
          rttMs: 0,
          transport: 'local',
          botCount: this.supervisor.loadRegistry().bots.length,
          hostInfo: this.hostInfo()
        };
        const list = [localPeer];
        if (this.deployManager) {
          const wslPeer = await this.deployManager.getLocalWsl2Peer();
          if (wslPeer) list.push(wslPeer);
        }
        const remotePeers = this.controllerPool
          ? this.controllerPool.listPeers().map((rp) => ({ ...rp, controlMode: 'remote-p2p', needsPairing: true }))
          : [];
        return sendJson(res, 200, { ok: true, peers: [...list, ...remotePeers] });
      }
      if (p === '/api/peers/pair-info' && method === 'POST') {
        if (!this.p2pHost) return sendJson(res, 501, { ok: false, error: 'P2P host server not attached' });
        const info = this.p2pHost.createPairingTicket();
        return sendJson(res, 200, { ok: true, ...info });
      }
      if (p === '/api/peers/pair' && method === 'POST') {
        if (!this.controllerPool) return sendJson(res, 501, { ok: false, error: 'P2P controller pool not attached' });
        const body = await readJsonBody(req);
        const peer = await this.controllerPool.pairAndConnect(body);
        return sendJson(res, 200, { ok: true, peer });
      }
      const peerMatch = p.match(/^\/api\/peers\/([^/]+)\/(.+)$/);
      if (peerMatch) {
        const peerId = decodeURIComponent(peerMatch[1]);
        const sub = peerMatch[2];
        // 本机 WSL 2 免配对本地透明转发（直接走本机回环，不走远程 P2P）
        if (peerId === 'local-wsl2' && this.deployManager) {
          const wslPort = this.deployManager.wslBridge.port;
          if (sub === 'connect' && method === 'POST') {
            const out = await this.deployManager.deployLocalWsl2({});
            return sendJson(res, 200, out);
          }
          if (sub === 'rpc' && method === 'POST') {
            return await proxyToLocalPort(req, res, wslPort, '/api/peers/local/rpc');
          }
          if (sub === 'backup-export' && (method === 'GET' || method === 'POST')) {
          const botId = urlObj.searchParams.get('botId') || '';
          const coreId = urlObj.searchParams.get('coreId') || '';
          let buf;
          if (peerId === 'local') {
            if (!this.backupInterop) return sendJson(res, 501, { ok: false, error: 'Backup interop not mounted' });
            const bot = this.supervisor.getBot(botId || undefined);
            if (!bot) return sendJson(res, 404, { ok: false, error: 'Bot not found' });
            const tmp = path.join(this.supervisor.paths.backupsDir, `dl-${Date.now()}.whalebackup`);
            await this.backupInterop.exportBackup({ dataDir: this.supervisor.botPaths(bot).dataDir, outputFile: tmp, botName: bot.name });
            buf = fs.readFileSync(tmp);
            try { fs.unlinkSync(tmp); } catch {}
          } else {
            if (!this.controllerPool) return sendJson(res, 501, { ok: false, error: 'P2P controller pool not attached' });
            const out = await this.controllerPool.downloadStream(peerId, { kind: 'backup_export', coreId, botId, release: false }, 120000);
            buf = out.data;
          }
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="whale-backup-${Date.now()}.whalebackup"`,
            'Content-Length': buf.length
          });
          return res.end(buf);
        }
        if (sub === 'backup-restore' && method === 'POST') {
          const body = await readJsonBody(req);
          const buf = Buffer.from(String(body.base64 || ''), 'base64');
          if (!buf.length) return sendJson(res, 400, { ok: false, error: 'Empty backup file' });
          if (peerId === 'local') {
            if (!this.backupInterop) return sendJson(res, 501, { ok: false, error: 'Backup interop not mounted' });
            const bot = this.supervisor.getBot(body.botId || undefined);
            if (!bot) return sendJson(res, 404, { ok: false, error: 'Bot not found' });
            const tmp = path.join(this.supervisor.paths.backupsDir, `up-${Date.now()}.whalebackup`);
            fs.writeFileSync(tmp, buf);
            try {
              await this.backupInterop.importBackup({ archiveFile: tmp, dataDir: this.supervisor.botPaths(bot).dataDir });
            } finally { try { fs.unlinkSync(tmp); } catch {} }
            return sendJson(res, 200, { ok: true });
          }
          if (!this.controllerPool) return sendJson(res, 501, { ok: false, error: 'P2P controller pool not attached' });
          const resStream = await this.controllerPool.uploadStream(peerId, {
            kind: 'backup_restore', coreId: String(body.coreId || ''), botId: String(body.botId || '')
          }, buf);
          return sendJson(res, 200, { ok: true, ...resStream });
        }
        if (sub.startsWith('console/')) {
            const consoleSubPath = '/api/peers/local/' + sub + (urlObj.search || '');
            return await proxyToLocalPort(req, res, wslPort, consoleSubPath);
          }
          if (sub.startsWith('host/')) {
            const hostSubPath = '/api/' + sub + (urlObj.search || '');
            return await proxyToLocalPort(req, res, wslPort, hostSubPath);
          }
        }
        if (sub === 'connect' && method === 'POST') {
          if (peerId === 'local') return sendJson(res, 200, { ok: true, connected: true });
          if (!this.controllerPool) return sendJson(res, 501, { ok: false, error: 'P2P controller pool not attached' });
          const peer = await this.controllerPool.connectPeer(peerId);
          return sendJson(res, 200, { ok: true, peer });
        }
        if (sub === 'disconnect' && method === 'POST') {
          if (peerId === 'local') return sendJson(res, 200, { ok: true });
          if (!this.controllerPool) return sendJson(res, 501, { ok: false, error: 'P2P controller pool not attached' });
          this.controllerPool.disconnectPeer(peerId);
          return sendJson(res, 200, { ok: true });
        }
        if (sub === 'forget' && method === 'POST') {
          if (peerId === 'local' || peerId === 'local-wsl2') return sendJson(res, 400, { ok: false, error: 'Cannot forget local host' });
          if (!this.controllerPool) return sendJson(res, 501, { ok: false, error: 'P2P controller pool not attached' });
          this.controllerPool.forgetPeer(peerId);
          return sendJson(res, 200, { ok: true });
        }
        if (sub === 'rpc' && method === 'POST') {
          const body = await readJsonBody(req);
          if (peerId === 'local') {
            if (!this.p2pHost) return sendJson(res, 501, { ok: false, error: 'Local RPC dispatcher not attached' });
            const result = await this.p2pHost.dispatchLocalRpc(body.method, body.params || {});
            return sendJson(res, 200, { ok: true, result });
          }
          if (!this.controllerPool) return sendJson(res, 501, { ok: false, error: 'P2P controller pool not attached' });
          const result = await this.controllerPool.callRpc(peerId, body.method, body.params || {}, body.timeoutMs || 15000);
          return sendJson(res, 200, { ok: true, result });
        }
        if (sub === 'backup-export' && (method === 'GET' || method === 'POST')) {
          const botId = urlObj.searchParams.get('botId') || '';
          const coreId = urlObj.searchParams.get('coreId') || '';
          let buf;
          if (peerId === 'local') {
            if (!this.backupInterop) return sendJson(res, 501, { ok: false, error: 'Backup interop not mounted' });
            const bot = this.supervisor.getBot(botId || undefined);
            if (!bot) return sendJson(res, 404, { ok: false, error: 'Bot not found' });
            const tmp = path.join(this.supervisor.paths.backupsDir, `dl-${Date.now()}.whalebackup`);
            await this.backupInterop.exportBackup({ dataDir: this.supervisor.botPaths(bot).dataDir, outputFile: tmp, botName: bot.name });
            buf = fs.readFileSync(tmp);
            try { fs.unlinkSync(tmp); } catch {}
          } else {
            if (!this.controllerPool) return sendJson(res, 501, { ok: false, error: 'P2P controller pool not attached' });
            const out = await this.controllerPool.downloadStream(peerId, { kind: 'backup_export', coreId, botId, release: false }, 120000);
            buf = out.data;
          }
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="whale-backup-${Date.now()}.whalebackup"`,
            'Content-Length': buf.length
          });
          return res.end(buf);
        }
        if (sub === 'backup-restore' && method === 'POST') {
          const body = await readJsonBody(req);
          const buf = Buffer.from(String(body.base64 || ''), 'base64');
          if (!buf.length) return sendJson(res, 400, { ok: false, error: 'Empty backup file' });
          if (peerId === 'local') {
            if (!this.backupInterop) return sendJson(res, 501, { ok: false, error: 'Backup interop not mounted' });
            const bot = this.supervisor.getBot(body.botId || undefined);
            if (!bot) return sendJson(res, 404, { ok: false, error: 'Bot not found' });
            const tmp = path.join(this.supervisor.paths.backupsDir, `up-${Date.now()}.whalebackup`);
            fs.writeFileSync(tmp, buf);
            try {
              await this.backupInterop.importBackup({ archiveFile: tmp, dataDir: this.supervisor.botPaths(bot).dataDir });
            } finally { try { fs.unlinkSync(tmp); } catch {} }
            return sendJson(res, 200, { ok: true });
          }
          if (!this.controllerPool) return sendJson(res, 501, { ok: false, error: 'P2P controller pool not attached' });
          const resStream = await this.controllerPool.uploadStream(peerId, {
            kind: 'backup_restore', coreId: String(body.coreId || ''), botId: String(body.botId || '')
          }, buf);
          return sendJson(res, 200, { ok: true, ...resStream });
        }
        if (sub.startsWith('console/')) {
          const consoleSubPath = '/' + sub.slice('console/'.length) + (urlObj.search || '');
          if (peerId === 'local') {
            const botId = urlObj.searchParams.get('botId') || undefined;
            const bot = this.supervisor.getBot(botId);
            if (!bot) return sendJson(res, 404, { ok: false, error: 'No active local bot' });
            return await proxyToLocalPort(req, res, bot.agentPort, consoleSubPath);
          }
          if (!this.controllerPool) return sendJson(res, 501, { ok: false, error: 'P2P controller pool not attached' });
          const rawBody = ['GET', 'HEAD'].includes(method) ? '' : (await readBody(req)).toString('utf8');
          const rpcRes = await this.controllerPool.callRpc(peerId, 'console_http', {
            method,
            path: consoleSubPath,
            body: rawBody
          }, 25000);
          const status = Number(rpcRes?.status || 200);
          res.writeHead(status, { 'Content-Type': rpcRes?.contentType || 'application/json; charset=utf-8' });
          return res.end(typeof rpcRes?.body === 'string' ? rpcRes.body : JSON.stringify(rpcRes?.body ?? rpcRes));
        }
      }

      // 8. 直连代理本机 agent-app 262 条 Headless JSON/SSE API
      if (p.startsWith('/api/console/')) {
        const botId = urlObj.searchParams.get('botId') || undefined;
        const bot = this.supervisor.getBot(botId);
        if (!bot) return sendJson(res, 404, { ok: false, error: 'No active local bot' });
        const target = '/api/' + p.slice('/api/console/'.length) + (urlObj.search || '');
        return await proxyToLocalPort(req, res, bot.agentPort, target);
      }

      return sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${method} ${p}` });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
  }

  _serveStatic(req, res, urlObj) {
    if (!fs.existsSync(this.webDistDir)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><meta charset="utf-8"><title>Whale OneBot Linux</title><body style="font-family:sans-serif;padding:32px"><h2>Whale OneBot Linux Host Daemon 运行中</h2><p>API 已就绪（<code>/api/host/info</code>、<code>/api/peers</code>）。前端 dist 尚未构建，请运行 Web SPA 构建。</p></body></html>`);
    }
    let rel = urlObj.pathname === '/' ? '/index.html' : urlObj.pathname;
    let filePath = path.resolve(this.webDistDir, '.' + rel);
    if (!filePath.startsWith(path.resolve(this.webDistDir))) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(this.webDistDir, 'index.html');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  }

  async start() {
    if (this.server) return this.address();
    this.server = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      if (urlObj.pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
        const qq = findInstalledQqAppDir(this.supervisor.paths.home);
        const info = this.hostInfo();
        const body = {
          ok: true,
          service: 'whale-onebot-daemon',
          platform: info.platform,
          arch: info.arch,
          nodeVersion: info.nodeVersion,
          uptimeMs: info.uptimeMs,
          botCount: info.botCount,
          qqInstalled: Boolean(qq.installed),
          qqReady: Boolean(qq.ready)
        };
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end();
        }
        return sendJson(res, 200, body);
      }
      if (urlObj.pathname.startsWith('/api/')) {
        this._handleApi(req, res, urlObj);
      } else {
        this._serveStatic(req, res, urlObj);
      }
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });
    const addr = this.server.address();
    if (addr && typeof addr === 'object') this.port = addr.port;
    return this.address();
  }

  address() {
    return {
      host: this.host,
      port: this.port,
      url: `http://${this.host === '0.0.0.0' ? '127.0.0.1' : this.host}:${this.port}`
    };
  }

  async stop() {
    if (this.deployManager?.stopManaged) await this.deployManager.stopManaged();
    await this.supervisor.stopAll();
    if (this.controllerPool?.closeAll) this.controllerPool.closeAll();
    if (this.p2pHost?.stop) await this.p2pHost.stop();
    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
    }
  }
}

/** 以独立守护进程模式启动 Host Daemon（自动装配 M2 P2P 引擎与 M3 备份/更新互通）。 */
export async function startDaemonCli(argv = process.argv.slice(2)) {
  const args = Array.isArray(argv) ? argv : [];
  const argVal = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
  const host = argVal('host', process.env.WHALE_HOST || '127.0.0.1');
  const port = Number(argVal('port', process.env.WHALE_PORT || '41909'));
  const p2pPort = Number(argVal('p2p-port', process.env.WHALE_P2P_PORT || '41988'));
  const whaleHome = argVal('home', process.env.WHALE_HOME || '');
  const daemon = new WhaleLinuxDaemon({
    host,
    port,
    p2pPort,
    ...(whaleHome ? { whaleHome } : {})
  });

  // 动态按需挂载 M2 P2P 与 M3 互通（若模块存在）
  try {
    const [{ P2pHostServer }, { ControllerPool }] = await Promise.all([
      import('../p2p/host-server.mjs'),
      import('../p2p/controller-pool.mjs')
    ]);
    const p2pHost = new P2pHostServer({ daemon, port: p2pPort });
    await p2pHost.start();
    const controllerPool = new ControllerPool({
      stateDir: daemon.supervisor.paths.stateDir,
      identity: p2pHost.identity,
      deviceName: p2pHost.deviceName
    });
    daemon.attachP2P({ p2pHost, controllerPool });
  } catch (err) {
    console.warn('[whale-daemon] P2P engine optional mount skipped:', err?.message || err);
  }

  try {
    const [backupInterop, updaterMod] = await Promise.all([
      import('./backup-interop.mjs'),
      import('./updater.mjs')
    ]);
    daemon.attachM3({
      backupInterop,
      updater: new updaterMod.LinuxCoreUpdater({
        whaleHome: daemon.supervisor.paths.home,
        repoRoot: daemon.repoRoot
      })
    });
  } catch (err) {
    console.warn('[whale-daemon] M3 interop optional mount skipped:', err?.message || err);
  }

  const addr = await daemon.start();
  console.log(`[whale-daemon] listening on ${addr.url} (home=${daemon.supervisor.paths.home}, p2p=${daemon.p2pHost?.listenPort || 'off'})`);
  if (daemon.requireToken) {
    console.log('[whale-daemon] non-loopback bind detected: Bearer token auth enforced (stored in 0600 vault)');
  }
  const shutdown = async () => {
    await daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { daemon, addr };
}

// 直接执行 host-daemon.mjs 时自动进入守护进程模式
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  await startDaemonCli(process.argv.slice(2));
}
