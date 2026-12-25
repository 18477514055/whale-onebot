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
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CredentialVault } from './vault.mjs';
import { defaultLinuxHome } from '../../runtime-core/paths.mjs';
import { BotSupervisor, QQ_RUN_MODES } from './bot-registry.mjs';
import { HealthArchiveEngine } from './health-archive.mjs';
import { readMonitorEventsFile, translateMonitorEvent } from '../../src/protocol/monitor-telemetry.mjs';
import { createProxiedFetch, maskProxyUrl, normalizeProxyUrl } from '../../src/bridge/proxy-fetch.mjs';
import { ModelLibraryStore } from './model-library.mjs';
import { ExtensionLibrary, LibraryError, libraryOnlyRoute } from './extension-library.mjs';
import { LocalOpenAiGateway } from './openai-gateway.mjs';
import { BUILTIN_BEHAVIOR_PRESETS, applyBehaviorPreset, exportSanitizedPreset, sanitizeImportedPreset } from '../../runtime-core/behavior-presets.mjs';
import {
  detectLinuxNetwork,
  detectOfficialElectronEnv,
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
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf'
};

function serveFileWithRange(req, res, filePath, contentType) {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const range = String(req.headers.range || '').trim();
  if (range && range.startsWith('bytes=')) {
    const [rawStart, rawEnd] = range.slice(6).split('-');
    const start = rawStart ? Number.parseInt(rawStart, 10) : 0;
    const end = rawEnd ? Math.min(total - 1, Number.parseInt(rawEnd, 10)) : total - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      return res.end();
    }
    res.writeHead(206, {
      'Content-Type': contentType,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': (end - start) + 1,
      'Cache-Control': 'no-store'
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': total,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store'
  });
  fs.createReadStream(filePath).pipe(res);
}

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

// The browser can request a challenge, but only the local OS account reading the
// live instance grant can approve it. No owner/console key crosses this boundary.
const CHAT_PATH = '/api/desktop-chat';
const CHAT_ID = /^[a-z0-9][a-z0-9_-]{0,70}$/i;
const CHAT_UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const CHAT_CHALLENGE = /^[a-f0-9]{32}$/;
const CHAT_KEY = /^[a-f0-9]{64}$/;
const chatValid = (re, s) => typeof s === 'string' && re.test(s);
function chatCheck(condition) { if (!condition) throw new Error('Invalid local room binding'); }

