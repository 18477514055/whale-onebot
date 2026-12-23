#!/usr/bin/env node
/**
 * [layer: protocol] Whale OneBot 独立协议端入口（与 NapCat / SnowLuma 同类独立产物）。
 *
 * 特点：
 * - 零内置 Agent 核心依赖，开放标准 OneBot 11 HTTP + 正向 WS + 反向 WS，供 NoneBot2 / Koishi / 自研框架直连；
 * - 支持直接 `node src/protocol-standalone.mjs` 或编译为 Node 24 SEA 单可执行文件下载即跑；
 * - SEA 模式下自动将内嵌的自研原生 shim 释放到数据目录缓存（绝不包含任何腾讯二进制）；
 * - QQ 运行时支持复用本机已装 QQ、本地 `.deb`/`.exe` 免安装解包或一键从官方源拉取。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { OneBotCore } from './core.mjs';
import { createOneBotService } from './service.mjs';
import { createOriginalChatBridge } from './host/original-chat-bridge.mjs';
import { createTransport } from './transport/index.mjs';
import { prepareReverseWebSocket } from './transport/outbound.mjs';
import { formatAgentPlusActions } from './transport/server.mjs';
import { PROTECTED_ACCOUNT } from './actions.mjs';
import { auditClientConsistency } from './protocol/consistency.mjs';
import {
  MonitorEventLog,
  RiskProfileStore,
  EgressIpMonitor,
  CallbackObserver,
  BehaviorForensicsTracker
} from './protocol/monitor-telemetry.mjs';
import { createProxiedFetch, resolveConfiguredProxyUrl } from './bridge/proxy-fetch.mjs';
import { buildDesktopCgiUa } from './bridge/web-cgi.mjs';
import { renderQrTerminal } from '../runtime-core/qr-terminal.mjs';
import {
  findInstalledQqAppDir,
  installOfficialQq,
  unpackDebRootless,
  unpackWindowsExeRootless
} from '../linux/daemon/qq-client.mjs';

const TERMINAL_STOP_EXIT_CODE = 42;
// 经实测校验的平台版本-AppID 映射表（优先信任随官方 QQ package.json 同版声明的 appid）
const VERIFIED_QQ_APPID_TABLE = {
  win32: { versionPrefix: '9.', appids: new Set(['537404051', '537391474', '537291048', '537291049', '537300001']) },
  linux: { versionPrefix: '3.', appids: new Set(['537404088', '537391511', '537403759', '537338938', '537258298']) }
};

function detectPackageAppId(qqInfo, isWin) {
  const cands = [
    qqInfo?.appDir ? path.join(qqInfo.appDir, 'package.json') : '',
    qqInfo?.wrapperPath ? path.join(path.dirname(qqInfo.wrapperPath), 'package.json') : '',
  ].filter(Boolean);
  const platKey = isWin ? 'win32' : 'linux';
  for (const p of cands) {
    try {
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      const id = String(raw?.appid?.[platKey] || '').trim();
      if (/^\d{9,10}$/.test(id)) return id;
    } catch { /* ignore */ }
  }
  return '';
}

function checkAppIdVersionPair(clientVer, appid, isWin, pkgAppId = '') {
  const rule = isWin ? VERIFIED_QQ_APPID_TABLE.win32 : VERIFIED_QQ_APPID_TABLE.linux;
  const verStr = String(clientVer || '');
  const idStr = String(appid || '');
  if (!verStr.startsWith(rule.versionPrefix)) {
    return { ok: false, reason: `version_platform_mismatch(${verStr})` };
  }
  if (!/^\d{9,10}$/.test(idStr)) {
    return { ok: false, reason: `invalid_appid_format(${idStr})` };
  }
  if (pkgAppId && idStr === pkgAppId) return { ok: true, reason: '' };
  if (!rule.appids.has(idStr)) {
    return { ok: false, reason: `unverified_appid_for_platform(${idStr})` };
  }
  return { ok: true, reason: '' };
}

function resolveProtocolVersion() {
  if (typeof __WHALE_SEA_VERSION__ === 'string') return __WHALE_SEA_VERSION__;
  try {
    const pkgPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'protocol', 'package.json');
    if (fs.existsSync(pkgPath)) {
      const v = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))?.version;
      if (v) return String(v);
    }
  } catch {}
  return '1.1.6';
}
export const PROTOCOL_VERSION = resolveProtocolVersion();

function getSeaModule() {
  try {
    // 兼容 CJS SEA 与 ESM 两种运行方式
    const req = typeof require === 'function' ? require : createRequire(import.meta.url);
    const sea = req('node:sea');
    if (sea && typeof sea.isSea === 'function' && sea.isSea()) return sea;
  } catch {}
  return null;
}

function defaultDataDir(env = process.env) {
  if (env.WHALE_PROTOCOL_HOME && env.WHALE_PROTOCOL_HOME.trim()) {
    return path.resolve(env.WHALE_PROTOCOL_HOME.trim());
  }
  if (process.platform === 'win32') {
    const base = env.LOCALAPPDATA ? path.resolve(env.LOCALAPPDATA) : path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'whale-onebot-protocol');
  }
  const base = env.XDG_DATA_HOME ? path.resolve(env.XDG_DATA_HOME) : path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'whale-onebot-protocol');
}

