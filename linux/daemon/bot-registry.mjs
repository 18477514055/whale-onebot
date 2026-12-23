/**
 * [layer: shell-linux] Linux 宿主机多机器人注册表与跨端进程监管器。
 *
 * 职责：
 * - 维护 <WHALE_HOME>/bots.json（结构对齐 Android BotRegistry：多 Bot、多核心槽位、三档保活模式、平台开关）；
 * - 启动/停止共享运行核：
 *   1) agent-app（内置机器人核心，262 条 Headless JSON/SSE API，默认按 Bot 独立端口运行）；
 *   2) QQ 协议端（复跑 android/container-bot.mjs + WHALE_* 环境变量 + LD_PRELOAD=libwhale-device.so，严禁全机 /proc 扫杀）；
 *   3) B 站协议宿主（复跑 android/bili-protocol-host.mjs）；
 *   4) 抖音 / 多平台绑定宿主（复跑 android/binding-host.mjs）；
 * - 所有运行态日志写入有界环形缓冲与 <WHALE_HOME>/logs/，随时可供 Web SPA / CLI / P2P 远程查询。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveWhalePaths } from '../../runtime-core/paths.mjs';
import { findInstalledQqAppDir } from './qq-client.mjs';
import { BiliSessions, DEFAULT_BILI, biliId, slotPath, cleanSettings } from './bili-session.mjs';
import {
  CLEAN_REINIT_EXIT,
  MANUAL_QR_HANDOFF_EXIT,
  openManualQrRequests
} from '../../android/health/manual-qr-request.mjs';

const DEFAULT_KEEPALIVE = 'limited'; // 'off' | 'limited' | 'full'
export const DEFAULT_QQ_RUN_MODE = 'native-wrapper'; // 'native-wrapper' | 'split-gui'
export const QQ_RUN_MODES = [
  {
    id: 'native-wrapper',
    name: '轻量原生模式',
    badge: '默认 · 低内存',
    desc: '保留现有无头直连官方 wrapper.node 引擎，单实例仅占约 150–300 MB 内存，全平台（Linux / Windows / Android / Docker）通用。'
  },
  {
    id: 'split-gui',
    name: '双号零篡改 GUI 模式',
    badge: '协议只收 + 原版后台发',
    desc: '双号物理隔离：账号 A（听筒号）强制只读绝不发言、高效收消息；账号 B（发言号）在不可见 Xvfb 虚拟屏运行 100% 零篡改原版官方 QQ（不改 package.json、零注入、零 WHALE_* 环境、不抢 Windows 键鼠），纯外部 GUI 串行拟人发送。Linux / WSL2 / Docker 可用。'
  }
];

const NATURAL_HOST_POOL = [
  'thinkpad-x1', 'ubuntu-workstation', 'dell-optiplex', 'debian-desktop',
  'matebook-pro', 'rog-desktop', 'hp-elitebook', 'lenovo-yoga'
];

function stableDeviceHostname(seed) {
  const hash = crypto.createHash('sha256').update(`whale-host-v2:${seed}`).digest('hex');
  const idx = parseInt(hash.slice(0, 2), 16) % NATURAL_HOST_POOL.length;
  return `${NATURAL_HOST_POOL[idx]}-${hash.slice(2, 6)}`;
}

const REAL_PHYSICAL_OUIS = [
  'a8:a1:59', '00:e0:4c', 'd8:bb:c1', '70:8b:cd',
  '3c:97:0e', '50:eb:f6', 'e0:d5:5e', '1c:1b:0d'
];

export function isLaaOrInvalidMac(mac) {
  if (typeof mac !== 'string') return true;
  const s = mac.trim();
  if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(s)) return true;
  const b0 = parseInt(s.slice(0, 2), 16);
  return (b0 & 0x03) !== 0;
}

export function stableDeviceMac(seed) {
  const buf = crypto.createHash('sha256').update(`whale-mac-v2:${seed}`).digest();
  const oui = REAL_PHYSICAL_OUIS[buf[0] % REAL_PHYSICAL_OUIS.length];
  return `${oui}:${[buf[1], buf[2], buf[3]].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
}

export function shouldSpoofLinuxHostIdentity(bot = null) {
  if (process.platform !== 'linux') return false;
  if (bot?.spoofIdentity === false || process.env.WHALE_DISABLE_SPOOF === '1') return false;
  if (bot?.spoofIdentity === true || process.env.WHALE_FORCE_SPOOF === '1') return true;
  // 仅在容器 / PRoot / WSL2 / 异常主机名环境下默认启用伪装；真实 Linux 物理桌面默认保持真实宿主身份
  if (process.env.WHALE_SPOOF_PROC === '1' || process.env.PROOT_TMP_DIR) return true;
  if (fs.existsSync('/.dockerenv')) return true;
  if (/microsoft|wsl/i.test(os.release())) return true;
  const rawHost = String(os.hostname() || '').trim();
  if (!rawHost || rawHost === 'localhost' || /^[0-9a-f]{12}$/i.test(rawHost) || /^deb-(arm64|x64)-/.test(rawHost)) {
    return true;
  }
  try {
    const cg = fs.readFileSync('/proc/1/cgroup', 'utf8');
    if (/docker|kubepods|containerd|lxc/i.test(cg)) return true;
  } catch {}
  return false;
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, filePath);
}

const SNAPSHOT_STALE_MS = 120_000;

function qqCommandError(code) {
  const messages = {
    login_busy: 'QQ 正忙或已有登录操作，未重复提交。',
    login_rejected: 'QQ 未接受本次登录请求，请核对登录状态。',
    login_intent_invalid: '登录请求已过期、换代或已领取，未重复提交。',
    login_not_submitted: '登录通道或本机记录未就绪，未提交快登。',
    login_unconfirmed: '登录请求结果未确认，请核对 QQ 状态；不会自动重试。',
    login_mode_changed: 'QQ 运行模式已变更，请先手动停止旧进程。',
    login_split_unsupported: '分离模式不支持在线交接听筒号，请先手动停止再登录。',
    command_rejected: 'QQ 进程未接受本次指令。',
    command_unconfirmed: 'QQ 指令结果未确认，未重复投递。'
  };
  if (!Object.hasOwn(messages, code)) code = 'login_rejected';
  return Object.assign(new Error(messages[code]), { code });
}

function tailLines(filePath, maxLines = 120, maxReadBytes = 256 * 1024) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return [];
    const readLen = Math.min(st.size, maxReadBytes);
    const startPos = Math.max(0, st.size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    const fd = fs.openSync(filePath, 'r');
    try {
      fs.readSync(fd, buf, 0, readLen, startPos);
    } finally {
      fs.closeSync(fd);
    }
    let txt = buf.toString('utf8');
    // 非从文件头读取时丢弃第一条可能被截断的半行
    if (startPos > 0) {
      const firstNl = txt.indexOf('\n');
      if (firstNl >= 0) txt = txt.slice(firstNl + 1);
    }
    const lines = txt.split(/\r?\n/).filter(Boolean);
    return lines.slice(-maxLines);
  } catch {
    return [];
  }
}

export class BotSupervisor {
  constructor(options = {}) {
    this.repoRoot = path.resolve(options.repoRoot || path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..'));
    this.paths = resolveWhalePaths({
      home: options.whaleHome || process.env.WHALE_HOME,
      runtime: 'linux'
    });
    this.registryPath = path.join(this.paths.home, 'bots.json');
    this.nodeBin = this._resolvePinnedNode(options.nodeBin);
    this.nativeDir = options.nativeDir || (process.platform === 'win32'
      ? path.join(this.repoRoot, 'windows', 'native', 'x64')
      : path.join(this.repoRoot, 'linux', 'native', process.arch === 'arm64' ? 'arm64' : 'x64'));
    this.agentAppDir = options.agentAppDir || path.join(this.repoRoot, 'input', 'agent-app');
    this.procs = new Map(); // key: `${botId}:${role}` -> { child, startedAt, restarts, logs: [] }
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
    this._ensureInit();
  }

  _resolvePinnedNode(override) {
    if (override && fs.existsSync(override)) return override;
    if (process.platform === 'win32') {
      const bundledWin = path.join(this.repoRoot, 'runtime', 'node.exe');
      if (fs.existsSync(bundledWin)) return bundledWin;
      const toolsWin = path.join(this.repoRoot, '.tools', 'node-v24.20.0-win-x64', 'node.exe');
      if (fs.existsSync(toolsWin)) return toolsWin;
    } else if (process.platform === 'linux') {
      const bundledLinux = path.join(this.repoRoot, 'runtime', 'bin', 'node');
      if (fs.existsSync(bundledLinux)) return bundledLinux;
      const archTag = process.arch === 'arm64' ? 'arm64' : 'x64';
      const pinned = path.join(this.repoRoot, '.tools', `node-v24.20.0-linux-${archTag}`, 'bin', 'node');
      if (fs.existsSync(pinned)) return pinned;
    }
    return process.execPath;
  }

  _ensureInit() {
    for (const d of [
      this.paths.home,
      this.paths.stateDir,
      this.paths.logsDir,
      this.paths.secretsDir,
      this.paths.coresDir,
      this.paths.backupsDir,
      this.paths.qqClientDir
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }
    if (!fs.existsSync(this.registryPath)) {
      const botId = 'bot-local-1';
      const coreId = 'core-local-1';
      const initial = {
        schemaVersion: 1,
        keepAliveMode: DEFAULT_KEEPALIVE,
        qqRunMode: DEFAULT_QQ_RUN_MODE,
        activeBotId: botId,
        bots: [
          {
            id: botId,
            name: '本机机器人 1',
            coreId,
            platforms: ['qq', 'bili', 'douyin'],
            botPort: 3001,
            botWsPort: 3002,
            biliPort: 3003,
            bindingPort: 3004,
            agentPort: 3210,
            onebotToken: crypto.randomBytes(24).toString('hex'),
            autoStart: false,
            fakeHostname: stableDeviceHostname(`${os.hostname()}:${botId}`),
            fakeMac: stableDeviceMac(`${os.hostname()}:${botId}`),
            createdAt: Date.now()
          }
        ],
        cores: [
          {
            id: coreId,
            kind: 'builtin',
            version: this._detectCoreVersion(),
            ownerId: botId,
            appDir: this.agentAppDir,
            createdAt: Date.now()
          }
        ]
      };
      writeJsonAtomic(this.registryPath, initial);
    }
  }

  _detectCoreVersion() {
    const pkg = readJsonSafe(path.join(this.agentAppDir, 'package.json'), {});
    return String(pkg?.version || '1.2.30');
  }

  loadRegistry() {
    const reg = readJsonSafe(this.registryPath, { schemaVersion: 1, keepAliveMode: DEFAULT_KEEPALIVE, activeBotId: '', bots: [], cores: [] });
    // 旧盘上的 standard/enhanced/extreme 一律按「有限」执行；只有用户主动选才写 full。
    const raw = String(reg.keepAliveMode || '').trim().toLowerCase();
    if (raw === 'standard' || raw === 'enhanced' || raw === 'extreme') reg.keepAliveMode = 'limited';
    // 修复历史 bot-local-1 缺 botWsPort 导致 WS 端口 (3002) 与 biliPort (3002) 撞端口的问题
    let repaired = false;
    for (const b of (reg.bots || [])) {
      if (!b || typeof b !== 'object') continue;
      if (!b.botWsPort && Number(b.botPort) > 0) {
        b.botWsPort = Number(b.botPort) + 1;
        if (Number(b.biliPort) === b.botWsPort) {
          b.biliPort = b.botWsPort + 1;
          if (Number(b.bindingPort) === b.biliPort) b.bindingPort = b.biliPort + 1;
        }
        repaired = true;
      }
      // 一次性洗白存量 LAA 虚拟 MAC 或缺失 fakeMac，统一迁移到真实物理 OUI（洗白后持久化冻结，不再跳变）
      if (isLaaOrInvalidMac(b.fakeMac)) {
        b.fakeMac = stableDeviceMac(`${os.hostname()}:${b.id}`);
        repaired = true;
      }
      if (!b.fakeHostname || /^deb-(arm64|x64)-/.test(String(b.fakeHostname))) {
        b.fakeHostname = stableDeviceHostname(`${os.hostname()}:${b.id}`);
        repaired = true;
      }
    }
    if (repaired && fs.existsSync(this.registryPath)) {
      try { writeJsonAtomic(this.registryPath, reg); } catch {}
    }
    return reg;
  }

  saveRegistry(reg) {
    writeJsonAtomic(this.registryPath, reg);
    return reg;
  }

  getBot(botId) {
    const reg = this.loadRegistry();
    const id = botId || reg.activeBotId || reg.bots[0]?.id;
    return reg.bots.find((b) => b.id === id) || null;
  }

  listBots() {
    const reg = this.loadRegistry();
    return reg.bots.map((b) => this.getBotStatus(b.id));
  }

  createBot({ name, platforms = ['qq'], coreId, coreMode = 'builtin', onebotToken = '' } = {}) {
    const reg = this.loadRegistry();
    const idx = reg.bots.length + 1;
    const id = `bot-${crypto.randomBytes(4).toString('hex')}`;
    const resolvedCoreId = coreId || `core-${crypto.randomBytes(4).toString('hex')}`;
    // 扫描已占用的端口集合，避免删后重建撞端口；且 botWsPort 与 biliPort 错开（不再同为 3002）
    const usedPorts = new Set();
    for (const existing of reg.bots) {
      for (const k of ['botPort', 'botWsPort', 'agentPort', 'biliPort', 'bindingPort']) {
        const v = Number(existing?.[k]);
        if (Number.isFinite(v) && v > 0) usedPorts.add(v);
      }
    }
    let slot = 0;
    let ports;
    while (slot < 500) {
      const baseOffset = slot * 10;
      const cand = {
        botPort: 3001 + baseOffset,
        botWsPort: 3002 + baseOffset,
        biliPort: 3003 + baseOffset,
        bindingPort: 3004 + baseOffset,
        agentPort: 3210 + baseOffset
      };
      if (!Object.values(cand).some((p) => usedPorts.has(p))) {
        ports = cand;
        break;
      }
      slot += 1;
    }
    if (!ports) throw new Error('可用端口槽位已耗尽');
    const bot = {
      id,
      name: String(name || `机器人 ${idx}`).trim(),
      coreId: resolvedCoreId,
      coreMode: coreMode === 'external' ? 'external' : 'builtin',
      platforms: Array.isArray(platforms) ? [...new Set(platforms)] : ['qq'],
      botPort: ports.botPort,
      botWsPort: ports.botWsPort,
      agentPort: ports.agentPort,
      biliPort: ports.biliPort,
      bindingPort: ports.bindingPort,
      onebotToken: (typeof onebotToken === 'string' && onebotToken.trim().length >= 16)
        ? onebotToken.trim()
        : crypto.randomBytes(24).toString('hex'),
      autoStart: false,
      fakeHostname: stableDeviceHostname(`${os.hostname()}:${id}`),
      fakeMac: stableDeviceMac(`${os.hostname()}:${id}`),
      createdAt: Date.now()
    };
    if (!reg.cores.some((c) => c.id === resolvedCoreId)) {
      reg.cores.push({
        id: resolvedCoreId,
        kind: 'builtin',
        version: this._detectCoreVersion(),
        ownerId: id,
        appDir: this.agentAppDir,
        createdAt: Date.now()
      });
    } else {
      const c = reg.cores.find((x) => x.id === resolvedCoreId);
      if (c) c.ownerId = id;
    }
    reg.bots.push(bot);
    if (!reg.activeBotId) reg.activeBotId = id;
    this.saveRegistry(reg);
    return bot;
  }

  updateBot(botId, patch = {}) {
    const reg = this.loadRegistry();
    const bot = reg.bots.find((b) => b.id === botId);
    if (!bot) throw new Error(`Bot not found: ${botId}`);
    if (typeof patch.name === 'string' && patch.name.trim()) bot.name = patch.name.trim();
    if (Array.isArray(patch.platforms)) bot.platforms = [...new Set(patch.platforms)];
    if (typeof patch.autoStart === 'boolean') bot.autoStart = patch.autoStart;
    if (patch.coreMode === 'builtin' || patch.coreMode === 'external') bot.coreMode = patch.coreMode;
    if (typeof patch.onebotToken === 'string') {
      const t = patch.onebotToken.trim();
      if (t.length >= 16) bot.onebotToken = t;
      else if (t === '') delete bot.onebotToken;
    }
    this.saveRegistry(reg);
    return bot;
  }

  setActiveBot(botId) {
    const reg = this.loadRegistry();
    if (!reg.bots.some((b) => b.id === botId)) throw new Error(`Bot not found: ${botId}`);
    reg.activeBotId = botId;
    this.saveRegistry(reg);
    return botId;
  }

  async deleteBot(botId) {
    const reg = this.loadRegistry();
    const idx = reg.bots.findIndex((b) => b.id === botId);
    if (idx < 0) throw new Error(`Bot not found: ${botId}`);
    await this.stopBot(botId);
    const [removed] = reg.bots.splice(idx, 1);
    for (const c of reg.cores) {
      if (c.ownerId === removed.id) c.ownerId = '';
    }
    if (reg.activeBotId === removed.id) {
      reg.activeBotId = reg.bots[0]?.id || '';
    }
    this.saveRegistry(reg);
    return { deletedId: removed.id, activeBotId: reg.activeBotId };
  }

  /** 仅在通道不存在或确定尚未连接时降级；未知结果、忙和明确拒绝绝不转写第二份命令。 */
  async sendQqCommand(botId, cmdObj) {
    const bot = this.getBot(botId);
    if (!bot) throw new Error(`Bot not found: ${botId}`);
    const action = String(cmdObj?.action || '').trim();
    if (action === 'force_relogin' && cmdObj.mode === 'qr') return this.requestManualLogin(bot.id, { kind:'qr', force:true });
    const manual = action === 'manual_quick_login' || action === 'request_qr';
    const entry = this.procs.get(this._procKey(bot.id, 'qq'));
    const dir = this.botPaths(bot).stateDir;
    const stateDir = entry?.qqRunMode === 'split-gui' ? path.join(dir, 'listener') : dir;
    const store = manual && openManualQrRequests(stateDir, Date.now, action === 'request_qr' ? 'qr' : 'quick');
    if (manual && (!store.isCurrent(cmdObj.intent) || store.hasReceipt(cmdObj.intent, 'submitted'))) throw qqCommandError('login_intent_invalid');
    const payload = JSON.stringify({ ...cmdObj, at: Date.now() });
    const ctl = readJsonSafe(path.join(stateDir, '.ctl.json'), null);
    const uncertain = manual ? 'login_unconfirmed' : 'command_unconfirmed';
    if (ctl && Number(ctl.port) > 0 && ctl.token && (!entry?.generation || ctl.generation === entry.generation)) {
      const response = await new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port: Number(ctl.port),
          path: '/cmd',
          method: 'POST',
          timeout: 3000,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
            Authorization: `Bearer ${ctl.token}`
          }
        }, (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', chunk => {
            text += chunk;
            if (text.length > 32768) { reject(qqCommandError(uncertain)); res.destroy(); }
          });
          res.on('error', () => reject(qqCommandError(uncertain)));
          res.on('end', () => {
            try { resolve({ status:res.statusCode, ack:JSON.parse(text) }); }
            catch { reject(qqCommandError(uncertain)); }
          });
        });
        req.on('error', err => err.code === 'ECONNREFUSED' ? resolve(null) : reject(qqCommandError(uncertain)));
        req.on('timeout', () => { reject(qqCommandError(uncertain)); req.destroy(); });
        req.end(payload);
      });
      if (response) {
        const { status, ack } = response;
        if (ack?.busy === true) throw qqCommandError('login_busy');
        if (status < 200 || status >= 300 || ack?.ok === false || ack?.accepted === false) {
          throw qqCommandError(manual ? ack?.error || 'login_rejected' : 'command_rejected');
        }
        if (ack?.ok !== true) throw qqCommandError(uncertain);
        if (!manual) return true;
        if (ack.accepted !== true || ack.intentId !== cmdObj.intent.id || !['saved','submitted','confirmed','qr-ready','handoff'].includes(ack.stage)) {
          throw qqCommandError(uncertain);
        }
        return { stage:ack.stage };
      }
    }
    if (manual && (this.procs.get(this._procKey(bot.id, 'qq')) !== entry || !store.isCurrent(cmdObj.intent))) {
      throw qqCommandError('login_intent_invalid');
    }
    const cmdFile = path.join(stateDir, 'cmd.json');
    if (fs.existsSync(cmdFile)) throw qqCommandError('login_busy');
    const tmp = `${cmdFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    fs.renameSync(tmp, cmdFile);
    return manual ? { stage:'saved' } : true;
  }

  getQqRunMode() {
    const reg = this.loadRegistry();
    const raw = String(reg.qqRunMode || '').trim().toLowerCase();
    return (raw === 'split-gui' || raw === 'official-electron') ? 'split-gui' : 'native-wrapper';
  }

  setQqRunMode(mode) {
    const raw = String(mode || '').trim().toLowerCase();
    const normalized = raw === 'official-electron' ? 'split-gui' : raw;
    if (!['native-wrapper', 'split-gui'].includes(normalized)) {
      throw new Error(`Invalid qqRunMode: ${mode} (expected native-wrapper or split-gui)`);
    }
    const reg = this.loadRegistry();
    reg.qqRunMode = normalized;
    this.saveRegistry(reg);
    return { mode: normalized, meta: QQ_RUN_MODES.find((m) => m.id === normalized) };
  }

  setKeepAliveMode(mode) {
    // ★ 三档语义统一（Q11）：off / limited / full。旧 enhanced/extreme/standard 保守迁到 limited。
    //   全面必须由用户主动选择，旧值不会自动升级。
    const raw = String(mode || '').trim().toLowerCase();
    const legacy = raw === 'enhanced' || raw === 'extreme' || raw === 'standard';
    const normalized = legacy ? 'limited' : raw;
    if (!['off', 'limited', 'full'].includes(normalized)) {
      throw new Error(`Invalid keepAliveMode: ${mode}`);
    }
    const reg = this.loadRegistry();
    reg.keepAliveMode = normalized;
    this.saveRegistry(reg);
    return { mode: normalized, legacyMigrated: legacy };
  }

  botPaths(bot) {
    const stateDir = path.join(this.paths.stateDir, bot.id);
    const dataDir = path.join(this.paths.home, 'instance-data', bot.coreId || bot.id);
    const logDir = path.join(this.paths.logsDir, bot.id);
    for (const d of [stateDir, dataDir, logDir]) fs.mkdirSync(d, { recursive: true });
    return {
      stateDir,
      dataDir,
      logDir,
      botJson: path.join(stateDir, 'bot.json'),
      biliJson: path.join(stateDir, 'bili.json'),
      bindingJson: path.join(stateDir, 'binding.json'),
      botLog: path.join(logDir, 'bot.log'),
      agentLog: path.join(logDir, 'agent.log'),
      biliLog: path.join(logDir, 'bili.log')
    };
  }

  _procKey(botId, role) {
    return `${botId}:${role}`;
  }

  _isRunning(botId, role) {
    const entry = this.procs.get(this._procKey(botId, role));
    return Boolean(entry && entry.child && !entry.child.killed && entry.child.exitCode === null);
  }

  _spawnManaged(botId, role, cmd, args, env, logFile) {
    const key = this._procKey(botId, role);
    if (this._isRunning(botId, role)) {
      return { alreadyRunning: true, pid: this.procs.get(key).child.pid };
    }
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const logStream = fs.createWriteStream(logFile, { flags: 'a' });
    const child = spawn(cmd, args, {
      env,
      cwd: this.repoRoot,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const entry = {
      child,
      ...(role === 'qq' ? { generation:env.WHALE_LOGIN_GENERATION, qqRunMode:env.WHALE_QQ_RUN_MODE,
        bootIntent:args.find(a => /^--manual-(?:qr|quick)=/.test(a))?.split('=')[1] } : {}),
      pid: child.pid,
      startedAt: Date.now(),
      role,
      botId,
      logFile,
      exitCode: null
    };
    this.procs.set(key, entry);
    const onData = (chunk) => {
      try { logStream.write(chunk); } catch {}
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', (code, signal) => {
      const ownsGeneration = this.procs.get(key) === entry;
      entry.exitCode = code;
      entry.stoppedAt = Date.now();
      try {
        logStream.write(`\n[${new Date().toISOString()}] process ${role} exited code=${code} signal=${signal}\n`);
        logStream.end();
      } catch {}
      if (role === 'qq' && ownsGeneration) {
        if (code === 42) {
          // 意向终端停机（被踢/票据风暴）：绝不自动重拉
          this.onEvent({ type: 'qq-terminal-stop', botId, role, code, signal });
          return;
        }
        if (code === MANUAL_QR_HANDOFF_EXIT) {
          // 只有确实领取过 handoff 的同一点击才允许跨代；43 不是任意未处理请求的启动信号。
          const bot = this.getBot(botId);
          if (bot && !child.killed && entry.qqRunMode !== 'split-gui') {
            const bp = this.botPaths(bot);
            const store = openManualQrRequests(bp.stateDir);
            const intent = store.pending();
            if (intent && store.hasReceipt(intent, 'handoff') && (intent.generation === entry.generation || intent.id === entry.bootIntent)) {
              this.onEvent({ type:'qq-handoff', botId, role, code, mode:'manual-qr' });
              setTimeout(() => {
                if (this.procs.get(key) !== entry || entry.stopRequested || store.pending()?.id !== intent.id || !store.isCurrent(intent)) return;
                if (process.platform === 'linux' && this.getQqRunMode() === 'split-gui') return;
                try { this.startQq(botId, { manualQrId:intent.id }); } catch {}
              }, 200).unref?.();
              return;
            }
          }
        }
        if (code === CLEAN_REINIT_EXIT) {
          // 退出码 44：安全下线/切号释放旧 nt_1 单例，拉起干净待登录通道（绝不自动登录或刷码）
          this.onEvent({ type: 'qq-handoff', botId, role, code, mode: 'clean-reinit' });
          setTimeout(() => {
            try { this.startQq(botId); } catch {}
          }, 200).unref?.();
          return;
        }
      }
      this.onEvent({ type: 'process-exit', botId, role, code, signal });
    });
    this.onEvent({ type: 'process-start', botId, role, pid: child.pid });
    return { alreadyRunning: false, pid: child.pid };
  }

  /** 确保每个机器人都有持久化的共享 OneBot Token，避免 startAgent 与 startQq 各自失配导致 HTTP 401 / 1401。 */
  ensureOnebotToken(botId) {
    const reg = this.loadRegistry();
    const bot = reg.bots.find((b) => b.id === botId);
    if (!bot) return '';
    if (typeof bot.onebotToken === 'string' && bot.onebotToken.trim().length >= 16) {
      return bot.onebotToken.trim();
    }
    const tok = crypto.randomBytes(24).toString('hex');
    bot.onebotToken = tok;
    this.saveRegistry(reg);
    return tok;
  }

  /** 启动指定机器人的内置核心（agent-app）进程。 */
  startAgent(botId) {
    const bot = this.getBot(botId);
    if (!bot) throw new Error(`Bot not found: ${botId}`);
    if (bot.coreMode === 'external') {
      return { alreadyRunning: false, skipped: true, reason: 'external-core-mode' };
    }
    const sharedToken = this.ensureOnebotToken(bot.id);
    const bp = this.botPaths(bot);
    const reg = this.loadRegistry();
    const core = reg.cores.find((c) => c.id === bot.coreId);
    const appDir = (core && core.appDir && fs.existsSync(core.appDir)) ? core.appDir : this.agentAppDir;
    const serverJs = path.join(appDir, 'src', 'server.js');
    const indexJs = path.join(appDir, 'src', 'index.js');
    const entryJs = fs.existsSync(serverJs) ? serverJs : indexJs;
    if (!fs.existsSync(entryJs)) {
      throw new Error(`Agent entry not found: ${serverJs}`);
    }
    const botWsPort = Number(bot.botWsPort) || (Number(bot.botPort) + 1);
    const qqState = readJsonSafe(path.join(bp.stateDir, 'bot.json'), {});
    const knownUin = String(qqState?.uin || '').trim();
    // 同步确保该机器人的 config.json 里 server.port 与 onebot 地址/令牌对齐，确保 console/app.js 监听正确端口且不撞 1401
    try {
      const cfgFile = path.join(bp.dataDir, 'config.json');
      let cfg = {};
      if (fs.existsSync(cfgFile)) {
        try { cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch {}
      }
      if (!cfg.server || typeof cfg.server !== 'object') cfg.server = {};
      if (!cfg.onebot || typeof cfg.onebot !== 'object') cfg.onebot = {};
      const hasQqPlatform = Array.isArray(bot.platforms) && bot.platforms.includes('qq');
      const wantHttp = `http://127.0.0.1:${bot.botPort}`;
      const wantWs = `ws://127.0.0.1:${botWsPort}`;
      let changed = false;
      if (Number(cfg.server.port) !== Number(bot.agentPort)) {
        cfg.server.port = Number(bot.agentPort);
        cfg.server.host = '127.0.0.1';
        changed = true;
      }
      if (cfg.onebot.enabled !== hasQqPlatform) {
        cfg.onebot.enabled = hasQqPlatform;
        changed = true;
      }
      if (hasQqPlatform && (cfg.onebot.httpUrl !== wantHttp || cfg.onebot.wsUrl !== wantWs
        || (sharedToken && (cfg.onebot.accessToken !== sharedToken || cfg.onebot.httpAccessToken !== sharedToken)))) {
        cfg.onebot.httpUrl = wantHttp;
        cfg.onebot.wsUrl = wantWs;
        if (sharedToken) {
          cfg.onebot.accessToken = sharedToken;
          cfg.onebot.httpAccessToken = sharedToken;
        }
        changed = true;
      }
      if (changed) fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2), 'utf8');
    } catch {}
    const runtimeKind = process.platform === 'win32' ? 'windows' : 'linux';
    const qqRunMode = this.getQqRunMode();
    const useSplitGui = qqRunMode === 'split-gui' && process.platform === 'linux';
    const env = {
      ...process.env,
      WHALE_RUNTIME: runtimeKind,
      WHALE_QQ_RUN_MODE: useSplitGui ? 'split-gui' : 'native-wrapper',
      WHALE_HOME: this.paths.home,
      WHALE_BOT_ID: bot.id,
      WHALE_CORE_ID: bot.coreId,
      WHALE_STATE_DIR: bp.stateDir,
      WHALE_HEALTH_DIR: path.join(bp.stateDir, 'health'),
      WHALE_HEALTH_BOOT_ID: '', // 独立核心可跨 QQ 进程代次；只读本实例登录段标记。
      QQ_AGENT_DATA_DIR: bp.dataDir,
      AGENT_DATA_DIR: bp.dataDir,
      DATA_DIR: bp.dataDir,
      WEB_PORT: String(bot.agentPort),
      PORT: String(bot.agentPort),
      WEB_HOST: '127.0.0.1',
      ONEBOT_URL: `http://127.0.0.1:${bot.botPort}`,
      WHALE_ONEBOT_HTTP_URL: `http://127.0.0.1:${bot.botPort}`,
      WHALE_ONEBOT_WS_URL: `ws://127.0.0.1:${botWsPort}`,
      ...(sharedToken ? { WHALE_ONEBOT_TOKEN: sharedToken } : {}),
      ...(/^[1-9]\d{4,15}$/.test(knownUin) ? { WHALE_STANDALONE_SELF_ID: knownUin } : {}),
      WHALE_AGENT_ONLY: '1',
      WHALE_NATIVE_DIR: this.nativeDir
    };
    return this._spawnManaged(bot.id, 'agent', this.nodeBin, [entryJs], env, bp.agentLog);
  }

  /** 统计当前正在运行的 QQ 协议端实例数（P2-4 防风控同机多号密度告警）。 */
  countRunningQq(excludeBotId = '') {
    let count = 0;
    for (const [key, entry] of this.procs.entries()) {
      if (!key.endsWith(':qq')) continue;
      if (excludeBotId && entry?.botId === excludeBotId) continue;
      if (entry?.child && !entry.child.killed && entry.child.exitCode === null) count += 1;
    }
    return count;
  }

  /** 启动 QQ 协议端（复用共享 android/container-bot.mjs；Linux 下附加 LD_PRELOAD=libwhale-device.so，严禁全机 /proc 扫杀）。 */
  /** 启动 QQ 协议端。只启动进程，不发起登录：登录由用户在界面点击后经手动请求触发。 */
  startQq(botId, { staggerDelayMs = 0, manualQrId = '', manualQuickId = '', autoStagger = false } = {}) {
    const bot = this.getBot(botId);
    if (!bot) throw new Error(`Bot not found: ${botId}`);
    const sharedToken = this.ensureOnebotToken(bot.id);
    const bp = this.botPaths(bot);
    // P2-4 防风控：同机同 IP 同时在线 QQ > 2 时发出密度告警，提醒错峰启动
    const otherRunningQq = this.countRunningQq(bot.id);
    const concurrentQq = otherRunningQq + 1;
    const effectiveStaggerMs = staggerDelayMs > 0
      ? staggerDelayMs
      : (autoStagger && !manualQrId && !manualQuickId && otherRunningQq > 0
        ? (30_000 + Math.floor(Math.random() * 60_000))
        : 0);
    const densityWarning = concurrentQq > 2
      ? `当前宿主机同时运行 ${concurrentQq} 个 QQ 实例（建议 ≤2 个/IP 并错峰启动以降低连坐风控风险）`
      : '';
    if (densityWarning) {
      try {
        fs.appendFileSync(bp.botLog, `[${new Date().toISOString()}] ANTI_RISK_DENSITY_WARN ${densityWarning}\n`);
      } catch {}
    }
    const qqInfo = findInstalledQqAppDir(this.paths.home);
    const deviceSo = path.join(this.nativeDir, 'libwhale-device.so');
    const loaderPath = path.join(this.nativeDir, 'loader.node');
    const qqRootDir = qqInfo.appDir ? path.resolve(qqInfo.appDir, '..', '..') : '';
    const runtimeKind = process.platform === 'win32' ? 'windows' : 'linux';
    const botWsPort = Number(bot.botWsPort) || (Number(bot.botPort) + 1);
    const useLinuxSpoof = shouldSpoofLinuxHostIdentity(bot);
    const washedMac = !isLaaOrInvalidMac(bot.fakeMac) ? bot.fakeMac : stableDeviceMac(`${os.hostname()}:${bot.id}`);
    const qqRunMode = this.getQqRunMode();
    const useSplitGui = qqRunMode === 'split-gui' && process.platform === 'linux';
    const env = {
      ...process.env,
      WHALE_RUNTIME: runtimeKind,
      WHALE_QQ_RUN_MODE: useSplitGui ? 'split-gui' : 'native-wrapper',
      WHALE_HOME: this.paths.home,
      WHALE_PROJECT_DIR: this.repoRoot,
      WHALE_STATE_DIR: bp.stateDir,
      WHALE_HEALTH_DIR: path.join(bp.stateDir, 'health'),
      WHALE_HEALTH_BOOT_ID: '',
      WHALE_LOGIN_GENERATION: crypto.randomUUID(),
      WHALE_BOT_ID: bot.id,
      WHALE_BOT_PORT: String(bot.botPort),
      WHALE_ONEBOT_PORT: String(bot.botPort),
      WHALE_ONEBOT_WS_PORT: String(botWsPort),
      WHALE_AGENT_PORT: String(bot.agentPort),
      WHALE_NATIVE_DIR: this.nativeDir,
      WHALE_NATIVE_SHIM_DIR: path.join(this.paths.home, 'native-shim'),
      WHALE_LOADER_PATH: loaderPath,
      WHALE_QQ_DIR: qqRootDir,
      WHALE_QQ_APP_DIR: qqInfo.appDir,
      ...(qqInfo.wrapperPath ? { WHALE_WRAPPER_PATH: qqInfo.wrapperPath } : {}),
      WHALE_HEALTH_WRITER: path.join(this.repoRoot, 'android', 'container-health-writer.mjs'),
      WHALE_AGENT_APP_DIR: this.agentAppDir,
      WHALE_AGENT_DATA_DIR: bp.dataDir,
      WHALE_INSTANCE_LOCK_ONLY: '1',
      // Windows 绝不注入假主机名/假 MAC；真实 Linux 物理桌面默认零 LD_PRELOAD 干净直跑（仅容器/PRoot/WSL 或手动开启时注入）
      ...(useLinuxSpoof ? {
        WHALE_SPOOF_PROC: '1',
        WHALE_FAKE_HOSTNAME: (bot.fakeHostname && !/^deb-(arm64|x64)-/.test(bot.fakeHostname))
          ? bot.fakeHostname
          : stableDeviceHostname(`${os.hostname()}:${bot.id}`),
        WHALE_FAKE_MAC: washedMac
      } : {}),
      ...(sharedToken ? { WHALE_ONEBOT_TOKEN: sharedToken } : {})
    };
    const preloadList = [];
    if (useLinuxSpoof && fs.existsSync(deviceSo)) {
      preloadList.push(deviceSo);
    }
    const bundledLibDir = process.env.WHALE_RUNTIME_LIB_DIR || path.join(this.repoRoot, 'runtime', 'lib');
    let resolvedGnutls = '';
    if (process.platform === 'linux' && fs.existsSync(bundledLibDir)) {
      env.WHALE_RUNTIME_LIB_DIR = bundledLibDir;
      env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${bundledLibDir}:${env.LD_LIBRARY_PATH}` : bundledLibDir;
      const bundledGnutls = path.join(bundledLibDir, 'libgnutls.so.30');
      if (fs.existsSync(bundledGnutls)) resolvedGnutls = bundledGnutls;
    }
    if (!resolvedGnutls && process.platform === 'linux') {
      for (const sysGnutls of ['/usr/lib/x86_64-linux-gnu/libgnutls.so.30', '/usr/lib/aarch64-linux-gnu/libgnutls.so.30']) {
        if (fs.existsSync(sysGnutls)) { resolvedGnutls = sysGnutls; break; }
      }
    }
    // 真实 Linux 物理机通过 loader.node 内部 RTLD_GLOBAL 载入 libgnutls.so.30，彻底消除 LD_PRELOAD 环境变量
    if (resolvedGnutls) {
      env.WHALE_GNUTLS_LIB = resolvedGnutls;
    }
    if (preloadList.length && !useSplitGui) {
      env.LD_PRELOAD = [ ...preloadList, env.LD_PRELOAD ].filter(Boolean).join(':');
    }
    const splitGuiHostScript = path.join(this.repoRoot, 'linux', 'split-gui', 'split-gui-host.mjs');
    if (useSplitGui && !fs.existsSync(splitGuiHostScript)) throw qqCommandError('login_split_unsupported');
    const script = useSplitGui ? splitGuiHostScript : path.join(this.repoRoot, 'android', 'container-bot.mjs');
    const spawnArgs = manualQrId
      ? [script, `--manual-qr=${manualQrId}`]
      : (manualQuickId ? [script, `--manual-quick=${manualQuickId}`] : [script]);
    if (effectiveStaggerMs > 0) {
      const clampedDelay = Math.min(120_000, Math.max(0, Math.round(Number(effectiveStaggerMs) || 0)));
      const timer = setTimeout(() => {
        try { this._spawnManaged(bot.id, 'qq', this.nodeBin, spawnArgs, env, bp.botLog); } catch {}
      }, clampedDelay);
      timer.unref?.();
      return { alreadyRunning: false, scheduled: true, staggerDelayMs: clampedDelay, concurrentQq, ...(densityWarning ? { densityWarning } : {}) };
    }
    const spawned = this._spawnManaged(bot.id, 'qq', this.nodeBin, spawnArgs, env, bp.botLog);
    return { ...spawned, concurrentQq, ...(densityWarning ? { densityWarning } : {}) };
  }

  /**
   * 发起单次不可重放的手动登录意图（对齐 Android 1.3.25~1.3.32 manual-qr.json / manual-quick.json 协议）。
   * 严禁自动循环重试、严禁抹除旧登录凭据。
   */
  async requestManualLogin(botId, { kind = 'qr', force = false } = {}) {
    if (kind !== 'qr' && kind !== 'quick') throw new Error(`Unsupported manual login kind: ${kind}`);
    const bot = this.getBot(botId);
    if (!bot) throw new Error(`Bot not found: ${botId}`);
    const bp = this.botPaths(bot);
    const running = this._isRunning(bot.id, 'qq');
    const entry = this.procs.get(this._procKey(bot.id, 'qq'));
    const split = process.platform === 'linux' && this.getQqRunMode() === 'split-gui';
    if (running && entry?.qqRunMode && (entry.qqRunMode === 'split-gui') !== split) throw qqCommandError('login_mode_changed');
    if (running && split && force && kind === 'qr') throw qqCommandError('login_split_unsupported');
    const stateDir = split ? path.join(bp.stateDir, 'listener') : bp.stateDir;
    fs.mkdirSync(stateDir, { recursive:true, mode:0o700 });
    if (running && entry) {
      if (split && readJsonSafe(path.join(stateDir, 'listener-exit.json'), null)?.generation === entry.generation) {
        throw qqCommandError('login_split_unsupported');
      }
      const snapshot = readJsonSafe(path.join(stateDir, 'bot.json'), null);
      if (entry.loginDispatch || (entry.generation && snapshot?.loginGeneration === entry.generation
          && (snapshot.phase === 'quick-login' && kind === 'quick' || snapshot.phase === 'requesting-qr'))) {
        throw qqCommandError('login_busy');
      }
      for (const type of ['qr','quick']) {
        const pending = openManualQrRequests(stateDir, Date.now, type).pending();
        if (pending && (pending.id === entry.bootIntent || pending.generation === entry.generation)) throw qqCommandError('login_busy');
      }
    }
    const intent = { id: crypto.randomUUID(), at: Date.now(), force: Boolean(force),
      ...(running && entry?.generation ? { generation:entry.generation } : {}) };
    const intentFile = path.join(stateDir, `manual-${kind}.json`);
    const tmp = `${intentFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(intent), { mode: 0o600 });
    fs.renameSync(tmp, intentFile);

    if (!running) {
      const started = this.startQq(bot.id, kind === 'qr' ? { manualQrId: intent.id } : { manualQuickId: intent.id });
      return { ok: true, mode: `started-${kind}`, intentId: intent.id, stage:'saved', ...started };
    }
    if (entry) entry.loginDispatch = true;
    try {
      const ack = await this.sendQqCommand(bot.id, { action:kind === 'quick' ? 'manual_quick_login' : 'request_qr', intent });
      return { ok:true, mode:`cmd-${kind}`, intentId:intent.id, stage:ack.stage };
    } catch (error) {
      // A rejected click must not remain available for file polling or later fallback.
      const store = openManualQrRequests(stateDir, Date.now, kind);
      if (error.code !== 'login_unconfirmed' && !store.hasReceipt(intent, 'handoff')) store.claim(intent, 'submitted');
      throw error;
    } finally {
      if (entry) entry.loginDispatch = false;
    }
  }

  get biliSessions() { return this._biliSessions ??= new BiliSessions(this,writeJsonAtomic); }

  biliBindings(botId) { return this.biliSessions.bindings(botId); }

  startBili(botId, { bindingId = DEFAULT_BILI } = {}) {
    try { return this.biliSessions.start(botId,bindingId); }
    catch { return { ok:false, error:'B 站启动失败，请检查配置与保险箱' }; }
  }

  async stopBili(botId, bindingId = DEFAULT_BILI) {
    return this.biliSessions.stop(botId,bindingId);
  }

  async biliRpc(bot, method, params) {
    try { return await this.biliSessions.rpc(bot,method,params); }
    catch (err) {
      const reason = ['invalid_binding','invalid_settings','invalid_dm_list','请重新打开配置，确认旧版写权限的迁移范围'].includes(err.message)
        ? err.message : 'B 站操作失败，请检查配置和保险箱';
      return { ok:false, error:reason };
    }
  }

  /** B 站五类分权与行为参数默认值（与 Android BiliSettings.java 100% 同键同默认值）。 */
  biliSettingsDefaults() {
    return {
      'admin.uid': '',
      'browse.enabled': true,
      'browse.sources': ['recommend', 'follow'],
      'browse.freeBrowse': true,
      'browse.partitions': [],
      'browse.keywords': [],
      'browse.maxPerRun': 3,
      'browse.maxPerDay': 20,
      'browse.maxMinutesPerVideo': 3,
      'browse.gapMinutes': 45,
      'browse.jitterPercent': 40,
      'browse.windows': ['09:00-12:00', '14:00-23:00'],
      'browse.skipPercent': 70,
      'read.enabled': true,
      'read.maxPerVideo': 20,
      'read.order': 'hot',
      'read.storeToLibrary': true,
      'write.grantsVersion': 1,
      'write.enabled': false,
      'write.likeEnabled': false,
      'write.favoriteEnabled': false,
      'write.coinEnabled': false,
      'write.followEnabled': false,
      'write.commentPerDay': 10,
      'write.commentPerVideo': 1,
      'write.likePerDay': 50,
      'write.coinPerDay': 10,
      'write.followPerDay': 5,
      'write.replyOnly': true,
      'write.minChars': 15,
      'write.maxChars': 80,
      'write.reviewBeforeSend': false,
      'dm.enabled': false,
      'dm.allowUids': [],
      'dm.denyUids': [],
      'dm.maxPerDay': 20,
      'dm.pollSeconds': 15,
      'live.enabled': false,
      'live.rooms': [],
      'live.danmakuPerHour': 20,
      'lib.retentionDays': 30,
      'lib.condenseEnabled': true,
      'lib.condenseAfterDays': 7,
      'lib.condenseModel': '',
      'risk.maxPerHour': 30,
      'risk.backoffMinutes': 15,
      'risk.stopOnVerify': true
    };
  }

  _biliSettingsFile(bot, bindingId = 'initial-bilibili') {
    return path.join(this.botPaths(bot).stateDir, `bili-settings-${slotPath(bindingId)}.json`);
  }

  getBiliSettings(botId, bindingId = 'initial-bilibili') {
    const bot = this.getBot(botId);
    if (!bot) throw new Error(`Bot not found: ${botId}`);
    const out = this.biliSettingsDefaults();
    let file = this._biliSettingsFile(bot, bindingId);
    // Older shells wrote raw slot names (including mixed case). Use exact names
    // only, even on case-insensitive file systems; no migration across shared cores.
    if (!fs.existsSync(file) || !fs.readdirSync(path.dirname(file)).includes(path.basename(file))) {
      const { stateDir,dataDir } = this.botPaths(bot);
      file = null;
      const sole = this.loadRegistry().bots.filter(b => (b.coreId || b.id) === (bot.coreId || bot.id)).length === 1;
      const legacy = `bili-settings-${bindingId}.json`;
      for (const dir of sole ? [stateDir,dataDir] : [stateDir]) {
        if (fs.readdirSync(dir).includes(legacy)) { file = path.join(dir,legacy); break; }
      }
    }
    const saved = file ? cleanSettings(out,JSON.parse(fs.readFileSync(file,'utf8'))) : null;
    if (saved && typeof saved === 'object') {
      if (!Object.hasOwn(saved, 'write.reviewBeforeSend')) out['write.reviewBeforeSend'] = true;
      Object.assign(out, saved);
      const legacy = saved['write.grantsVersion'] === 0 || !Object.hasOwn(saved, 'write.grantsVersion') && saved['write.enabled'] === true
        && !Object.hasOwn(saved, 'write.likeEnabled') && !Object.hasOwn(saved, 'write.favoriteEnabled')
        && !Object.hasOwn(saved, 'write.coinEnabled') && !Object.hasOwn(saved, 'write.followEnabled');
      out['write.grantsVersion'] = legacy ? 0 : 1;
      if (legacy) {
        for (const a of ['like', 'favorite', 'coin', 'follow']) out[`write.${a}Enabled`] = true;
      }
    }
    return out;
  }

  saveBiliSettings(botId, bindingId = 'initial-bilibili', nextObj = {}) {
    const bot = this.getBot(botId);
    if (!bot) throw new Error(`Bot not found: ${botId}`);
    const current = this.getBiliSettings(botId, bindingId);
    if (current['write.grantsVersion'] === 0 && current['write.enabled'] === true && nextObj['write.confirmMigration'] !== true) {
      throw new Error('请重新打开配置，确认旧版写权限的迁移范围');
    }
    const merged = { ...current, ...cleanSettings(this.biliSettingsDefaults(),nextObj) };
    merged['write.grantsVersion'] = 1;
    writeJsonAtomic(this._biliSettingsFile(bot, bindingId), merged);
    this.biliSessions.settingsChanged(bot,bindingId,current,merged);
    return merged;
  }

  getBiliActionLog(botId, bindingId = 'initial-bilibili', limit = 100) {
    const bot = this.getBot(botId);
    if (!bot) throw new Error(`Bot not found: ${botId}`);
    const bp = this.botPaths(bot);
    const logFile = path.join(this.biliSessions.dataDir(bot,biliId(bindingId)), 'bili-actions.jsonl');
    const count = Math.max(1, Math.min(2000, Number(limit) || 100));
    const lines = tailLines(logFile,count,512 * 1024);
    const sole = this.loadRegistry().bots.filter(b => (b.coreId || b.id) === (bot.coreId || bot.id)).length === 1;
    if (!lines.length && sole) {
      for (const file of [path.join(bp.dataDir,'bili-actions.jsonl'),path.join(bp.dataDir,'bili-action-log.jsonl'),path.join(bp.stateDir,'bili-action-log.jsonl')]) {
        for (const line of tailLines(file,count)) {
          try { if ((JSON.parse(line).bindingId ?? DEFAULT_BILI) === bindingId) lines.push(line); } catch {}
        }
      }
    }
    const items = [];
    for (const line of lines) {
      try {
        const row = JSON.parse(line);
        if ((row.bindingId && row.bindingId !== bindingId) || (row.botId && row.botId !== bot.id)) continue;
        const item = { bindingId, ts:Number(row.at || row.ts || row.t) || 0 };
        for (const k of ['kind','action','type','status','reviewStatus','target','title','summary','detail','result']) {
          if (typeof row[k] === 'string') item[k] = row[k].slice(0,500);
        }
        items.push(item);
      } catch {}
    }
    return items.reverse().slice(0,count);
  }

  async stopRole(botId, role, timeoutMs = 7000) {
    const bot = this.getBot(botId);
    if (!bot) return false;
    if (role === 'bili') return this.biliSessions.stopAll(bot.id);
    const key = this._procKey(bot.id, role);
    const entry = this.procs.get(key);
    if (entry && role === 'qq') entry.stopRequested = true;
    if (!entry || !entry.child || entry.child.exitCode !== null) return false;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      entry.child.once('exit', finish);
      try { entry.child.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        if (!done) {
          try { entry.child.kill('SIGKILL'); } catch {}
          finish();
        }
      }, timeoutMs);
    });
    return true;
  }

  async stopBot(botId) {
    const bot = this.getBot(botId);
    if (!bot) return;
    await Promise.all([
      this.stopRole(bot.id, 'qq'),
      this.stopRole(bot.id, 'agent'),
      this.stopRole(bot.id, 'bili')
    ]);
  }

  async stopAll() {
    const reg = this.loadRegistry();
    await Promise.all(reg.bots.map((b) => this.stopBot(b.id)));
  }

  getBotStatus(botId) {
    const bot = this.getBot(botId);
    if (!bot) return null;
    const bp = this.botPaths(bot);
    const qqState = readJsonSafe(bp.botJson, {});
    const qqRunning = this._isRunning(bot.id, 'qq');
    const agentRunning = this._isRunning(bot.id, 'agent');

    // Read the original image only. Copying it every GUI tick would renew its mtime forever.
    const qqEntry = this.procs.get(this._procKey(bot.id, 'qq'));
    const split = (qqEntry?.qqRunMode || qqState.qqRunMode) === 'split-gui';
    const qrDir = split ? path.join(bp.stateDir, 'listener') : bp.stateDir;
    const qrState = split ? readJsonSafe(path.join(qrDir,'bot.json'), {}) : qqState;
    let qrUrl = '';
    let qrBase64 = '';
    let qrLive = false;
    let qrLeftSeconds = 0;
    try {
      const qrUrlFile = path.join(qrDir, 'qr.url');
      const qrPngFile = path.join(qrDir, 'qr.png');
      if (qqRunning && qrState.phase === 'qr-ready' && qrState.loginGeneration === qqEntry?.generation
          && (!split || !qqState.splitGui?.listenerExited) && fs.existsSync(qrPngFile)) {
        const st = fs.statSync(qrPngFile);
        const ageMs = Date.now() - Math.min(st.mtimeMs, Number(qrState.qrAt));
        if (ageMs >= 0 && ageMs <= 115_000 && st.size > 0 && st.size < 512 * 1024) {
          qrLive = true;
          qrLeftSeconds = Math.max(0, Math.round((115_000 - ageMs) / 1000));
          qrBase64 = fs.readFileSync(qrPngFile).toString('base64');
          if (fs.existsSync(qrUrlFile)) qrUrl = fs.readFileSync(qrUrlFile, 'utf8').trim();
        }
      }
    } catch {}

    const qqPhase = String(qqState.phase || qqState.state || (qqRunning ? 'starting' : 'stopped')).trim();
    const qqUin = String(qqState.uin || '').trim();
    let snapshotAgeMs = -1;
    try {
      if (fs.existsSync(bp.botJson)) {
        snapshotAgeMs = Math.max(0, Date.now() - fs.statSync(bp.botJson).mtimeMs);
      }
    } catch {}
    const snapshotStale = snapshotAgeMs > SNAPSHOT_STALE_MS;
    const msfLow = String(qqState.msfStatus ?? '').trim().toLowerCase();
    const msfDisconnected = ['2', 'disconnected', 'kdisconnected', 'login-disconnected'].includes(msfLow);
    const ssoTicketInvalid = Boolean(
      Number(qqState.health?.sso?.ticketErrorCount || 0) >= 3
      || qqState.ssoTicketInvalid
      || (Number(qqState.health?.sso?.ticketErrorCount || 0) === 0 && String(qqState.lastMsfError || '').trim() === '-10003')
    );
    const anomalyDegraded = Boolean(
      qqState.health?.anomaly?.postWakeSilentSuspected
      || Number(qqState.health?.anomaly?.outboundFailCount || 0) >= 2
      || Number(qqState.health?.anomaly?.msfZeroHeldMs || 0) >= 60_000
      || String(qqState.offlineReason || '').startsWith('post_wake_')
      || String(qqState.offlineReason || '').startsWith('outbound_fail_')
      || String(qqState.offlineReason || '').startsWith('msf_zero_')
    );
    const qqOnlinePhases = new Set(['onebot-ready', 'agent-started', 'agent-running']);
    const nativeOfflineNotice = qqPhase === 'kicked-offline'
      && qqState.terminalEvidence?.source === 'native.lifecycle'
      && Number(qqState.terminalEvidence?.observedAt || 0) > 0;
    const localTicketStop = (qqPhase === 'token-expired'
      && qqState.terminalEvidence?.source === 'local.ticket_rule'
      && Number(qqState.terminalEvidence?.observedAt || 0) > 0)
      || (Boolean(qqState.needsManualLogin) && (qqPhase === 'token-expired' || qqPhase === 'recovering')
        && (qqState.offlineReason === 'sso_ticket_revoked_-10003' || qqState.offlineReason === 'sso_ticket_revoked_-10004'));
    // 必须同时满足：QQ 进程真实存活 + 快照未超 120s 过期 + 在线阶段 + 无断链/风暴/异常，彻底杜绝尸体绿灯
    const qqLoggedIn = qqRunning && !snapshotStale && Boolean(qqUin) && qqOnlinePhases.has(qqPhase)
      && !msfDisconnected && !ssoTicketInvalid && !anomalyDegraded && !nativeOfflineNotice && !localTicketStop;

    return {
      ...bot,
      runtime: {
        qq: {
          running: qqRunning,
          runMode: split ? 'split-gui' : 'native-wrapper',
          pid: qqRunning ? this.procs.get(this._procKey(bot.id, 'qq'))?.pid : null,
          state: qqPhase,
          phase: qqPhase,
          loggedIn: qqLoggedIn,
          snapshotAgeMs,
          snapshotStale,
          uin: qqUin,
          nick: qqState.nick || '',
          canQuickLogin: Boolean(qqState.canQuickLogin),
          needsManualLogin: Boolean(qqState.needsManualLogin),
          nativeOfflineNotice,
          localTicketStop,
          quickRecord: String(qqState.quickRecord || 'unknown'),
          quickFlag: String(qqState.quickFlag || 'unknown'),
          quickStage: String(qqState.quickStage || 'idle'),
          quickLoginResultCode: qqState.quickLoginResultCode ?? null,
          restoredPrompt: Boolean(qqState.restoredPrompt),
          unconfirmedSinceTraffic: Number(qqState.unconfirmedSinceTraffic || 0),
          loginSegmentId: String(qqState.loginSegmentId || ''),
          bootId: String(qqState.bootId || ''),
          terminalEvidence: qqState.terminalEvidence || null,
          silenceVerdict: String(qqState.health?.silence?.lastVerdict || ''),
          onlineMs: Number(qqState.health?.silence?.onlineMs || 0),
          inboundMessages: Number(qqState.health?.silence?.counts?.inboundMessages || 0),
          outboundOk: Number(qqState.health?.silence?.counts?.outboundOk || 0),
          outboundFail: Number(qqState.health?.silence?.counts?.outboundFail || 0),
          lastInboundAt: Number(qqState.health?.lastInboundAt || 0),
          lastOutboundOkAt: Number(qqState.health?.lastOutboundOkAt || 0),
          riskDefenseLevel: String(qqState.riskDefense?.level || 'unknown'),
          coldStartActive: Boolean(qqState.coldStartWarmup?.active),
          qrUrl,
          qrBase64,
          qrLive,
          qrLeftSeconds,
          verifyUrl: qqState.verifyUrl || '',
          offlineReason: qqState.offlineReason || '',
          offlineMessage: qqState.offlineMessage || '',
          msfStatus: String(qqState.msfStatus ?? ''),
          ssoTicketInvalid,
          anomalyDegraded,
          pwdLoginStatus: qqState.pwdLoginStatus || null,
          port: bot.botPort,
          raw: qqState
        },
        agent: {
          running: agentRunning,
          pid: agentRunning ? this.procs.get(this._procKey(bot.id, 'agent'))?.pid : null,
          port: bot.agentPort
        },
        bili: this.biliSessions.summary(bot.id)
      },
      paths: {
        stateDir: bp.stateDir,
        dataDir: bp.dataDir,
        logDir: bp.logDir,
        healthDir: path.join(qrDir, 'health')
      }
    };
  }

  getLogs(botId, role = 'agent', maxLines = 120) {
    const bot = this.getBot(botId);
    if (!bot) return [];
    const bp = this.botPaths(bot);
    if (role === 'qq') {
      // container-bot.mjs 的实际业务日志写在 state/<botId>/bot.log，子进程 stdout/stderr 在 logs/<botId>/bot.log
      const stateBotLog = path.join(bp.stateDir, 'bot.log');
      const primary = tailLines(stateBotLog, maxLines);
      const secondary = tailLines(bp.botLog, Math.max(30, Math.floor(maxLines / 2)));
      if (primary.length && secondary.length) {
        return [...primary.slice(-maxLines), '--- process stdout/stderr ---', ...secondary.slice(-40)];
      }
      return primary.length ? primary : secondary;
    }
    if (role === 'agent') {
      const main = tailLines(bp.agentLog, maxLines);
      const stderrFile = path.join(bp.stateDir, 'agent-stderr.log');
      const errTail = tailLines(stderrFile, Math.max(40, Math.floor(maxLines / 2)));
      if (errTail.length) {
        return [...main.slice(-maxLines), '--- agent-stderr.log ---', ...errTail];
      }
      return main;
    }
    const douyinLog = path.join(bp.logDir, 'douyin.log');
    if (role === 'bili') return this.biliSessions.lines(bot.id,DEFAULT_BILI,maxLines);
    return tailLines(douyinLog, maxLines);
  }
}