function chatFile(file, limit, ownerOnly = false, startedAt = 0) {
  const stat = fs.lstatSync(file);
  chatCheck(stat.isFile() && stat.mtimeMs >= startedAt && stat.size <= limit && stat.nlink === 1 && fs.realpathSync(file) === file);
  if (ownerOnly && process.getuid) chatCheck(stat.uid === process.getuid() && !(stat.mode & 0o077));
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function localCoreTarget(home, botId, startedAt = 0, includeRoomGrant = false) {
  chatCheck(chatValid(CHAT_ID, botId));
  const root = fs.realpathSync(home);
  const reg = chatFile(path.join(root, 'bots.json'), 8 << 20);
  const bot = reg.bots.find(b => b.id === botId);
  chatCheck(bot && chatValid(CHAT_ID, bot.coreId) && (bot.coreMode === undefined || bot.coreMode === 'builtin'));
  const core = reg.cores.filter(c => c.id === bot.coreId);
  chatCheck(core.length === 1 && core[0].kind === 'builtin' && core[0].ownerId === botId);
  const port = bot.agentPort;
  chatCheck(Number.isInteger(port) && port > 0 && port <= 65535 &&
    reg.bots.filter(b => b.id === botId || b.coreId === bot.coreId || Number(b.agentPort) === port).length === 1);
  const dir = path.join(root, 'instance-data', bot.coreId);
  const grant = includeRoomGrant ? chatFile(path.join(dir, '.room-owner.json'), 4096, true, startedAt) : null;
  const generation = grant ? null : chatFile(path.join(dir, '.server.lock'), 4096, true, startedAt);
  if (grant) chatCheck(grant.botId === botId && grant.port === port && chatValid(CHAT_KEY, grant.ownerKey) && chatValid(CHAT_UUID, grant.scopeId));
  else chatCheck(generation?.botId === botId && generation.coreId === bot.coreId && generation.managed === false && chatValid(CHAT_UUID,generation.runId));
  const config = chatFile(path.join(dir, 'config.json'), 8 << 20);
  chatCheck(Number(config.server?.port) === port && isLoopbackHost(config.server?.host));
  const token = String(config.server.token ?? '').trim();
  chatCheck(/^[ -~]{0,8192}$/.test(token));
  const binding = {botId, coreId:bot.coreId, port, scope:grant ? grant.scopeId : generation.runId, token};
  return includeRoomGrant ? {...binding, key:grant.ownerKey, config, onebotToken:bot.onebotToken} : binding;
}

function chatTarget(home, botId, startedAt = 0) {
  return localCoreTarget(home, botId, startedAt, true);
}

function chatProof(target, challenge, port) {
  const data = ['whale.desktop-chat.v1', port, target.botId, target.coreId, target.port, target.scope, challenge];
  return crypto.createHmac('sha256', target.key).update(JSON.stringify(data)).digest('hex');
}

// Agent requests use a private connection. Never reconnect after /healthz: the
// listener at the same port might have changed before we send either key.
function chatHttp(port, route, body, {agent = false, socket, headers = {}, limit = 65536, timeout = 5000} = {}) {
  return new Promise((resolve, reject) => {
    const data = body && Buffer.from(JSON.stringify(body));
    const req = http.request({hostname:'127.0.0.1', port, path:route, agent, method:data ? 'POST' : 'GET',
      headers:{...headers, ...(data ? {'Content-Type':'application/json','Content-Length':data.length} : {})}}, async res => {
      try {
        const chunks = []; let size = 0;
        for await (const c of res) { size += c.length; chatCheck(size <= limit); chunks.push(c); }
        resolve({status:res.statusCode, socket:req.socket,
          doc:res.statusCode === 200 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null});
      } catch (err) { reject(err); }
    });
    const timer = setTimeout(() => req.destroy(new Error('Local chat timeout')), timeout);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.once('socket', connected => {
      if (socket && socket !== connected) return req.destroy(new Error('Agent connection changed'));
      req.end(data);
    });
  });
}

async function approveDesktopChat([botId, challenge, portText]) {
  const port = Number(portText);
  chatCheck(Number.isInteger(port) && port > 0 && port <= 65535 && chatValid(CHAT_CHALLENGE, challenge));
  const target = chatTarget(defaultLinuxHome(), botId);
  const approval = await chatHttp(port, CHAT_PATH + '/approve', {botId, challenge, proof:chatProof(target, challenge, port)});
  chatCheck(approval.status === 200 && approval.doc?.ok === true);
}

function chatOperation({op, roomId, taskId, decision, requestId, title, text, permission, code, name, permanent, peer}) {
  if (op === 'list') return [''];
  if (op === 'create') return ['', {title}];
  if (op === 'join') return ['/join', {code, name, permanent: Boolean(permanent)}];
  if (op === 'forget') return ['/forget', {peer}];
  chatCheck(chatValid(CHAT_UUID, roomId));
  if (op === 'view') return [`/${roomId}`];
  if (op === 'invite') return [`/${roomId}/invite`, {}];
  if (op === 'revoke') return [`/${roomId}/revoke`, {}];
  if (op === 'leave') return [`/${roomId}/leave`, {}];
  if (op === 'decide') {
    chatCheck(chatValid(CHAT_UUID, taskId) && ['cancel','confirm','deploy','rollback'].includes(decision));
    return [`/${roomId}/tasks/${taskId}`, {decision}];
  }
  chatCheck(chatValid(CHAT_UUID, requestId));
  if (op === 'send') return [`/${roomId}/messages`, {text, requestId}];
  chatCheck(op === 'propose' && ['read','limited','full'].includes(permission));
  return [`/${roomId}/tasks`, {title, permission, requestId}];
}

// Return only display fields. Do not reflect upstream errors, configs, paths,
// authentication headers, or credentials embedded in generated text.
function chatDisplay(doc, target, op, roomId) {
  chatCheck(doc?.ok === true && doc.botId === target.botId && doc.scopeId === target.scope);
  const secrets = new Set([target.key, target.token, target.onebotToken].filter(Boolean));
  const collect = (obj, path = '') => {
    if (obj && typeof obj === 'object') {
      for (const [k,v] of Object.entries(obj)) collect(v, path + '.' + k);
    } else if (typeof obj === 'string' && obj.trim() && /keys?(?:\.|$)|token(?!saver)|secret|cookie|password|passwd|credential|authorization/i.test(path)) secrets.add(obj.trim());
  };
  collect(target.config);
  const safe = value => {
    if (typeof value !== 'string') return '';
    for (const secret of secrets) if (value.includes(secret)) return '[已隐藏敏感内容]';
    return /WROOM1\.|\b(?:bearer|basic)\s+\S+|(?:sk-|ghp_|github_pat_)[\w-]{12,}|(?:api[_-]?key|token|password|secret|cookie|ownerKey|SESSDATA|bili_jct|密钥|令牌)["']?\s*[:=：]\s*\S+|-----BEGIN [^\n]*PRIVATE KEY/i.test(value) ? '[已隐藏敏感内容]' : value;
  };
  const brief = r => {
    chatCheck(chatValid(CHAT_UUID, r.id) && Number.isSafeInteger(r.humanCount) && r.humanCount >= 1);
    return {id:r.id, title:safe(r.title), humanCount:r.humanCount, everMulti:r.everMulti !== false,
      joined:r.joined !== false && r.joined !== undefined, busy:r.busy === true};
  };
  if (op === 'list' || op === 'forget') {
    const friends = Array.isArray(doc.friends)
      ? doc.friends.slice(0, 128).map(f => ({
          peer: safe(f?.peer || f?.id || ''),
          name: safe(f?.name || ''),
          roomId: chatValid(CHAT_UUID, f?.roomId) ? f.roomId : ''
        }))
      : [];
    if (op === 'forget') return {friends};
    chatCheck(Array.isArray(doc.rooms) && doc.rooms.length <= 256 + 32);
    return {rooms:doc.rooms.map(brief), friends};
  }
  if (op === 'invite') {
    const code = typeof doc.code === 'string' && /^WROOM1\.[A-Za-z0-9_.-]{16,4096}$/.test(doc.code) ? doc.code : '';
    return {invite: {code, expiresAt: Number(doc.expiresAt || 0), permanent: Boolean(doc.permanent)}};
  }
  if (op === 'revoke') return {revoked: true};
  if (op === 'leave') return {left: doc.left !== false};
  if (op === 'join' && doc.room) {
    const joinedRoom = brief(doc.room);
    return {room: {...joinedRoom, messages: [], tasks: []}};
  }
  const room = brief(doc.room);
  chatCheck(op === 'create' || room.id === roomId);
  const {messages, tasks} = doc.room;
  chatCheck(Array.isArray(messages) && messages.length <= 100);
  room.messages = messages.map(m => ({role:safe(m.role), text:safe(m.text), author:safe(m.author), at:Number(m.at)}));
  room.tasks = [];
  if (room.humanCount === 1 && !room.everMulti && !room.joined) {
    chatCheck(Array.isArray(tasks) && tasks.length <= 30);
    room.tasks = tasks.map(t => {
      chatCheck(chatValid(CHAT_UUID, t.id));
      return {id:t.id, title:safe(t.title), permission:safe(t.permission), status:safe(t.status), summary:safe(t.summary),
        artifact:t.status === 'ready' ? safe(t.artifact) : '', at:Number(t.at)};
    });
  }
  return {room};
}

function privateChatPath(route) {
  try { return /(?:^|\/)(?:rooms|desktop-chat)(?:\/|$)/i.test(decodeURIComponent(route.split('?')[0]).replaceAll('\\','/')); }
  catch { return true; }
}

function proxyToLocalPort(req, res, port, targetPath, { bearerToken = '' } = {}) {
  if (privateChatPath(targetPath)) return sendJson(res,403,{ok:false,error:'仅限本机聊天专用入口'});
  if (libraryOnlyRoute(targetPath) && (req.socket.remoteAddress !== '127.0.0.1' ||
      req.socket.localAddress !== '127.0.0.1' || (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) ||
      Object.keys(req.headers).some(k=>/^(?:forwarded|x-forwarded-.*|x-real-ip|via)$/i.test(k)))) {
    return sendJson(res,403,{ok:false,error:'仅限本机扩展库'});
  }
  return new Promise((resolve) => {
    const headers = { ...req.headers, host: `127.0.0.1:${port}` };
    delete headers['x-whale-room-owner'];
    if (headers.cookie?.includes('whale_room_')) delete headers.cookie;
    if (bearerToken) {
      headers['authorization'] = `Bearer ${bearerToken}`;
      headers['x-console-token'] = bearerToken;
    } else {
      delete headers['authorization'];
    }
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
    this.supervisor.vault = this.vault;
    this.archive = new HealthArchiveEngine(path.join(this.supervisor.paths.stateDir, 'health-archive.json'));
    this.modelLibrary = new ModelLibraryStore({ whaleHome: this.supervisor.paths.home, vault: this.vault });
    this.extensionLibrary = new ExtensionLibrary(this.supervisor.paths.home, this.repoRoot);
    this.peerBotCache = new Map(); // peerId -> { updatedAt, bots }（离线设备保留上次缓存摘要）
    this.llmGateway = new LocalOpenAiGateway({
      stateDir: this.supervisor.paths.stateDir,
      supervisor: this.supervisor,
      controllerPool: options.controllerPool || null,
      deployManager: options.deployManager || null,
      peerBotCache: this.peerBotCache
    });
    this.daemonToken = this.vault.getOrCreateToken('daemon:token');
    this.chatSessions = new Map();
    this.webDistDir = options.webDistDir || path.join(this.repoRoot, 'linux', 'web-ui', 'dist');
    this.p2pHost = options.p2pHost || null;
    this.controllerPool = options.controllerPool || null;
    this.backupInterop = options.backupInterop || null;
    this.updater = options.updater || null;
    this.deployManager = options.deployManager || null;
    this.server = null;
    this.startedAt = Date.now();
  }

  /** 读取机器人 config.json 里可选的 server.token，供本地/P2P 代理透传（避免配置了控制台令牌时被剥离导致 401）。 */
  _readBotAgentToken(bot) {
    try {
      if (!bot) return '';
      const cfgFile = path.join(this.supervisor.botPaths(bot).dataDir, 'config.json');
      if (!fs.existsSync(cfgFile)) return '';
      const parsed = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      return String(parsed?.server?.token || '').trim();
    } catch {
      return '';
    }
  }

  attachP2P({ p2pHost, controllerPool } = {}) {
    if (p2pHost) this.p2pHost = p2pHost;
    if (controllerPool) {
      this.controllerPool = controllerPool;
      this.llmGateway?.attachRuntime?.({ controllerPool, deployManager: this.deployManager, peerBotCache: this.peerBotCache });
      this._startPeerAutoReconnect();
    }
  }

  /**
   * 已配对远端设备在守护进程重启后自动重连。
   *
   * 之前 p2p-peers.json 里的设备只是"台账记录"：进程一重启，连接池里的 active 表就是空的，
   * 界面上只剩本机（用户看到的就是"之前配对了，现在又只剩本机了"）。
   * 这里在挂载连接池后做一次静默重连，之后每 60s 补一次掉线节点，指数退避避免反复打点。
   */
  _startPeerAutoReconnect() {
    const pool = this.controllerPool;
    if (!pool || this._peerReconnectTimer) return;
    const RETRY_BASE_MS = 60_000;
    const RETRY_MAX_MS = 15 * 60_000;
    const state = new Map(); // peerId -> { attempts, nextAt, lastError }

    const tick = async () => {
      let peers = [];
      try { peers = pool.listPeers(); } catch { return; }
      const now = Date.now();
      for (const p of peers) {
        if (p.connected) {
          state.delete(p.peerId);
          continue;
        }
        const st = state.get(p.peerId) || { attempts: 0, nextAt: 0, lastError: '' };
        if (now < st.nextAt) continue;
        try {
          await pool.connectPeer(p.peerId);
          state.delete(p.peerId);
          this.archive.recordEvent({
            code: 'P2P_PEER_RECONNECTED',
            platform: 'p2p',
            botId: 'local',
            message: `${p.name || p.peerId} 自动重连成功`
          });
        } catch (err) {
          const attempts = st.attempts + 1;
          const delay = Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_MAX_MS);
          state.set(p.peerId, { attempts, nextAt: Date.now() + delay, lastError: err?.message || String(err) });
        }
      }
    };

    this._peerReconnectState = state;
    this._peerReconnectTick = tick;
    // 启动 8s 后先试一次（等 P2P host 与网络就绪），之后每 60s 巡检。
    this._peerReconnectKick = setTimeout(() => { this._peerReconnectKick = null; tick().catch(() => {}); }, 8000);
    if (this._peerReconnectKick.unref) this._peerReconnectKick.unref();
    this._peerReconnectTimer = setInterval(() => { tick().catch(() => {}); }, RETRY_BASE_MS);
    if (this._peerReconnectTimer.unref) this._peerReconnectTimer.unref();
  }

  _stopPeerAutoReconnect() {
    if (this._peerReconnectKick) {
      clearTimeout(this._peerReconnectKick);
      this._peerReconnectKick = null;
    }
    if (this._peerReconnectTimer) {
      clearInterval(this._peerReconnectTimer);
      this._peerReconnectTimer = null;
    }
    this._peerReconnectTick = null;
  }

  /** 接收来自桌面设置的镜像/代理配置（Q14：proxyUrl 仅用于外网模型/更新下载，绝不注入 QQ 长连接与本地回环）。 */
  applyNetworkSettings(settings = {}) {
    this.networkSettings = { ...(this.networkSettings || {}), ...settings };
    if (this.modelLibrary && typeof this.modelLibrary.updatePreferences === 'function') {
      const prefPatch = {};
      if (typeof settings.hfMirror === 'string') {
        prefPatch.customMirror = settings.hfMirror.trim();
        if (settings.hfMirror.includes('hf-mirror.com')) prefPatch.mirrorPreference = 'hf-mirror';
        else if (settings.hfMirror.trim()) prefPatch.mirrorPreference = 'custom';
      }
      if (typeof settings.modelScopeEnabled === 'boolean') {
        prefPatch.modelScopeEnabled = settings.modelScopeEnabled;
      }
      if (typeof settings.proxyUrl === 'string') {
        prefPatch.proxyUrl = settings.proxyUrl.trim();
      }
      try { this.modelLibrary.updatePreferences(prefPatch); } catch {}
    }
    if (this.updater && typeof this.updater.setNetworkOptions === 'function') {
      try { this.updater.setNetworkOptions(this.networkSettings); } catch {}
    }
  }

  attachM3({ backupInterop, updater } = {}) {
    if (backupInterop) this.backupInterop = backupInterop;
    if (updater) this.updater = updater;
  }

  attachDeployManager(deployManager) {
    this.deployManager = deployManager;
  }

  _handleSupervisorEvent(ev) {
    if (ev.type === 'qq-terminal-stop') {
      this.archive.recordEvent({
        botId: ev.botId,
        platform: 'qq',
        code: 'QQ_PROCESS_STOPPED_AWAITING_USER',
        message: `qq intentional terminal stop code=${ev.code}`
      });
      return;
    }
    if (ev.type === 'qq-handoff') {
      return;
    }
    if (ev.type === 'process-exit' && ev.code && ev.code !== 0) {
      const plat = ev.role === 'bili' ? 'bilibili' : (ev.role === 'qq' ? 'qq' : (ev.role === 'douyin' ? 'douyin' : 'agent'));
      this.archive.recordEvent({
        botId: ev.botId,
        platform: plat,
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

  _readRepoVersion(fallback = '1.4.0') {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(this.repoRoot, 'package.json'), 'utf8'));
      if (pkg?.version) return String(pkg.version).trim();
    } catch {}
    return fallback;
  }

  hostInfo() {
    const reg = this.supervisor.loadRegistry();
    const hostOs = process.platform === 'win32' ? 'windows' : (process.platform === 'linux' ? 'linux' : process.platform);
    return {
      ok: true,
      id: this.p2pHost?.identity?.deviceId || 'local',
      name: this.p2pHost?.deviceName || `${os.hostname()} (${hostOs === 'windows' ? 'Windows' : 'Linux'})`,
      os: hostOs,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      version: this._readRepoVersion('1.4.0'),
      whaleHome: this.supervisor.paths.home,
      host: this.host,
      port: this.port,
      p2pPort: this.p2pHost?.listenPort || this.p2pPort,
      p2pListening: Boolean(this.p2pHost?.listening),
      requireToken: this.requireToken,
      uptimeMs: Date.now() - this.startedAt,
      keepAliveMode: reg.keepAliveMode || 'limited',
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

  async _desktopChat(req, res) {
    const deny = (code = 403) => sendJson(res, code, {ok:false, error:'请在本机重新核验聊天授权'});
    const headers = req.headers;
    const host = `127.0.0.1:${this.port}`;
    const approving = req.url === CHAT_PATH + '/approve';
    if (this.host !== '127.0.0.1' || req.socket.remoteAddress !== '127.0.0.1' || req.socket.localAddress !== '127.0.0.1'
        || req.socket.localPort !== this.port || headers.host !== host || req.method !== 'POST'
        || (!approving && req.url !== CHAT_PATH) || !/^application\/json(?:;|$)/i.test(headers['content-type'] || '')
        || Object.keys(headers).some(k => /^(?:forwarded|x-forwarded-.*|x-real-ip|via|x-whale-room-owner)$/i.test(k))) return deny();
    if (approving ? ('origin' in headers || 'sec-fetch-site' in headers || 'cookie' in headers)
      : (headers.origin !== `http://${host}` || headers['sec-fetch-site'] !== 'same-origin' || headers['x-whale-chat'] !== 'desktop')) return deny();
    let body;
    try { body = JSON.parse((await readBody(req, 64 << 10)).toString('utf8')); } catch { return deny(400); }
    if (!chatValid(CHAT_ID, body?.botId)) return deny(400);
    const {botId, op, challenge} = body;
    const cookieName = 'whale_room_' + botId;
    const cookies = (headers.cookie || '').split(/;\s*/).filter(s => s.startsWith(cookieName + '='));
    const sid = cookies.length === 1 ? cookies[0].slice(cookieName.length + 1) : '';
    const cookie = (value, age) => res.setHeader('Set-Cookie', `${cookieName}=${value}; Path=${CHAT_PATH}; HttpOnly; SameSite=Strict; Max-Age=${age}`);
    const sessions = this.chatSessions;
    for (const [id, s] of sessions) if (s.until <= Date.now()) sessions.delete(id);
    const session = sessions.get(challenge);
    const begin = !approving && op === 'begin';
    if (!begin && (!session || session.botId !== botId || (!approving && session.sid !== sid))) return deny();
    if (!approving && op === 'lock') {
      sessions.delete(challenge); cookie('', 0);
      return sendJson(res,200,{ok:true});
    }
    if (!begin && !approving && !session.approved) return sendJson(res, 428, {ok:false,error:'等待本机终端确认'});
    const sup = this.supervisor;
    const current = () => {
      const proc = sup.procs.get(`${botId}:agent`);
      chatCheck(proc?.pid && Number.isFinite(proc.startedAt) && sup._isRunning(botId, 'agent'));
      const target = chatTarget(sup.paths.home, botId, proc.startedAt);
      if (!begin) chatCheck(session === sessions.get(challenge) && session.until > Date.now() && proc === session.proc &&
        session.scope === target.scope && session.coreId === target.coreId && session.port === target.port);
      return {target, proc};
    };
    try {
      const {target, proc} = current();
      if (begin) {
        for (const [id, s] of sessions) if (s.sid === sid && s.botId === botId) sessions.delete(id);
        if (sessions.size >= 64) return deny(429);
        const code = crypto.randomBytes(16).toString('hex');
        const next = {sid:crypto.randomBytes(32).toString('hex'), botId, coreId:target.coreId, scope:target.scope,
          port:target.port, proc, approved:false, until:Date.now() + 120000};
        sessions.set(code, next); cookie(next.sid, 1020);
        return sendJson(res,200,{ok:true,challenge:code});
      }
      if (approving) {
        if (session.approved || !chatValid(CHAT_KEY, body.proof) || !crypto.timingSafeEqual(
          Buffer.from(body.proof), Buffer.from(chatProof(target, challenge, this.port)))) return deny();
        session.approved = true;
        session.until = Date.now() + 900000;
        return sendJson(res,200,{ok:true});
      }
      let operation;
      try { operation = chatOperation(body); } catch { return deny(400); }
      const [suffix, payload] = operation;
      const agent = new http.Agent({keepAlive:true, maxSockets:1});
      try {
        const health = await chatHttp(target.port, '/healthz', null, {agent});
        chatCheck(health.doc?.ok === true && health.doc.roomScopeId === target.scope && health.socket && !health.socket.destroyed);
        const {target:fresh} = current();
        chatCheck(!res.destroyed && fresh.key === target.key && fresh.token === target.token);
        const signed = {'x-whale-room-owner':target.key};
        if (target.token) signed['x-console-token'] = target.token;
        const result = await chatHttp(target.port, '/api/rooms' + suffix, payload && {...payload, scopeId:target.scope},
          {agent, socket:health.socket, headers:signed, limit:8 << 20, timeout:payload ? 90000 : 6000});
        const {target:last} = current();
        chatCheck(last.key === target.key && last.token === target.token);
        if (result.status !== 200) return deny([400,403,404,409,429].includes(result.status) ? result.status : 502);
        return sendJson(res,200,{ok:true, expiresAt:session.until, ...chatDisplay(result.doc, last, op, body.roomId)});
      } finally { agent.destroy(); }
    } catch {
      if (session && !approving) sessions.delete(challenge);
      return deny(412);
    }
  }

  _libraryClient(req) {
    const h = req.headers;
    return this.host === '127.0.0.1' && req.socket.remoteAddress === '127.0.0.1' && req.socket.localAddress === '127.0.0.1'
      && req.socket.localPort === this.port && [`127.0.0.1:${this.port}`,`localhost:${this.port}`].includes(h.host)
      && h['x-whale-library'] === 'desktop' && h['sec-fetch-site'] === 'same-origin'
      && ((!h.origin && req.method === 'GET') || h.origin === `http://${h.host}`)
      && !Object.keys(h).some(k=>/^(?:forwarded|x-forwarded-.*|x-real-ip|via)$/i.test(k));
  }

  async _extensionLibrary(req, res) {
    const fail = (code,error) => sendJson(res,code,{ok:false,error});
    if (req.url !== '/api/extension-library?peerId=local' || !['GET','POST'].includes(req.method) || !this._libraryClient(req)) {
      return fail(403,'仅支持直接打开本机控制台管理扩展库');
    }
    try {
      if (req.method === 'GET') return sendJson(res,200,this.extensionLibrary.read());
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return fail(400,'扩展库请求格式无效');
      let body;
      try { body=JSON.parse((await readBody(req,16384)).toString('utf8')); } catch { return fail(400,'扩展库请求格式无效'); }
      return sendJson(res,200,await this.changeDeviceExtension(body, () => res.destroyed));
    } catch (e) {
      if (e instanceof LibraryError) return fail(e.status,e.message);
      return fail(500,'无法读写设备扩展库，请检查随附市场目录和设备数据目录');
    }
  }

  // [layer: shell-linux] Both trusted entry points verify the same bot, core,
  // process generation and socket on the device that owns the library.
  async changeDeviceExtension(body, disconnected = () => false) {
      const sup = this.supervisor;
      let binding;
      const callAgent = async (botId,coreId,route,payload) => {
        const verify = () => {
          const proc = sup.procs.get(`${botId}:agent`);
          chatCheck(!disconnected() && proc?.pid && Number.isFinite(proc.startedAt) && sup._isRunning(botId,'agent'));
          // Extension selection must work without any room data or room grants.
          const target = localCoreTarget(sup.paths.home,botId,proc.startedAt);
          chatCheck(target.coreId === coreId);
          binding ??= {...target,proc};
          chatCheck(proc === binding.proc && target.port === binding.port && target.scope === binding.scope && target.token === binding.token);
        };
        const agent = new http.Agent({keepAlive:true,maxSockets:1});
        try {
          verify();
          const health = await chatHttp(binding.port,'/healthz',null,{agent});
          chatCheck(health.doc?.ok === true && health.doc.consoleRunId === binding.scope && health.socket && !health.socket.destroyed);
          verify();
          const result = await chatHttp(binding.port,route,payload,{
            agent,socket:health.socket,limit:4<<20,timeout:90000,
            headers:binding.token ? {'x-console-token':binding.token} : {}
          });
          verify();
          if (result.status !== 200 || !result.doc || result.doc.ok === false) {
            throw new LibraryError('运行端未接受请求，请核对版本、索引、同名项与授权状态',409);
          }
          return result.doc;
        } catch (e) {
          if (e instanceof LibraryError) throw e;
          throw new LibraryError('未能核验本机核心或操作回执。请检查实例并刷新已装列表，未自动重试。',412);
        } finally { agent.destroy(); }
      };
      return this.extensionLibrary.change(body,callAgent);
  }

  async _callPeerRpc(peerId, method, params, timeoutMs) {
    if (!peerId) throw new Error('未指定目标设备');
    if (peerId === 'local') {
      if (!this.p2pHost) throw new Error('本机分发器未启动');
      return this.p2pHost.dispatchLocalRpc(method, params);
    }
    if (peerId === 'local-wsl2') {
      const port = this.deployManager?.wslBridge?.port;
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('WSL 2 未连接');
      const r = await fetch(`http://127.0.0.1:${port}/api/peers/local/rpc`, {
        method:'POST', redirect:'error', signal:AbortSignal.timeout(timeoutMs),
        headers:{'Content-Type':'application/json'},body:JSON.stringify({method,params})
      });
      const result = await r.json();
      if (!r.ok || result?.ok !== true) throw new Error('WSL 2 未确认操作');
      return result.result;
    }
    if (!this.controllerPool) throw new Error('远端控制器未启动');
    return this.controllerPool.callRpc(peerId, method, params, timeoutMs);
  }

  async _remoteExtensionLibrary(req,res,peerId) {
    const fail = (status,error) => sendJson(res,status,{ok:false,error});
    if (!this._libraryClient(req)) return fail(403,'请从本机控制台操作已配对设备的扩展库');
    if (peerId === 'local' || peerId === 'local-wsl2' || !peerId) return fail(400,'请选择已配对的远端设备，或在目标本机管理扩展库');
    const write = req.method === 'POST';
    let body = {};
    if (write) {
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return fail(400,'请求格式无效');
      try { body = JSON.parse((await readBody(req,16384)).toString('utf8')); } catch { return fail(400,'请求格式无效'); }
      if (!body || body.confirm !== true || body.peerId != null || typeof body.revision !== 'string' || !body.revision) return fail(400,'请刷新目标扩展库并确认操作');
    }
    try {
      const out = await this._callPeerRpc(peerId,write ? 'extensionLibrary.change' : 'extensionLibrary.get',body,body.op === 'apply' ? 120000 : 25000);
      if (out?.ok !== true) return fail(409,'远端未确认，请检查目标版本和扩展库状态');
      if (body.op === 'apply') {
        if (!body.botId || out.botId !== body.botId || out.id !== body.id || out.kind !== body.kind) return fail(502,'目标回执不匹配，请先核对已装列表');
        return sendJson(res,200,{ok:true,peerId,botId:out.botId,id:out.id,kind:out.kind});
      }
      if (!Array.isArray(out.catalog) || !Array.isArray(out.items) || typeof out.revision !== 'string' || !out.revision) return fail(502,'远端扩展库回执不完整');
      return sendJson(res,200,{ok:true,peerId,revision:out.revision,catalog:out.catalog,items:out.items,supportsApply:out.supportsApply === true});
    } catch {
      return fail(502,'远端操作未确认，请检查连接、配对与版本并刷新状态；未自动重试');
    }
  }

  async _handleApi(req, res, urlObj) {
    const p = urlObj.pathname;
    const method = req.method || 'GET';

    // The CLI endpoint ONLY accepts a one-use local proof; it never returns room data.
    if (p === CHAT_PATH + '/approve') return this._desktopChat(req, res);
    // 鉴权（非回环暴露强制 Bearer Token）
    if (!this._checkAuth(req, urlObj)) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized: valid Bearer token required for non-loopback access' });
    }

    try {
      if (p === CHAT_PATH) return await this._desktopChat(req, res);
      if ('x-whale-room-owner' in req.headers) return sendJson(res,403,{ok:false,error:'仅限本机聊天专用入口'});
      if (p === '/api/extension-library') return await this._extensionLibrary(req,res);
      const remoteExtMatch = p.match(/^\/api\/peers\/([^/]+)\/extension-library$/);
      if (remoteExtMatch && ['GET', 'POST'].includes(method)) {
        return await this._remoteExtensionLibrary(req, res, decodeURIComponent(remoteExtMatch[1]));
      }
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

      // 2. 保活模式、全局 QQ 运行模式与 systemd
      if (p === '/api/host/qq-mode' && method === 'GET') {
        const mode = this.supervisor.getQqRunMode();
        const env = detectOfficialElectronEnv({ whaleHome: this.supervisor.paths.home });
        return sendJson(res, 200, { ok: true, mode, modes: QQ_RUN_MODES, env });
      }
      if (p === '/api/host/qq-mode' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = this.supervisor.setQqRunMode(body.mode);
        const cfgFile = path.join(this.supervisor.paths.stateDir, 'desktop-settings.json');
        try {
          let cur = {};
          if (fs.existsSync(cfgFile)) cur = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) || {};
          cur.qqRunMode = result.mode;
          fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
          fs.writeFileSync(cfgFile, JSON.stringify(cur, null, 2) + '\n', 'utf8');
        } catch {}
        const env = detectOfficialElectronEnv({ whaleHome: this.supervisor.paths.home });
        return sendJson(res, 200, { ok: true, mode: result.mode, meta: result.meta, env });
      }
      if (p === '/api/host/shutdown' && method === 'POST') {
        const remoteIp = String(req.socket?.remoteAddress || '');
        const isLoopback = remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
        if (!isLoopback) {
          return sendJson(res, 403, { ok: false, error: 'Shutdown endpoint is loopback-only' });
        }
        sendJson(res, 200, { ok: true, shuttingDown: true });
        setTimeout(async () => {
          try { await this.supervisor.stopAll(); } catch {}
          try { await this.stop?.(); } catch {}
          process.exit(0);
        }, 120).unref?.();
        return;
      }
      if (p === '/api/host/keepalive' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = this.supervisor.setKeepAliveMode(body.mode);
        return sendJson(res, 200, { ok: true, keepAliveMode: result.mode, legacyModeMigrated: result.legacyMigrated });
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
          if (role === 'qq' || role === 'all') {
            out.qq = this.supervisor.startQq(botId, {
              staggerDelayMs: Number(body.staggerDelayMs || 0),
              autoStagger: body.autoStagger !== false
            });
          }
          if (role === 'bili' || (role === 'all' && this.supervisor.getBot(botId)?.platforms?.some(p=>p==='bili' || p==='bilibili'))) {
            out.bili = await this.supervisor.startBili(botId, {bindingId:body.bindingId});
            if (out.bili?.ok === false) return sendJson(res,409,{ok:false,error:out.bili.error || 'B 站未启动',started:out});
          }
          return sendJson(res, 200, { ok: true, started: out, bot: this.supervisor.getBotStatus(botId) });
        }
        if (sub === 'stop' && method === 'POST') {
          const body = await readJsonBody(req);
          const role = body.role || 'all';
          if (role === 'all') await this.supervisor.stopBot(botId);
          else if (role === 'bili') await this.supervisor.stopBili(botId,body.bindingId);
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
          if (action === 'manual_quick_login') {
            const resQuick = await this.supervisor.requestManualLogin(botId, { kind: 'quick', force: Boolean(body.force) });
            return sendJson(res, 200, { ...resQuick, sent: true, action, bot: this.supervisor.getBotStatus(botId) });
          }
          if (action === 'request_qr' || (action === 'force_relogin' && body.mode === 'qr')) {
            const resQr = await this.supervisor.requestManualLogin(botId, { kind: 'qr', force: action === 'force_relogin' || body.force === true });
            return sendJson(res, 200, { ...resQr, sent: true, action, bot: this.supervisor.getBotStatus(botId) });
          }
          const sent = await this.supervisor.sendQqCommand(botId, { ...body, action });
          return sendJson(res, 200, { ok: true, sent, action, bot: this.supervisor.getBotStatus(botId) });
        }
        if (sub === 'qq/quick-login' && method === 'POST') {
          const body = await readJsonBody(req);
          const resQuick = await this.supervisor.requestManualLogin(botId, { kind: 'quick', force: Boolean(body.force) });
          return sendJson(res, 200, { ...resQuick, bot: this.supervisor.getBotStatus(botId) });
        }
        if (sub === 'qq/request-qr' && method === 'POST') {
          const body = await readJsonBody(req);
          const resQr = await this.supervisor.requestManualLogin(botId, { kind: 'qr', force: Boolean(body.force) });
          return sendJson(res, 200, { ...resQr, bot: this.supervisor.getBotStatus(botId) });
        }
        if (sub === 'network-proxy' && method === 'GET') {
          const bot = this.supervisor.getBot(botId);
          if (!bot) return sendJson(res, 404, { ok: false, error: `Bot not found: ${botId}` });
          const bp = this.supervisor.botPaths(bot);
          let netCfg = { proxyEnabled: false, proxyUrl: '' };
          try {
            const cfgFile = path.join(bp.dataDir, 'config.json');
            if (fs.existsSync(cfgFile)) {
              const raw = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
              netCfg = {
                proxyEnabled: Boolean(raw?.network?.proxyEnabled),
                proxyUrl: String(raw?.network?.proxyUrl || '')
              };
            }
          } catch {}
          let egress = null;
          try {
            const ef = path.join(bp.stateDir, 'egress.json');
            if (fs.existsSync(ef)) egress = JSON.parse(fs.readFileSync(ef, 'utf8'));
          } catch {}
          let parsedMeta = { protocol: 'http:', host: '', port: '', username: '', hasPassword: false };
          if (netCfg.proxyUrl) {
            try {
              const u = new URL(netCfg.proxyUrl);
              parsedMeta = {
                protocol: u.protocol,
                host: u.hostname,
                port: u.port || '',
                username: decodeURIComponent(u.username || ''),
                hasPassword: Boolean(u.password)
              };
            } catch {}
          }
          return sendJson(res, 200, {
            ok: true,
            botId,
            network: {
              proxyEnabled: netCfg.proxyEnabled,
              proxyUrlMasked: maskProxyUrl(netCfg.proxyUrl),
              ...parsedMeta
            },
            egress
          });
        }
        if (sub === 'network-proxy' && method === 'POST') {
          const bot = this.supervisor.getBot(botId);
          if (!bot) return sendJson(res, 404, { ok: false, error: `Bot not found: ${botId}` });
          const body = await readJsonBody(req);
          const bp = this.supervisor.botPaths(bot);
          const cfgFile = path.join(bp.dataDir, 'config.json');
          fs.mkdirSync(bp.dataDir, { recursive: true });
          let cfg = {};
          try { if (fs.existsSync(cfgFile)) cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) || {}; } catch {}
          const prevUrl = String(cfg?.network?.proxyUrl || '');
          let nextUrl = '';
          if (typeof body.proxyUrl === 'string' && body.proxyUrl.trim()) {
            nextUrl = normalizeProxyUrl(body.proxyUrl.trim());
            if (!nextUrl) return sendJson(res, 400, { ok: false, error: '代理地址格式无效，支持 http://、https://、socks5://、socks5h://' });
          } else if (body.host && String(body.host).trim()) {
            const proto = ['http:', 'https:', 'socks5:', 'socks5h:'].includes(String(body.protocol || 'http:'))
              ? String(body.protocol || 'http:')
              : 'http:';
            const host = String(body.host).trim();
            const port = String(body.port || '').replace(/[^\d]/g, '');
            const user = String(body.username || '').trim();
            let pass = typeof body.password === 'string' ? body.password : '';
            if (!pass && body.keepExistingPassword && prevUrl) {
              try { pass = decodeURIComponent(new URL(prevUrl).password || ''); } catch {}
            }
            const auth = user ? `${encodeURIComponent(user)}${pass ? `:${encodeURIComponent(pass)}` : ''}@` : '';
            nextUrl = normalizeProxyUrl(`${proto}//${auth}${host}${port ? `:${port}` : ''}`);
            if (!nextUrl) return sendJson(res, 400, { ok: false, error: '代理主机或端口无效' });
          }
          const proxyEnabled = Boolean(body.proxyEnabled && nextUrl);
          cfg.network = { ...(cfg.network || {}), proxyEnabled, proxyUrl: nextUrl };
          const tmp = `${cfgFile}.${process.pid}.tmp`;
          fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
          fs.renameSync(tmp, cfgFile);
          return sendJson(res, 200, {
            ok: true,
            botId,
            network: { proxyEnabled, proxyUrlMasked: maskProxyUrl(nextUrl) }
          });
        }
        if (sub === 'network-proxy/test' && method === 'POST') {
          const bot = this.supervisor.getBot(botId);
          if (!bot) return sendJson(res, 404, { ok: false, error: `Bot not found: ${botId}` });
          const body = await readJsonBody(req);
          const bp = this.supervisor.botPaths(bot);
          let testUrl = '';
          if (typeof body.proxyUrl === 'string' && body.proxyUrl.trim()) {
            testUrl = normalizeProxyUrl(body.proxyUrl.trim());
          } else if (body.host && String(body.host).trim()) {
            const proto = ['http:', 'https:', 'socks5:', 'socks5h:'].includes(String(body.protocol || 'http:'))
              ? String(body.protocol || 'http:')
              : 'http:';
            const host = String(body.host).trim();
            const port = String(body.port || '').replace(/[^\d]/g, '');
            const user = String(body.username || '').trim();
            let pass = typeof body.password === 'string' ? body.password : '';
            if (!pass && body.keepExistingPassword) {
              try {
                const cfg = JSON.parse(fs.readFileSync(path.join(bp.dataDir, 'config.json'), 'utf8'));
                pass = decodeURIComponent(new URL(cfg?.network?.proxyUrl || '').password || '');
              } catch {}
            }
            const auth = user ? `${encodeURIComponent(user)}${pass ? `:${encodeURIComponent(pass)}` : ''}@` : '';
            testUrl = normalizeProxyUrl(`${proto}//${auth}${host}${port ? `:${port}` : ''}`);
          } else {
            try {
              const cfg = JSON.parse(fs.readFileSync(path.join(bp.dataDir, 'config.json'), 'utf8'));
              if (cfg?.network?.proxyEnabled) testUrl = normalizeProxyUrl(cfg.network.proxyUrl || '');
            } catch {}
          }
          const t0 = Date.now();
          const fn = createProxiedFetch({ proxyUrl: testUrl });
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), 8000);
          try {
            const r = await fn('https://api.ipify.org?format=json', { method: 'GET', signal: ac.signal });
            if (!r?.ok) throw new Error(`HTTP ${r?.status || 0}`);
            const j = await r.json();
            return sendJson(res, 200, {
              ok: true,
              ip: String(j?.ip || ''),
              rttMs: Date.now() - t0,
              viaProxy: Boolean(testUrl),
              proxyMasked: maskProxyUrl(testUrl)
            });
          } catch (err) {
            return sendJson(res, 200, {
              ok: false,
              error: err?.message || String(err),
              rttMs: Date.now() - t0,
              viaProxy: Boolean(testUrl)
            });
          } finally {
            clearTimeout(timer);
          }
        }
        if (sub.startsWith('split-gui/')) {
          const bot = this.supervisor.getBot(botId);
          if (!bot) return sendJson(res, 404, { ok: false, error: `Bot not found: ${botId}` });
          const helperPort = Number(bot.botPort || 3001) + 200;
          const subPath = '/' + sub.slice('split-gui/'.length);
          return await proxyToLocalPort(req, res, helperPort, subPath + (urlObj.search || ''));
        }
      }

      // 5. 健康档案、全链路人话监测遥测与诊断导出
      if (p === '/api/host/monitor/telemetry' && method === 'GET') {
        const botId = urlObj.searchParams.get('botId') || undefined;
        const limit = Math.max(10, Math.min(300, Number(urlObj.searchParams.get('limit')) || 120));
        return sendJson(res, 200, { ok: true, ...this.collectMonitorTelemetry({ botId, limit }) });
      }
      if (p === '/api/host/health-archive' && method === 'GET') {
        const botId = urlObj.searchParams.get('botId') || '';
        const rangeDays = Math.max(1, Math.min(30, Number(urlObj.searchParams.get('rangeDays')) || 7));
        const hours = Number(urlObj.searchParams.get('hours')) === 168 ? 168 : 24;
        const report = this.archive.loadUnifiedReport({
          botStatuses: this.supervisor.listBots(),
          rangeDays,
          botId,
          hours
        });
        return sendJson(res, 200, { ok: true, ...report });
      }
      if (p === '/api/host/health-archive/annotate' && method === 'POST') {
        const body = await readJsonBody(req);
        const bot = body.botId ? this.supervisor.getBot(body.botId) : this.supervisor.getBot();
        const healthDir = bot ? this.supervisor.getBotStatus(bot.id).paths.healthDir : '';
        const ev = this.archive.annotateEvent(body.eventId || body.incidentKey, body.labelId || body.label, body.note, {
          healthDir,
          loginSegmentId: body.loginSegmentId || '',
          platform: body.platform || 'qq',
          code: body.code || ''
        });
        return sendJson(res, 200, { ok: true, event: ev });
      }
      if (p === '/api/host/health-archive/export' && method === 'GET') {
        const allBots = this.supervisor.listBots();
        const logs = {};
        const agentSnapshots = {};
        for (const b of allBots) {
          const keyPrefix = allBots.length > 1 ? `${b.id}:` : '';
          logs[`${keyPrefix}agent`] = this.supervisor.getLogs(b.id, 'agent', 200);
          logs[`${keyPrefix}qq`] = this.supervisor.getLogs(b.id, 'qq', 200);
          logs[`${keyPrefix}bilibili`] = this.supervisor.getLogs(b.id, 'bili', 120);
          logs[`${keyPrefix}douyin`] = this.supervisor.getLogs(b.id, 'douyin', 120);
          const snap = { status: null, incidents: null, configSummary: null };
          try {
            const cfgFile = path.join(this.supervisor.botPaths(b).dataDir, 'config.json');
            if (fs.existsSync(cfgFile)) {
              const c = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
              snap.configSummary = {
                runtimeMode: c?.runtime?.mode || '',
                model: c?.api?.model || '',
                provider: c?.api?.provider || '',
                baseUrl: c?.api?.baseUrl || '',
                hasApiKey: Boolean(c?.api?.apiKey || (c?.api?.provider && c?.providerKeys?.[c.api.provider])),
                hasOnebotToken: Boolean(c?.onebot?.accessToken || c?.onebot?.httpAccessToken),
                allowGroupsCount: Array.isArray(c?.allow?.groups) ? c.allow.groups.length : 0,
                allowPrivateCount: Array.isArray(c?.allow?.private) ? c.allow.private.length : 0
              };
            }
          } catch {}
          if (b.agentPort) {
            const tok = this._readBotAgentToken(b);
            const headers = { Accept: 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) };
            try {
              const r = await fetch(`http://127.0.0.1:${b.agentPort}/api/status`, { headers, signal: AbortSignal.timeout(2500) });
              if (r.ok) snap.status = await r.json();
            } catch {}
            try {
              const r = await fetch(`http://127.0.0.1:${b.agentPort}/api/incidents`, { headers, signal: AbortSignal.timeout(2500) });
              if (r.ok) snap.incidents = await r.json();
            } catch {}
          }
          agentSnapshots[b.id] = snap;
        }
        const unifiedReport = this.archive.loadUnifiedReport({
          botStatuses: allBots,
          rangeDays: 7,
          hours: 24
        });
        const bundle = this.archive.exportDesensitizedBundle({
          doctor: runLinuxDoctor({ whaleHome: this.supervisor.paths.home, repoRoot: this.repoRoot, nativeDir: this.supervisor.nativeDir }),
          bots: allBots,
          agentSnapshots,
          logs,
          unifiedReport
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
          coreVersion: this.supervisor._detectCoreVersion?.() || '1.3.2',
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
      if (p === '/api/deploy/local-wsl2/stop' && method === 'POST') {
        if (!this.deployManager) return sendJson(res, 501, { ok: false, error: 'Deploy manager not attached' });
        const body = await readJsonBody(req);
        const out = await this.deployManager.stopLocalWsl2(body);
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
        // 若从本控制台模型库挑选了主模型，自动解析出 baseUrl / apiKey / model（Q3-2：本控制台建的机器人用本控制台模型库）
        let resolvedBaseUrl = String(body.baseUrl || '').trim();
        let resolvedApiKey = String(body.apiKey || '').trim();
        let resolvedModel = String(body.model || '').trim();
        let modelAssignments = {};
        if (body.modelChannelId && body.modelId) {
          const patch = this.modelLibrary.resolveSelectionPatch('chat', {
            channelId: body.modelChannelId,
            modelId: body.modelId
          });
          if (patch?.api) {
            resolvedBaseUrl = patch.api.baseUrl || resolvedBaseUrl;
            resolvedApiKey = patch.api.apiKey || resolvedApiKey;
            resolvedModel = patch.api.model || resolvedModel;
            modelAssignments = { ...modelAssignments, ...(patch.modelAssignments || {}) };
          }
        }
        const effectiveBody = {
          ...body,
          baseUrl: resolvedBaseUrl,
          apiKey: resolvedApiKey,
          model: resolvedModel,
          modelAssignments
        };
        // 若目标为免配对本机 WSL 2，直接走本机回环转发至 WSL 2 Daemon 执行创建
        if (targetPeerId === 'local-wsl2' && this.deployManager) {
          const wslPort = this.deployManager.wslBridge.port;
          const forwardPayload = JSON.stringify({ ...effectiveBody, targetPeerId: 'local' });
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
          const botName = String(effectiveBody.name || '我的新机器人').trim();
          const platforms = Array.isArray(effectiveBody.platforms) ? effectiveBody.platforms : ['qq'];
          const createRes = await this.controllerPool.callRpc(targetPeerId, 'bots.create', {
            name: botName,
            persona: String(effectiveBody.roleText || ''),
            platforms
          }, 15000);
          if (createRes?.ok === false) {
            return sendJson(res, 400, { ok: false, error: createRes.error || '远端创建机器人失败' });
          }
          const createdId = createRes.botId || createRes.activeBotId || createRes.bot?.id || '';
          const presetId = String(effectiveBody.behaviorPreset || 'daily-balanced').trim() || 'daily-balanced';
          const allowGroups = Array.isArray(effectiveBody.allowGroups)
            ? effectiveBody.allowGroups.map((x) => String(x).trim()).filter((x) => /^\d{5,15}$/.test(x))
            : [];
          const allowPrivate = Array.isArray(effectiveBody.allowPrivate)
            ? effectiveBody.allowPrivate.map((x) => String(x).trim()).filter((x) => /^\d{5,15}$/.test(x))
            : [];
          let configWarning = '';
          try {
            const loaded = await this.controllerPool.callRpc(targetPeerId, 'config.load', { botId: createdId }, 10000);
            let curCfg = loaded?.config || (loaded?.json ? JSON.parse(loaded.json) : {});
            try {
              curCfg = applyBehaviorPreset(curCfg, presetId, Array.isArray(effectiveBody.customPresets) ? effectiveBody.customPresets : []);
            } catch {
              curCfg = applyBehaviorPreset(curCfg, 'daily-balanced', []);
            }
            curCfg.persona = { ...(curCfg.persona || {}), botName, roleText: String(effectiveBody.roleText || curCfg.persona?.roleText || '') };
            curCfg.allow = {
              ...(curCfg.allow || {}),
              groups: [...new Set([...(Array.isArray(curCfg.allow?.groups) ? curCfg.allow.groups : []), ...allowGroups])],
              private: [...new Set([...(Array.isArray(curCfg.allow?.private) ? curCfg.allow.private : []), ...allowPrivate])]
            };
            if (effectiveBody.baseUrl || effectiveBody.apiKey || effectiveBody.model) {
              curCfg.llm = {
                ...(curCfg.llm || {}),
                provider: String(effectiveBody.provider || 'openai-compatible'),
                baseUrl: String(effectiveBody.baseUrl || curCfg.llm?.baseUrl || ''),
                apiKey: String(effectiveBody.apiKey || curCfg.llm?.apiKey || ''),
                model: String(effectiveBody.model || curCfg.llm?.model || '')
              };
              curCfg.api = {
                ...(curCfg.api || {}),
                baseUrl: String(effectiveBody.baseUrl || curCfg.api?.baseUrl || ''),
                apiKey: String(effectiveBody.apiKey || curCfg.api?.apiKey || ''),
                model: String(effectiveBody.model || curCfg.api?.model || '')
              };
            }
            if (Object.keys(modelAssignments).length) {
              curCfg.modelAssignments = { ...(curCfg.modelAssignments || {}), ...modelAssignments };
            }
            await this.controllerPool.callRpc(targetPeerId, 'config.save', {
              botId: createdId,
              config: curCfg,
              json: JSON.stringify(curCfg, null, 2)
            }, 10000);
          } catch (cfgErr) {
            configWarning = `远端配置写入未完全成功：${cfgErr?.message || cfgErr}`;
          }
          if (effectiveBody.autoStartAgent !== false) {
            try { await this.controllerPool.callRpc(targetPeerId, 'bots.start', { botId: createdId }, 10000); } catch {}
          }
          if (this.deployManager) this.deployManager.markOnboarded();
          return sendJson(res, 200, {
            ok: true,
            bot: createRes.bot || { id: createdId, name: botName },
            ...(configWarning ? { warning: configWarning } : {})
          });
        }
        const botName = String(effectiveBody.name || '我的新机器人').trim();
        const platforms = Array.isArray(effectiveBody.platforms) ? effectiveBody.platforms : ['qq'];
        const presetId = String(effectiveBody.behaviorPreset || 'daily-balanced').trim() || 'daily-balanced';
        const txId = `tx_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
        const allowGroups = Array.isArray(effectiveBody.allowGroups)
          ? effectiveBody.allowGroups.map((x) => String(x).trim()).filter((x) => /^\d{5,15}$/.test(x))
          : [];
        const allowPrivate = Array.isArray(effectiveBody.allowPrivate)
          ? effectiveBody.allowPrivate.map((x) => String(x).trim()).filter((x) => /^\d{5,15}$/.test(x))
          : [];
        const bot = this.supervisor.createBot({ name: botName, platforms });
        this.supervisor.setActiveBot(bot.id);
        const bp = this.supervisor.botPaths(bot);
        const cfgFile = path.join(bp.dataDir, 'config.json');
        let baseCfg = {
          runtime: { mode: 'active', paused: false },
          persona: {
            botName,
            templateId: String(effectiveBody.personaId || ''),
            roleText: String(effectiveBody.roleText || '你是一个自然、真诚、友善的聊天伙伴。')
          },
          allow: { groups: allowGroups, private: allowPrivate },
          api: {
            baseUrl: String(effectiveBody.baseUrl || ''),
            apiKey: String(effectiveBody.apiKey || ''),
            model: String(effectiveBody.model || '')
          },
          llm: {
            provider: String(effectiveBody.provider || 'openai-compatible'),
            baseUrl: String(effectiveBody.baseUrl || ''),
            apiKey: String(effectiveBody.apiKey || ''),
            model: String(effectiveBody.model || '')
          },
          modelAssignments
        };
        try {
          baseCfg = applyBehaviorPreset(baseCfg, presetId, Array.isArray(effectiveBody.customPresets) ? effectiveBody.customPresets : []);
        } catch {
          baseCfg = applyBehaviorPreset(baseCfg, 'daily-friend', []);
        }
        const cfg = baseCfg;
        fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
        const stagingTmp = `${cfgFile}.staging-${txId}`;
        fs.writeFileSync(stagingTmp, JSON.stringify(cfg, null, 2), 'utf8');
        fs.renameSync(stagingTmp, cfgFile);
        let started = null;
        let qqStarted = null;
        if (effectiveBody.autoStartAgent !== false) {
          try { started = this.supervisor.startAgent(bot.id); } catch {}
        }
        if (effectiveBody.autoStartProtocol === true && platforms.includes('qq')) {
          try { qqStarted = this.supervisor.startQq(bot.id); } catch {}
        }
        if (this.deployManager) this.deployManager.markOnboarded();
        return sendJson(res, 200, { ok: true, txId, bot: this.supervisor.getBotStatus(bot.id), started, qqStarted });
      }

      // 6a-2. 向导事务回滚（中途放弃创建时干净移除刚创建的半成品机器人）
      if (p === '/api/wizard/rollback' && method === 'POST') {
        const body = await readJsonBody(req);
        const botId = String(body?.botId || '').trim();
        if (!botId) return sendJson(res, 400, { ok: false, error: 'botId 不能为空' });
        try {
          try { await this.supervisor.stopBot?.(botId); } catch {}
          const deleted = this.supervisor.deleteBot ? await this.supervisor.deleteBot(botId) : false;
          return sendJson(res, 200, { ok: true, botId, deleted: Boolean(deleted) });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      // 6a-3. 轻重置机器人行为参数（保留登录态、模型库、API Key、白名单与人设）
      const resetMatch = /^\/api\/bots\/([^/]+)\/reset$/.exec(p);
      if (resetMatch && method === 'POST') {
        const botId = decodeURIComponent(resetMatch[1]);
        const body = await readJsonBody(req);
        const presetId = String(body?.presetId || 'daily-balanced').trim();
        const bot = this.supervisor.getBot?.(botId);
        if (!bot) return sendJson(res, 404, { ok: false, error: '未找到该机器人' });
        try {
          const bp = this.supervisor.botPaths(bot);
          const cfgFile = path.join(bp.dataDir, 'config.json');
          const curCfg = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, 'utf8')) : {};
          const nextCfg = applyBehaviorPreset(curCfg, presetId, []);
          fs.writeFileSync(cfgFile, JSON.stringify(nextCfg, null, 2), 'utf8');
          let reloaded = false;
          if (bot.agentPort) {
            try {
              const tok = this._readBotAgentToken(bot);
              const r = await fetch(`http://127.0.0.1:${bot.agentPort}/api/config/reload`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
                body: '{}',
                signal: AbortSignal.timeout(4000)
              });
              reloaded = r.ok;
            } catch {}
          }
          return sendJson(res, 200, { ok: true, botId, presetId, reloaded });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      // 6a-4. Docker/Linux 首启 QQ 自动安装异常状态（供 Web UI 顶栏告警展示）
      if (p === '/api/qq-install-status' && method === 'GET') {
        const errFile = path.join(this.supervisor.paths.home, '.qq-install-error.json');
        let installError = null;
        try {
          if (fs.existsSync(errFile)) installError = JSON.parse(fs.readFileSync(errFile, 'utf8'));
        } catch {}
        return sendJson(res, 200, { ok: true, hasError: Boolean(installError), error: installError });
      }

      // 6b. 行为场景预设与内置 9 款角色卡目录（供桌面端向导与配置页统一消费）
      if (p === '/api/host/presets' && method === 'GET') {
        let personas = [];
        try {
          const pMod = await import('../../input/agent-app/src/personas.js');
          const list = typeof pMod.listBuiltinPersonas === 'function'
            ? pMod.listBuiltinPersonas()
            : (Array.isArray(pMod.BUILTIN_PERSONAS) ? pMod.BUILTIN_PERSONAS : Object.values(pMod.PERSONAS || {}));
          personas = (list || []).map((x) => ({
            id: String(x.id || ''),
            name: String(x.name || x.label || x.id || ''),
            tagline: String(x.tagline || x.desc || x.summary || ''),
            roleText: String(x.roleText || x.prompt || ''),
            behaviorProfile: String(x.behaviorProfile || 'card'),
          })).filter((x) => x.id);
        } catch {}
        return sendJson(res, 200, { ok: true, presets: BUILTIN_BEHAVIOR_PRESETS, personas });
      }
      if (p === '/api/host/presets/export' && method === 'POST') {
        const body = await readJsonBody(req);
        try {
          const exported = exportSanitizedPreset(body?.config || {}, {
            id: body?.id,
            name: body?.name,
            description: body?.description,
          });
          return sendJson(res, 200, { ok: true, preset: exported });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }
      if (p === '/api/host/presets/import' && method === 'POST') {
        const body = await readJsonBody(req);
        try {
          const preset = sanitizeImportedPreset(body?.preset ?? body?.json ?? body);
          return sendJson(res, 200, { ok: true, preset });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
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
        if (sub.startsWith('console/') && privateChatPath(sub)) return sendJson(res,403,{ok:false,error:'仅限本机聊天专用入口'});
        if (peerId !== 'local' && sub.startsWith('console/') && libraryOnlyRoute(sub)) return sendJson(res,403,{ok:false,error:'仅限本机扩展库'});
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
            return await proxyToLocalPort(req, res, wslPort, '/api/peers/local/backup-export' + (urlObj.search || ''));
          }
          if (sub === 'backup-restore' && method === 'POST') {
            return await proxyToLocalPort(req, res, wslPort, '/api/peers/local/backup-restore' + (urlObj.search || ''));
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
          if (String(body.method).startsWith('extensionLibrary.')) return sendJson(res,403,{ok:false,error:'请使用设备扩展库专用入口'});
          if (['dash.get','dash.post','console_http'].includes(body.method)) {
            const params = typeof body.params === 'string' ? JSON.parse(body.params || '{}') : body.params;
            if (libraryOnlyRoute(params?.path || '')) return sendJson(res,403,{ok:false,error:'仅限本机扩展库'});
          }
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
          const targets = urlObj.searchParams.getAll('botId');
          if (targets.length > 1 || (targets.length && !targets[0].trim())) return sendJson(res,400,{ok:false,error:'Invalid bot selection'});
          if (peerId === 'local') {
            const botId = urlObj.searchParams.get('botId') || undefined;
            const bot = this.supervisor.getBot(botId);
            if (!bot) return sendJson(res, 404, { ok: false, error: 'No active local bot' });
            return await proxyToLocalPort(req, res, bot.agentPort, consoleSubPath, { bearerToken: this._readBotAgentToken(bot) });
          }
          if (!this.controllerPool) return sendJson(res, 501, { ok: false, error: 'P2P controller pool not attached' });
          const rawBody = ['GET', 'HEAD'].includes(method) ? '' : (await readBody(req)).toString('utf8');
          const rpcRes = await this.controllerPool.callRpc(peerId, 'console_http', {
            ...(targets.length ? {botId:targets[0]} : {}),
            method,
            path: consoleSubPath,
            body: rawBody
          }, 25000);
          const status = Number(rpcRes?.status || 200);
          res.writeHead(status, { 'Content-Type': rpcRes?.contentType || 'application/json; charset=utf-8' });
          return res.end(typeof rpcRes?.body === 'string' ? rpcRes.body : JSON.stringify(rpcRes?.body ?? rpcRes));
        }
      }

      // 8. 多设备分类模型库、跨设备全部机器人聚合与全景版本更新中心 API
      if (p.startsWith('/api/model-library')) {
        const targetPeerId = String(urlObj.searchParams.get('peerId') || 'local');
        const callLibRpc = async (rpcMethod, params = {}) => {
          if (targetPeerId === 'local') {
            return await this._dispatchLocalModelLibrary(rpcMethod, params);
          }
          if (targetPeerId === 'local-wsl2' && this.deployManager) {
            const wslPort = this.deployManager.wslBridge.port;
            const r = await fetch(`http://127.0.0.1:${wslPort}/api/peers/local/rpc`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ method: rpcMethod, params })
            });
            const data = await r.json();
            if (!r.ok || data.ok === false) throw new Error(data.error || `HTTP ${r.status}`);
            return data.result;
          }
          if (!this.controllerPool) throw new Error('P2P controller pool not attached');
          return await this.controllerPool.callRpc(targetPeerId, rpcMethod, params, 20000);
        };

        if (p === '/api/model-library' && method === 'GET') {
          const lib = await callLibRpc('modelLibrary.get', {});
          return sendJson(res, 200, { ok: true, peerId: targetPeerId, library: lib });
        }
        if (p === '/api/model-library/preferences' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await callLibRpc('modelLibrary.preferences', body);
          return sendJson(res, 200, { ok: true, ...out });
        }
        if (p === '/api/model-library/channel' && method === 'POST') {
          const body = await readJsonBody(req);
          const channel = await callLibRpc('modelLibrary.upsertChannel', body);
          return sendJson(res, 200, { ok: true, channel });
        }
        const chDel = p.match(/^\/api\/model-library\/channel\/([^/]+)$/);
        if (chDel && method === 'DELETE') {
          const out = await callLibRpc('modelLibrary.deleteChannel', { id: decodeURIComponent(chDel[1]) });
          return sendJson(res, 200, { ok: true, ...out });
        }
        if (p === '/api/model-library/probe-local' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await callLibRpc('modelLibrary.probeLocal', body);
          return sendJson(res, 200, { ok: true, ...out });
        }
        if (p === '/api/model-library/fetch-models' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await callLibRpc('modelLibrary.fetchModels', body);
          return sendJson(res, 200, { ok: true, ...out });
        }
        if (p === '/api/model-library/test' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await callLibRpc('modelLibrary.testModel', body);
          return sendJson(res, 200, { ok: true, ...out });
        }
        if (p === '/api/model-library/local-catalog' && method === 'GET') {
          const catalog = await callLibRpc('modelLibrary.localCatalog', {});
          return sendJson(res, 200, { ok: true, catalog });
        }
        if (p === '/api/model-library/local-download' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await callLibRpc('modelLibrary.downloadLocal', body);
          return sendJson(res, 200, { ok: true, ...out });
        }
        if (p === '/api/model-library/downloads' && method === 'GET') {
          const downloads = await callLibRpc('modelLibrary.downloads', {});
          return sendJson(res, 200, { ok: true, downloads });
        }
        const localDel = p.match(/^\/api\/model-library\/local-model\/([^/]+)$/);
        if (localDel && method === 'DELETE') {
          const out = await callLibRpc('modelLibrary.deleteLocal', { modelId: decodeURIComponent(localDel[1]) });
          return sendJson(res, 200, { ok: true, ...out });
        }
        if (p === '/api/model-library/resolve-patch' && method === 'POST') {
          const body = await readJsonBody(req);
          const patch = await callLibRpc('modelLibrary.resolvePatch', body);
          return sendJson(res, 200, { ok: true, patch });
        }
        if (p === '/api/model-library/migrate-from-bot' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await callLibRpc('modelLibrary.migrateFromBot', body);
          return sendJson(res, 200, { ok: true, ...out });
        }
        if (p === '/api/model-library/export' && method === 'GET') {
          const includeKeys = urlObj.searchParams.get('includeKeys') === '1';
          const payload = await callLibRpc('modelLibrary.exportSync', { includeKeys });
          return sendJson(res, 200, { ok: true, payload });
        }
        if (p === '/api/model-library/import' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await callLibRpc('modelLibrary.applySync', {
            payload: body.payload || body,
            mode: body.mode || 'merge',
            includeKeys: body.includeKeys !== false
          });
          return sendJson(res, 200, { ok: true, ...out });
        }
        if (p === '/api/model-library/sync' && method === 'POST') {
          const body = await readJsonBody(req);
          const fromPeer = String(body.fromPeerId || 'local');
          const toPeer = String(body.toPeerId || 'local');
          if (fromPeer === toPeer) return sendJson(res, 400, { ok: false, error: '来源设备与目标设备不能相同' });
          const invokeOn = async (pid, rpcMethod, params) => {
            if (pid === 'local') return await this._dispatchLocalModelLibrary(rpcMethod, params);
            if (pid === 'local-wsl2' && this.deployManager) {
              const wslPort = this.deployManager.wslBridge.port;
              const r = await fetch(`http://127.0.0.1:${wslPort}/api/peers/local/rpc`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ method: rpcMethod, params })
              });
              const d = await r.json();
              if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
              return d.result;
            }
            if (!this.controllerPool) throw new Error('P2P controller pool not attached');
            return await this.controllerPool.callRpc(pid, rpcMethod, params, 20000);
          };
          const payload = await invokeOn(fromPeer, 'modelLibrary.exportSync', {
            channelIds: Array.isArray(body.channelIds) ? body.channelIds : null,
            includeKeys: body.includeKeys !== false,
            loopbackReplacementHost: String(body.loopbackReplacementHost || ''),
            skipLoopback: Boolean(body.skipLoopback)
          });
          const applied = await invokeOn(toPeer, 'modelLibrary.applySync', {
            payload,
            mode: body.mode === 'replace' ? 'replace' : 'merge',
            includeKeys: body.includeKeys !== false
          });
          return sendJson(res, 200, { ok: true, fromPeer, toPeer, skippedLoopback: payload.skippedLoopback || [], ...applied });
        }
      }

      if (p === '/api/bots/all' && method === 'GET') {
        const hostOs = process.platform === 'win32' ? 'windows' : (process.platform === 'linux' ? 'linux' : process.platform);
        const peersList = [
          { peerId: 'local', name: `${os.hostname()}（本机${hostOs === 'windows' ? ' Windows' : ' Linux'}）`, os: hostOs, connected: true, isLocal: true, controlMode: 'local' }
        ];
        if (this.deployManager) {
          const wslPeer = await this.deployManager.getLocalWsl2Peer();
          if (wslPeer) peersList.push(wslPeer);
        }
        if (this.controllerPool) {
          for (const rp of this.controllerPool.listPeers()) {
            peersList.push({ ...rp, controlMode: 'remote-p2p', isLocal: false });
          }
        }
        const aggregated = [];
        await Promise.all(peersList.map(async (peer) => {
          if (!peer.connected) {
            const cached = this.peerBotCache.get(peer.peerId);
            if (cached?.bots?.length) {
              for (const b of cached.bots) {
                aggregated.push({ ...b, peerId: peer.peerId, peerName: peer.name, peerOs: peer.os, peerConnected: false, cachedAt: cached.updatedAt });
              }
            }
            return;
          }
          try {
            let snap;
            if (peer.peerId === 'local') {
              snap = this.p2pHost ? await this.p2pHost.dispatchLocalRpc('system.snapshot', {}) : { bots: this.supervisor.listBots() };
            } else if (peer.peerId === 'local-wsl2' && this.deployManager) {
              const r = await fetch(`http://127.0.0.1:${this.deployManager.wslBridge.port}/api/peers/local/rpc`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method: 'system.snapshot', params: {} })
              });
              const d = await r.json();
              snap = d?.result || {};
            } else if (this.controllerPool) {
              snap = await this.controllerPool.callRpc(peer.peerId, 'system.snapshot', {}, 8000);
            }
            const botsList = Array.isArray(snap?.bots) && snap.bots.length
              ? snap.bots
              : (() => { try { return JSON.parse(snap?.botsJson || '{}')?.bots || []; } catch { return []; } })();
            let snapRaw = {};
            try { if (snap?.botStateJson) snapRaw = JSON.parse(snap.botStateJson); } catch {}
            const activeId = snap?.activeBotId || botsList[0]?.id || '';
            const evalQq = (botObj, isActive) => {
              const qqRt = botObj?.runtime?.qq;
              const raw = qqRt?.raw || (isActive ? snapRaw : null) || qqRt || {};
              const phase = String(raw.phase || raw.state || (isActive ? (snap?.qqPhase || snap?.phase || '') : '') || '').trim();
              const uin = String(raw.uin || qqRt?.uin || (isActive ? (snap?.loginUin || snap?.uin || '') : '') || '').trim();
              const hasRunningFlag = typeof qqRt?.running === 'boolean' || (isActive && typeof snap?.botRunning === 'boolean');
              const qqRunning = typeof qqRt?.running === 'boolean' ? qqRt.running : (isActive ? Boolean(snap?.botRunning) : false);
              const ageMs = typeof qqRt?.snapshotAgeMs === 'number'
                ? qqRt.snapshotAgeMs
                : (isActive && typeof snap?.botStateAgeMs === 'number' ? snap.botStateAgeMs : -1);
              const snapshotStale = Boolean(qqRt?.snapshotStale) || (ageMs > 120_000);
              const confirmedEnd = ['kicked-offline', 'token-expired', 'waiting-manual-login'].includes(phase);
              const msfLow = String(raw.msfStatus ?? '').trim().toLowerCase();
              const msfDown = ['2', 'disconnected', 'kdisconnected', 'login-disconnected'].includes(msfLow);
              const ssoCnt = Number(raw.health?.sso?.ticketErrorCount || 0);
              const lastMsfErr = String(raw.lastMsfError || '').trim();
              const ssoBad = ssoCnt >= 3 || (ssoCnt === 0 && lastMsfErr === '-10003') || Boolean(qqRt?.ssoTicketInvalid);
              const anom = raw.health?.anomaly || {};
              const offReason = String(raw.offlineReason || '').trim();
              const anomBad = Boolean(
                anom.postWakeSilentSuspected || Number(anom.outboundFailCount || 0) >= 2 || Number(anom.msfZeroHeldMs || 0) >= 60_000
                || offReason.startsWith('post_wake_') || offReason.startsWith('outbound_fail_') || offReason.startsWith('msf_zero_')
                || qqRt?.anomalyDegraded
              );
              const onlinePhases = new Set(['onebot-ready', 'agent-started', 'agent-running']);
              const initPhases = new Set(['starting', 'authenticated', 'initializing-session', 'starting-session', 'waiting-session-ready', 'session-ready']);
              const alive = !hasRunningFlag || qqRunning;
              const online = alive && !snapshotStale && Boolean(uin) && onlinePhases.has(phase) && !msfDown && !ssoBad && !anomBad;
              let badge = '未启动';
              let tone = 'warn';
              if (confirmedEnd) { badge = '已掉线'; tone = 'err'; }
              else if (hasRunningFlag && !qqRunning) { badge = '未启动'; tone = 'warn'; }
              else if (snapshotStale) { badge = '状态未知'; tone = 'warn'; }
              else if (online) { badge = `在线 (${uin})`; tone = 'ok'; }
              else if (initPhases.has(phase)) { badge = '初始化中'; tone = 'warn'; }
              else if (phase === 'qr-ready' || phase === 'scanned') { badge = phase === 'scanned' ? '已扫码待确认' : '待扫码'; tone = 'warn'; }
              else if (msfDown || ssoBad || anomBad || phase === 'degraded') { badge = '已掉线'; tone = 'err'; }
              else if (isActive && (snap?.botRunning || snap?.containerRunning) && !phase) { badge = '初始化中'; tone = 'warn'; }
              return { qqOnline: online, qqPhase: phase, qqUin: uin, qqBadge: badge, qqTone: tone, snapshotStale };
            };
            this.peerBotCache.set(peer.peerId, { updatedAt: Date.now(), bots: botsList });
            for (const b of botsList) {
              const isActive = b.id === activeId;
              const plats = Array.isArray(b.platforms) ? b.platforms : [];
              const hasQq = plats.includes('qq');
              const hasBili = plats.includes('bilibili') || plats.includes('bili');
              const hasDouyin = plats.includes('douyin');
              const qInfo = hasQq
                ? evalQq(b, isActive)
                : { qqOnline: false, qqPhase: '', qqUin: '', qqBadge: '', qqTone: 'warn' };
              let biliRunning = Boolean(b?.runtime?.bili?.running);
              let biliBadge = biliRunning ? '运行中' : '未启动';
              let biliTone = biliRunning ? 'ok' : 'warn';
              if (hasBili) {
                try {
                  const bs = await this._callPeerRpc(peer.peerId, 'bili.status', { botId: b.id, bindingId: b.runtime?.bili?.bindingId || 'initial-bilibili' }, 2500);
                  if (bs) {
                    biliRunning = Boolean(bs.running || bs.state === 'verified');
                    if (['expired','reauth_required','authorization_failed','invalid_configuration','error'].includes(bs.state)) {
                      biliBadge = bs.state === 'invalid_configuration' ? '启动配置不完整' : '需重新核验授权';
                      biliTone = 'err';
                    } else if (bs.state === 'verified' || bs.loggedIn === true) {
                      biliBadge = bs.uname ? `在线 (${bs.uname})` : '已验证';
                      biliTone = 'ok';
                    } else {
                      biliBadge = biliRunning ? '运行中 · 未确认登录' : '未确认登录';
                      biliTone = 'warn';
                    }
                  }
                } catch {}
              }
              let douyinVerified = false;
              let douyinSaved = false;
              let douyinBadge = '未登录';
              let douyinTone = 'warn';
              if (hasDouyin) {
                try {
                  const ds = await this._callPeerRpc(peer.peerId, 'douyin.summary', { botId: b.id }, 2500);
                  if (ds) {
                    douyinSaved = Boolean(ds.saved || ds.configured);
                    douyinVerified = Boolean(ds.verified || ds.state === 'verified');
                    if (douyinVerified) {
                      douyinBadge = ds.nickname ? `在线 (${ds.nickname})` : (ds.uid ? `已验证 (${ds.uid})` : '已验证');
                      douyinTone = 'ok';
                    } else if (ds.state === 'expired') {
                      douyinBadge = '凭证失效';
                      douyinTone = 'err';
                    } else if (douyinSaved) {
                      douyinBadge = '已存待核验';
                      douyinTone = 'warn';
                    }
                  }
                } catch {}
              }
              const agentRunning = Boolean(b?.runtime?.agent?.running);
              aggregated.push({
                ...b,
                peerId: peer.peerId,
                peerName: peer.name,
                peerOs: peer.os,
                peerConnected: true,
                peerControlMode: peer.controlMode,
                agentRunning,
                ...qInfo,
                biliRunning,
                biliBadge,
                biliTone,
                douyinSaved,
                douyinVerified,
                douyinBadge,
                douyinTone,
                keepAliveScore: snap?.keepAliveScore ?? 100
              });
            }
          } catch {
            const cached = this.peerBotCache.get(peer.peerId);
            if (cached?.bots?.length) {
              for (const b of cached.bots) {
                aggregated.push({ ...b, peerId: peer.peerId, peerName: peer.name, peerOs: peer.os, peerConnected: false, cachedAt: cached.updatedAt });
              }
            }
          }
        }));
        return sendJson(res, 200, { ok: true, bots: aggregated, peerCount: peersList.length });
      }

      if (p === '/api/updates/overview' && method === 'GET') {
        const items = [];
        // 1) 本机桌面端自身 + 本机核心（走 D297 desktop 隔离渠道）
        try {
          const localUpd = this.updater ? await this.updater.checkUpdates() : { ok: false, error: 'Updater not mounted' };
          items.push({
            peerId: 'local',
            name: `${os.hostname()}（本机）`,
            os: process.platform === 'win32' ? 'windows' : 'linux',
            isLocal: true,
            connected: true,
            ...localUpd
          });
        } catch (err) {
          items.push({ peerId: 'local', name: `${os.hostname()}（本机）`, os: process.platform === 'win32' ? 'windows' : 'linux', isLocal: true, connected: true, ok: false, error: err?.message || String(err) });
        }
        // 1.5) 本机 WSL 2 节点（若已挂载部署管理器）
        if (this.deployManager?.wslBridge?.port) {
          try {
            const wslPort = this.deployManager.wslBridge.port;
            const wr = await fetch(`http://127.0.0.1:${wslPort}/api/peers/local/rpc`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ method: 'version.status', params: {} }),
              signal: AbortSignal.timeout(8000)
            });
            const wj = await wr.json();
            items.push({
              peerId: 'local-wsl2',
              name: '本机 WSL 2',
              os: 'linux',
              isLocal: true,
              connected: Boolean(wr.ok),
              ...(wj?.result || {})
            });
          } catch {
            items.push({ peerId: 'local-wsl2', name: '本机 WSL 2', os: 'linux', isLocal: true, connected: false, ok: false, error: 'WSL 2 节点未启动' });
          }
        }
        // 2) 全部已连接远端设备（各走自身端隔离索引）
        const remotes = this.controllerPool ? this.controllerPool.listPeers() : [];
        await Promise.all(remotes.map(async (rp) => {
          if (!rp.connected) {
            items.push({ peerId: rp.peerId, name: rp.name, os: rp.os, isLocal: false, connected: false, ok: false, error: '设备当前离线' });
            return;
          }
          try {
            const upd = await this.controllerPool.callRpc(rp.peerId, 'version.status', {}, 12000);
            items.push({ peerId: rp.peerId, name: rp.name, os: rp.os, isLocal: false, connected: true, ...upd });
          } catch (err) {
            items.push({ peerId: rp.peerId, name: rp.name, os: rp.os, isLocal: false, connected: true, ok: false, error: err?.message || String(err) });
          }
        }));
        return sendJson(res, 200, { ok: true, checkedAt: Date.now(), items });
      }

      // 9. 直连代理本机 agent-app 262 条 Headless JSON/SSE API
      if (p === '/api/desktop/settings' && method === 'GET') {
        const cfgFile = path.join(this.supervisor.paths.stateDir, 'desktop-settings.json');
        let cur = {};
        try { if (fs.existsSync(cfgFile)) cur = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) || {}; } catch {}
        return sendJson(res, 200, { ok: true, settings: cur });
      }
      if (p === '/api/desktop/settings' && method === 'POST') {
        const patch = await readJsonBody(req);
        const cfgFile = path.join(this.supervisor.paths.stateDir, 'desktop-settings.json');
        let cur = {};
        try { if (fs.existsSync(cfgFile)) cur = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) || {}; } catch {}
        const next = { ...cur, ...(patch && typeof patch === 'object' ? patch : {}) };
        if (typeof next.qqRunMode === 'string' && ['native-wrapper', 'split-gui', 'official-electron'].includes(next.qqRunMode)) {
          try { this.supervisor.setQqRunMode(next.qqRunMode); } catch {}
        }
        fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
        fs.writeFileSync(cfgFile, JSON.stringify(next, null, 2) + '\n', 'utf8');
        return sendJson(res, 200, { ok: true, settings: next });
      }

      // 9.5 自定义壁纸（静图/GIF/视频 Range 流 + FFmpeg 智能转 WebM）与自定义字体管理
      const uiAssetsDir = path.join(this.supervisor.paths.home, 'ui-assets');
      const inspectUiAssets = () => {
        const bgExts = ['.mp4', '.webm', '.gif', '.webp', '.png', '.jpg', '.jpeg'];
        let bg = null;
        for (const ext of bgExts) {
          const fp = path.join(uiAssetsDir, `background${ext}`);
          if (fs.existsSync(fp)) {
            const st = fs.statSync(fp);
            const kind = (ext === '.mp4' || ext === '.webm') ? 'video' : (ext === '.gif' ? 'gif' : 'image');
            bg = { file: fp, ext, kind, mime: MIME_TYPES[ext] || 'application/octet-stream', bytes: st.size, updatedAt: Math.round(st.mtimeMs) };
            break;
          }
        }
        const fontExts = ['.woff2', '.ttf', '.otf', '.woff'];
        let customFont = null;
        for (const ext of fontExts) {
          const fp = path.join(uiAssetsDir, `custom-font${ext}`);
          if (fs.existsSync(fp)) {
            const st = fs.statSync(fp);
            customFont = { file: fp, ext, mime: MIME_TYPES[ext] || 'font/ttf', bytes: st.size, updatedAt: Math.round(st.mtimeMs) };
            break;
          }
        }
        const downloadedFonts = [];
        const dlDir = path.join(uiAssetsDir, 'fonts');
        if (fs.existsSync(dlDir)) {
          for (const f of fs.readdirSync(dlDir)) {
            const m = f.match(/^([a-z0-9-]+)\.(woff2|ttf|otf)$/i);
            if (m) downloadedFonts.push(m[1]);
          }
        }
        return { bg, customFont, downloadedFonts };
      };

      if (p === '/api/ui/appearance' && method === 'GET') {
        const info = inspectUiAssets();
        return sendJson(res, 200, {
          ok: true,
          background: info.bg ? { hasBackground: true, kind: info.bg.kind, ext: info.bg.ext, mime: info.bg.mime, bytes: info.bg.bytes, updatedAt: info.bg.updatedAt } : { hasBackground: false },
          customFont: info.customFont ? { hasCustomFont: true, ext: info.customFont.ext, bytes: info.customFont.bytes, updatedAt: info.customFont.updatedAt } : { hasCustomFont: false },
          downloadedFonts: info.downloadedFonts
        });
      }

      if (p === '/api/ui/background/media' && (method === 'GET' || method === 'HEAD')) {
        const info = inspectUiAssets();
        if (!info.bg) return sendJson(res, 404, { ok: false, error: 'No custom background' });
        return serveFileWithRange(req, res, info.bg.file, info.bg.mime);
      }

      if (p === '/api/ui/background' && method === 'DELETE') {
        if (fs.existsSync(uiAssetsDir)) {
          for (const f of fs.readdirSync(uiAssetsDir)) {
            if (f.startsWith('background.')) try { fs.unlinkSync(path.join(uiAssetsDir, f)); } catch {}
          }
        }
        return sendJson(res, 200, { ok: true, background: { hasBackground: false } });
      }

      if (p === '/api/ui/background' && method === 'POST') {
        const ALLOWED_BG = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.mp4', '.webm']);
        fs.mkdirSync(uiAssetsDir, { recursive: true });
        const clearOldBg = () => {
          for (const f of fs.readdirSync(uiAssetsDir)) {
            if (f.startsWith('background.')) try { fs.unlinkSync(path.join(uiAssetsDir, f)); } catch {}
          }
        };
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (ct.includes('application/json')) {
          const body = await readJsonBody(req);
          const srcPath = String(body.filePath || '').trim();
          if (!srcPath || !fs.existsSync(srcPath)) return sendJson(res, 400, { ok: false, error: '源文件不存在' });
          const ext = path.extname(srcPath).toLowerCase();
          if (!ALLOWED_BG.has(ext)) return sendJson(res, 400, { ok: false, error: `不支持的背景格式：${ext}` });
          const st = fs.statSync(srcPath);
          if (st.size > 200 * 1024 * 1024) return sendJson(res, 413, { ok: false, error: '背景文件不能超过 200 MB' });
          clearOldBg();
          const dst = path.join(uiAssetsDir, `background${ext}`);
          fs.copyFileSync(srcPath, dst);
        } else {
          const rawExt = String(urlObj.searchParams.get('ext') || '').toLowerCase();
          const ext = rawExt.startsWith('.') ? rawExt : `.${rawExt}`;
          if (!ALLOWED_BG.has(ext)) return sendJson(res, 400, { ok: false, error: `不支持的背景格式：${ext}` });
          const tmp = path.join(uiAssetsDir, `.bg-upload-${Date.now()}${ext}`);
          await new Promise((resolve, reject) => {
            let received = 0;
            const MAX_BG = 200 * 1024 * 1024;
            const ws = fs.createWriteStream(tmp);
            req.on('data', (chunk) => {
              received += chunk.length;
              if (received > MAX_BG) {
                ws.destroy();
                try { fs.unlinkSync(tmp); } catch {}
                reject(new Error('背景文件不能超过 200 MB'));
              }
            });
            req.pipe(ws);
            ws.on('finish', resolve);
            ws.on('error', reject);
            req.on('error', reject);
          });
          clearOldBg();
          fs.renameSync(tmp, path.join(uiAssetsDir, `background${ext}`));
        }
        const info = inspectUiAssets();
        return sendJson(res, 200, {
          ok: true,
          background: info.bg ? { hasBackground: true, kind: info.bg.kind, ext: info.bg.ext, mime: info.bg.mime, bytes: info.bg.bytes, updatedAt: info.bg.updatedAt } : { hasBackground: false }
        });
      }

      if (p === '/api/ui/background/transcode-webm' && method === 'POST') {
        const info = inspectUiAssets();
        if (!info.bg || info.bg.kind !== 'video') {
          return sendJson(res, 400, { ok: false, error: '当前没有可转码的视频背景' });
        }
        if (info.bg.ext === '.webm') {
          return sendJson(res, 200, { ok: true, alreadyWebm: true, background: { hasBackground: true, kind: 'video', ext: '.webm', mime: 'video/webm', bytes: info.bg.bytes, updatedAt: info.bg.updatedAt } });
        }
        const { spawn } = await import('node:child_process');
        const dstTmp = path.join(uiAssetsDir, `.bg-transcode-${Date.now()}.webm`);
        const dstFinal = path.join(uiAssetsDir, 'background.webm');
        const result = await new Promise((resolve) => {
          const child = spawn('ffmpeg', [
            '-y', '-i', info.bg.file,
            '-an', '-c:v', 'libvpx-vp9', '-crf', '34', '-b:v', '0', '-deadline', 'realtime', '-cpu-used', '6',
            '-vf', 'scale=min(1920\\,iw):-2',
            dstTmp
          ], { stdio: ['ignore', 'ignore', 'pipe'] });
          let stderr = '';
          child.stderr?.on('data', (c) => { stderr += c.toString().slice(-500); });
          child.on('error', (err) => resolve({ ok: false, noFfmpeg: err.code === 'ENOENT', error: err.message }));
          child.on('close', (code) => resolve({ ok: code === 0, code, stderr }));
        });
        if (!result.ok) {
          try { if (fs.existsSync(dstTmp)) fs.unlinkSync(dstTmp); } catch {}
          return sendJson(res, result.noFfmpeg ? 404 : 500, {
            ok: false,
            noFfmpeg: Boolean(result.noFfmpeg),
            error: result.noFfmpeg
              ? '未检测到本机 FFmpeg，Electron 内置解码器不支持该 MP4（H.264/HEVC）编码。建议将视频转为 WebM 格式，或安装 FFmpeg 后重试。'
              : `FFmpeg 转码 WebM 失败：${result.stderr || result.error || '未知错误'}`
          });
        }
        try { fs.unlinkSync(info.bg.file); } catch {}
        fs.renameSync(dstTmp, dstFinal);
        const after = inspectUiAssets();
        return sendJson(res, 200, {
          ok: true,
          transcoded: true,
          background: after.bg ? { hasBackground: true, kind: 'video', ext: '.webm', mime: 'video/webm', bytes: after.bg.bytes, updatedAt: after.bg.updatedAt } : { hasBackground: false }
        });
      }

      if (p === '/api/ui/font/file' && method === 'GET') {
        const fontId = String(urlObj.searchParams.get('id') || 'custom').replace(/[^a-z0-9-]/gi, '');
        if (fontId === 'custom') {
          const info = inspectUiAssets();
          if (!info.customFont) return sendJson(res, 404, { ok: false, error: 'No custom font' });
          return serveFileWithRange(req, res, info.customFont.file, info.customFont.mime);
        }
        const dlDir = path.join(uiAssetsDir, 'fonts');
        for (const ext of ['.woff2', '.ttf', '.otf']) {
          const fp = path.join(dlDir, `${fontId}${ext}`);
          if (fs.existsSync(fp)) return serveFileWithRange(req, res, fp, MIME_TYPES[ext] || 'font/ttf');
        }
        return sendJson(res, 404, { ok: false, error: `Font not downloaded: ${fontId}` });
      }

      if (p === '/api/ui/font' && method === 'DELETE') {
        if (fs.existsSync(uiAssetsDir)) {
          for (const f of fs.readdirSync(uiAssetsDir)) {
            if (f.startsWith('custom-font.')) try { fs.unlinkSync(path.join(uiAssetsDir, f)); } catch {}
          }
        }
        return sendJson(res, 200, { ok: true, customFont: { hasCustomFont: false } });
      }

      if (p === '/api/ui/font' && method === 'POST') {
        const ALLOWED_FONT = new Set(['.ttf', '.otf', '.woff2', '.woff']);
        fs.mkdirSync(uiAssetsDir, { recursive: true });
        const clearOldFont = () => {
          for (const f of fs.readdirSync(uiAssetsDir)) {
            if (f.startsWith('custom-font.')) try { fs.unlinkSync(path.join(uiAssetsDir, f)); } catch {}
          }
        };
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (ct.includes('application/json')) {
          const body = await readJsonBody(req);
          const srcPath = String(body.filePath || '').trim();
          if (!srcPath || !fs.existsSync(srcPath)) return sendJson(res, 400, { ok: false, error: '字体文件不存在' });
          const ext = path.extname(srcPath).toLowerCase();
          if (!ALLOWED_FONT.has(ext)) return sendJson(res, 400, { ok: false, error: `不支持的字体格式：${ext}` });
          if (fs.statSync(srcPath).size > 50 * 1024 * 1024) return sendJson(res, 413, { ok: false, error: '字体文件不能超过 50 MB' });
          clearOldFont();
          fs.copyFileSync(srcPath, path.join(uiAssetsDir, `custom-font${ext}`));
        } else {
          const rawExt = String(urlObj.searchParams.get('ext') || '').toLowerCase();
          const ext = rawExt.startsWith('.') ? rawExt : `.${rawExt}`;
          if (!ALLOWED_FONT.has(ext)) return sendJson(res, 400, { ok: false, error: `不支持的字体格式：${ext}` });
          const tmp = path.join(uiAssetsDir, `.font-upload-${Date.now()}${ext}`);
          await new Promise((resolve, reject) => {
            let received = 0;
            const ws = fs.createWriteStream(tmp);
            req.on('data', (chunk) => {
              received += chunk.length;
              if (received > 50 * 1024 * 1024) { ws.destroy(); try { fs.unlinkSync(tmp); } catch {} reject(new Error('字体文件不能超过 50 MB')); }
            });
            req.pipe(ws);
            ws.on('finish', resolve);
            ws.on('error', reject);
          });
          clearOldFont();
          fs.renameSync(tmp, path.join(uiAssetsDir, `custom-font${ext}`));
        }
        const info = inspectUiAssets();
        return sendJson(res, 200, { ok: true, customFont: info.customFont ? { hasCustomFont: true, ext: info.customFont.ext, bytes: info.customFont.bytes, updatedAt: info.customFont.updatedAt } : { hasCustomFont: false } });
      }
      if (p === '/api/llm-gateway' && method === 'GET') {
        return sendJson(res, 200, { ok: true, gateway: this.llmGateway.status() });
      }
      if (p === '/api/llm-gateway' && method === 'POST') {
        const body = await readJsonBody(req);
        const status = await this.llmGateway.configure(body);
        return sendJson(res, 200, { ok: true, gateway: status });
      }

      if (p.startsWith('/api/console/')) {
        const targets = urlObj.searchParams.getAll('botId');
        if (targets.length > 1 || (targets.length && !targets[0].trim())) return sendJson(res,400,{ok:false,error:'Invalid bot selection'});
        const botId = urlObj.searchParams.get('botId') || undefined;
        const bot = this.supervisor.getBot(botId);
        if (!bot) return sendJson(res, 404, { ok: false, error: 'No active local bot' });
        const target = '/api/' + p.slice('/api/console/'.length) + (urlObj.search || '');
        return await proxyToLocalPort(req, res, bot.agentPort, target, { bearerToken: this._readBotAgentToken(bot) });
      }

      return sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${method} ${p}` });
    } catch (err) {
      if (/^login_[a-z_]+$/.test(err?.code || '')) return sendJson(res,409,{ok:false,sent:false,code:err.code,error:err.message});
      return sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
  }

  async _dispatchLocalModelLibrary(method, params = {}) {
    switch (method) {
      case 'modelLibrary.get':
        return this.modelLibrary.getLibrary();
      case 'modelLibrary.preferences':
        return this.modelLibrary.updatePreferences(params);
      case 'modelLibrary.upsertChannel':
        return this.modelLibrary.upsertChannel(params);
      case 'modelLibrary.deleteChannel':
        return this.modelLibrary.deleteChannel(params.id || params.channelId);
      case 'modelLibrary.probeLocal':
        return await this.modelLibrary.probeLocalServices(params);
      case 'modelLibrary.fetchModels':
        return await this.modelLibrary.fetchModels(params);
      case 'modelLibrary.testModel':
        return await this.modelLibrary.testModel(params);
      case 'modelLibrary.localCatalog':
        return this.modelLibrary.getLocalCatalog();
      case 'modelLibrary.downloadLocal':
        return await this.modelLibrary.downloadLocalModel(params);
      case 'modelLibrary.downloads':
        return [...this.modelLibrary.downloads.values()];
      case 'modelLibrary.deleteLocal':
        return this.modelLibrary.deleteLocalModel(params.modelId || params.id);
      case 'modelLibrary.resolvePatch':
        return this.modelLibrary.resolveSelectionPatch(params.slot, params);
      case 'modelLibrary.migrateFromBot': {
        const bot = this.supervisor.getBot(params.botId || undefined);
        if (!bot) throw new Error('Bot not found');
        const cfgFile = path.join(this.supervisor.botPaths(bot).dataDir, 'config.json');
        const botCfg = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, 'utf8')) : {};
        return this.modelLibrary.migrateFromBotConfig(botCfg);
      }
      case 'modelLibrary.exportSync':
        return this.modelLibrary.exportSyncPayload(params);
      case 'modelLibrary.applySync':
        return this.modelLibrary.applySyncPayload(params.payload || params, {
          mode: params.mode || 'merge',
          includeKeys: params.includeKeys !== false
        });
      default:
        throw new Error(`Unknown modelLibrary method: ${method}`);
    }
  }

  collectMonitorTelemetry({ botId, limit = 120 } = {}) {
    const allBots = this.supervisor.listBots();
    const targetBots = botId ? allBots.filter((b) => b.id === botId) : allBots;
    const events = [];
    const botsSummary = [];

    for (const b of targetBots) {
      const stateDir = path.dirname(b.paths.healthDir);
      const readJson = (file) => {
        try { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null; } catch { return null; }
      };
      const riskProfile = readJson(path.join(stateDir, 'risk-profile.json'));
      const consistency = readJson(path.join(stateDir, 'consistency.json'));
      const egress = readJson(path.join(stateDir, 'egress.json'));
      const forensics = readJson(path.join(stateDir, 'forensics-latest.json'));
      const botJson = readJson(path.join(stateDir, 'bot.json'));
      const botEvs = readMonitorEventsFile(path.join(stateDir, 'monitor-events.jsonl'), limit);
      for (const ev of botEvs) {
        events.push({ ...ev, botId: b.id, botName: b.name || b.id });
      }
      const now = Date.now();
      const kicks = Array.isArray(riskProfile?.kicks) ? riskProfile.kicks : [];
      botsSummary.push({
        botId: b.id,
        botName: b.name || b.id,
        phase: botJson?.phase || '',
        riskDefense: botJson?.riskDefense || null,
        coldStartWarmup: botJson?.coldStartWarmup || null,
        callbackStats: botJson?.callbackStats || null,
        forensics: forensics ? {
          capturedAt: forensics.capturedAt || 0,
          reason: forensics.reason || '',
          msfFlaps5m: Number(forensics.msfFlaps5m || 0),
          fdCount: forensics.fdCount ?? null,
          memfdCount: forensics.memfdCount ?? null,
          topActions60m: Array.isArray(forensics.topActions60m) ? forensics.topActions60m.slice(0, 10) : [],
          topRejects60m: Array.isArray(forensics.topRejects60m) ? forensics.topRejects60m.slice(0, 10) : [],
          last5mTimeline: Array.isArray(forensics.last5mTimeline) ? forensics.last5mTimeline.slice(-25) : []
        } : null,
        consistency: consistency ? {
          ok: Boolean(consistency.ok),
          checkedAt: consistency.checkedAt || 0,
          totalChecks: consistency.totalChecks || 0,
          mismatchCount: consistency.mismatchCount || 0,
          mismatches: consistency.mismatches || [],
          checks: consistency.checks || []
        } : null,
        egress: egress ? {
          loginIp: egress.loginIp || '',
          currentIp: egress.currentIp || '',
          proxyConfigured: Boolean(egress.proxyConfigured),
          lastCheckedAt: egress.lastCheckedAt || 0,
          lastError: egress.lastError || '',
          changedSinceLogin: Boolean(egress.loginIp && egress.currentIp && egress.loginIp !== egress.currentIp),
          changesCount: Array.isArray(egress.changes) ? egress.changes.length : 0,
          recentChanges: Array.isArray(egress.changes) ? egress.changes.slice(-5) : []
        } : null,
        riskProfile: riskProfile ? {
          uinMask: riskProfile.uinMask || '',
          totalOnlineHours: Math.round(((Number(riskProfile.totalOnlineMs) || 0) / 3_600_000) * 10) / 10,
          lastKickAt: riskProfile.lastKickAt || 0,
          recentKicks72h: kicks.filter((k) => now - Number(k.at || 0) <= 72 * 3_600_000).length,
          recentKicks30d: kicks.filter((k) => now - Number(k.at || 0) <= 30 * 24 * 3_600_000).length,
          totalKicks: kicks.length
        } : null
      });
    }

    const arch = this.archive.summary({ botId });
    for (const aev of (arch.events || [])) {
      const tr = translateMonitorEvent(aev.code, aev.detail || aev.title);
      events.push({
        id: aev.id,
        at: aev.at,
        botId: aev.botId || 'local',
        botName: targetBots.find((b) => b.id === aev.botId)?.name || aev.botId || '本机',
        platform: aev.platform || 'qq',
        code: aev.code || tr.code,
        category: tr.category,
        severity: aev.severity || tr.severity,
        title: aev.title || tr.title,
        explain: tr.explain,
        advice: aev.advice || tr.advice,
        detail: aev.detail || ''
      });
    }

    const sorted = events.sort((a, b) => Number(b.at || 0) - Number(a.at || 0)).slice(0, limit);
    const counts = { all: sorted.length, offline: 0, error: 0, risk: 0, network: 0, diagnostic: 0 };
    for (const ev of sorted) {
      if (counts[ev.category] !== undefined) counts[ev.category] += 1;
    }
    return { bots: botsSummary, events: sorted, counts, updatedAt: Date.now() };
  }

  _serveStatic(req, res, urlObj) {
    res.setHeader('X-Frame-Options', 'DENY');
    if (!fs.existsSync(this.webDistDir)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><meta charset="utf-8"><title>Whale OneBot Linux</title><body style="font-family:sans-serif;padding:32px"><h2>Whale OneBot Linux Host Daemon 运行中</h2><p>API 已就绪（<code>/api/host/info</code>、<code>/api/peers</code>）。前端 dist 尚未构建，请运行 Web SPA 构建。</p></body></html>`);
    }
    let rel = urlObj.pathname === '/' ? '/index.html' : urlObj.pathname;
    const baseRoot = path.resolve(this.webDistDir);
    let filePath = path.resolve(baseRoot, '.' + rel);
    if (filePath !== baseRoot && !filePath.startsWith(baseRoot + path.sep)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(this.webDistDir, 'index.html');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store, must-revalidate' : 'public, max-age=31536000, immutable'
    });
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
    if (this.llmGateway?.shouldListen?.()) {
      this.llmGateway.start().catch(() => {});
    }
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
    this.chatSessions.clear();
    this._stopPeerAutoReconnect();
    if (this.llmGateway?.stop) await this.llmGateway.stop();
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
    // [layer: shell-linux] Local-only deployments can keep RPC without exposing a LAN listener.
    const p2pHost = new P2pHostServer({ daemon, port: p2pPort,
      ...(args.includes('--p2p-loopback') ? { host:'127.0.0.1' } : {}) });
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
if (isMain && process.argv[2] === 'approve-chat') {
  try {
    await approveDesktopChat(process.argv.slice(3));
    console.log('本机聊天已授权 15 分钟，请回到发起请求的窗口继续。');
  } catch {
    console.error('授权未完成。请核对本机 WHALE_HOME、机器人、端口和两分钟内生成的请求。');
    process.exitCode = 1;
  }
} else if (isMain) {
  await startDaemonCli(process.argv.slice(2));
}