function parseCliArgs(argv) {
  const opts = {
    command: 'serve',
    help: false,
    version: false,
    offline: false,
    qr: false,
    quickLogin: false,
    uin: process.env.WHALE_ONEBOT_UIN || '',
    qrOnceExit: false,
    host: process.env.WHALE_ONEBOT_HOST || '127.0.0.1',
    port: Number(process.env.WHALE_ONEBOT_PORT || 3000),
    wsPort: process.env.WHALE_ONEBOT_WS_PORT ? Number(process.env.WHALE_ONEBOT_WS_PORT) : null,
    wsPath: process.env.WHALE_ONEBOT_WS_PATH || '/',
    token: process.env.WHALE_ONEBOT_TOKEN || '',
    reverseWs: [],
    dataDir: defaultDataDir(),
    qqAppDir: process.env.WHALE_QQ_APP_DIR || '',
    debPath: '',
    exePath: '',
    agentPlusCompat: process.env.WHALE_ONEBOT_AGENT_PLUS_COMPAT === '1',
    selfId: Number(process.env.WHALE_ONEBOT_SELF_ID || 100000001)
  };
  if (process.env.WHALE_ONEBOT_REVERSE_WS_URL) {
    opts.reverseWs.push(process.env.WHALE_ONEBOT_REVERSE_WS_URL);
  }
  const rest = [...argv];
  if (rest[0] && ['serve', 'qq-install', 'version', 'help'].includes(rest[0])) {
    opts.command = rest.shift();
  }
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = () => (i + 1 < rest.length ? rest[++i] : '');
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '-v' || a === '--version') opts.version = true;
    else if (a === '--offline') opts.offline = true;
    else if (a === '--qr') opts.qr = true;
    else if (a === '--quick-login') opts.quickLogin = true;
    else if (a === '--uin') opts.uin = String(next() || '').trim();
    else if (a === '--qr-once-exit') { opts.qr = true; opts.qrOnceExit = true; }
    else if (a === '--agent-plus-compat') opts.agentPlusCompat = true;
    else if (a === '--host') opts.host = next() || '127.0.0.1';
    else if (a === '--port') opts.port = Number(next());
    else if (a === '--ws-port') opts.wsPort = Number(next());
    else if (a === '--ws-path') opts.wsPath = next() || '/';
    else if (a === '--token') opts.token = next();
    else if (a === '--reverse-ws') { const u = next(); if (u) opts.reverseWs.push(u); }
    else if (a === '--data-dir') opts.dataDir = path.resolve(next());
    else if (a === '--qq-dir') opts.qqAppDir = path.resolve(next());
    else if (a === '--deb') opts.debPath = path.resolve(next());
    else if (a === '--exe') opts.exePath = path.resolve(next());
    else if (a === '--self-id') opts.selfId = Number(next());
  }
  return opts;
}

function ensureToken(dataDir, explicitToken) {
  if (explicitToken && explicitToken.length >= 16) return explicitToken;
  const tokenFile = path.join(dataDir, 'onebot.token');
  if (fs.existsSync(tokenFile)) {
    const saved = fs.readFileSync(tokenFile, 'utf8').trim();
    if (saved.length >= 16) return saved;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const fresh = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(tokenFile, fresh + '\n', { mode: 0o600 });
  return fresh;
}

function readOrCreateMachineId(dataDir) {
  const file = path.join(dataDir, 'device', 'machine-id');
  try {
    const s = fs.readFileSync(file, 'utf8').trim().toLowerCase();
    if (/^[0-9a-f]{16,64}$/.test(s)) return s.slice(0, 32);
  } catch {}
  if (process.platform === 'linux') {
    try {
      const s = fs.readFileSync('/etc/machine-id', 'utf8').trim().toLowerCase();
      if (/^[0-9a-f]{16,64}$/.test(s)) return s.slice(0, 32);
    } catch {}
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mid = crypto.createHash('sha256')
    .update(`${os.hostname()}:${process.platform}:${process.arch}:${dataDir}`)
    .digest('hex')
    .slice(0, 32);
  fs.writeFileSync(file, mid + '\n', 'utf8');
  return mid;
}

/**
 * 若当前运行在 Node 24 SEA 单可执行文件中，将内嵌的自研原生扩展与运行时共享库
 * 释放到 `<dataDir>/native-cache/<ver>/<platform>-<arch>/`（幂等、绝不含腾讯二进制）。
 */
function materializeNativeAssets(dataDir) {
  const sea = getSeaModule();
  if (!sea) {
    // 源码运行模式：直接定位仓内 native 目录
    const here = path.resolve(typeof __dirname !== 'undefined' ? __dirname : path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
    const nativeDir = process.platform === 'win32'
      ? path.join(here, 'windows', 'native', 'x64')
      : path.join(here, 'linux', 'native', process.arch === 'arm64' ? 'arm64' : 'x64');
    const runtimeLibDir = process.env.WHALE_RUNTIME_LIB_DIR || path.join(here, 'runtime', 'lib');
    return { isSea: false, nativeDir, runtimeLibDir: fs.existsSync(runtimeLibDir) ? runtimeLibDir : '' };
  }

  const cacheBase = path.join(dataDir, 'native-cache', PROTOCOL_VERSION, `${process.platform}-${process.arch}`);
  const nativeDir = path.join(cacheBase, 'native');
  const runtimeLibDir = path.join(cacheBase, 'lib');
  fs.mkdirSync(nativeDir, { recursive: true });
  fs.mkdirSync(runtimeLibDir, { recursive: true });

  const keys = typeof sea.getAssetKeys === 'function' ? sea.getAssetKeys() : [];
  for (const key of keys) {
    let target = '';
    if (key.startsWith('native/')) {
      target = path.join(nativeDir, key.slice('native/'.length));
    } else if (key.startsWith('lib/')) {
      target = path.join(runtimeLibDir, key.slice('lib/'.length));
    } else {
      continue;
    }
    const raw = Buffer.from(sea.getRawAsset(key));
    const expectedHash = crypto.createHash('sha256').update(raw).digest('hex');
    let needWrite = !fs.existsSync(target);
    if (!needWrite) {
      try {
        const existingHash = crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
        needWrite = existingHash !== expectedHash;
      } catch {
        needWrite = true;
      }
    }
    if (needWrite) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, raw);
      if (process.platform !== 'win32') {
        try { fs.chmodSync(target, 0o755); } catch {}
      }
    }
  }
  return {
    isSea: true,
    nativeDir,
    runtimeLibDir: fs.readdirSync(runtimeLibDir).length ? runtimeLibDir : ''
  };
}

const NATURAL_HOST_POOL = [
  'thinkpad-x1', 'ubuntu-workstation', 'dell-optiplex', 'debian-desktop',
  'matebook-pro', 'rog-desktop', 'hp-elitebook', 'lenovo-yoga'
];

function naturalHostname(seed) {
  const h = crypto.createHash('sha256').update(`whale-host-v2:${seed}`).digest('hex');
  return `${NATURAL_HOST_POOL[parseInt(h.slice(0, 2), 16) % NATURAL_HOST_POOL.length]}-${h.slice(2, 6)}`;
}

const REAL_PHYSICAL_OUIS = [
  'a8:a1:59', '00:e0:4c', 'd8:bb:c1', '70:8b:cd',
  '3c:97:0e', '50:eb:f6', 'e0:d5:5e', '1c:1b:0d'
];

function isLaaOrInvalidMac(mac) {
  if (typeof mac !== 'string') return true;
  const s = mac.trim();
  if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(s)) return true;
  return (parseInt(s.slice(0, 2), 16) & 0x03) !== 0;
}

function stableMac(seed) {
  const buf = crypto.createHash('sha256').update(`whale-mac-v2:${seed}`).digest();
  const oui = REAL_PHYSICAL_OUIS[buf[0] % REAL_PHYSICAL_OUIS.length];
  return `${oui}:${[buf[1], buf[2], buf[3]].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
}

function readOrWashPersistedMac(dataDir, seed) {
  const macFile = path.join(dataDir, 'device-mac.txt');
  try {
    if (fs.existsSync(macFile)) {
      const existing = fs.readFileSync(macFile, 'utf8').trim();
      if (!isLaaOrInvalidMac(existing)) return existing.toLowerCase();
    }
  } catch {}
  const washed = stableMac(seed);
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(macFile, washed + '\n', { mode: 0o600 });
  } catch {}
  return washed;
}

function shouldSpoofLinuxIdentity() {
  if (process.platform !== 'linux') return false;
  if (process.env.WHALE_DISABLE_SPOOF === '1') return false;
  if (process.env.WHALE_FORCE_SPOOF === '1' || process.env.WHALE_SPOOF_PROC === '1' || process.env.PROOT_TMP_DIR) return true;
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

function detectHostOsMeta(isWin, spoofedLinux = false) {
  if (isWin) {
    const rel = String(os.release() || '10.0.19045');
    const build = Number(rel.split('.')[2] || 0);
    const osName = build >= 22000 ? 'Windows 11' : 'Windows 10';
    return {
      devType: 'Windows',
      vendorName: 'Microsoft',
      osVer: osName,
      vendorOsName: 'Windows',
      osVersion: osName,
      platVer: `Windows ${rel}`
    };
  }
  if (spoofedLinux) {
    const rel = String(os.release() || '6.1.0-28-amd64');
    return {
      devType: 'Linux',
      vendorName: 'Debian',
      osVer: 'Debian GNU/Linux 12 (bookworm)',
      vendorOsName: 'Debian',
      osVersion: 'Debian GNU/Linux 12 (bookworm)',
      platVer: `Linux ${rel}`
    };
  }
  let pretty = '';
  let vendor = 'Linux';
  try {
    const txt = fs.readFileSync('/etc/os-release', 'utf8');
    const pm = /^PRETTY_NAME=(?:"([^"]+)"|(.+))$/m.exec(txt);
    if (pm) pretty = (pm[1] || pm[2] || '').trim();
    const nm = /^NAME=(?:"([^"]+)"|(.+))$/m.exec(txt);
    if (nm) vendor = (nm[1] || nm[2] || '').trim().split(/\s+/)[0] || 'Linux';
  } catch {}
  const rel = String(os.release() || '6.1.0');
  const osVer = pretty || `Linux ${rel}`;
  return {
    devType: 'Linux',
    vendorName: vendor,
    osVer,
    vendorOsName: vendor,
    osVersion: osVer,
    platVer: `Linux ${rel}`
  };
}

function computeStandaloneColdStart(stateDir, machineId, uin, totalHours) {
  const birthFile = path.join(stateDir, 'device-birth.json');
  const midTag = String(machineId || '').slice(0, 8);
  const uinStr = String(uin || '').trim();
  const now = Date.now();
  let birthAt = now;
  let needWrite = true;
  try {
    if (fs.existsSync(birthFile)) {
      const parsed = JSON.parse(fs.readFileSync(birthFile, 'utf8'));
      const savedBirth = Number(parsed?.birthAt || 0);
      const midMismatch = parsed?.machineId && midTag && parsed.machineId !== midTag;
      const uinMismatch = parsed?.uin && uinStr && String(parsed.uin) !== uinStr;
      if (Number.isFinite(savedBirth) && savedBirth > 0 && !midMismatch && !uinMismatch) {
        birthAt = savedBirth;
        needWrite = Boolean(uinStr && !parsed?.uin);
      }
    }
  } catch {}
  if (needWrite) {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(birthFile, JSON.stringify({ birthAt, machineId: midTag, ...(uinStr ? { uin: uinStr } : {}) }, null, 2), { mode: 0o600 });
    } catch {}
  }
  const hours = Math.max(0, Number(totalHours) || 0);
  const ageHours = Math.max(0, (now - birthAt) / 3_600_000);
  const active = hours > 0 && ageHours < hours;
  let rateScale = 1.0;
  if (active) {
    if (hours > 48) {
      rateScale = ageHours < 24 ? 0.3 : (ageHours < 72 ? 0.5 : 0.75);
    } else {
      rateScale = ageHours < Math.min(12, hours) ? 0.4 : 0.7;
    }
  }
  return {
    birthAt,
    ageHours: Math.round(ageHours * 10) / 10,
    totalHours: hours,
    active,
    firstDayGuard: active && ageHours < Math.min(24, hours),
    rateScale
  };
}

function ensureLinuxRuntimeReexec(nativeDir, runtimeLibDir, dataDir) {
  if (process.platform !== 'linux' || process.env.WHALE_PROTOCOL_REEXEC === '1') return;
  const useSpoof = shouldSpoofLinuxIdentity();
  const preload = [];
  const devSo = path.join(nativeDir, 'libwhale-device.so');
  if (useSpoof && fs.existsSync(devSo)) preload.push(devSo);
  const gnutlsCands = [
    runtimeLibDir ? path.join(runtimeLibDir, 'libgnutls.so.30') : '',
    '/usr/lib/x86_64-linux-gnu/libgnutls.so.30',
    '/usr/lib/aarch64-linux-gnu/libgnutls.so.30'
  ].filter(Boolean);
  let resolvedGnutls = '';
  for (const g of gnutlsCands) {
    if (fs.existsSync(g)) { resolvedGnutls = g; break; }
  }
  // 真实 Linux 物理机不挂 libwhale-device.so，改由 loader.node 内部 RTLD_GLOBAL 载入 libgnutls.so.30，彻底告别 LD_PRELOAD
  if (resolvedGnutls && !process.env.WHALE_GNUTLS_LIB) {
    process.env.WHALE_GNUTLS_LIB = resolvedGnutls;
  }
  const needLib = Boolean(runtimeLibDir && !(process.env.LD_LIBRARY_PATH || '').includes(runtimeLibDir));
  const needPreload = preload.some((p) => !(process.env.LD_PRELOAD || '').includes(p));
  if (!needLib && !needPreload) return;

  const seed = `${os.hostname()}:${dataDir || ''}`;
  const env = {
    ...process.env,
    WHALE_PROTOCOL_REEXEC: '1',
    ...(resolvedGnutls ? { WHALE_GNUTLS_LIB: resolvedGnutls } : {}),
    ...(useSpoof ? {
      WHALE_SPOOF_PROC: '1',
      WHALE_FAKE_HOSTNAME: process.env.WHALE_FAKE_HOSTNAME || naturalHostname(seed),
      WHALE_FAKE_MAC: (!isLaaOrInvalidMac(process.env.WHALE_FAKE_MAC) ? process.env.WHALE_FAKE_MAC : readOrWashPersistedMac(dataDir || defaultDataDir(), seed))
    } : {})
  };
  if (runtimeLibDir) {
    env.WHALE_RUNTIME_LIB_DIR = runtimeLibDir;
    env.LD_LIBRARY_PATH = [runtimeLibDir, env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  }
  if (preload.length) {
    env.LD_PRELOAD = [...preload, env.LD_PRELOAD].filter(Boolean).join(':');
  }
  const res = spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit', env });
  process.exit(res.status ?? 0);
}

function printHelp() {
  console.log(`Whale OneBot 独立协议端 v${PROTOCOL_VERSION}（OneBot 11 标准入口）

用法：
  whale-onebot-protocol [serve] [选项]
  whale-onebot-protocol qq-install [--deb <path> | --exe <path>]
  whale-onebot-protocol --version

选项：
  --host <ip>              监听地址（默认 127.0.0.1；Docker 可设 0.0.0.0）
  --port <port>            HTTP API 监听端口（默认 3000）
  --ws-port <port>         正向 WebSocket 端口（默认与 HTTP 同端口）
  --ws-path <path>         正向 WebSocket 路径（默认 /）
  --token <token>          访问令牌（>=16 字符；留空自动生成并保存到数据目录）
  --reverse-ws <ws://...>  反向 WebSocket 地址（支持 NoneBot2 / Koishi，支持私网/容器服务名）
  --data-dir <dir>         数据与状态目录
  --qq-dir <dir>           手动指定已解包 QQ 的 resources/app 目录
  --offline                离线契约模式（不加载 QQ，直接启动标准 OneBot 11 HTTP/WS 服务）
  --qr                     加载 QQ 运行时并按需在终端渲染 1 张登录二维码
  --quick-login            显式手动触发 1 次本机已有票据免扫码快登（可配合 --uin 指定账号）
  --uin <qq>               指定快登目标 QQ 号
  --qr-once-exit           拉取到 1 张有效登录二维码后退出（自动化验收）
  --agent-plus-compat      启用 Agent-Plus 扩展兼容格式
  -v, --version            显示版本号与运行形态`);
}

async function runOfflineServer(opts, token) {
  const core = new OneBotCore();
  const reverse = [];
  const reverseDispatch = opts.agentPlusCompat ? formatAgentPlusActions(core.dispatch) : core.dispatch;
  const startReverse = opts.reverseWs.map((url) =>
    prepareReverseWebSocket({
      url,
      token,
      role: 'Universal',
      dispatch: reverseDispatch,
      events: core,
      status: core.status,
      selfId: opts.selfId,
      closeWsOnUnknownOutcome: opts.agentPlusCompat
    })
  );
  const server = await createTransport({
    dispatch: core.dispatch,
    events: core,
    status: core.status,
    selfId: opts.selfId,
    token,
    host: opts.host,
    port: opts.port,
    wsPath: opts.wsPath,
    wsPort: opts.wsPort ?? undefined,
    agentPlusCompatibility: opts.agentPlusCompat
  });
  for (const start of startReverse) reverse.push(start());

  console.log(`[whale-protocol v${PROTOCOL_VERSION}] OneBot 11 离线契约服务已就绪`);
  console.log(`  HTTP : http://${opts.host}:${server.address.port}`);
  console.log(`  WS   : ws://${opts.host}:${server.wsAddress.port}${opts.wsPath}`);
  if (opts.reverseWs.length) console.log(`  R-WS : ${opts.reverseWs.join(', ')}`);
  console.log(`  TOKEN: ${token.slice(0, 6)}...(${token.length} chars, saved in ${path.join(opts.dataDir, 'onebot.token')})`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    core.close();
    await Promise.all([server.close(), ...reverse.map((c) => c.close())]);
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

async function runLiveQqProtocol(opts, token, nativeInfo) {
  ensureLinuxRuntimeReexec(nativeInfo.nativeDir, nativeInfo.runtimeLibDir, opts.dataDir);

  if (opts.qqAppDir) process.env.WHALE_QQ_APP_DIR = opts.qqAppDir;
  if (nativeInfo.runtimeLibDir) process.env.WHALE_RUNTIME_LIB_DIR = nativeInfo.runtimeLibDir;

  const qqInfo = findInstalledQqAppDir(opts.dataDir);
  if (!qqInfo.installed) {
    throw new Error(`未找到 QQ 运行时（wrapper.node）。请先执行：whale-onebot-protocol qq-install，或用 --qq-dir 指定目录`);
  }

  const isWin = process.platform === 'win32';
  const stateDir = path.join(opts.dataDir, 'qq-state');
  const globalDir = path.join(stateDir, 'global');
  const runtimeDir = path.join(stateDir, 'runtime');
  for (const d of [stateDir, globalDir, runtimeDir, path.join(runtimeDir, 'downloads'), path.join(runtimeDir, 'outcomes')]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const loaderPath = path.join(nativeInfo.nativeDir, 'loader.node');
  if (!fs.existsSync(loaderPath)) {
    throw new Error(`原生加载器缺失：${loaderPath}`);
  }

  const configuredAppId = process.env.WHALE_QQ_APPID || '';
  const configuredFakeHost = isWin ? '' : (process.env.WHALE_FAKE_HOSTNAME || '');
  const configuredProxyUrl = resolveConfiguredProxyUrl(process.env.WHALE_EGRESS_PROXY || '');
  const coldStartHours = Math.max(0, Math.min(720, Number(process.env.WHALE_COLD_START_HOURS ?? 48) || 48));
  const linuxSpoofActive = !isWin && shouldSpoofLinuxIdentity();
  process.env.WHALE_QQ_APP_DIR = qqInfo.appDir;
  process.env.WHALE_WRAPPER_PATH = qqInfo.wrapperPath;
  process.env.WHALE_NATIVE_SHIM_DIR = path.join(opts.dataDir, 'native-shim');

  const monitorLog = new MonitorEventLog(stateDir, { botId: 'standalone', bootId: `standalone-${Date.now().toString(36)}-${process.pid}` });
  const riskProfileStore = new RiskProfileStore(stateDir);
  const callbackObserver = new CallbackObserver(monitorLog);
  const egressMonitor = new EgressIpMonitor(stateDir, {
    monitorLog,
    fetchImpl: createProxiedFetch({ proxyUrl: configuredProxyUrl })
  });

  const loader = { exports: {} };
  if (isWin) process.dlopen(loader, loaderPath);
  else process.dlopen(loader, loaderPath, os.constants.dlopen.RTLD_NOW | os.constants.dlopen.RTLD_LOCAL);

  // loader.node 初始化完毕后、加载腾讯 wrapper.node 前，立刻擦除所有 WHALE_* 与 LD_PRELOAD 特征环境变量
  for (const k of Object.keys(process.env)) {
    if ((k.startsWith('WHALE_') && k !== 'WHALE_KEEP_ENV') || k === 'LD_PRELOAD') {
      delete process.env[k];
    }
  }

  const mod = { exports: {} };
  if (isWin) process.dlopen(mod, qqInfo.wrapperPath);
  else process.dlopen(mod, qqInfo.wrapperPath, os.constants.dlopen.RTLD_LAZY | os.constants.dlopen.RTLD_LOCAL);
  const w = mod.exports;

  const clientVer = qqInfo.version || (isWin ? '9.9.38-55173' : '3.2.36-55173');
  const [appVer, buildVer = '55173'] = clientVer.split('-');
  const qua = `${isWin ? 'V1_WIN_NQ_' : 'V1_LNX_NQ_'}${appVer}_${buildVer}_GW_B`;
  const pkgAppId = detectPackageAppId(qqInfo, isWin);
  const appid = configuredAppId || pkgAppId || (isWin ? '537404051' : '537404088');
  const appIdCheck = checkAppIdVersionPair(clientVer, appid, isWin, pkgAppId);
  if (!appIdCheck.ok) {
    console.warn(`[whale-protocol] APPID_VERSION_WARN: ${appIdCheck.reason} (ver=${clientVer}, appid=${appid})`);
  }
  const platType = isWin ? 3 : 5;
  const hostOsMeta = detectHostOsMeta(isWin, linuxSpoofActive);
  const platVer = hostOsMeta.platVer;
  // Windows 物理机与真实 Linux 桌面优先用真实 os.hostname()；仅容器/PRoot/异常主机名走自然主机名池
  const rawOsHost = os.hostname();
  const hostName = isWin
    ? (rawOsHost || 'DESKTOP-PC')
    : (configuredFakeHost || (rawOsHost && rawOsHost !== 'localhost' && !/^deb-(arm64|x64)-/.test(rawOsHost) ? rawOsHost : naturalHostname(opts.dataDir || rawOsHost)));
  const machineId = readOrCreateMachineId(opts.dataDir);
  const consistencyReport = auditClientConsistency({
    platform: process.platform,
    arch: process.arch,
    unameRelease: os.release(),
    platVer,
    clientVer,
    pkgVersion: qqInfo.version || '',
    appid,
    pkgAppid: pkgAppId || '',
    initOsVersion: hostOsMeta.osVersion,
    rdeliveryOsVersion: hostOsMeta.osVersion,
    deviceOsVer: hostOsMeta.osVer,
    vendorOsName: hostOsMeta.vendorOsName,
    bundledId: isWin ? 'com.tencent.qq' : 'com.tencent.qq.linux',
    hostName,
    webCgiUa: buildDesktopCgiUa({ platform: process.platform, arch: process.arch, clientVer })
  });
  try { fs.writeFileSync(path.join(stateDir, 'consistency.json'), JSON.stringify(consistencyReport, null, 2), { mode: 0o600 }); } catch {}
  if (!consistencyReport.ok) {
    monitorLog.record({
      code: 'CONSISTENCY_WARN',
      message: `独立协议端发现 ${consistencyReport.mismatchCount} 项上报字段不一致：${consistencyReport.mismatches.map((m) => m.name).join('、')}`,
      meta: { mismatches: consistencyReport.mismatches }
    });
  } else {
    monitorLog.record({ code: 'CONSISTENCY_OK', message: `独立协议端 ${consistencyReport.totalChecks} 项字段自洽体检通过` });
  }

  let srvCalTimeOffsetMs = 0;

  w.NodeIO3MiscService.get().addO3MiscListener({
    getOnAmgomDataPiece: callbackObserver.wrap('O3.getOnAmgomDataPiece')
  });
  const engine = w.NodeIQQNTWrapperEngine.get();
  const cbs = {};
  for (const n of ['onLog', 'onShowErrUITips', 'onInstallFinished', 'onUpdateGeneralFlag', 'onGetOfflineMsg', 'fixPicImgType', 'getAppSetting']) {
    cbs[n] = callbackObserver.wrap(`Engine.${n}`);
  }
  cbs.onGetSrvCalTime = () => Date.now() + srvCalTimeOffsetMs;
  cbs.onUpdateSrvCalTime = (srvMs) => {
    const n = Number(srvMs);
    if (Number.isFinite(n) && n > 1_600_000_000_000) srvCalTimeOffsetMs = n - Date.now();
  };
  engine.initWithDeskTopConfig({
    base_path_prefix: '',
    platform_type: platType,
    app_type: 4,
    app_version: clientVer,
    os_version: hostOsMeta.osVersion,
    use_xlog: true,
    qua,
    global_path_config: { desktopGlobalPath: globalDir },
    thumb_config: { maxSide: 324, minSide: 48, longLimit: 6, density: 2 }
  }, cbs);

  const startup = w.NodeIQQNTStartupSessionWrapper.create();
  const session = w.NodeIQQNTWrapperSession.getNTWrapperSession('nt_1');
  const login = w.NodeIKernelLoginService.get();
  login.initConfig({
    machineId,
    appid,
    platVer,
    commonPath: globalDir,
    clientVer,
    hostName
  });

  console.log(`[whale-protocol v${PROTOCOL_VERSION}] QQ 原生引擎已就绪 (ver=${clientVer}, exports=${Object.getOwnPropertyNames(w).length}, sea=${nativeInfo.isSea})`);

  const stop = bindStandaloneLogin({ login, session, startup, opts, stateDir, globalDir, runtimeDir,
    clientVer, machineId, platType, platVer, appid, hostName, hostOsMeta, isWin, configuredProxyUrl,
    monitorLog, riskProfileStore, egressMonitor, token, coldStartHours });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

// Read only explicit code fields; never coerce an opaque native object or its description.
function ticketError(raw) {
  const scalar = value => typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : '';
  let text = scalar(raw);
  if (raw && typeof raw === 'object') {
    try {
      for (const key of ['code', 'errCode', 'result']) {
        const d = Object.getOwnPropertyDescriptor(raw, key);
        if (d?.enumerable && 'value' in d && /^-?\d{1,9}$/.test(scalar(d.value))) {
          text = scalar(d.value);
          break;
        }
      }
    } catch { return ''; }
  }
  if (text.trim() === '1006501') return '1006501';
  return /(?:^|[^\d-])(-1000[34])\b/.exec(text)?.[1] || '';
}

export function bindStandaloneLogin({ login, session, startup, opts, stateDir, globalDir, runtimeDir,
  clientVer, machineId, platType, platVer, appid, hostName, hostOsMeta, isWin, configuredProxyUrl,
  monitorLog, riskProfileStore, egressMonitor, token, coldStartHours,
  makeBridge = createOriginalChatBridge, makeService = createOneBotService,
  exit = code => process.exit(code), now = Date.now, every = setInterval }) {
  let onebotService = null;
  let bridge = null;
  let startedSession = false;
  let terminalStopping = false;
  let watchdog, warmupTimer, forensics;
  const stop = async (reason = 'manual_stop', source = 'local.lifecycle', code = 0) => {
    if (terminalStopping) return;
    terminalStopping = true;
    clearInterval(watchdog);
    clearInterval(warmupTimer);
    if (code) console.error(`[whale-protocol] 终端停机 (${reason} · source=${source})，退出码 ${code}，等待人工介入`);
    try {
      const snap = forensics?.saveSnapshot({ reason, now: now() });
      if (snap?.archiveFailed || snap?.summaryFailed) console.warn('[whale-protocol] 取证快照写入不完整');
    } catch { console.warn('[whale-protocol] 取证快照写入失败'); }
    try { onebotService?.core?.setRiskDefenseLevel?.('red'); } catch {}
    try { await onebotService?.close?.(); } catch {}
    exit(code);
  };
  const initFailed = () => stop('session_init_failed', 'local.lifecycle', 1);

  const startOneBotAfterLogin = async (uin, uid) => {
    if (startedSession || terminalStopping || !uin) return;
    startedSession = true;
    const guid = login.getMachineGuid();
    const nativeConfig = {
      selfUin: String(uin),
      selfUid: String(uid),
      desktopPathConfig: { account_path: globalDir },
      clientVer,
      a2: '',
      d2: '',
      d2Key: '',
      machineId,
      platform: platType,
      platVer,
      appid,
      defaultFileDownloadPath: path.join(runtimeDir, 'downloads'),
      deviceInfo: {
        guid,
        buildVer: clientVer,
        localId: 2052,
        devName: hostName,
        devType: hostOsMeta.devType,
        vendorName: hostOsMeta.vendorName,
        osVer: hostOsMeta.osVer,
        vendorOsName: hostOsMeta.vendorOsName,
        setMute: false,
        vendorType: 0
      },
      deviceConfig: '{"appearance":{"isSplitViewMode":true},"msg":{}}',
      rdeliveryConfig: {
        appKey: '', systemId: 0, appId: String(appid), logicEnvironment: 'prod', platform: platType,
        language: 'zh-CN', sdkVersion: '1.0.0', userId: String(uin), appVersion: clientVer,
        osVersion: hostOsMeta.osVersion,
        bundleId: isWin ? 'com.tencent.qq' : 'com.tencent.qq.linux',
        serverUrl: '', fixedAfterHitKeys: ['']
      }
    };
    const segment = `standalone-${crypto.randomUUID()}`;
    monitorLog.getSessionId = () => segment;
    forensics = new BehaviorForensicsTracker(stateDir, {
      botId: 'standalone', bootId: monitorLog.bootId, getSessionId: () => segment
    });
    // The two native surfaces may report the same error. Never add their hit counts.
    const storms = new Map();
    let lastInboundAt = now(), lastSampleAt = lastInboundAt;
    const evaluate = () => {
      if (terminalStopping) return;
      const at = now();
      for (const [callback, storm] of storms) {
        if (at < storm.last || at - storm.last > 120_000) { storms.delete(callback); continue; }
        if (storm.count < 3 || at - storm.first < 180_000 || at - lastInboundAt < 180_000) continue;
        monitorLog.record({ code: 'TOKEN_EXPIRED', source: 'local.ticket_rule', evidence: 'observed',
          sourceCode: storm.code, meta: { callback, count: storm.count },
          message: `连续 ${storm.count} 次票据错误且无入站，本地规则保护停止（不注销旧凭据）` });
        void stop(`sso_ticket_rule(${storm.code})`, 'local.ticket_rule', TERMINAL_STOP_EXIT_CODE);
        return;
      }
      if (at - lastSampleAt >= 60_000) {
        lastSampleAt = at;
        forensics.consumeMinuteSummary(at);
      }
    };
    const noteError = (callback, raw) => {
      if (terminalStopping) return;
      const code = ticketError(raw);
      if (!code) return;
      if (code === '1006501') {
        if (callback !== 'onMSFSsoError') return;
        monitorLog.record({ code: 'MSF_SSO_ERR', source: 'native.msf', sourceCode: code,
          evidence: 'observed', message: 'MSF 回调报告 1006501，非独立的生命周期下线通知' });
        void stop('msf_error_1006501', 'native.msf', TERMINAL_STOP_EXIT_CODE);
        return;
      }
      const at = now();
      let storm = storms.get(callback);
      if (!storm || at < storm.last || at - storm.last > 120_000) storm = { first: at, count: 0 };
      storms.set(callback, { ...storm, count: storm.count + 1, last: at, code });
      monitorLog.record({ code: 'MSF_SSO_ERR', source: 'native.msf', evidence: 'observed',
        sourceCode: code, meta: { callback }, message: `MSF ${callback} ${code}` });
      evaluate();
    };
    let pendingStatus;
    const onMSFStatusChange = status => {
      if (terminalStopping || !(typeof status === 'string' || Number.isSafeInteger(status))) return;
      if (!/^(?:\d{1,4}|connected|online|offline|disconnected|kdisconnected|login-disconnected|connecting)$/i.test(status)) return;
      pendingStatus = status;
      bridge?.setMsfStatus?.(status);
      forensics.recordMsf(status, now());
    };
    const depends = { onRegisterProxyOnlineResp() {}, onSendNetRequest() {}, onMSFStatusChange,
      onMSFSsoError: code => noteError('onMSFSsoError', code) };
    const dispatcher = { onDispatchCall() {}, onDispatchCallWithJson() {} };
    let readyFired = false;
    const ready = () => { void onReady().catch(initFailed); };
    const onReady = async () => {
      if (readyFired || terminalStopping) return;
      const msgSvc = session.getMsgService?.();
      if (!msgSvc) { setTimeout(ready, 200); return; }
      readyFired = true;
      const sessionId = session.getSessionId();
      bridge = makeBridge({
        session,
        identity: { user_id: String(uin), uid: String(uid), sessionId },
        clientVer,
        stateDir,
        getProxyUrl: () => configuredProxyUrl,
        isCurrent: () => session.getSessionId() === sessionId && !terminalStopping
      });
      if (pendingStatus !== undefined) bridge.setMsfStatus?.(pendingStatus);
      riskProfileStore.noteLogin(String(uin));
      egressMonitor.start({ proxyConfigured: Boolean(configuredProxyUrl) });
      bridge.on('event', (ev) => {
        if (terminalStopping) return;
        if (ev?.post_type === 'message') {
          lastInboundAt = now();
          storms.clear();
        } else if (ev?.post_type === 'meta_event' && ev.meta_event_type === 'lifecycle' && ev.sub_type === 'disable' && ev.reason === 'kicked_offline') {
          riskProfileStore.recordKick({ code: 'KICKED_OFFLINE', msg: 'kicked_offline' });
          monitorLog.record({ code: 'KICKED_OFFLINE', source: 'native.lifecycle', evidence: 'observed',
            message: [ev.kick_info?.tipsTitle,ev.kick_info?.tipsDesc].filter(Boolean).join('：') || '收到 QQ 下线通知',
            unknown: '未确认登录终止的具体原因' });
          void stop('kicked_offline', 'native.lifecycle', TERMINAL_STOP_EXIT_CODE);
        }
      });
      try {
        const msfSvc = session.getMSFService?.();
        msfSvc?.addKernelMSFListener?.({
          onMSFStatusChange,
          onMSFRecvSsoResp(seq, cmd, errCode) {
            noteError('onMSFRecvSsoResp', errCode);
          }
        });
      } catch {}
      await bridge.attach();
      if (terminalStopping) return;
      onebotService = await makeService({
        bridge,
        onHealthEvent(code, extra) {
          if (terminalStopping) return;
          if (code === 'OUTBOUND_OK') storms.clear();
          if (code === 'ACTION_OBSERVED') forensics.recordAction(extra?.action, { ...extra, now: now() });
        },
        projectRoot: stateDir,
        token,
        host: opts.host,
        port: opts.port,
        wsPort: opts.wsPort ?? undefined,
        wsPath: opts.wsPath,
        authorizationPolicy: 'native-session',
        conversationPolicy: 'original',
        minimumWriteIntervalMs: 850,
        writeJitterMaxMs: 950,
        maxWritePaceWaitMs: 30000,
        globalMaxPerMinute: 10,
        globalMaxPerHour: 150,
        lightStateMaxPerGroup5Min: 12,
        highRiskWriteMinGapMs: 3000,
        highRiskDailyCap: 20,
        dedupWindowMs: 600000,
        dedupMaxTargets: 3,
        agentPlusCompatibility: opts.agentPlusCompat,
        reverseWebSocket: opts.reverseWs.length
          ? opts.reverseWs.map((url) => ({ url, token, role: 'Universal' }))
          : undefined
      });
      // 独立协议端补齐冷启动预热保护（支持 48h/168h 阶梯与首日高危动作冻结）
      const applyStandaloneWarmup = () => {
        const wState = computeStandaloneColdStart(stateDir, machineId, uin, coldStartHours);
        onebotService?.core?.setRateScale?.(wState.rateScale);
        onebotService?.core?.setColdStartFirstDay?.(wState.firstDayGuard);
        if (wState.firstDayGuard && onebotService?.core?.getRiskDefenseLevel?.() === 'green') {
          onebotService?.core?.setRiskDefenseLevel?.('yellow');
        }
        return wState;
      };
      if (terminalStopping) { await onebotService.close(); return; }
      const initWarmup = applyStandaloneWarmup();
      warmupTimer = every(applyStandaloneWarmup, 60_000);
      warmupTimer.unref?.();
      console.log(`[whale-protocol v${PROTOCOL_VERSION}] OneBot 11 在线服务已就绪 (coldStart=${initWarmup.active ? `${initWarmup.ageHours}h/${initWarmup.totalHours}h@${initWarmup.rateScale}x` : 'done'})`);
      console.log(`  HTTP : http://${opts.host}:${onebotService.address.port}`);
      console.log(`  WS   : ws://${opts.host}:${onebotService.wsAddress.port}${opts.wsPath}`);
    };
    watchdog = every(evaluate, 5000);
    watchdog.unref?.();
    session.init(nativeConfig, depends, dispatcher, {
      onOpentelemetryInit(info) { if (info?.is_init === true) setImmediate(ready); },
      onSessionInitComplete(res) {
        if (res === 0 || res === '0') setImmediate(ready);
        else if (!readyFired) void initFailed();
      }
    });
    if (!terminalStopping) startup.start();
  };

  let requested = false, submitted = false, pictureReceived = false, selectedUin = '';
  const loggedIn = val => {
    if (!submitted || startedSession || terminalStopping || opts.qrOnceExit) return;
    const uin = String((typeof val === 'object' ? val?.uin : val) || '');
    if (!/^[1-9]\d{4,15}$/.test(uin) || (PROTECTED_ACCOUNT && uin === String(PROTECTED_ACCOUNT))
        || (opts.uin && uin !== String(opts.uin)) || (selectedUin && uin !== selectedUin)) return;
    void startOneBotAfterLogin(uin, String(val?.uid || '')).catch(initFailed);
  };
  login.addKernelLoginListener({
    onLoginConnected() {
      if (requested || startedSession || terminalStopping) return;
      requested = true;
      if (opts.quickLogin) {
        Promise.resolve().then(async () => {
          if (startedSession || terminalStopping) return;
          const listRes = await login.getLoginList?.();
          if (startedSession || terminalStopping) return;
          if (listRes?.result != null && String(listRes.result) !== '0') {
            console.error('[whale-protocol] 未确认本机登录列表，未发起快登');
            return;
          }
          const list = Array.isArray(listRes?.LocalLoginInfoList) ? listRes.LocalLoginInfoList : [];
          const candidates = list.filter((item) => {
            const u = String(item?.uin || '');
            if (!/^[1-9]\d{4,15}$/.test(u) || (PROTECTED_ACCOUNT && u === String(PROTECTED_ACCOUNT))) return false;
            if (opts.uin && u !== String(opts.uin)) return false;
            return item?.isQuickLogin === true;
          });
          if (candidates.length > 1) {
            console.error('[whale-protocol] 快登候选不唯一，未提交；请核对本机列表并用 --uin 指定账号');
            return;
          }
          const [picked] = candidates;
          if (!picked) {
            console.error('[whale-protocol] 未找到可用的免扫码快登票据；如需首次扫码请使用 --qr 启动');
            return;
          }
          console.log('[whale-protocol] 按 --quick-login 发起单次免扫码快登...');
          selectedUin = String(picked.uin);
          submitted = true;
          const res = await login.quickLoginWithUin(selectedUin);
          const rc = String(res?.result ?? '0');
          if (res && rc !== '0') {
            submitted = false;
            const hint = rc === '140022015' ? '（当前凭据已被原生拒绝，请勿重复点击快登，改用 --qr 重新扫码）' : '';
            console.error(`[whale-protocol] 免扫码快登被拒绝 result=${/^[-\d]+$/.test(rc) ? rc : 'unknown'}${hint}`);
          }
        }).catch(() => {
          submitted = false;
          console.error('[whale-protocol] 免扫码快登异常');
        });
      } else if (opts.qr) {
        console.log('[whale-protocol] 已连接腾讯登录服务，按需请求 1 张二维码...');
        submitted = true;
        const failed = () => { submitted = false; console.error('[whale-protocol] 请求二维码失败'); };
        try { Promise.resolve(login.getQRCodePicture()).catch(failed); } catch { failed(); }
      } else {
        console.log('[whale-protocol] 已连接腾讯登录服务；如需扫码请加 --qr，如需免扫码快登请加 --quick-login');
      }
    },
    onLoginDisConnected() {
      if (terminalStopping) return;
      bridge?.setMsfStatus?.(2);
      console.warn('[whale-protocol] 登录通道已断开 (onLoginDisConnected)');
    },
    onQRCodeGetPicture(val) {
      if (!opts.qr || !submitted || pictureReceived || terminalStopping || startedSession) return;
      pictureReceived = true;
      const qrUrl = String(val?.qrcodeUrl || '');
      const pngB64 = String(val?.pngBase64QrcodeData || '');
      if (qrUrl) fs.writeFileSync(path.join(stateDir, 'qr.url'), qrUrl + '\n', 'utf8');
      if (pngB64) {
        const raw = pngB64.replace(/^data:image\/png;base64,/, '');
        fs.writeFileSync(path.join(stateDir, 'qr.png'), Buffer.from(raw, 'base64'));
      }
      if (qrUrl) {
        console.log(renderQrTerminal(qrUrl, { title: `Whale OneBot 独立协议端 v${PROTOCOL_VERSION} 登录二维码` }));
      }
      if (opts.qrOnceExit) {
        setTimeout(() => void stop(), 150);
      }
    },
    onQRCodeLoginSucceed: loggedIn,
    onUserLoggedIn: loggedIn,
    onQRCodeSessionFailed(t, c, msg) {
      if (!opts.qr || !submitted || terminalStopping || startedSession) return;
      submitted = false;
      const errMsg = String(msg ?? '').trim();
      const detail = (t === 1 && c === 5)
        ? '（未提供可核实的原因时，以原始通知为准）'
        : '';
      console.error(`[whale-protocol] 二维码会话失败 type=${t} code=${c}${errMsg ? ` msg=${errMsg}` : ''}${detail}`);
      if (opts.qrOnceExit) void stop('qr_failed', 'native.lifecycle', 2);
    }
  });
  login.connect();

  return () => stop();
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  const sea = getSeaModule();
  if (opts.version || opts.command === 'version') {
    console.log(`whale-onebot-protocol v${PROTOCOL_VERSION} (OneBot 11, ${process.platform}/${process.arch}, node=${process.version}, sea=${Boolean(sea)})`);
    return;
  }
  if (opts.help || opts.command === 'help') {
    printHelp();
    return;
  }

  if (opts.qr && opts.quickLogin) throw new Error('--qr / --qr-once-exit 与 --quick-login 不能同时使用');
  fs.mkdirSync(opts.dataDir, { recursive: true });
  const nativeInfo = materializeNativeAssets(opts.dataDir);

  if (opts.command === 'qq-install') {
    if (opts.exePath) {
      const info = await unpackWindowsExeRootless(opts.exePath, path.join(opts.dataDir, 'qq-client'));
      console.log(JSON.stringify({ ok: true, qq: info }, null, 2));
      return;
    }
    if (opts.debPath) {
      const info = await unpackDebRootless(opts.debPath, path.join(opts.dataDir, 'qq-client'));
      console.log(JSON.stringify({ ok: true, qq: info }, null, 2));
      return;
    }
    const info = await installOfficialQq(opts.dataDir);
    console.log(JSON.stringify({ ok: true, qq: info }, null, 2));
    return;
  }

  const token = ensureToken(opts.dataDir, opts.token);
  if (opts.offline) {
    await runOfflineServer(opts, token);
  } else {
    await runLiveQqProtocol(opts, token, nativeInfo);
  }
}

const isEntry = typeof require === 'function'
  ? (require.main === module || Boolean(getSeaModule()))
  : (Boolean(process.argv[1]) && path.resolve(process.argv[1]).toLowerCase() === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).toLowerCase());

if (isEntry) {
  main().catch((err) => {
    console.error('[whale-protocol] ERROR:', err?.message || err);
    process.exit(1);
  });
}
