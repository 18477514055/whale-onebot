// [layer: shell-android] 容器内单进程统一入口：登录状态机（快登 / 按需扫码 / 账密+滑块）→ 建桥 → OneBot → Agent。
//
// ★ 2026-11-27 架构彻底合一（问答报告 Q3/Q5/Q6/Q8/Q9/Q10）：
//   1. 废弃并发 container-login.mjs 抢占 qq-state/global/nt_db/login.db；本进程统一接管登录与运行；
//   2. 严格按需出码：掉线或快登失败后立刻进入 waiting-manual-login / token-expired / kicked-offline 并告警，
//      绝不后台自动循环刷 50 张码；仅在收到人工 cmd.json (request_qr) 时请求 1 张码；
//   3. 零误杀看门狗：先核验快登可用性，绝不盲目杀进程把在线会话踢进扫码态；
//   4. 区分 MSF 会话异常、原生下线通知、用户发起的快登与扫码。只观察 WAL 大小。
import http from 'node:http';
import dns from 'node:dns';
import net from 'node:net';
import fs from 'node:fs';

// 避免双栈移动/家庭宽带下部分域名 IPv6 黑洞导致 30s 级连接超时
try { dns.setDefaultResultOrder('ipv4first'); } catch {}
try { net.setDefaultAutoSelectFamilyAttemptTimeout?.(500); } catch {}
import os from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CLEAN_REINIT_EXIT, MANUAL_QR_HANDOFF_EXIT, openManualQrRequests, validManualQrRequest } from './health/manual-qr-request.mjs';
import {
  createNativeWatchdogState,
  createAgentConsoleWatchdogState,
  createSsoTicketStormTracker,
  createFirstErrorWindow,
  createMinuteObservations,
  createHealthAnomalyTracker,
  inspectMsfCallback,
  isMsfTicketInvalidError,
  isMsfDisconnectedStatus,
  isMsfZeroStatus,
  classifyLoginError,
  sanitizeVerifyUrl,
  sanitizeQrUrl,
  readStableMachineId,
  readRestartHistory,
  recordRestartTimestamp,
  resolveContainerAccount,
  applyResolvedAccountToEnv,
  inspectQuickLoginList,
  verifiedLocalListReader,
  isAcceptableLoginIdentity,
  cleanUin,
  probeTcpConnectivity
} from './container-watchdog.mjs';

// 支持多 QQ 机器人按槽位隔离状态目录（--slot=<botId>）以及 Linux 原生宿主环境变量覆盖；
// 未传 WHALE_* 时 100% 兼容 Android proot 默认路径 /opt/whale/qq-state 等。
const SLOT_ARG = (process.argv.find((a) => a.startsWith('--slot=')) || '').slice('--slot='.length).replace(/[^A-Za-z0-9_-]/g, '');
const WHALE_HOME = process.env.WHALE_HOME ? path.resolve(process.env.WHALE_HOME) : '';
const RUNTIME_KIND = String(process.env.WHALE_RUNTIME || '').toLowerCase();
const IS_LINUX_NATIVE = RUNTIME_KIND === 'linux' || RUNTIME_KIND === 'windows' || RUNTIME_KIND === 'win32' || Boolean(WHALE_HOME);
const STATE = process.env.WHALE_STATE_DIR
  ? path.resolve(process.env.WHALE_STATE_DIR)
  : (WHALE_HOME
    ? (SLOT_ARG ? path.join(WHALE_HOME, 'qq-state-slots', SLOT_ARG) : path.join(WHALE_HOME, 'qq-state'))
    : (SLOT_ARG ? path.join('/opt/whale/qq-state-slots', SLOT_ARG) : '/opt/whale/qq-state'));
const GLOBAL = path.join(STATE, 'global');
const CMD_FILE = path.join(STATE, 'cmd.json');
// Android / Linux / Desktop 统一启用不可重放单 QR / 快登意图协议与跨代退出码 43
const qrBootId = process.argv.find(a => a.startsWith('--manual-qr='))?.slice('--manual-qr='.length);
const quickBootId = process.argv.find(a => a.startsWith('--manual-quick='))?.slice('--manual-quick='.length);
const loginScope = bootId => IS_LINUX_NATIVE ? { bootId, generation: process.env.WHALE_LOGIN_GENERATION || '' } : null;
const manualQrRequests = openManualQrRequests(STATE, Date.now, 'qr', loginScope(qrBootId));
const manualQuickRequests = openManualQrRequests(STATE, Date.now, 'quick', loginScope(quickBootId));
const manualQrBoot = !IS_LINUX_NATIVE && process.argv.includes('--manual-qr');
const CTL_FILE = path.join(STATE, '.ctl.json');
const BLACKBOX_FILE = path.join(STATE, 'blackbox.log');
const PROJECT = process.env.WHALE_PROJECT_DIR ? path.resolve(process.env.WHALE_PROJECT_DIR) : '/qq-onebot';
// [layer: shell-android] 容器内本脚本位于 /opt/whale/container-bot.mjs，协议源码位于 PROJECT (/qq-onebot/src/...)；
// 禁止在顶层写死相对路径 '../src/...'，否则在安卓 proot 内会解析到不存在的 /opt/src/... 导致点击启动 QQ 秒退。
const SCRIPT_PARENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function resolveProjectModuleUrl(relPath) {
  const candidates = [
    path.join(PROJECT, relPath),
    path.join(SCRIPT_PARENT_DIR, relPath),
    path.join('/qq-onebot', relPath)
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return pathToFileURL(p).href;
  }
  return pathToFileURL(candidates[0]).href;
}
const [
  { auditClientConsistency },
  { MonitorEventLog, RiskProfileStore, EgressIpMonitor, CallbackObserver, BehaviorForensicsTracker, desensitizeMonitorText },
  { createProxiedFetch, normalizeProxyUrl, resolveConfiguredProxyUrl },
  { buildDesktopCgiUa }
] = await Promise.all([
  import(resolveProjectModuleUrl('src/protocol/consistency.mjs')),
  import(resolveProjectModuleUrl('src/protocol/monitor-telemetry.mjs')),
  import(resolveProjectModuleUrl('src/bridge/proxy-fetch.mjs')),
  import(resolveProjectModuleUrl('src/bridge/web-cgi.mjs'))
]);
const RUNTIME = process.env.WHALE_RUNTIME_DIR
  ? path.resolve(process.env.WHALE_RUNTIME_DIR)
  : ((SLOT_ARG || IS_LINUX_NATIVE) ? path.join(STATE, 'runtime') : path.join(PROJECT, 'runtime'));
const QQ_APP_DIR_ENV = process.env.WHALE_QQ_APP_DIR ? path.resolve(process.env.WHALE_QQ_APP_DIR) : '';
const QQ_ROOT = process.env.WHALE_QQ_DIR
  ? path.resolve(process.env.WHALE_QQ_DIR)
  : (QQ_APP_DIR_ENV ? path.resolve(QQ_APP_DIR_ENV, '..', '..') : '/opt/QQ');
const NATIVE_DIR_ENV = process.env.WHALE_NATIVE_DIR ? path.resolve(process.env.WHALE_NATIVE_DIR) : '';
const LOADER = process.env.WHALE_LOADER_PATH
  ? path.resolve(process.env.WHALE_LOADER_PATH)
  : (NATIVE_DIR_ENV ? path.join(NATIVE_DIR_ENV, 'loader.node') : '/opt/whale/native/loader.node');
const WRAPPER = process.env.WHALE_WRAPPER_PATH
  ? path.resolve(process.env.WHALE_WRAPPER_PATH)
  : (QQ_APP_DIR_ENV ? path.join(QQ_APP_DIR_ENV, 'wrapper.node') : path.join(QQ_ROOT, 'resources/app/wrapper.node'));
const DEVICE_DIR = process.env.WHALE_DEVICE_DIR ? path.resolve(process.env.WHALE_DEVICE_DIR) : (WHALE_HOME ? path.join(WHALE_HOME, 'device') : '/opt/whale/device');
const AGENT_APP_DIR = process.env.WHALE_AGENT_APP_DIR ? path.resolve(process.env.WHALE_AGENT_APP_DIR) : '/input/agent-app';
const AGENT_DATA_DIR = process.env.WHALE_AGENT_DATA_DIR ? path.resolve(process.env.WHALE_AGENT_DATA_DIR) : (WHALE_HOME ? path.join(WHALE_HOME, 'agent-data') : '/agent/data');
const AGENT_HOME_DIR = process.env.WHALE_AGENT_HOME_DIR ? path.resolve(process.env.WHALE_AGENT_HOME_DIR) : (WHALE_HOME ? path.join(WHALE_HOME, 'agent-home') : '/agent/home');
const HEALTH_WRITER_SCRIPT = process.env.WHALE_HEALTH_WRITER ? path.resolve(process.env.WHALE_HEALTH_WRITER) : '/opt/whale/container-health-writer.mjs';
const CHILD_PATH_ENV = (() => {
  const base = process.env.WHALE_CHILD_PATH || process.env.PATH || '/usr/local/bin:/usr/bin:/bin';
  if (process.platform === 'win32') return base;
  // Android proot 内置 node/npm/npx/uv/uvx 在 /usr/local/bin，python3/git 在 /usr/bin；
  // 此前硬写 '/bin' 导致手机端所有 stdio MCP 必报 ENOENT，这里保证标准 POSIX 路径完整可用。
  const parts = String(base).split(':').filter(Boolean);
  for (const p of ['/usr/local/bin', '/usr/bin', '/bin']) {
    if (!parts.includes(p)) parts.push(p);
  }
  return parts.join(':');
})();
const INSTANCE_LOCK_ONLY = process.env.WHALE_INSTANCE_LOCK_ONLY === '1' || IS_LINUX_NATIVE;
const BOT_ID_ENV = String(process.env.WHALE_BOT_ID || SLOT_ARG || path.basename(STATE) || 'local').trim();
const REQUESTED_HTTP_PORT = Number(process.env.WHALE_ONEBOT_PORT || process.env.WHALE_BOT_PORT || 0);
const REQUESTED_WS_PORT = Number(process.env.WHALE_ONEBOT_WS_PORT || (REQUESTED_HTTP_PORT > 0 ? REQUESTED_HTTP_PORT + 1 : 0));
const ENV_ONEBOT_TOKEN = String(process.env.WHALE_ONEBOT_TOKEN || '').trim();
const LISTENER_READ_ONLY = process.env.WHALE_LISTENER_READ_ONLY === '1';
const AGENT_PORT_ENV = Number(process.env.WHALE_AGENT_PORT) || 41907;
const EGRESS_PROXY_ENV = resolveConfiguredProxyUrl(process.env.WHALE_EGRESS_PROXY || '');

const IS_WIN = process.platform === 'win32';
function detectClientMeta() {
  const pkgCands = [
    process.env.WHALE_QQ_PACKAGE_JSON ? path.resolve(process.env.WHALE_QQ_PACKAGE_JSON) : '',
    QQ_APP_DIR_ENV ? path.join(QQ_APP_DIR_ENV, 'package.json') : '',
    path.join(QQ_ROOT, 'resources/app/package.json'),
    path.join(path.dirname(WRAPPER), 'package.json'),
  ].filter(Boolean);
  for (const pkgFile of pkgCands) {
    try {
      const raw = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      const v = String(raw?.version || '').trim();
      const platKey = IS_WIN ? 'win32' : 'linux';
      const appid = String(raw?.appid?.[platKey] || '').trim();
      if (/^\d+\.\d+\.\d+-\d+$/.test(v) || /^\d{9,10}$/.test(appid)) {
        return {
          version: /^\d+\.\d+\.\d+-\d+$/.test(v) ? v : (IS_WIN ? '9.9.38-55173' : '3.2.36-55173'),
          appid: /^\d{9,10}$/.test(appid) ? appid : '',
          fromPackage: true,
        };
      }
    } catch { /* fallback */ }
  }
  return {
    version: IS_WIN ? '9.9.38-55173' : '3.2.36-55173',
    appid: '',
    fromPackage: false,
  };
}
const CLIENT_META = detectClientMeta();
const CLIENT_VER = CLIENT_META.version;
const CLIENT_APP_VER = CLIENT_VER.split('-')[0];
const CLIENT_BUILD = CLIENT_VER.split('-')[1] || '';
const CLIENT_QUA = (IS_WIN ? 'V1_WIN_NQ_' : 'V1_LNX_NQ_') + CLIENT_APP_VER + '_' + CLIENT_BUILD + '_GW_B';
const CLIENT_APPID = process.env.WHALE_QQ_APPID || CLIENT_META.appid || (IS_WIN ? '537404051' : '537404088');
const CLIENT_PLATFORM_TYPE = IS_WIN ? 3 : 5;
function detectContainerHostOsMeta(isWin) {
  if (isWin) {
    const rel = String(os.release() || '10.0.19045');
    const build = Number(rel.split('.')[2] || 0);
    const osName = build >= 22000 ? 'Windows 11' : 'Windows 10';
    return { devType: 'Windows', vendorName: 'Microsoft', osVer: osName, vendorOsName: 'Windows', osVersion: osName, platVer: `Windows ${rel}` };
  }
  const spoofed = Boolean(process.env.WHALE_FAKE_HOSTNAME || process.env.WHALE_SPOOF_PROC === '1' || process.env.PROOT_TMP_DIR);
  const rel = String(os.release() || '6.1.0-28-amd64');
  if (spoofed) {
    return { devType: 'Linux', vendorName: 'Debian', osVer: 'Debian GNU/Linux 12 (bookworm)', vendorOsName: 'Debian', osVersion: 'Debian GNU/Linux 12 (bookworm)', platVer: `Linux ${rel}` };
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
  const osVer = pretty || `Linux ${rel}`;
  return { devType: 'Linux', vendorName: vendor, osVer, vendorOsName: vendor, osVersion: osVer, platVer: `Linux ${rel}` };
}
const HOST_OS_META = detectContainerHostOsMeta(IS_WIN);
const CLIENT_PLAT_VER = HOST_OS_META.platVer;
const CLIENT_HOST_NAME = (!IS_WIN && process.env.WHALE_FAKE_HOSTNAME && String(process.env.WHALE_FAKE_HOSTNAME).trim()) || os.hostname();
const MACHINE_ID = readStableMachineId(DEVICE_DIR);

// P2-2 防风控：版本与 AppID 映射校验（优先信任随官方 QQ package.json 同版声明的 appid，避免版本更新后旧硬编码导致扫码被拒）
const VERIFIED_QQ_APPID_TABLE = {
  win32: { prefix: '9.', appids: new Set(['537404051', '537391474', '537291048', '537291049', '537300001']) },
  linux: { prefix: '3.', appids: new Set(['537404088', '537391511', '537403759', '537338938', '537258298']) }
};
const APPID_VERSION_MISMATCH = (() => {
  const rule = IS_WIN ? VERIFIED_QQ_APPID_TABLE.win32 : VERIFIED_QQ_APPID_TABLE.linux;
  if (!CLIENT_APP_VER.startsWith(rule.prefix)) {
    return `${IS_WIN ? 'win32' : 'linux'} 平台客户端版本 ${CLIENT_VER} 与预期前缀 ${rule.prefix} 不匹配`;
  }
  if (!/^\d{9,10}$/.test(String(CLIENT_APPID))) return `AppID 格式异常: ${CLIENT_APPID}`;
  if (CLIENT_META.appid && String(CLIENT_APPID) === CLIENT_META.appid) return '';
  if (!rule.appids.has(String(CLIENT_APPID))) return `${IS_WIN ? 'win32' : 'linux'} 平台 AppID ${CLIENT_APPID} 不在已验证白名单中`;
  return '';
})();

// 同步客户端版本号给 WebCgiClient 生成真实版本/架构 UA
process.env.WHALE_QQ_CLIENT_VER = CLIENT_VER;

// 统一读取当前生效的出口代理地址（优先 Agent config.json network.proxyUrl，回退启动环境变量）
function resolveActiveEgressProxyUrl() {
  try {
    const cfgFile = path.join(AGENT_DATA_DIR, 'config.json');
    if (fs.existsSync(cfgFile)) {
      const raw = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      const net = raw?.network || {};
      if (net.proxyEnabled === false) return '';
      const fromCfg = normalizeProxyUrl(net.proxyUrl || '');
      if (fromCfg) return fromCfg;
    }
  } catch {}
  return EGRESS_PROXY_ENV;
}

// 读取 Agent config.json 中的防风控与全局发信配额参数，透传给 OneBotCore（消除 UI 与运行态脱节）
function loadAntiRiskRuntimeConfig() {
  const defaults = {
    coldStartHours: 48,
    highRiskWriteMinGapMs: 3000,
    highRiskDailyCap: 20,
    globalMaxPerMinute: 10,
    globalMaxPerHour: 150,
    minimumWriteIntervalMs: 850,
    writeJitterMaxMs: 950,
    maxWritePaceWaitMs: 30_000,
    lightStateMaxPerGroup5Min: 12,
    dedupWindowMs: 600_000,
    dedupMaxTargets: 3
  };
  try {
    const cfgFile = path.join(AGENT_DATA_DIR, 'config.json');
    if (!fs.existsSync(cfgFile)) return defaults;
    const raw = JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, ''));
    const ar = raw?.antiRisk && typeof raw.antiRisk === 'object' ? raw.antiRisk : {};
    const send = raw?.send && typeof raw.send === 'object' ? raw.send : {};
    const clampInt = (v, min, max, fallback) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return fallback;
      return Math.max(min, Math.min(max, Math.round(n)));
    };
    return {
      coldStartHours: clampInt(ar.coldStartHours, 0, 720, defaults.coldStartHours),
      highRiskWriteMinGapMs: clampInt(ar.highRiskWriteMinGapMs, 0, 60_000, defaults.highRiskWriteMinGapMs),
      highRiskDailyCap: clampInt(ar.highRiskDailyCap, 0, 500, defaults.highRiskDailyCap),
      globalMaxPerMinute: clampInt(send.globalMaxPerMinute, 0, 120, defaults.globalMaxPerMinute),
      globalMaxPerHour: clampInt(send.globalMaxPerHour, 0, 3600, defaults.globalMaxPerHour),
      minimumWriteIntervalMs: clampInt(send.minimumWriteIntervalMs, 0, 10_000, defaults.minimumWriteIntervalMs),
      writeJitterMaxMs: clampInt(send.writeJitterMaxMs, 0, 10_000, defaults.writeJitterMaxMs),
      maxWritePaceWaitMs: clampInt(send.maxWritePaceWaitMs, 1000, 120_000, defaults.maxWritePaceWaitMs),
      lightStateMaxPerGroup5Min: clampInt(send.lightStateMaxPerGroup5Min, 0, 120, defaults.lightStateMaxPerGroup5Min),
      dedupWindowMs: clampInt(send.dedupWindowMs, 0, 3_600_000, defaults.dedupWindowMs),
      dedupMaxTargets: clampInt(send.dedupMaxTargets, 0, 50, defaults.dedupMaxTargets)
    };
  } catch {
    return defaults;
  }
}

// P2-3 防风控：新设备指纹冷启动预热期（默认 48 小时；支持 48h 老号档 / 168h 7天新号档由 config.json antiRisk.coldStartHours 覆盖）
const DEVICE_BIRTH_FILE = path.join(STATE, 'device-birth.json');
const ANTI_RISK_RUNTIME_CFG = loadAntiRiskRuntimeConfig();
const COLD_START_HOURS = ANTI_RISK_RUNTIME_CFG.coldStartHours;
function readOrInitDeviceBirth(currentUin = '') {
  const midTag = String(MACHINE_ID || '').slice(0, 8);
  const uinStr = String(currentUin || '').trim();
  try {
    if (fs.existsSync(DEVICE_BIRTH_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DEVICE_BIRTH_FILE, 'utf8'));
      const birthAt = Number(parsed?.birthAt || 0);
      const midChanged = Boolean(parsed?.machineId && midTag && parsed.machineId !== midTag);
      const uinChanged = Boolean(parsed?.uin && uinStr && String(parsed.uin) !== uinStr);
      if (Number.isFinite(birthAt) && birthAt > 0 && !midChanged && !uinChanged) {
        if (uinStr && !parsed?.uin) {
          try {
            fs.writeFileSync(DEVICE_BIRTH_FILE, JSON.stringify({ ...parsed, uin: uinStr }, null, 2), { mode: 0o600 });
          } catch {}
        }
        return birthAt;
      }
    }
  } catch {}
  const now = Date.now();
  try {
    fs.mkdirSync(STATE, { recursive: true, mode: 0o700 });
    fs.writeFileSync(DEVICE_BIRTH_FILE, JSON.stringify({
      birthAt: now,
      host: CLIENT_HOST_NAME,
      machineId: midTag,
      ...(uinStr ? { uin: uinStr } : {})
    }, null, 2), { mode: 0o600 });
  } catch {}
  return now;
}
let DEVICE_BIRTH_AT = readOrInitDeviceBirth();
function syncDeviceBirthForAccount(uin) {
  const nextBirth = readOrInitDeviceBirth(uin);
  if (nextBirth !== DEVICE_BIRTH_AT) {
    DEVICE_BIRTH_AT = nextBirth;
  }
}
function computeColdStartWarmup(now = Date.now()) {
  const totalHours = Math.max(0, Number(COLD_START_HOURS) || 0);
  const ageHours = Math.max(0, (now - DEVICE_BIRTH_AT) / 3_600_000);
  const active = totalHours > 0 && ageHours < totalHours;
  let factor = 1.0;
  if (active) {
    if (totalHours > 48) {
      // 168h（7天）新号/敏感号档：首日 0.3x → 2-3日 0.5x → 4-7日 0.75x
      factor = ageHours < 24 ? 0.3 : (ageHours < 72 ? 0.5 : 0.75);
    } else {
      // 48h 常规新设备档：0-12h 0.4x → 12-48h 0.7x
      factor = ageHours < Math.min(12, totalHours) ? 0.4 : 0.7;
    }
  }
  return {
    birthAt: DEVICE_BIRTH_AT,
    ageHours: Math.round(ageHours * 10) / 10,
    totalHours,
    active,
    firstDayGuard: active && ageHours < Math.min(24, totalHours),
    rateScale: factor,
    rateFactor: factor
  };
}

const resolvedAccount = resolveContainerAccount({
  env: process.env,
  stateDir: STATE,
  agentConfigFile: path.join(AGENT_DATA_DIR, 'config.json'),
  accountFile: path.join(PROJECT, 'src/config/account.mjs'),
});
let BOT_UIN = resolvedAccount.botUin;
const OWNER_UIN = resolvedAccount.ownerUin;
applyResolvedAccountToEnv(resolvedAccount, process.env);
const WITH_AGENT = process.argv.includes('--with-agent');

const dirs = [STATE, GLOBAL, RUNTIME, path.join(RUNTIME, 'global'), path.join(RUNTIME, 'downloads'),
  path.join(RUNTIME, 'outcomes'), path.join(PROJECT, 'runtime')];
for (const d of dirs) { try { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); } catch {} }

// 防掉线黑匣子环形日志：保留最近 120 条关键事件，触发 -10004/-10003/140022015/1006501 时落盘前后上下文
const blackboxRing = [];
let lastBlackboxDumpAt = 0;
function recordBlackbox(tag, detail = '') {
  const entry = `${new Date().toISOString()} [${tag}] ${String(detail || '')}`;
  blackboxRing.push(entry);
  if (blackboxRing.length > 120) blackboxRing.shift();
}
function dumpBlackbox(trigger) {
  const now = Date.now();
  if (now - lastBlackboxDumpAt < 30_000) return;
  lastBlackboxDumpAt = now;
  try {
    const header = `\n===== BLACKBOX DUMP ${new Date(now).toISOString()} trigger=${trigger} ver=${CLIENT_VER} host=${os.hostname()} =====\n`;
    fs.appendFileSync(BLACKBOX_FILE, header + blackboxRing.join('\n') + '\n', { mode: 0o600 });
  } catch {}
}

// bot.log 异步缓冲落盘 + 8 MB 双文件轮转（bot.log / bot.log.1），避免高频 fs.appendFileSync 阻塞主事件循环与磁盘无限膨胀
const BOT_LOG_FILE = path.join(STATE, 'bot.log');
const BOT_LOG_ROTATED_FILE = path.join(STATE, 'bot.log.1');
const BOT_LOG_MAX_BYTES = 8 * 1024 * 1024;
let botLogBuffer = [];
let botLogFlushing = false;
let botLogBytesSinceCheck = 0;

function rotateBotLogIfNeededSync() {
  try {
    const st = fs.statSync(BOT_LOG_FILE);
    if (st.size >= BOT_LOG_MAX_BYTES) {
      try { fs.unlinkSync(BOT_LOG_ROTATED_FILE); } catch {}
      fs.renameSync(BOT_LOG_FILE, BOT_LOG_ROTATED_FILE);
    }
  } catch {}
}

function flushBotLogAsync() {
  if (botLogFlushing || botLogBuffer.length === 0) return;
  botLogFlushing = true;
  const chunk = botLogBuffer.join('');
  botLogBuffer = [];
  botLogBytesSinceCheck += Buffer.byteLength(chunk);
  if (botLogBytesSinceCheck >= 256 * 1024) {
    botLogBytesSinceCheck = 0;
    rotateBotLogIfNeededSync();
  }
  fs.appendFile(BOT_LOG_FILE, chunk, () => {
    botLogFlushing = false;
    if (botLogBuffer.length > 0) flushBotLogAsync();
  });
}

function flushBotLogSync() {
  if (botLogBuffer.length === 0) return;
  const chunk = botLogBuffer.join('');
  botLogBuffer = [];
  try {
    rotateBotLogIfNeededSync();
    fs.appendFileSync(BOT_LOG_FILE, chunk);
  } catch {}
}
process.on('exit', flushBotLogSync);

function log(...a) {
  const msg = a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ');
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  botLogBuffer.push(line);
  if (botLogBuffer.length > 512) botLogBuffer.splice(0, botLogBuffer.length - 512);
  flushBotLogAsync();
  if (/MSF|KICK|140022|10065|WATCHDOG|LOGIN|OFFLINE|AGENT|BILI|bridge/.test(msg)) {
    recordBlackbox('LOG', msg);
  }
  if (/-10004|140022015|1006501|NATIVE_KICKED_OFFLINE/.test(msg)) {
    dumpBlackbox(msg.slice(0, 80));
  }
}

const state = {
  phase: 'starting',
  ...(IS_LINUX_NATIVE ? { loginGeneration:process.env.WHALE_LOGIN_GENERATION || '' } : {}),
  uin: null,
  uid: null,
  sessionId: null,
  onebot: null,
  startedAt: new Date().toISOString(),
  error: null,
  agent: null,
  // 2026-11-27 统一上下线诊断字段（供 App 状态页与远端同步渲染）
  canQuickLogin: false,
  quickRecord: 'unknown', quickFlag: 'unknown', quickStage: 'idle', quickLoginResultCode: null,
  needsManualLogin: false,
  offlineReason: '',
  offlineMessage: '',
  verifyUrl: '',
  verifyAt: 0,
  qrAt: 0,
  msfStatus: 'init',
  lastMsfError: '',
  lastMsfErrorAt: 0,
  lastHealthyAt: 0,
  lastWakeAt: 0,
  clientVer: CLIENT_VER,
  hostname: os.hostname(),
  kernelRelease: os.release(),
  pwdLoginStatus: null,
  srvClockOffsetMs: 0,
  coldStartWarmup: computeColdStartWarmup(),
  riskDefense: { level: 'green', reason: 'normal', updatedAt: Date.now(), escalations: 0 },
  riskProfile: null,
  consistency: null,
  egress: null,
  callbackStats: null,
};

// 第一模式统一监测中心事件流、跨会话风险档案、回调只读观测与出口 IP 观测（不干扰用户正常使用）
const BOOT_ID = 'b-' + Date.now().toString(36) + '-' + String(process.pid);
const monitorOptions = { botId: BOT_ID_ENV, bootId: BOOT_ID, getSessionId: () => state.loginSegmentId || '' };
const monitorLog = new MonitorEventLog(STATE, monitorOptions);
const riskProfileStore = new RiskProfileStore(STATE);
const callbackObserver = new CallbackObserver(monitorLog);
const behaviorForensics = new BehaviorForensicsTracker(STATE, monitorOptions);
const egressMonitor = new EgressIpMonitor(STATE, {
  monitorLog,
  fetchImpl: createProxiedFetch({ getProxyUrl: resolveActiveEgressProxyUrl }),
  onUpdate: (snap) => { state.egress = snap; }
});
state.riskProfile = riskProfileStore.summary();
state.egress = egressMonitor.snapshot();

// P3 防风控：三级自动风险降级状态机（Green / Yellow / Red）
const riskDefenseState = {
  level: 'green',
  reason: 'normal',
  updatedAt: Date.now(),
  lastIncidentAt: 0,
  escalations: 0,
};
function applyRiskDefenseLevel(level, reason = '') {
  const rank = { green: 0, yellow: 1, red: 2 };
  const next = rank[level] !== undefined ? level : 'green';
  const now = Date.now();
  if (next !== 'green') riskDefenseState.lastIncidentAt = now;
  const changed = next !== riskDefenseState.level;
  if (rank[next] > rank[riskDefenseState.level]) riskDefenseState.escalations += 1;
  riskDefenseState.level = next;
  riskDefenseState.reason = String(reason || (next === 'green' ? 'normal' : next));
  riskDefenseState.updatedAt = now;
  state.riskDefense = { ...riskDefenseState };
  try { onebot?.core?.setRiskDefenseLevel?.(next); } catch {}
  if (changed) {
    log(`RISK_DEFENSE level=${next} reason=${riskDefenseState.reason} escalations=${riskDefenseState.escalations}`);
    recordBlackbox('RISK_DEFENSE', `level=${next} reason=${riskDefenseState.reason}`);
    if (next === 'yellow') {
      monitorLog.record({ code: 'RISK_YELLOW', source:'local.policy', evidence:'observed', message: `本地策略档位变更：yellow · ${riskDefenseState.reason}` });
    } else if (next === 'red') {
      monitorLog.record({ code: 'RISK_RED', source:'local.policy', evidence:'observed', message: `本地策略档位变更：red · ${riskDefenseState.reason}` });
      dumpBlackbox(`risk-red-${riskDefenseState.reason}`);
    }
  }
}
function evaluateRiskDefenseRecovery(now = Date.now()) {
  state.coldStartWarmup = computeColdStartWarmup(now);
  if (riskDefenseState.level === 'yellow' && riskDefenseState.lastIncidentAt > 0 && now - riskDefenseState.lastIncidentAt >= 30 * 60_000) {
    // 30 分钟内无新增风控信号且已过冷启动首日保护期（统一 24h 口径），平滑恢复 green
    if (!state.coldStartWarmup.active || !state.coldStartWarmup.firstDayGuard) {
      applyRiskDefenseLevel('green', 'cooldown_recovered');
    }
  }
}
let finished = false;
let switchAccountPending = false;

// ---------------------------------------------------------------- 健康事件基座（D290）
// 契约：docs/2026-11-28-健康事件契约.md。★ 只加观测，不改任何既有判据与阈值。
// 设计：主循环只 push 内存队列（O(1)），落盘交给独立 worker（cmdline 带 --whale-health-writer）。
const HEALTH_DIR = path.join(STATE, 'health');
const SILENCE_THRESHOLD_DEFAULT = 60 * 60 * 1000;
let SILENCE_THRESHOLD_MS = SILENCE_THRESHOLD_DEFAULT;
let healthLog = null;              // createEventLog 实例
let silence = null;                // createSilenceTracker 实例
let healthWriter = null;           // 独立落盘 worker 进程
let healthWriterState = 'absent';  // absent|ok|degraded|exited|error
let healthWrittenLines = 0;
let healthWriteErrors = 0;
let healthUnconfirmed = 0;
let healthBatchSeq = 0;
const pendingWrites = new Map();
const protocolLag = monitorEventLoopDelay({resolution:100});
protocolLag.enable();
const silenceLastVerdict = { code: '', at: 0 };
let healthReady = false;
let healthTick = 0;
/** 独立的 tick 计数：bot.json 快照刷新与配置热读用不同周期，互不干扰。 */
let healthTick2 = 0;
const HEALTH_CONFIG_FILE = path.join(STATE, 'health-config.json');

/** 归一后的**生效**保活参数（D289/D290 + 2026-11-29 十五题裁定）；null = 尚未初始化。 */
let KEEPALIVE = null;
/** 上一次生效值的指纹（JSON），用于 60s 热更新时判断"用户真的改了没有"。 */
let KEEPALIVE_FP = '';
/** keepalive-config.mjs 模块句柄（动态 import，缺失时保持 null，不影响主链路）。 */
let keepAliveModule = null;

function readHealthConfigFile() {
  try { return JSON.parse(fs.readFileSync(HEALTH_CONFIG_FILE, 'utf8')) ?? {}; } catch { return {}; }
}

/**
 * 上一次写 SELF_HEAL_DISABLED 的墙钟，**按理由分别记录**。
 * ★ 2026-11-30 00:1x 实测教训：原先只有一个全局时间戳 ⇒ 「探活被拦」与「心跳降级被拦」
 *   共用一个 10 分钟窗口，先到的那个把后面的全挤掉（现场 5 条里 4 条都是 heartbeat，
 *   native_watchdog_tick 只留下 1 条）⇒ 观测期的数据不完整。改成 Map<reason, 上次时刻>。
 */
const selfHealSkipAt = new Map();

/**
 * ★ D291（2026-11-29 用户裁定）：**自愈总开关**，默认 **关**。
 *   原话：「代码也不用丢，但可以先把它们整体禁用一下……宁可机器人卡死也不要手动重启，保持登录态。
 *   先测测看这几天究竟有多少由异常卡死引起的。」
 *   关着的时候：探活 / 降级 / 温和唤醒 / 半死唤醒 / 自动重启或重建 / 心跳强制降级 全部停摆，
 *   只记录事件；恢复由人在界面上点「打开 QQ」。
 *   读顺序：health-config.json 顶层 `selfHealEnabled`（App 写的）→ `keepalive.system.selfHealEnabled` → 默认 false。
 *   ★ 每次都重读文件（约 200 字节），所以改完立刻生效，不用重启。
 */
/** 本地时区 YYYYMMDD（与 container-health-writer.mjs / HealthEventWriter.java 保持一致，避免 00:00-08:00 UTC 跨天劈叉）。 */
function localDayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

let selfHealCache = { checkedAt: 0, mtimeMs: -1, mode: 'limited', networkWake: false };

function readKeepAliveModeState() {
  const now = Date.now();
  // 2 秒内免重复 readFileSync，同时若文件 mtime 变化则立即穿透缓存
  if (now - selfHealCache.checkedAt < 2000) {
    try {
      const m = fs.statSync(HEALTH_CONFIG_FILE).mtimeMs;
      if (m === selfHealCache.mtimeMs) return selfHealCache;
    } catch {
      if (selfHealCache.mtimeMs === -1) return selfHealCache;
    }
  }
  let mtimeMs = -1;
  try { mtimeMs = fs.statSync(HEALTH_CONFIG_FILE).mtimeMs; } catch {}
  const cfg = readHealthConfigFile();
  let mode = 'limited';
  if (keepAliveModule && typeof keepAliveModule.resolveKeepAliveMode === 'function') {
    mode = keepAliveModule.resolveKeepAliveMode(cfg).mode;
  } else {
    const raw = String(cfg?.keepaliveMode ?? cfg?.keepalive?.system?.keepaliveMode ?? '').trim().toLowerCase();
    mode = raw === 'off' ? 'off' : 'limited';
  }
  const networkWake = mode !== 'off' && cfg?.keepalive?.system?.networkRecoveryWake === true;
  selfHealCache = { checkedAt: now, mtimeMs, mode, networkWake };
  return selfHealCache;
}

/** 当前全局保活模式：'off'（关闭） | 'limited'（有限，默认）；'full' 已硬锁不可启用。 */
function currentKeepAliveMode() {
  return readKeepAliveModeState().mode;
}

/** 兼容入口：仅当全局模式不为 off 时允许受控有限恢复。 */
function selfHealOn() {
  return currentKeepAliveMode() !== 'off';
}

/** 三档动作边界：只管与登录无关的独立组件；QQ 登录任何一档都不自动发起。 */
function componentPlan() {
  if (keepAliveModule && typeof keepAliveModule.componentRecoveryPlan === 'function') {
    return keepAliveModule.componentRecoveryPlan(KEEPALIVE);
  }
  const mode = currentKeepAliveMode();
  return { mode, restartExited: mode !== 'off', recoverHung: mode === 'full', observe: true, autoLogin: false };
}

/** 是否允许 Android 网络切换回调触发不掐网轻同步（有限模式默认关闭）。 */
function networkRecoveryWakeOn() {
  return readKeepAliveModeState().networkWake === true;
}

/** 总开关关着时，记一条可归因的"本可以动、但按裁定没动"事件（**按理由**各节流 10 分钟）。 */
function noteSelfHealSkipped(reason, extra) {
  const key = String(reason || '');
  const now = Date.now();
  if (now - (selfHealSkipAt.get(key) || 0) < 600_000) return;
  selfHealSkipAt.set(key, now);
  try {
    healthEmit({
      kind: 'decision', code: 'SELF_HEAL_DISABLED', evidence: 'observed',
      rule: { id: 'selfHealEnabled', threshold: 0, actual: 0 },
      snapshot: { reason: key, msfStatus: String(state.msfStatus ?? ''), phase: state.phase,
        ...(extra && typeof extra === 'object' ? extra : {}) },
      decision: 'observe_only',
      detail: '自愈总开关=关：本应执行「' + key + '」，按裁定只记录不动作'
    });
  } catch {}
}


/**
 * 今天的事件文件名（**读实际存在的文件**，不是拼一个假路径）。
 * 不存在就返回空串——「今天还没写过」和「写到 events-XXXX.jsonl」是两件不同的事，
 * 之前这里写死空串，导致面板永远显示"没写事件"（2026-11-29 真机查出）。
 */
function healthTodayFile() {
  try {
    const day = localDayKey();
    const name = 'events-' + day + '.jsonl';
    return fs.existsSync(path.join(HEALTH_DIR, name)) ? name : '';
  } catch { return ''; }
}

/**
 * 归一用户配置 → 生效值 + 被夹取/回落项（供写 CONFIG_CHANGED 留痕）。
 * 用户「有权决定自己的设置」，但**危险上限不可调大**（见 keepalive-config.mjs 的 LIMITS）。
 */
function applyKeepAliveConfig(ka, cfgFile) {
  const fileObj = cfgFile ?? readHealthConfigFile();
  const { config, changes } = ka.normalize(fileObj);
  KEEPALIVE = config;
  KEEPALIVE_FP = JSON.stringify(config);
  return { config, changes };
}


/**
 * 读静默阈值（P4 可调）。★ 只认独立配置文件，不认 bot.json ——
 * 因为本进程每 3s 就整份覆写 bot.json，App 写进去的字段会被瞬秒。
 * 兼容回退：旧版 bot.json.healthConfig（只读一次，便于灰度）。
 */
function readSilenceThreshold(cfgFile) {
  const cfg = cfgFile ?? readHealthConfigFile();
  const t = Number(cfg?.silenceThresholdMs);
  if (Number.isFinite(t) && t >= 60_000 && t <= 24 * 3600 * 1000) return t;
  // 回落：保活参数里的出站静默阈值（同一语义的两个入口，避免两套默认值打架）
  const k = Number(cfg?.keepalive?.halfDead?.outboundSilenceMs);
  if (Number.isFinite(k) && k >= 60_000 && k <= 24 * 3600 * 1000) return k;
  try {
    const legacy = JSON.parse(fs.readFileSync(path.join(STATE, 'bot.json'), 'utf8'))?.healthConfig ?? {};
    const t2 = Number(legacy.silenceThresholdMs);
    if (Number.isFinite(t2) && t2 >= 60_000) return t2;
  } catch {}
  return SILENCE_THRESHOLD_DEFAULT;
}

function healthEmit(partial) {
  if (!healthLog) return null;
  try { return healthLog.emit({ bootId: BOOT_ID, loginSegmentId:state.loginSegmentId, ...partial }); } catch { return null; }
}
function healthSample(partial) {
  if (!healthLog) return null;
  try { return healthLog.sample({ bootId: BOOT_ID, loginSegmentId:state.loginSegmentId, ...partial }); } catch { return null; }
}

// A new, unauthenticated process has no current segment. Keep only a reference to the
// previous confirmed end, never its identity, authentication or transport state.
function previousSegmentEnd(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 4096) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const old = raw.loginSegmentId ? raw : raw.previousEnd;
    if (!old || !/^login-[a-f0-9-]{36}$/.test(old.loginSegmentId) || !/^end-[a-f0-9-]{36}$/.test(old.incidentId)) return null;
    const {loginSegmentId,incidentId,startedAt,endedAt} = old;
    const age = Date.now() - endedAt;
    if (!Number.isSafeInteger(startedAt) || !Number.isSafeInteger(endedAt) || startedAt <= 0 || endedAt < startedAt || age < 0 || age > 86400000) return null;
    return {loginSegmentId,incidentId,startedAt,endedAt};
  } catch { return null; }
}

// Cross-process observation marker. No account, token, transport address or message payload.
function persistLoginMarker() {
  try {
    const file = path.join(HEALTH_DIR, 'login-segment.json');
    fs.mkdirSync(HEALTH_DIR, { recursive:true, mode:0o700 });
    state.previousEnd = state.loginSegmentId ? null : previousSegmentEnd(file);
    fs.writeFileSync(file + '.next', JSON.stringify({bootId:BOOT_ID,loginSegmentId:state.loginSegmentId || '',
      ...(state.previousEnd ? {previousEnd:state.previousEnd} : {}),
      startedAt:state.loginObservedAt || 0, endedAt:state.loginEndedAt || 0, incidentId:state.incidentId || ''}), { mode:0o600 });
    fs.renameSync(file + '.next', file);
  } catch { healthWriterState = 'degraded'; }
}

function beginLoginObservation(now) {
  if (state.loginSegmentId && !state.loginEndedAt) endLoginObservation('new_login');
  state.loginSegmentId = 'login-' + randomUUID();
  state.loginObservedAt = now;
  state.lastLoginSampleAt = now;
  state.loginEndedAt = 0;
  state.firstUnconfirmedAt = 0;
  state.unconfirmedSinceTraffic = 0;
  state.incidentId = '';
  state.terminalEvidence = null;
  state.onebotTerminal = null;
  activeObservations.length = 0;
  segmentCounters = {inboundMessages:0,outboundOk:0,outboundFail:0};
  lastTrafficFlushAt = trafficBucket.startAt = now;
  try {
    firstErrorWindow = createFirstErrorWindow({dir:HEALTH_DIR, loginSegmentId:state.loginSegmentId,
      bootId:BOOT_ID, startedAt:now, onError:()=>{healthWriteErrors++;}});
  } catch { firstErrorWindow = null; }
  persistLoginMarker();
  healthEmit({ kind:'result', code:'LOGIN_OK', source:'native.login', evidence:'observed', domain:'qq_auth',
    tsWall:now, observedAt:now, snapshot:{phase:'authenticated'}, detail:'收到登录成功回调，身份校验通过' });
  flushHealth({sync:true});
}

function endLoginObservation(reason, terminal = false) {
  if (!state.loginSegmentId || state.loginEndedAt) return;
  state.loginEndedAt = state.terminalEvidence?.observedAt || Date.now();
  try { firstErrorWindow?.record('END',{},state.loginEndedAt); } catch {}
  firstErrorWindow = null;
  persistLoginMarker();
  if (!terminal) healthEmit({kind:'result',code:'LOGIN_OBSERVATION_END',source:'local.lifecycle',evidence:'observed',
    domain:'qq_auth',snapshot:{phase:state.phase,reason},unknown:'观测结束后的登录状态未知',detail:'本地结束本段观测'});
  try { flushTrafficMinute(true); } catch { healthWriterState='degraded'; }
  flushHealth({sync:true});
}

let healthWriterStarting = false;
async function startHealthWriter() {
  if (finished || healthWriter || healthWriterStarting) return;
  healthWriterStarting = true;
  try {
    const script = HEALTH_WRITER_SCRIPT;
    if (!fs.existsSync(script)) { healthWriterState = 'absent'; return; }
    fs.mkdirSync(HEALTH_DIR, { recursive: true, mode: 0o700 });
    const child = spawn(process.execPath, [script, '--whale-health-writer', HEALTH_DIR], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      detached: false
    });
    child.on('message', (m) => {
      if (m?.t === 'ready') healthWriterState = 'ok';
      else if (m?.t === 'write-failed' || m?.t === 'ack' || m?.t === 'ack-traffic') {
        settleWrite(child, m.batchId, m.t);
      }
    });
    child.on('exit', () => {
      for (const [key, batch] of pendingWrites) if (batch.child === child) settleWrite(child,key,'unconfirmed');
      if (healthWriter === child) healthWriter = null;
      healthWriterState = 'exited';
      // 事件写入器是独立组件：有限/全面允许重启已退出的组件，关闭模式只留证。
      if (!finished && componentPlan().restartExited) {
        const t = setTimeout(() => { void startHealthWriter(); }, 5000); t.unref?.();
      } else if (!finished) {
        healthEmit({ kind: 'decision', code: 'COMPONENT_RESTART_SKIPPED', evidence: 'observed', domain: 'process',
          rule: { id: 'healthWriterExit', threshold: null, actual: 'exited' },
          snapshot: { mode: currentKeepAliveMode(), component: 'health-writer' }, decision: 'observe_only',
          detail: '保活模式=关闭：事件写入器已退出，只记录不重启' });
      }
    });
    child.on('error', () => { if (healthWriter === child) healthWriter = null; healthWriterState = 'error'; });
    healthWriter = child;
  } catch {
    healthWriter = null;
    healthWriterState = 'error';
  } finally {
    healthWriterStarting = false;
  }
}

// The IPC enqueue is not a disk acknowledgement. Avoid replay on unknown completion;
// report the missing acknowledgement and preserve IDs for offline reconciliation.
function settleWrite(child, batchId, status) {
  const batch = pendingWrites.get(batchId);
  if (!batch || batch.child !== child) return;
  pendingWrites.delete(batchId);
  clearTimeout(batch.timer);
  if (status === (batch.track === 'events' ? 'ack' : 'ack-traffic')) {
    if (batch.track === 'events') healthWrittenLines += batch.lines.length;
    return;
  }
  healthWriterState = 'degraded';
  if (status === 'write-failed') {
    healthWriteErrors++;
    // Only retry a confirmed failure, synchronously, once. Never loop through the failed worker.
    appendHealthBatch(batch.track, batch.lines, true);
  } else healthUnconfirmed += batch.lines.length;
  healthEmit({kind:'error',code:'WRITER_DEGRADED',domain:'process',evidence:'observed',
    snapshot:{batchId,track:batch.track,count:batch.lines.length,status},detail:'健康记录写入异常；请核对覆盖范围'});
}

function queueHealthBatch(child, track, lines) {
  if (!child?.connected || pendingWrites.size >= 16 || healthWriterState === 'degraded') return false;
  const batchId = ++healthBatchSeq;
  const timer = setTimeout(() => settleWrite(child,batchId,'unconfirmed'), 15000);
  timer.unref?.();
  pendingWrites.set(batchId, {child,track,lines,timer});
  try {
    child.send({t:track === 'events' ? 'lines' : 'traffic', lines, batchId}, err => {
      if (err) settleWrite(child,batchId,'unconfirmed');
    });
    return true;
  } catch { clearTimeout(timer); pendingWrites.delete(batchId); return false; }
}

function flushHealth({ sync = false } = {}) {
  if (!healthLog) return;
  let lines;
  try { lines = healthLog.drain(); } catch { return; }
  if (!lines || !lines.length) return;
  const w = healthWriter;
  if (!sync && queueHealthBatch(w, 'events', lines)) return;
  appendHealthBatch('events', lines);
}

function appendHealthBatch(track, lines, afterWriteError = false) {
  // 无 writer 或 QQ 会话终止：本批事件在杀 writer 之前写入，不靠未确认的 IPC 消息。
  try {
    fs.mkdirSync(HEALTH_DIR, { recursive: true, mode: 0o700 });
    const day = localDayKey();
    // If the worker stopped mid-row, isolate the fragment from the next valid record.
    fs.appendFileSync(path.join(HEALTH_DIR, track + '-' + day + '.jsonl'), (afterWriteError ? '\n' : '') + lines.join('\n') + '\n', { mode: 0o600 });
    if (track === 'events') healthWrittenLines += lines.length;
  } catch { healthWriterState='degraded'; healthWriteErrors++; healthUnconfirmed+=lines.length; }
}

function healthSnapshot() {
  const s = (() => { try { return silence?.peek?.() ?? {}; } catch { return {}; } })();
  let mtime = 0;
  try { mtime = fs.statSync(path.join(STATE, 'bot.json')).mtimeMs; } catch {}
  const counts = s.counts || s;
  return {
    v: 1,
    bootId: BOOT_ID,
    loginSegmentId:state.loginSegmentId || '', incidentId:state.incidentId || '',
    writer: { state: healthWriterState, pid: healthWriter?.pid ?? 0, degraded: healthWriterState !== 'ok' && healthWriterState !== 'absent',
      writeErrors:healthWriteErrors,unconfirmedLines:healthUnconfirmed,pendingBatches:pendingWrites.size },
    silence: {
      online: s.online === true,
      onlineMs: Number(s.onlineMs || 0),
      thresholdMs: SILENCE_THRESHOLD_MS,
      lastVerdict: silenceLastVerdict.code,
      lastVerdictAt: silenceLastVerdict.at,
      counts: {
        inboundBatches: Number(counts.inboundBatches || 0),
        inboundMessages: Number(counts.inboundMessages || 0),
        inboundProcessed: Number(counts.inboundProcessed || 0),
        outboundAttempts: Number(counts.outboundAttempts || 0),
        outboundOk: Number(counts.outboundOk || 0),
        outboundFail: Number(counts.outboundFail || 0),
        blocked: Number(counts.blocked || 0),
        failCodes: counts.failCodes || {}
      }
    },
    heartbeat: { mtime, ageMs: mtime > 0 ? Math.max(0, Date.now() - mtime) : 0 },
    lastInboundAt: Number(lastInboundAt || 0),
    lastOutboundOkAt: Number(state.lastOutboundOkAt || 0),
    sso: (() => {
      const snap = ssoStorm.snapshot();
      return {
        ticketErrorCount: snap.count,
        ticketStormSince: snap.firstErrAt,
        lastErrorCode: snap.lastCode,
        lastErrorAt: snap.lastErrAt
      };
    })(),
    events: { todayFile: healthTodayFile(), writtenLines: healthWrittenLines },
    anomaly: healthAnomaly.snapshot(Date.now()),
    // 当前**生效**的保活参数（已归一 + 夹取）。UI 用它显示"我现在到底是这么跑的"，
    // 而不是用界面上的草稿值——两者可能因为夹取/回落而不一致。
    keepalive: KEEPALIVE
  };
}

// 高频收发 1 分钟聚合桶（Q3/Q15：内存精确累计，每 60s 写 1 条到 traffic-YYYYMMDD.jsonl，
// 彻底隔离于高价值事故轨 events-YYYYMMDD.jsonl，绝不冲爆 200 条 UI 缓冲与诊断包）
let trafficBucket = {
  startAt: Date.now(),
  inboundBatches: 0,
  inboundMessages: 0,
  inboundProcessed: 0,
  outboundAttempts: 0,
  outboundOk: 0,
  outboundFail: 0,
  outboundBlocked: 0
};
let firstErrorWindow = null;
let lastTrafficFlushAt = Date.now();

// 测试观测 5 分钟伴随追踪器（Q2/Q7：记录未定案错误码如 -10004 及其后 5m 的客观伴随现象，绝不擅自改 phase）
const activeObservations = [];
let segmentCounters = {inboundMessages:0,outboundOk:0,outboundFail:0};
let totalSsoErr10003Count = 0;
const ssoStorm = createSsoTicketStormTracker({ minCount: 3 });
const observeMinute = createMinuteObservations();
const healthAnomaly = createHealthAnomalyTracker();

function resourceSample() {
  const sample = {writeErrors:healthWriteErrors,pendingBatches:pendingWrites.size,unconfirmedLines:healthUnconfirmed};
  try {
    const mem = process.memoryUsage();
    sample.rssBytes = mem.rss; sample.heapBytes = mem.heapUsed;
    sample.loopP95Ms = protocolLag.count ? Math.round(protocolLag.percentile(95) / 1e6) : null;
    sample.loopResolutionMs = 100;
    protocolLag.reset();
    const disk = fs.statfsSync(HEALTH_DIR);
    sample.availableBytes = disk.bavail * disk.bsize;
  } catch { sample.partial = true; }
  if (process.platform === 'linux') {
    try {
      const value = /^Max open files\s+(\d+)/m.exec(fs.readFileSync('/proc/self/limits','utf8'));
      sample.fdSoftLimit = value ? Number(value[1]) : null;
    } catch { sample.fdSoftLimit = null; }
  }
  return sample;
}

function flushTrafficMinute(force = false) {
  const now = Date.now();
  if (!force && now - lastTrafficFlushAt < 60_000) return;
  const b = trafficBucket;
  const forensicsMin = behaviorForensics.consumeMinuteSummary(now);
  const hasActionActivity = Object.keys(forensicsMin.actionCounts).length > 0 || Object.keys(forensicsMin.nativeRejects).length > 0;
  const total = b.inboundBatches + b.inboundMessages + b.inboundProcessed
    + b.outboundAttempts + b.outboundOk + b.outboundFail + b.outboundBlocked;
  trafficBucket = {
    startAt: now,
    inboundBatches: 0,
    inboundMessages: 0,
    inboundProcessed: 0,
    outboundAttempts: 0,
    outboundOk: 0,
    outboundFail: 0,
    outboundBlocked: 0
  };
  lastTrafficFlushAt = now;
  if (!total && !hasActionActivity && !force && (!state.loginSegmentId || state.loginEndedAt)) return;
  const resource = resourceSample();
  if (state.loginSegmentId && !state.loginEndedAt && !force) {
    const interval = now - state.lastLoginSampleAt;
    state.lastLoginSampleAt = now;
    const ticket = ssoStorm.snapshot(now);
    try {
      firstErrorWindow?.record('SAMPLE',{phase:state.phase,msfStatus:state.msfStatus,resource,
        fdCount:forensicsMin.fdCount,memfdCount:forensicsMin.memfdCount,egress:state.egress,metrics:onebot?.core?.metrics},now);
    } catch {}
    healthEmit({kind:'sample',code:'LOGIN_SAMPLE',domain:'qq_auth',source:'local.lifecycle',evidence:'observed',
      snapshot:{phase:state.phase,authenticated,msfStatus:String(state.msfStatus ?? ''),intervalMs:interval,
        ticketPending:ticket.count > 0,ticketErrorCount:ticket.count,firstErrorAt:ticket.firstErrAt,lastErrorAt:ticket.lastErrAt,
        lastInboundAt:lastInboundAt || 0,lastOutboundOkAt:state.lastOutboundOkAt || 0,
        firstUnconfirmedAt:state.firstUnconfirmedAt || 0,unconfirmedSinceTraffic:state.unconfirmedSinceTraffic || 0},
      detail:'本地会话采样，非平台在线证明'});
    // [layer: shell-android] Only reuse the minute sample; never wake QQ for a diagnostic.
    try {
      for (const row of observeMinute({loginSegmentId:state.loginSegmentId, now, intervalMs:interval,
        ticket, lastInboundAt:lastInboundAt||0, lastOutboundOkAt:state.lastOutboundOkAt||0,
        resource, fdCount:forensicsMin.fdCount})) healthEmit(row);
    } catch { healthWriterState='degraded'; }
  }
  const line = JSON.stringify({
    v: 1,
    tsWall: now,
    tsMono: Number(process.hrtime.bigint() / 1000000n),
    bootId: BOOT_ID,
    src: 'container',
    kind: 'traffic',
    code: 'TRAFFIC_MINUTE',
    loginSegmentId:state.loginSegmentId || '', partial:force, resource,
    coverageMs:now - b.startAt, operationResults:b.operationResults || {},
    windowStartAt: b.startAt,
    windowEndAt: now,
    phase: state.phase,
    msfStatus: String(state.msfStatus ?? ''),
    ...b,
    actionCounts: forensicsMin.actionCounts,
    nativeRejects: forensicsMin.nativeRejects,
    fdCount: forensicsMin.fdCount,
    memfdCount: forensicsMin.memfdCount
  });
  if (!force && queueHealthBatch(healthWriter, 'traffic', [line])) return;
  appendHealthBatch('traffic', [line]);
}

function scheduleSsoAnomalyObservation(errCode, rawMsg) {
  const now = Date.now();
  if (activeObservations.some((o) => o.errCode === errCode && now - o.startedAt < 5 * 60_000)) return;
  const snapCounts = segmentCounters;
  const onlineMs = (() => { try { return Number(silence?.peek?.()?.onlineMs || 0); } catch { return 0; } })();
  const obs = {
    id: `obs-${now.toString(36)}-${errCode}`,
    loginSegmentId:state.loginSegmentId,
    errCode,
    startedAt: now,
    base10003: totalSsoErr10003Count,
    baseIn: Number(snapCounts.inboundMessages || 0),
    baseOutOk: Number(snapCounts.outboundOk || 0),
    baseOutFail: Number(snapCounts.outboundFail || 0),
    basePhase: String(state.phase || ''),
    baseMsf: String(state.msfStatus ?? ''),
    onlineMsAtStart: onlineMs
  };
  activeObservations.push(obs);
  if (activeObservations.length > 12) activeObservations.shift();

  healthEmit({
    kind: 'observation',
    code: 'SSO_ANOMALY_OBSERVED',
    domain: 'qq_auth',
    experimental: true,
    evidence: 'observed',
    rule: { id: 'ssoAnomalyObserve', threshold: 300000, actual: errCode },
    snapshot: {
      phase: state.phase,
      msfStatus: String(state.msfStatus ?? ''),
      onlineMs,
      inboundMessages: obs.baseIn,
      outboundOk: obs.baseOutOk,
      cachedCanQuickLogin: state.canQuickLogin === true,
      obsId: obs.id
    },
    detail: `[测试观测] 捕获底层错误码 ${errCode}（未改动 phase，将在 5 分钟后汇总伴随现象）: ${String(rawMsg || '').slice(0, 80)}`
  });

  const timer = setTimeout(() => {
    try {
      if (obs.loginSegmentId !== state.loginSegmentId || state.loginEndedAt) return;
      const endCounts = segmentCounters;
      const delta10003 = Math.max(0, totalSsoErr10003Count - obs.base10003);
      const deltaIn = Math.max(0, Number(endCounts.inboundMessages || 0) - obs.baseIn);
      const deltaOutOk = Math.max(0, Number(endCounts.outboundOk || 0) - obs.baseOutOk);
      const deltaOutFail = Math.max(0, Number(endCounts.outboundFail || 0) - obs.baseOutFail);
      healthEmit({
        kind: 'observation',
        code: 'SSO_ANOMALY_FOLLOWUP',
        domain: 'qq_auth',
        experimental: true,
        evidence: 'observed',
        rule: { id: 'ssoAnomalyFollowup', threshold: 300000, actual: delta10003 },
        snapshot: {
          phase: state.phase,
          msfStatus: String(state.msfStatus ?? ''),
          obsId: obs.id,
          errCode,
          delta10003,
          deltaIn,
          deltaOutOk,
          deltaOutFail,
          elapsedMs: Date.now() - obs.startedAt,
          onlineMsAtStart: obs.onlineMsAtStart
        },
        detail: `[5分钟伴随记录] 码=${errCode}：-10003×${delta10003} · 入站+${deltaIn} · 出站OK+${deltaOutOk} · 出站异常+${deltaOutFail} · msf=${state.msfStatus} · phase=${state.phase}`
      });
    } catch {}
  }, 5 * 60_000);
  timer.unref?.();
}

/** 桥/协议层上报的出入站计数 → 静默状态机（只计数，不下结论）。 */
function healthCountHook(code, extra, segment = state.loginSegmentId) {
  try {
    if (segment === state.loginSegmentId && !state.loginEndedAt &&
        (code === 'ACTION_OBSERVED' || code === 'INBOUND_MESSAGE' || code?.startsWith('OUTBOUND_'))) firstErrorWindow?.record(code, extra);
  } catch {}
  try {
    const rawN = extra && Object.hasOwn(extra, 'n') ? Number(extra.n) : 1;
    const n = Number.isFinite(rawN) ? rawN : 0;
    const isUpdateReceipt = extra?.update === true;
    switch (code) {
      case 'INBOUND_BATCH':
        if (isUpdateReceipt) break;
        if (n <= 0) break;
        trafficBucket.inboundBatches += n;
        lastInboundAt = Date.now();
        if (silence) silence.noteInboundBatch(n);
        break;
      case 'INBOUND_MESSAGE': {
        // 严禁将本地发送状态回执（onMsgInfoListUpdate）或 0 条投影当成真实入站消息，杜绝断链后洗白假绿灯
        if (isUpdateReceipt || n <= 0) break;
        const nowIn = Date.now();
        state.firstUnconfirmedAt = state.unconfirmedSinceTraffic = 0;
        trafficBucket.inboundMessages += n;
        segmentCounters.inboundMessages += n;
        lastInboundAt = nowIn;
        if (silence) silence.noteInboundMessage(n);
        state.lastHealthyAt = nowIn;
        msfDisconnectedSince = 0;
        healthAnomaly.noteInbound(nowIn);
        resetLimitedMsfRecovery();
        originalChat?.setMsfStatus?.('online');
        originalChat?.setProbeDegraded?.(false);
        if (ssoStorm.noteHealthy(lastInboundAt || nowIn)) {
          healthEmit({kind:'observation',code:'TICKET_INBOUND_RESUMED',source:'local.protocol',domain:'qq_chat',evidence:'observed',snapshot:{lastInboundAt:nowIn}});
          state.lastMsfError = '';
          state.lastMsfErrorAt = 0;
        }
        if (authenticated && state.phase === 'degraded') {
          const nextP = (agentProc && agentProc.exitCode === null) ? 'agent-running' : 'onebot-ready';
          save(nextP, { offlineReason: '', offlineMessage: '', needsManualLogin: false });
        }
        break;
      }
      case 'INBOUND_PROCESSED':
        if (isUpdateReceipt || n <= 0) break;
        trafficBucket.inboundProcessed += n;
        lastInboundAt = Date.now();
        if (silence) silence.noteInboundProcessed(n);
        break;
      case 'OUTBOUND_ATTEMPT':
        trafficBucket.outboundAttempts += n;
        if (silence) silence.noteOutboundAttempt(n);
        break;
      case 'OUTBOUND_RESULT': {
        const counts = trafficBucket.operationResults ??= {};
        const stage = !extra.bridgeCalled ? 'beforeBridge' : extra.acceptedWithoutReceipt ? 'acceptedWithoutReceipt'
          : extra.retcode !== 0 ? 'nonzeroReturn' : extra.hasMessageId ? 'returnedWithId' : 'returnedWithoutId';
        counts[stage] = (counts[stage] || 0) + 1;
        // A local timeout followed by a compatibility retcode=0 is one uncertain send,
        // not two failures and not evidence of delivery. Never trigger a retry from it.
        if (stage === 'acceptedWithoutReceipt' && state.loginSegmentId && !state.loginEndedAt) {
          state.firstUnconfirmedAt ||= Date.now();
          state.unconfirmedSinceTraffic = (state.unconfirmedSinceTraffic || 0) + 1;
        }
        if (stage !== 'returnedWithId') {
          const operationId = extra.operationId;
          healthEmit({kind:'result',domain:'qq_chat',code:'OUTBOUND_RESULT',source:'local.protocol',evidence:'observed',
            operationId, incidentId:operationId ? `${BOOT_ID}:${operationId}` : '',
            snapshot:{action:extra.action,stage,retcode:extra.retcode,bridgeCalled:extra.bridgeCalled,
              hasMessageId:extra.hasMessageId,acceptedWithoutReceipt:extra.acceptedWithoutReceipt},
            detail:`${extra.action} · OneBot 返回 ${extra.retcode} · ${stage}`,unknown:'对端是否收到未知'});
        }
        break;
      }
      case 'OUTBOUND_OK': {
        const nowOk = Date.now();
        state.firstUnconfirmedAt = state.unconfirmedSinceTraffic = 0;
        trafficBucket.outboundOk += n;
        segmentCounters.outboundOk += n;
        if (silence) silence.noteOutboundOk(n);
        state.lastOutboundOkAt = nowOk;
        state.lastHealthyAt = nowOk;
        msfDisconnectedSince = 0;
        healthAnomaly.noteOutboundOk(nowOk);
        resetLimitedMsfRecovery();
        originalChat?.setMsfStatus?.('online');
        originalChat?.setProbeDegraded?.(false);
        if (ssoStorm.noteHealthy(state.lastOutboundOkAt)) {
          healthEmit({kind:'observation',code:'TICKET_OUTBOUND_RESUMED',source:'local.protocol',domain:'qq_chat',evidence:'observed',snapshot:{lastOutboundOkAt:nowOk}});
          state.lastMsfError = '';
          state.lastMsfErrorAt = 0;
        }
        if (authenticated && state.phase === 'degraded') {
          const nextP = (agentProc && agentProc.exitCode === null) ? 'agent-running' : 'onebot-ready';
          save(nextP, { offlineReason: '', offlineMessage: '', needsManualLogin: false });
        }
        break;
      }
      case 'OUTBOUND_FAIL':
        trafficBucket.outboundFail += n;
        segmentCounters.outboundFail += n;
        if (silence) silence.noteOutboundFail(String(extra?.code ?? 'unknown'));
        healthAnomaly.noteOutboundFail(String(extra?.code ?? extra?.retcode ?? 'unknown'), Date.now());
        if (Number(extra?.nativeResult) === 1006507) {
          applyRiskDefenseLevel('yellow', 'native_rejected_1006507');
          monitorLog.record({
            code: 'RISK_YELLOW',
            source:'native.action',sourceCode:1006507,evidence:'observed',message:'发送返回原生结果 1006507，本地策略切换为黄色',
            meta: { nativeResult: 1006507, action: String(extra?.action || '') }
          });
        }
        break;
      case 'NATIVE_REJECTED_SIGNAL':
        if (Number(extra?.nativeResult) === 1006507) {
          applyRiskDefenseLevel('yellow', 'native_rejected_1006507');
          monitorLog.record({
            code: 'RISK_YELLOW',
            source:'native.action',sourceCode:1006507,evidence:'observed',message:'原生结果 1006507，本地策略为黄色',
            meta: { nativeResult: 1006507, action: String(extra?.action || '') }
          });
        }
        break;
      case 'OUTBOUND_BLOCKED':
        trafficBucket.outboundBlocked += n;
        if (silence) silence.noteBlocked(n);
        break;
      case 'FORWARD_READ_RESULT': {
        const { action, stage, retcode, nativeResult } = extra;
        if (action!=='get_forward_msg' || !Number.isInteger(retcode) || retcode<0 || retcode>9999 ||
            !['forwardNodes','forwardEmpty','forwardMalformed','forwardOuterRejected','forwardInnerRejected',
              'forwardMissing','forwardNested','forwardUnsupported','forwardTimeout','forwardUnavailable'].includes(stage)) break;
        const snapshot={action,stage,retcode};
        if (Number.isSafeInteger(nativeResult) && Math.abs(nativeResult)<1e9) snapshot.nativeResult=nativeResult;
        healthEmit({kind:'result',domain:'qq_chat',code,source:'local.protocol',evidence:'observed',snapshot});
        break;
      }
      case 'MEDIA_READ_RESULT': {
        const { action, stage, retcode } = extra;
        if (!['get_message_images','get_message_videos'].includes(action) ||
            !['indexMiss','readbackUnverified','noVideo','transferFailed','mediaTimeout','mediaCancelled','mediaIndexChanged','mediaRejected',
              'mediaEmpty','mediaInline','mediaPath','mediaLink','mediaNoLocator','mediaMixed'].includes(stage) ||
            !Number.isInteger(retcode) || retcode < 0 || retcode > 9999) break;
        healthEmit({kind:'result',domain:'qq_chat',code,source:'local.protocol',evidence:'observed',
          snapshot:{action,stage,retcode}});
        break;
      }
      case 'ACTION_OBSERVED':
        behaviorForensics.recordAction(extra?.action, {
          ok: extra?.ok !== false,
          retcode: extra?.retcode ?? null,
          nativeResult: extra?.nativeResult ?? null,
          nativeCode: extra?.nativeCode ?? ''
        });
        break;
      default: break;
    }
  } catch { /* 计数永不影响主路径 */ }
  // ── 2026-11-29 修正（D290 §6「事件永不丢，采样可降级」）：
  //   此前 INBOUND_BATCH / INBOUND_MESSAGE 走 `healthSample`，会被 sampleThrottle(60s) 节流丢字，
  //   实测一天丢 138 个批次；而"有没有入站"恰恰是半死判据的输入，丢了就等于判据缺数据。
  //   现在**入站三量全部走事件通道**（永不丢），只有明确的高频观测（自检/心跳）才用采样。
  if (code === 'OUTBOUND_FAIL' || code === 'OUTBOUND_BLOCKED') {
    try {
      const failCode = String(extra?.code ?? extra?.retcode ?? 'unknown');
      const action = String(extra?.action || '');
      const operationId = extra?.operationId;
      healthEmit({
        kind: 'error',
        code,
        domain: 'qq_chat',
        evidence: 'observed',
        rule: { id: code === 'OUTBOUND_FAIL' ? 'outboundSendFail' : 'outboundBlocked', threshold: null, actual: failCode },
        source:'local.bridge', operationId, incidentId:operationId ? `${BOOT_ID}:${operationId}` : '',
        sourceCode:extra?.nativeResult ?? null,
        snapshot: { phase: state.phase, msfStatus: String(state.msfStatus ?? ''), action, failCode,
          bridgeRetcode:extra?.bridgeRetcode ?? null,timedOut:extra?.timedOut,submitted:extra?.submitted },
        detail: `${action || 'send'} · ${code}（本地观测码 ${failCode}）`,unknown:'此事件不能证明对端是否收到'
      });
    } catch {}
  }
}

async function initHealth() {
  try {
    const ev = await import('./health/events.mjs');
    const st = await import('./health/settlement.mjs');
    keepAliveModule = await import('./health/keepalive-config.mjs');
    healthLog = ev.createEventLog({ src: 'container', bootId: BOOT_ID, dir: HEALTH_DIR,
      onOverflow:n=>{healthUnconfirmed+=n;healthWriterState='degraded';} });
    const cfgAtBoot = readHealthConfigFile();
    SILENCE_THRESHOLD_MS = readSilenceThreshold(cfgAtBoot);
    // 保活参数：启动即归一一次（用户没写就全是默认值），并把"被夹取/回落"的项在开机就留痕，
    // 否则用户以为自己调了，实际上被夹了，而历史里查不到任何痕迹。
    try {
      const applied = applyKeepAliveConfig(keepAliveModule, cfgAtBoot);
      if (applied.changes.length) {
        healthEmit({
          kind: 'config', code: 'CONFIG_CHANGED', evidence: 'observed',
          rule: { id: 'keepaliveConfig', threshold: applied.changes.length, actual: applied.changes.length },
          snapshot: { phase: 'config', at: 'boot', changes: applied.changes },
          detail: '开机归一保活参数：' + applied.changes.map((c) => c.key + '=' + String(c.to) + '(' + c.reason + ')').join(', ')
        });
        log('KEEPALIVE normalized at boot: ' + JSON.stringify(applied.changes));
      } else {
        log('KEEPALIVE all defaults (no user overrides)');
      }
    } catch (e) { log('KEEPALIVE init failed: ' + (e?.message ?? e)); }

    silence = st.createSilenceTracker({
      thresholdMs: SILENCE_THRESHOLD_MS,
      bootId: BOOT_ID,
      src: 'container',
      onSettlement: (evObj) => {
        silenceLastVerdict.code = evObj?.code || '';
        silenceLastVerdict.at = evObj?.tsWall || Date.now();
        // 结算事件已构造好，直接进队列（不再二次构造）
        healthEmit(evObj);
        // ★ 2026-12-01 有限模式裁定：SILENT_NO_REPLY（60 分钟零出站）仅作只读观测与记录，
        //   不再自动触发唤醒或重启（严格硬假死才动用有限恢复：本地心跳停更≥3m 或 MSF断链+零入站≥3m）。
        if (evObj?.code === 'SILENCE_NONE') {
          gentleWakeCount = 0;
        }
      }
    });
    healthReady = true;
    persistLoginMarker();
    healthEmit({ kind: 'boot', code: ev.CODE.BOOT, evidence: 'observed', detail: 'health base up boot=' + BOOT_ID });
    void startHealthWriter();
    const timer = setInterval(() => {
      try {
        // bot.json 周期刷新（≈15s）：此前它只在「状态变化」时写，于是未登录/空闲时快照会冻结，
        // 面板读到的 writer/心跳/生效参数全是旧值（2026-11-29 真机实测冻结 25 分钟）。
        // 代价是每 15s 一次小文件原子写；换来的是"快照永远反映当下"。
        if (++healthTick2 % 5 === 0) { try { save(state.phase, {}); } catch {} }
      } catch {}
      try {
        const shouldOnline = authenticated && !finished && !isMsfDisconnectedStatus(state.msfStatus);
        if (silence && shouldOnline !== silence.online) {
          const e = shouldOnline ? silence.onlineStart() : silence.onlineEnd();
          if (e) healthEmit(e);
        }
        const verdict = silence?.tick?.();
        if (verdict) { /* onSettlement 已 emit */ }
        flushTrafficMinute(false);
      } catch {}
      try { firstErrorWindow?.record('TICK'); } catch {}
      try { flushHealth(); } catch {}
      // 阈值热更新：每 20 个 tick（≈60s）重读一次配置；变了就留痕（旧值→新值），历史可比性由此断点
      try {
        if (++healthTick % 20 === 0) {
          const cfgNow = readHealthConfigFile();
          const next = readSilenceThreshold(cfgNow);
          if (next !== SILENCE_THRESHOLD_MS) {
            const before = SILENCE_THRESHOLD_MS;
            SILENCE_THRESHOLD_MS = next;
            silence?.setThreshold?.(next);
            healthEmit({
              kind: 'config', code: 'CONFIG_CHANGED', evidence: 'observed',
              rule: { id: 'silenceThresholdMs', threshold: before, actual: next },
              snapshot: { phase: 'config', before, after: next },
              detail: '静默阈值 ' + Math.round(before / 60000) + ' 分钟 -> ' + Math.round(next / 60000) + ' 分钟'
            });
            log('HEALTH threshold changed ' + before + ' -> ' + next);
          }
          // 保活参数热更新（用户改了就生效，不重启进程）
          try {
            if (keepAliveModule) {
              const before = KEEPALIVE_FP;
              const applied = applyKeepAliveConfig(keepAliveModule, cfgNow);
              if (KEEPALIVE_FP !== before) {
                healthEmit({
                  kind: 'config', code: 'CONFIG_CHANGED', evidence: 'observed',
                  rule: { id: 'keepaliveConfig', threshold: applied.changes.length, actual: applied.changes.length },
                  snapshot: { phase: 'config', at: 'hot', changes: applied.changes, effective: applied.config },
                  detail: '保活参数变更：' + (applied.changes.length
                    ? applied.changes.map((c) => c.key + '=' + String(c.to) + '(' + c.reason + ')').join(', ')
                    : '（与默认值相同的显式声明）')
                });
                log('KEEPALIVE hot-applied: ' + JSON.stringify(applied.changes));
              }
            }
          } catch (e) { log('KEEPALIVE hot-apply failed: ' + (e?.message ?? e)); }
        }
      } catch {}
    }, 3000);
    timer.unref?.();
    log('HEALTH base ready dir=' + HEALTH_DIR + ' thresholdMs=' + SILENCE_THRESHOLD_MS);
  } catch (e) {
    healthReady = false;
    log('HEALTH init failed (不影响主流程): ' + String(e?.message || e));
  }
}
void initHealth();


/**
 * NTQQ 的 global/nt_db/login.db 采用 SQLCipher 加密格式，标准 node:sqlite 无法直接打开；
 * 仅观察文件大小和留出宽限时间，不代表执行了 SQLite checkpoint 或验证了凭据。
 * 本地规则停止只关闭业务桥并退出进程，不主动改变原生登录状态。其他退出保持原语义。
 */
async function checkpointLoginDb(reason = 'periodic', bridgeClose = 'unknown') {
  const statBytes = (p) => { try { return fs.statSync(p).size; } catch { return -1; } };
  const dbPath = path.join(GLOBAL, 'nt_db', 'login.db');
  const walPath = dbPath + '-wal';
  const beforeWal = statBytes(walPath);
  if (reason !== '30m-timer' && reason !== 'periodic') {
    const localStop = reason === 'sso_ticket_revoked';
    if (!localStop && reason !== 'post-login') {
      try {
        if (typeof session !== 'undefined' && session) {
          if (typeof session.stop === 'function') session.stop();
          else if (typeof session.close === 'function') session.close();
        }
      } catch {}
    }
    const grace = new Promise(r => setTimeout(r, 1200));
    if (localStop) {
      // Inspect once inside the existing grace period. Never pass the row itself to diagnostics.
      const probe = await probeQuickLoginAvailable(800);
      state.quickRecord = probe.record;
      state.quickFlag = probe.quickFlag;
      state.quickStage = 'local_stop';
      emitQuickObservation('T3', probe, {bridgeClose});
      log('QUICK_RECORD local_stop=' + probe.record + ' explicitSessionStop=false');
    }
    await grace;
    const afterDb = statBytes(dbPath);
    const afterWal = statBytes(walPath);
    const info = `reason=${reason} dbBytes=${afterDb} walBefore=${beforeWal} walAfter=${afterWal}`;
    recordBlackbox('LOGIN_DB_WAL', info);
    log('LOGIN_DB_FLUSH_GRACE done ' + info);
  }
  return true;
}

async function writeKbStats() {
  const libDir = path.join(AGENT_DATA_DIR, 'knowledge-lib');
  const libFile = path.join(libDir, 'libraries.json');
  const idx = path.join(libDir, 'index.sqlite');
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const chunks = {};
    if (fs.existsSync(libFile) && fs.existsSync(idx)) {
      const libs = JSON.parse(fs.readFileSync(libFile, 'utf8').replace(/^\uFEFF/, ''));
      const ids = Object.keys(libs?.libraries ?? {});
      const db = new DatabaseSync(idx, { readOnly: true });
      try {
        const stmt = db.prepare('SELECT COUNT(*) AS n FROM docs WHERE lib = ?');
        for (const id of ids) {
          try { chunks[id] = Number(stmt.get(id)?.n ?? 0); } catch { chunks[id] = 0; }
        }
      } finally { db.close(); }
    }
    const memory = readMemoryCount(DatabaseSync);
    if (!Object.keys(chunks).length && !memory) return;
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(path.join(libDir, 'stats.json'),
      JSON.stringify({ at: new Date().toISOString(), chunks, memory }, null, 2) + '\n');
    log('kb stats ' + JSON.stringify({ chunks, memory }));
  } catch (e) { log('kb stats failed: ' + (e?.message ?? e)); }
}

function readMemoryCount(DatabaseSync) {
  const file = path.join(AGENT_DATA_DIR, 'memory-vec.sqlite');
  try {
    if (!fs.existsSync(file)) return null;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const n = db.prepare('SELECT COUNT(*) AS n FROM impressions_meta').get()?.n ?? 0;
      return { impressions: Number(n) };
    } finally { db.close(); }
  } catch { return null; }
}
setTimeout(() => { void writeKbStats(); }, 6000).unref();

function pickOneBotPorts() {
  const reserved = new Set();
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(AGENT_DATA_DIR, 'config.json'), 'utf8'));
    const p = Number(cfg?.server?.port);
    if (Number.isInteger(p) && p > 0) reserved.add(p);
  } catch {}
  const inUse = new Set();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4 || cols[3] !== '0A') continue;
      const hex = (cols[1] || '').split(':')[1];
      if (hex) inUse.add(parseInt(hex, 16));
    }
  }
  const skipped = [];
  const requestedHttp = REQUESTED_HTTP_PORT;
  const requestedWs = REQUESTED_WS_PORT;
  if (Number.isInteger(requestedHttp) && requestedHttp > 0 && requestedHttp < 65535 &&
      Number.isInteger(requestedWs) && requestedWs > 0 && requestedWs <= 65535 &&
      !inUse.has(requestedHttp) && !inUse.has(requestedWs) &&
      !reserved.has(requestedHttp) && !reserved.has(requestedWs)) {
    return { port: requestedHttp, wsPort: requestedWs, skipped };
  }
  for (let i = 0; i < 40; i++) {
    const httpPort = 13800 + i * 2, wsPort = httpPort + 1;
    for (const p of [httpPort, wsPort]) {
      if (reserved.has(p)) skipped.push(p + ':agent-console');
      else if (inUse.has(p)) skipped.push(p + ':in-use');
    }
    if (reserved.has(httpPort) || reserved.has(wsPort) || inUse.has(httpPort) || inUse.has(wsPort)) continue;
    return { port: httpPort, wsPort, skipped };
  }
  return { port: 0, wsPort: 0, skipped: skipped.concat('fallback-random') };
}

function ancestorPids() {
  const set = new Set();
  for (let p = process.ppid, i = 0; p > 1 && i < 12; i++) {
    if (set.has(p)) break;
    set.add(p);
    try { p = Number(fs.readFileSync('/proc/' + p + '/stat', 'utf8').split(') ')[1].split(' ')[1]); }
    catch { break; }
  }
  return set;
}

function ensureSingleInstance() {
  // ★ Linux 原生模式（WHALE_INSTANCE_LOCK_ONLY=1）：绝不扫全机 /proc 误杀其他实例，
  //   改由数据目录下的原子 PID 排他锁（bot.lock）保证单实例隔离。
  if (INSTANCE_LOCK_ONLY) {
    const lockFile = path.join(STATE, 'bot.lock');
    const tmp = `${lockFile}.${process.pid}.tmp`;
    const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now(), stateDir: STATE }) + '\n';
    for (let i = 0; i < 2; i += 1) {
      try {
        fs.writeFileSync(tmp, payload, { mode: 0o600, flag: 'wx' });
        try {
          fs.linkSync(tmp, lockFile);
          process.once('exit', () => { try { fs.unlinkSync(lockFile); } catch {} });
          log('单实例目录锁已获取：' + lockFile + ' pid=' + process.pid);
          return [];
        } catch (e) {
          if (e?.code !== 'EEXIST') throw e;
          let oldPid = 0;
          try {
            const raw = fs.readFileSync(lockFile, 'utf8').trim();
            oldPid = raw.startsWith('{') ? Number(JSON.parse(raw)?.pid) || 0 : Number(raw) || 0;
          } catch {}
          if (oldPid > 1 && oldPid !== process.pid) {
            let alive = false;
            try { process.kill(oldPid, 0); alive = true; } catch (ke) { alive = ke?.code === 'EPERM'; }
            if (alive) {
              try { process.kill(oldPid, 'SIGTERM'); } catch {}
              try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); } catch {}
              try { process.kill(oldPid, 'SIGKILL'); } catch {}
            }
          }
          try { fs.unlinkSync(lockFile); } catch {}
        }
      } finally {
        try { fs.unlinkSync(tmp); } catch {}
      }
    }
    return [];
  }
  const self = process.pid;
  const ancestors = ancestorPids();
  const victims = [];
  let entries = [];
  try { entries = fs.readdirSync('/proc'); } catch { return []; }
  for (const d of entries) {
    if (!/^\d+$/.test(d)) continue;
    const pid = Number(d);
    if (pid === self || ancestors.has(pid)) continue;
    let cmd = '';
    try { cmd = fs.readFileSync('/proc/' + d + '/cmdline', 'utf8'); } catch { continue; }
    if (cmd.includes('--whale-binding-worker')
      || cmd.includes('--whale-standalone-agent')
      || cmd.includes('openai-gateway-host.mjs')
      || (!cmd.includes('container-bot.mjs') && !cmd.includes('container-login.mjs') && (!WITH_AGENT || !cmd.includes('agent-app/src/server.js')))) continue;
    try { process.kill(pid, 'SIGKILL'); victims.push(pid); } catch {}
  }
  if (victims.length) {
    log('单实例清理：killed ' + victims.join(','));
    const deadline = Date.now() + 600;
    while (Date.now() < deadline) {
      const alive = victims.some((pid) => {
        try { return fs.existsSync('/proc/' + pid); } catch { return false; }
      });
      if (!alive) break;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); } catch { break; }
    }
  }
  return victims;
}
ensureSingleInstance();

{
  const starttime = pid => {
    try {
      const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
      return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    } catch { return Number.MAX_SAFE_INTEGER; }
  };
  const selfStart = starttime(process.pid);
  const ancestors = ancestorPids();
  const sweep = () => {
    if (INSTANCE_LOCK_ONLY) return;
    let entries = [];
    try { entries = fs.readdirSync('/proc'); } catch { return; }
    for (const d of entries) {
      if (!/^\d+$/.test(d)) continue;
      const pid = Number(d);
      if (pid === process.pid || ancestors.has(pid)) continue;
      let cmd = '';
      try { cmd = fs.readFileSync('/proc/' + d + '/cmdline', 'utf8'); } catch { continue; }
      if (cmd.includes('--whale-binding-worker')
        || cmd.includes('--whale-standalone-agent')
        || cmd.includes('openai-gateway-host.mjs')
        || (!cmd.includes('container-bot.mjs') && !cmd.includes('container-login.mjs') && (!WITH_AGENT || !cmd.includes('agent-app/src/server.js')))) continue;
      if (starttime(pid) < selfStart) {
        try { process.kill(pid, 'SIGKILL'); log('运行期清扫：killed ' + pid); } catch {}
      }
    }
  };
  setInterval(sweep, 60000).unref();
  log('单实例：运行期清扫已启动（每 60s，只清更早启动的实例）');
}

function save(phase, extra = {}) {
  state.phase = phase;
  Object.assign(state, extra);
  try {
    // ★ D290：每次落盘都带上最新健康快照（Android 侧据此判 90s 新鲜度与静默象限）
    let health = null;
    try { health = healthReady ? healthSnapshot() : null; } catch { health = null; }
    const payload = health ? { ...state, health, at: new Date().toISOString() } : { ...state, at: new Date().toISOString() };
    const tmp = path.join(STATE, 'bot.json.next');
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, path.join(STATE, 'bot.json'));
  } catch {}
}

function clearQrArtifacts() {
  try { fs.unlinkSync(path.join(STATE, 'qr.url')); } catch {}
  try { fs.unlinkSync(path.join(STATE, 'qr.png')); } catch {}
  state.qrAt = 0;
}

function stopAuxiliaryWorkers() {
  try { endLoginObservation('process_stop'); } catch {}
  try { biliWorkerProc?.kill('SIGTERM'); } catch {}
  try { healthWriter?.kill('SIGTERM'); } catch {}
}

function die(phase, error) {
  if (finished) return;
  finished = true;
  const errDetail = String(error?.code ?? error?.message ?? error ?? phase).slice(0, 200);
  log('FATAL phase=' + phase + ' ' + (error?.stack || error?.message || error || ''));
  recordBlackbox('FATAL', phase + ' ' + errDetail);
  dumpBlackbox('fatal-' + phase + '-' + errDetail.slice(0, 48));
  stopAuxiliaryWorkers();
  // 覆盖旧的 offlineReason（绝不保留陈旧的 manual_logout 误导诊断），并把真实错误写进 offlineMessage
  save(phase, {
    error: errDetail,
    offlineReason: phase,
    offlineMessage: 'QQ 启动或运行异常（' + phase + '：' + errDetail + '），请查看下方实时诊断日志或一键复制日志排查',
    needsManualLogin: false
  });
  void checkpointLoginDb('die').finally(() => setTimeout(() => process.exit(1), 200));
}

process.on('uncaughtException', e => {
  if (e && (e.code === 'EPIPE' || e.code === 'ERR_STREAM_DESTROYED')) { log('WARN ignore ' + e.code); return; }
  die('uncaught', e);
});
process.on('unhandledRejection', e => {
  if (e && (e.code === 'EPIPE' || e.code === 'ERR_STREAM_DESTROYED')) return;
  die('unhandled-rejection', e);
});

let originalChat, onebot, onebotToken, agentProc, ctlServer;
async function shutdown() {
  if (finished) return;
  finished = true;
  save('stopping');
  try { fs.unlinkSync(CTL_FILE); } catch {}
  try { ctlServer?.close?.(); } catch {}
  try { agentProc?.kill('SIGTERM'); } catch {}
  stopAuxiliaryWorkers();
  try { originalChat?.close(); } catch {}
  try { await onebot?.close?.(); } catch {}
  await checkpointLoginDb('shutdown');
  save('stopped');
  setTimeout(() => process.exit(0), 200);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// ------------------------------------------------------------------ 原生加载
save('starting', { needsManualLogin: false, offlineReason: '', offlineMessage: '', error: null });
const loader = { exports: {} };
if (IS_WIN) process.dlopen(loader, LOADER);
else process.dlopen(loader, LOADER, os.constants.dlopen.RTLD_NOW | os.constants.dlopen.RTLD_LOCAL);
log('loader ok ' + JSON.stringify(loader.exports));

const mod = { exports: {} };
// 启动前静默执行客户端上报字段自洽体检（不阻断启动，全部记录进监测中心）
const consistencyReport = auditClientConsistency({
  platform: process.platform,
  arch: process.arch,
  unameRelease: os.release(),
  platVer: CLIENT_PLAT_VER,
  clientVer: CLIENT_VER,
  pkgVersion: CLIENT_META.fromPackage ? CLIENT_META.version : '',
  appid: CLIENT_APPID,
  pkgAppid: CLIENT_META.appid || '',
  initOsVersion: HOST_OS_META.osVersion,
  rdeliveryOsVersion: HOST_OS_META.osVersion,
  deviceOsVer: HOST_OS_META.osVer,
  vendorOsName: HOST_OS_META.vendorOsName,
  bundledId: IS_WIN ? 'com.tencent.qq.win32' : 'com.tencent.qq.linux',
  hostName: CLIENT_HOST_NAME,
  webCgiUa: buildDesktopCgiUa({ platform: process.platform, arch: process.arch, clientVer: CLIENT_VER })
});
state.consistency = {
  ok: consistencyReport.ok,
  checkedAt: consistencyReport.checkedAt,
  totalChecks: consistencyReport.totalChecks,
  mismatchCount: consistencyReport.mismatchCount,
  mismatches: consistencyReport.mismatches
};
try { fs.writeFileSync(path.join(STATE, 'consistency.json'), JSON.stringify(consistencyReport, null, 2), { mode: 0o600 }); } catch {}
if (!consistencyReport.ok) {
  const names = consistencyReport.mismatches.map((m) => `${m.name}(${m.actual})`).join('；');
  log('CONSISTENCY_WARN ' + names);
  monitorLog.record({
    code: 'CONSISTENCY_WARN', source:'local.check', evidence:'observed',
    message: `发现 ${consistencyReport.mismatchCount} 项上报字段不一致：${names}`,
    meta: { mismatches: consistencyReport.mismatches }
  });
} else {
  monitorLog.record({
    code: 'CONSISTENCY_OK', source:'local.check', evidence:'observed',
    message: `全部 ${consistencyReport.totalChecks} 项客户端上报字段自洽体检通过（ver=${CLIENT_VER}, host=${CLIENT_HOST_NAME}）`
  });
}

// 2026-12-17：加载 wrapper.node 前清理残留的纯 IPv6 msfnethistory_* 缓存（防止双栈宽带 IPv6 MTU 1492 黑洞
// 把 MSF 锁死在每 18 秒断连重连循环里，并保留备份目录供事后核对）
if (process.platform === 'linux' && process.env.WHALE_MSF_IPV4_ONLY !== '0') {
  try {
    const msfDir = path.join(STATE, 'global', 'nt_data', 'msf');
    if (fs.existsSync(msfDir)) {
      const files = fs.readdirSync(msfDir).filter((f) => f.startsWith('msfnethistory_'));
      for (const fname of files) {
        const fpath = path.join(msfDir, fname);
        const raw = fs.readFileSync(fpath, 'latin1');
        // 命中任意公网 IPv6（2000::/3，如 2409:... / 2408:... / 240e:...）即视为需要切回纯净 IPv4 池
        if (/\b2[0-9a-f]{3}:[0-9a-f:]+/i.test(raw)) {
          const bakDir = path.join(msfDir, '.bak-ipv6-reset');
          fs.mkdirSync(bakDir, { recursive: true, mode: 0o700 });
          const bakPath = path.join(bakDir, `${fname}.${Date.now()}`);
          fs.copyFileSync(fpath, bakPath);
          fs.unlinkSync(fpath);
          log(`MSF_IPV6_CACHE_CLEARED file=${fname} backup=${path.basename(bakPath)}`);
          monitorLog.record({
            code: 'MSF_IPV6_CACHE_CLEARED',
            source:'local.cache', evidence:'observed', message:'启动时本地规则匹配到 IPv6 缓存，已备份并移除匹配文件'
          });
        }
      }
    }
  } catch (e) {
    log('MSF_IPV6_CACHE_CLEAN_WARN ' + (e?.message || e));
  }
}

// loader.node 加载完毕、dlopen(wrapper.node) 前彻底清除全部 WHALE_* 与 LD_PRELOAD 环境变量（防止 getenv 暴露）
for (const envKey of Object.keys(process.env)) {
  if ((envKey.startsWith('WHALE_') && envKey !== 'WHALE_KEEP_ENV') || envKey === 'LD_PRELOAD') {
    delete process.env[envKey];
  }
}

// 显式触发一次 libc open(WRAPPER) 以武装 libwhale-device.so（g_wrapper_loaded=1），
// 避免 ld-linux.so 内部 syscall 绕过 PLT open 导致 /proc/self/exe、cmdline、comm 与 maps 主程序伪装未武装
if (!IS_WIN) {
  try {
    const armFd = fs.openSync(WRAPPER, 'r');
    fs.closeSync(armFd);
  } catch {}
}

if (IS_WIN) process.dlopen(mod, WRAPPER);
else process.dlopen(mod, WRAPPER, os.constants.dlopen.RTLD_LAZY | os.constants.dlopen.RTLD_LOCAL);
const w = mod.exports;
log('wrapper ok exports=' + Object.getOwnPropertyNames(w).length);

w.NodeIO3MiscService.get().addO3MiscListener({
  getOnAmgomDataPiece: callbackObserver.wrap('O3.getOnAmgomDataPiece')
});
const engine = w.NodeIQQNTWrapperEngine.get();
const callbacks = {};
for (const n of ['onLog', 'onShowErrUITips', 'onInstallFinished',
  'onUpdateGeneralFlag', 'onGetOfflineMsg', 'fixPicImgType', 'getAppSetting']) {
  callbacks[n] = callbackObserver.wrap(`Engine.${n}`);
}
// 统一补齐服务端校准时钟双回调（getter 返回当前校准时间戳 + setter 记录偏移），修掉旧 getter/setter 错位 Bug
let srvCalTimeOffsetMs = 0;
callbacks.onGetSrvCalTime = () => Date.now() + srvCalTimeOffsetMs;
callbacks.onUpdateSrvCalTime = (srvTime) => {
  try {
    const raw = Number(srvTime?.srvTime ?? srvTime?.time ?? srvTime ?? 0);
    if (Number.isFinite(raw) && raw > 1_000_000_000) {
      const srvMs = raw > 1e12 ? raw : raw * 1000;
      srvCalTimeOffsetMs = Math.round(srvMs - Date.now());
      state.srvClockOffsetMs = srvCalTimeOffsetMs;
    }
  } catch {}
};
if (APPID_VERSION_MISMATCH) {
  log('APPID_VERSION_WARN ' + APPID_VERSION_MISMATCH + ' ver=' + CLIENT_VER + ' appid=' + CLIENT_APPID);
  healthEmit({
    kind: 'judge', code: 'APPID_VERSION_MISMATCH', domain: 'qq_auth', evidence: 'observed',
    rule: { id: 'appidVersionWhitelist', threshold: null, actual: `${CLIENT_VER}/${CLIENT_APPID}` },
    snapshot: { clientVer: CLIENT_VER, appid: CLIENT_APPID, platform: process.platform },
    decision: 'warn_only',
    detail: APPID_VERSION_MISMATCH
  });
}
engine.initWithDeskTopConfig({
  base_path_prefix: '', platform_type: CLIENT_PLATFORM_TYPE, app_type: 4,
  app_version: CLIENT_VER, os_version: HOST_OS_META.osVersion, use_xlog: true,
  qua: CLIENT_QUA,
  global_path_config: { desktopGlobalPath: GLOBAL },
  thumb_config: { maxSide: 324, minSide: 48, longLimit: 6, density: 2 },
}, callbacks);
log('engine init ok ver=' + CLIENT_VER + ' appid=' + CLIENT_APPID + ' (pkg=' + (CLIENT_META.appid || 'fallback') + ') host=' + CLIENT_HOST_NAME + ' rel=' + os.release());

const startup = w.NodeIQQNTStartupSessionWrapper.create();
const session = w.NodeIQQNTWrapperSession.getNTWrapperSession('nt_1');
log('startup/session ok');

// [layer: shell-android] 网络可用不等于 Wi-Fi 或需要重拨。自动入口共享一次同步，
// 不在身份异常或已经收尾时额外请求，不将同步返回视作收发已恢复。
let pendingGentleSync = null;
async function gentleSessionSync() {
  if (finished || !authenticated || !originalChat || state.terminalEvidence || state.loginEndedAt || ssoStorm.snapshot().count) return null;
  if (pendingGentleSync) return null;
  const bridge = originalChat, segment = state.loginSegmentId;
  try {
    pendingGentleSync = Promise.resolve(bridge.wakeSession?.({syncOnly:true,networkStatus:null,toggleNetwork:false,force:false}));
    const result = await pendingGentleSync;
    if (finished || !authenticated || bridge !== originalChat || segment !== state.loginSegmentId || state.terminalEvidence || state.loginEndedAt || ssoStorm.snapshot().count) return null;
    return result;
  } finally { pendingGentleSync = null; }
}

const login = w.NodeIKernelLoginService.get();
login.initConfig({
  machineId: MACHINE_ID,
  appid: CLIENT_APPID,
  platVer: CLIENT_PLAT_VER,
  commonPath: GLOBAL, clientVer: CLIENT_VER, hostName: CLIENT_HOST_NAME,
});
log('login service init ok mid=' + (MACHINE_ID ? MACHINE_ID.slice(0, 8) + '…' : 'empty'));

// ------------------------------------------------------------------ 单进程登录状态机
let authenticated = false;
let loginConnected = false;
let qrInFlight = false;
// [layer: shell-android] 通用失败不带操作号；短暂保留已结算的快登拒绝，不能让同码回声清掉后来手动请求的二维码。
let quickRefusalAt = null;
let quickLoginInFlight = false;
let quickAttempt = null;
let quickChannelReady = null;
let loginChannelReported = false;

// A diagnostic result must not survive a newer operation or login segment.
let observationEpoch = 0, firstTicketSegment = '', pendingListReads = 0;

function emitQuickObservation(point, probe, extra = {}, operation = null, observedAt = Date.now()) {
  try {
    const snapshot = {point, ...extra};
    if (probe) {
      const {record, quickFlag, targetBound, candidateCount, count, listResult, startedAt, endedAt} = probe;
      Object.assign(snapshot, {quickRecord:record, quickFlag, targetBound, candidateCount, count, listResult, startedAt, endedAt});
    }
    if (operation) Object.assign(snapshot, operation.snapshot);
    healthEmit({kind:'observation', code:'QUICK_LOGIN_OBSERVATION', domain:'qq_auth',
      evidence:probe ? 'observed' : 'unknown', unknown:probe ? '' : '未读取此时点的快登列表',
      source:probe && !['unavailable','read_timeout'].includes(probe.record) ? 'native.login_list' : 'local.lifecycle',
      observedAt, incidentId:operation ? '' : state.incidentId, operationId:operation?.operationId, snapshot});
    if (point === 'T5') flushHealth({sync:true});
  } catch { /* Evidence is never a prerequisite for login or stopping. */ }
}

function observeQuickPoint(point, operation = null) {
  const now = Date.now(), segment = state.loginSegmentId;
  if (point === 'T1') {
    if (!segment || state.loginEndedAt || finished || !authenticated || firstTicketSegment === segment) return;
    firstTicketSegment = segment;
  }
  const epoch = ++observationEpoch;
  const emit = (probe, gap) => emitQuickObservation(point, probe, gap ? {gap} : {}, operation, now);
  if (!verifiedLocalListReader) return emit(null, 'locality_unverified');
  const current = () => epoch === observationEpoch && state.loginSegmentId === segment &&
    (point === 'T2' ? finished : !finished && (point === 'T5' ? !authenticated && !qrInFlight && !quickLoginInFlight : authenticated && !state.loginEndedAt));
  // Leave native callback stacks before reading. T2 alone is awaited, before closing the bridge.
  return Promise.resolve().then(async () => {
    if (!current()) return;
    if (pendingListReads) return emit(null, 'read_busy');
    const probe = await probeQuickLoginAvailable(point === 'T2' ? 150 : 800, verifiedLocalListReader);
    if (current()) emit(probe);
  }).catch(() => {});
}

/** 实时核验本地是否仍有可用的免扫码快登条目（用于看门狗防误杀决策）。 */
async function probeQuickLoginAvailable(timeoutMs = 4000, reader = null) {
  const startedAt = Date.now(), target = BOT_UIN, segment = state.loginSegmentId;
  const failure = record => ({record, available:false, hit:null, count:null, quickFlag:'unknown',
    targetBound:!!target, candidateCount:null, segment, startedAt, endedAt:Date.now()});
  let timer;
  try {
    if (!reader && typeof login.getLoginList !== 'function') return failure('unavailable');
    const timeout = Symbol();
    // A timeout ends our wait, not the underlying read. No queued diagnostic retries.
    pendingListReads++;
    const work = (async () => { try { return await (reader ? reader() : login.getLoginList()); }
      finally { pendingListReads--; } })();
    const list = await Promise.race([work, new Promise(resolve => {
      timer = setTimeout(() => resolve(timeout), timeoutMs);
    })]);
    if (list === timeout || Date.now() - startedAt >= timeoutMs) return failure('read_timeout');
    if (target !== BOT_UIN) return failure('read_error');
    return {...inspectQuickLoginList(list, target, OWNER_UIN), segment, startedAt, endedAt:Date.now()};
  } catch { return failure('read_error'); }
  finally { clearTimeout(timer); }
}

/** 按需请求 1 张二维码（严格遵守 Q5：绝不后台自动循环刷码）。 */
function requestQrOnce(source = 'manual') {
  if (authenticated || finished) {
    log('requestQrOnce ignored: already authenticated');
    return false;
  }
  clearQrArtifacts();
  qrInFlight = true;
  state.verifyUrl = '';
  state.verifyAt = 0;
  observationEpoch++;
  if (state.quickStage !== 'rejected' || String(state.quickLoginResultCode) !== '140022015') quickRefusalAt = null;
  save('requesting-qr', { needsManualLogin: true, quickLoginResultCode:null, quickStage:'idle', quickRecord:'unknown', quickFlag:'unknown', offlineReason: 'manual_qr_requested' });
  log('requesting-qr source=' + source);
  const epoch = observationEpoch;
  const failed = () => {
    if (finished || authenticated || epoch !== observationEpoch || !qrInFlight || state.phase !== 'requesting-qr') return false;
    qrInFlight = false;
    log('getQRCodePicture failed');
    save('waiting-manual-login', {
      needsManualLogin: true,
      offlineReason: 'qr_request_failed',
      offlineMessage: '请求二维码失败，本次不会自动重试。'
    });
    return false;
  };
  try {
    if (!loginConnected) {
      try { login.connect(); } catch {}
    }
    const response = login.getQRCodePicture();
    if (typeof response?.then === 'function') response.then(undefined, failed);
    return authenticated || qrInFlight;
  } catch { return failed(); }
}

/** 进入需要人工介入的离线待机态（绝不自动刷码，通知宿主推送告警，并完整发射高价值下线事件）。 */
function enterManualOffline(classified, { terminalExit = false, quickResult, restored = false, quickTrace = null } = {}) {
  const prevPhase = String(state.phase || '');
  const silenceWindowMs = (() => { try { return Number(silence?.peek?.()?.onlineMs || 0); } catch { return 0; } })();
  qrInFlight = false;
  clearQrArtifacts();
  const phase = classified?.phase || 'waiting-manual-login';
  const reasonCode = String(classified?.code || 'needs_manual_login');
  const reasonMsg = String(classified?.message || 'QQ 当前未在线，请选择上线方式重新登录');
  const quickFailed = quickResult !== undefined;
  const notice = quickFailed ? null : state.terminalEvidence;
  const end = notice?.observedAt ?? state.loginEndedAt;
  const onlineMs = !restored && !quickFailed && state.loginSegmentId && state.loginObservedAt > 0 &&
    Number.isSafeInteger(end) && end >= state.loginObservedAt ? end - state.loginObservedAt : null;
  const quickCode = quickFailed && /^-?\d{1,9}$/.test(String(quickResult)) ? String(quickResult) : null;
  // ★ v1.2.26 补齐硬断点 1：将所有真实离线入口完整落入高价值事故轨并结算在线段！
  try {
    if (silence && silence.online) {
      const endEv = silence.onlineEnd();
      if (endEv) healthEmit(endEv);
    }
    let evCode = 'MANUAL_LOGIN_REQUIRED';
    if (restored) evCode = 'MANUAL_LOGIN_REQUIRED'; // 恢复上次提示不是一次新的下线
    else if (quickFailed) evCode = 'QUICK_LOGIN_FAILED';
    else if (notice?.source === 'native.lifecycle' || (terminalExit && phase === 'kicked-offline')) evCode = 'KICKED_OFFLINE';
    else if (phase === 'token-expired' || /token_expired|140022015/i.test(reasonCode)) evCode = 'TOKEN_EXPIRED';
    else if (phase === 'verify-required' || /verify|captcha/i.test(reasonCode)) evCode = 'VERIFY_REQUIRED';
    else if (/quick_login/i.test(reasonCode)) evCode = 'QUICK_LOGIN_FAILED';
    else if (/password/i.test(reasonCode)) evCode = 'PASSWORD_LOGIN_FAILED';
    healthEmit({
      kind: 'result',
      code: evCode,
      domain: 'qq_auth',
      source: quickFailed ? 'native.quick_login' : notice?.source || 'local.lifecycle',
      sourceCode:quickFailed ? quickCode : notice?.sourceCode ?? null,
      observedAt:notice?.observedAt, incidentId:quickFailed ? '' : state.incidentId, operationId:quickTrace?.operationId,
      unknown: notice ? '未确认登录失效的具体原因' : '',
      evidence: 'observed',
      rule: { id: 'manualOffline', threshold: null, actual: reasonCode },
      snapshot: {
        phase,
        prevPhase,
        msfStatus: String(state.msfStatus ?? ''),
        ...(onlineMs == null ? {} : { onlineMs }),
        silenceWindowMs,
        canQuickLogin: false,
        quickRecord: state.quickRecord || 'unknown', quickStage: state.quickStage || 'idle',
        ...quickTrace?.snapshot,
        offlineReason: reasonCode, localCode:reasonCode,
        ...(notice?.fields ? {notice:notice.fields} : {})
      },
      decision: quickFailed || restored ? 'wait_for_user' : 'notify_offline',
      detail: quickFailed ? '手动快登未完成' : restored ? '恢复上次待登录提示' : notice?.message || reasonMsg.slice(0, 240)
    });
    flushHealth({ sync: terminalExit || !!quickTrace });
  } catch {}
  try { endLoginObservation('manual_login_required', Boolean(terminalExit || notice)); } catch {}
  save(phase, {
    uin: null,
    uid: null,
    ...(terminalExit ? { sessionId: null, onebot: null, msfStatus: '' } : {}),
    canQuickLogin: false,
    quickLoginResultCode: quickCode,
    restoredPrompt: restored,
    needsManualLogin: true,
    offlineReason: reasonCode,
    offlineMessage: reasonMsg,
    verifyUrl: classified?.verifyUrl || '',
    verifyAt: classified?.verifyUrl ? Date.now() : 0
  });
  log('MANUAL_LOGIN_REQUIRED phase=' + phase + ' reason=' + reasonCode + ' msg=' + reasonMsg);
}

const SKIP_AUTO_QUICK_FLAG = path.join(STATE, 'skip-auto-quick-once.json');
const QUOTA_ALREADY_COUNTED_FLAG = path.join(STATE, 'quota-already-counted.flag');
function writeQuotaCountedFlag(reason) {
  try {
    fs.writeFileSync(QUOTA_ALREADY_COUNTED_FLAG, JSON.stringify({ at: Date.now(), reason: String(reason || '') }), { mode: 0o600 });
  } catch {}
}

/**
 * 释放不能继续使用的 QQ 会话。票据失效/平台下线只进入待人工终态；
 * 只有用户明确请求二维码才安排干净代次出码，避免在污染进程二次初始化。
 */
async function cleanExitToManualLogin({ action = 'force_relogin', code = 'needs_manual_login', phase = 'waiting-manual-login', message = '', mode = '' } = {}) {
  if (finished) return;
  finished = true;
  authenticated = false;
  const terminalExit = mode !== 'qr' && (action === 'sso_ticket_revoked' || action === 'kicked_offline');
  if (terminalExit) save('stopping', { canQuickLogin:false, needsManualLogin:true, offlineReason:code });
  if (terminalExit && action === 'sso_ticket_revoked') {
    const before = observeQuickPoint('T2');
    if (before) await before;
  }
  let bridgeClose = 'unavailable';
  try { originalChat?.close?.(); } catch { bridgeClose = 'error'; }
  try {
    if (typeof onebot?.close === 'function') {
      await onebot.close();
      if (bridgeClose !== 'error') bridgeClose = 'returned';
    }
  } catch { bridgeClose = 'error'; }
  onebot = null;
  originalChat = null;
  clearQrArtifacts();
  await checkpointLoginDb(action, bridgeClose);
  try {
    fs.writeFileSync(SKIP_AUTO_QUICK_FLAG, JSON.stringify({
      action,
      code,
      phase,
      message,
      mode: String(mode || ''),
      quickRecord: state.quickRecord,
      quickFlag: state.quickFlag,
      at: Date.now()
    }), { mode: 0o600 });
  } catch {}
  if (terminalExit) {
    if (state.onebot) state.onebotTerminal = { action, wsPort:state.onebot.wsPort, port:state.onebot.port, bootId:BOOT_ID };
    enterManualOffline({ phase, code, message }, { terminalExit: true });
    stopAuxiliaryWorkers();
    log('QQ_SESSION_END action=' + action + ' phase=' + phase + ' (waiting for user)');
    // ContainerService treats 42 as intentional stop: never use crash-restart quota or start a new login.
    setTimeout(() => process.exit(42), 150);
    return;
  }
  writeQuotaCountedFlag('clean_reinit_' + action);
  save('recovering', {
    uin: null,
    uid: null,
    needsManualLogin: true,
    offlineReason: code || ('clean_reinit_' + action),
    offlineMessage: mode === 'qr'
      ? '正在重建干净 QQ 登录通道并生成新二维码（约 2 秒）…'
      : (message || '正在释放旧会话并切换至安全待扫码态（约 2 秒）…')
  });
  stopAuxiliaryWorkers();
  const exitCode = (typeof IS_LINUX_NATIVE !== 'undefined' && IS_LINUX_NATIVE)
    ? (typeof CLEAN_REINIT_EXIT !== 'undefined' ? CLEAN_REINIT_EXIT : 44)
    : 1;
  log('CLEAN_REINIT_EXIT action=' + action + ' phase=' + phase + ' mode=' + (mode || 'wait') + ' exit=' + exitCode + ' (release nt_1 singleton)');
  if (typeof flushBotLogSync === 'function') flushBotLogSync();
  setTimeout(() => process.exit(exitCode), 150);
}

function reportLoginReady() {
  if (loginChannelReported || finished || authenticated) return;
  loginChannelReported = true;
  // Restore only the prior offline explanation. Starting or reconnecting the login channel never attempts authentication.
  if (manualQrBoot || manualQrRequests?.pending() || manualQuickRequests.pending() || qrInFlight || quickLoginInFlight) return;
  if (fs.existsSync(SKIP_AUTO_QUICK_FLAG)) {
    let skipInfo = {};
    try { skipInfo = JSON.parse(fs.readFileSync(SKIP_AUTO_QUICK_FLAG, 'utf8')); } catch {}
    try { fs.unlinkSync(SKIP_AUTO_QUICK_FLAG); } catch {}
    const act = String(skipInfo.action || 'manual_logout');
    if (act === 'sso_ticket_revoked') {
      state.quickStage = 'local_stop';
      state.quickRecord = skipInfo.quickRecord || 'unknown';
      state.quickFlag = ['enabled','disabled','absent','non_boolean','mixed'].includes(skipInfo.quickFlag) ? skipInfo.quickFlag : 'unknown';
    }
    const code = String(skipInfo.code || (act === 'switch_account' ? 'switch_account' : 'manual_logout'));
    const phase = String(skipInfo.phase || 'waiting-manual-login');
    const msg = String(skipInfo.message || (
      act === 'switch_account'
        ? '已安全退出旧账号（聊天与记忆数据已完整保留），请使用扫码登录新账号'
        : (act === 'force_relogin'
          ? '已释放旧连接，请使用一键拉起 QQ 或扫码重新上线'
          : '已安全下线（聊天与记忆数据已完整保留），需要时随时可扫码重新上线')
    ));
    enterManualOffline({ code, phase, message: msg }, { restored: true });
    return;
  }
  enterManualOffline({ code: 'manual_login_only', phase: 'waiting-manual-login',
    message: '登录通道已就绪，请手动选择免扫码登录或获取二维码。' });
}

function quickOperationTrace() {
  const now = Date.now(), prev = state.previousEnd;
  const snapshot = {};
  if (quickAttempt.nativeEntry) snapshot.nativeEntry = quickAttempt.nativeEntry;
  if (prev && prev.endedAt <= quickAttempt.at && now >= prev.endedAt && now - prev.endedAt <= 86400000) {
    snapshot.previousSegmentId = prev.loginSegmentId;
    snapshot.previousIncidentId = prev.incidentId;
    snapshot.previousEndedAt = prev.endedAt;
  }
  if (now >= quickAttempt.at) snapshot.clickElapsedMs = now - quickAttempt.at;
  if (quickAttempt.submittedAt && now >= quickAttempt.submittedAt) snapshot.nativeElapsedMs = now - quickAttempt.submittedAt;
  return {operationId:quickAttempt.id, snapshot};
}

function recordQuickStage(stage, source = 'local.lifecycle', sourceCode = null) {
  state.quickStage = stage;
  const trace = quickOperationTrace();
  Object.assign(trace.snapshot, {quickStage:stage, quickRecord:state.quickRecord, quickFlag:state.quickFlag});
  healthEmit({kind:'result', code:'QUICK_LOGIN_STAGE', domain:'qq_auth', evidence:'observed',source,sourceCode,...trace});
  log('QUICK_LOGIN_STAGE stage=' + stage + ' record=' + state.quickRecord);
  return trace;
}

function finishQuickAttempt(stage, classified, result) {
  const native = result !== undefined;
  const quickTrace = recordQuickStage(stage, native ? 'native.quick_login' : 'local.lifecycle', native ? result : null);
  quickLoginInFlight = false;
  quickAttempt?.finish?.(false);
  quickAttempt = null;
  enterManualOffline(classified, {quickResult:result, quickTrace});
  return false;
}

function rejectQuickAttempt(rawCode, message, url, nativeEntry) {
  const code = (typeof rawCode === 'string' || Number.isSafeInteger(rawCode)) && /^-?\d{1,9}$/.test(String(rawCode)) ? String(rawCode) : '';
  quickAttempt.nativeEntry = nativeEntry;
  const classified = classifyLoginError(code, message, url);
  const verification = !!url || code === '140022010' || classified.code.includes('verify');
  const rejected = !verification && quickAttempt.submittedAt && /^-?[1-9]\d{0,8}$/.test(code)
    && !/^(?:pwd_session_expired|net_err)/.test(classified.code);
  const operation = rejected ? quickOperationTrace() : null;
  quickRefusalAt = rejected && code === '140022015' ? Date.now() : null;
  // A failed authentication did not end a newly established session. Do not persist raw native messages.
  const result = finishQuickAttempt(verification ? 'verification' : 'rejected', {
    ...classified, phase:'waiting-manual-login',
    message: verification ? '本次快登需要额外验证。' : code === '140022015'
      ? 'QQ 未接受本次免扫码登录（140022015）。本机记录不代表凭据仍有效，请手动扫码。'
      : 'QQ 原生接口未通过本次快登，未建立新登录。'
  }, code);
  if (operation) void observeQuickPoint('T5', operation);
  return result;
}

async function submitManualQuickLogin(request) {
  if (finished || qrInFlight || quickLoginInFlight || manualQrRequests?.pending() || !manualQuickRequests.isCurrent(request)) return false;
  const intent = { id:request.id, at:request.at, force:request.force };
  if (!manualQuickRequests.claim(intent, 'submitted')) return false;
  // Only the requested cold start or the process alive at click time may consume this click.
  if (!IS_LINUX_NATIVE && intent.id !== quickBootId && !(intent.at >= Date.parse(state.startedAt))) {
    if (loginConnected && state.phase === 'starting') {
      loginChannelReported = false;
      reportLoginReady();
    }
    return false;
  }
  if (authenticated || initStarted) {
    log('MANUAL_QUICK_IGNORED: a QQ session has already been initialized');
    return false;
  }
  loginChannelReported = true;
  quickAttempt = intent;
  observationEpoch++;
  state.restoredPrompt = false;
  state.quickRecord = 'unknown';
  state.quickFlag = 'unknown';
  state.quickLoginResultCode = null;
  state.offlineReason = state.offlineMessage = state.verifyUrl = '';
  state.verifyAt = 0;
  state.canQuickLogin = false;
  quickLoginInFlight = true;
  try { return await callQuickLoginForManualIntent(); }
  finally {
    if (quickAttempt === intent && state.phase !== 'quick-login') {
      quickLoginInFlight = false;
      quickAttempt = null;
    }
  }
}

async function callQuickLoginForManualIntent() {
  const attempt = quickAttempt;
  const current = () => quickAttempt === attempt && quickLoginInFlight && !finished && !initStarted && !authenticated && !qrInFlight;
  const stop = (stage, message) => finishQuickAttempt(stage, {code:'quick_login_' + stage, phase:'waiting-manual-login', message});
  const valid = () => validManualQrRequest(attempt) && manualQuickRequests.isCurrent(attempt)
    && !manualQrRequests?.pending() && !switchAccountPending;
  recordQuickStage('waiting_channel');
  save('quick-login', {needsManualLogin:false});
  if (!loginConnected) {
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 10000);
      quickChannelReady = () => { clearTimeout(timer); resolve(); };
    });
    quickChannelReady = null;
  }
  if (!current()) return false;
  if (!valid()) return stop('cancelled', '本次请求已过期或有其他登录操作，未提交快登。');
  if (!loginConnected) return stop('channel_timeout', '未收到登录通道就绪回调，未提交快登。');
  recordQuickStage('reading_list');
  save('quick-login');
  let probe = await probeQuickLoginAvailable();
  if (current()) emitQuickObservation('T4', probe, {attempt:1}, quickOperationTrace());
  if (current() && valid() && loginConnected && ['missing','not_eligible','mismatch'].includes(probe.record) && fs.existsSync(path.join(STATE, 'identity.json'))) {
    await new Promise(r => setTimeout(r, 1500));
    if (current() && valid() && loginConnected) {
      probe = await probeQuickLoginAvailable();
      if (current()) emitQuickObservation('T4', probe, {attempt:2}, quickOperationTrace());
    }
  }
  if (!current()) return false;
  state.quickRecord = probe.record;
  state.quickFlag = probe.quickFlag;
  log('login list size=' + (probe.count ?? 'unknown') + ' canQuick=' + probe.available);
  if (!valid()) return stop('cancelled', '本次请求已过期或有其他登录操作，未提交快登。');
  if (!loginConnected) return stop('channel_timeout', '登录通道已断开，未提交快登。');
  if (!probe.hit) return stop('not_submitted', '本机记录检查未通过，未提交快登。');
  if (typeof login.quickLoginWithUin !== 'function') return stop('unavailable', '当前登录服务没有快登接口。');
  const attemptUin = String(probe.hit.uin).trim();
  if (!BOT_UIN) {
    BOT_UIN = attemptUin;
    applyResolvedAccountToEnv({ botUin: BOT_UIN, ownerUin: OWNER_UIN }, process.env);
  }
  recordQuickStage('submitted');
  save('quick-login');
  log('quick-login-attempting');
  // A callback can precede the method return. Unblock command handling on either outcome;
  // an uncertain submission stays in flight so an extra click cannot repeat it.
  let release;
  const callback = new Promise(resolve => { release = resolve; });
  const timer = setTimeout(() => {
    if (!current()) return;
    recordQuickStage('unconfirmed');
    save('quick-login');
    release(false);
  }, 30000);
  attempt.finish = ok => { clearTimeout(timer); release(ok); };
  const onReturn = r => {
    if (!current()) return authenticated;
    const rawCode = r?.result;
    const resCode = typeof rawCode === 'string' || Number.isSafeInteger(rawCode) ? String(rawCode) : '';
    const errMsg = String(r?.loginErrorInfo?.errMsg ?? r?.errMsg ?? '');
    const vUrl = sanitizeVerifyUrl(r?.loginErrorInfo?.verifyUrl || r?.verifyUrl || '');
    if (!resCode && !errMsg && !vUrl) {
      recordQuickStage('unconfirmed');
      save('quick-login');
      clearTimeout(timer);
      return false;
    }
    if (resCode === '0' && !errMsg && !vUrl) {
      if (state.quickStage === 'unconfirmed') return false;
      recordQuickStage('accepted', 'native.quick_login', 0);
      save('quick-login');
      log('quick-login accepted');
      return true;
    }
    log('quick-login rejected result=' + (/^-?\d{1,9}$/.test(resCode) ? resCode : 'unknown') + ' hasVerify=' + Boolean(vUrl));
    return rejectQuickAttempt(resCode, errMsg, vUrl, 'method_return');
  };
  const onException = () => {
    if (!current()) return authenticated;
    return stop('exception', '快登调用异常，原生结果未知。');
  };
  // A timeout releases the caller, not the native operation. Keep a late rejection observable.
  try {
    attempt.submittedAt = Date.now();
    const response = Promise.resolve(login.quickLoginWithUin(attemptUin)).then(onReturn).catch(onException);
    return await Promise.race([response, callback]);
  } catch { return onException(); }
}

function onAuthenticatedCommon(value, source) {
  if (authenticated || finished || (!qrInFlight && !quickAttempt?.finish)) return;
  const expected = switchAccountPending ? '' : BOT_UIN;
  const ver = isAcceptableLoginIdentity(value, { expectedBotUin: expected, ownerUin: OWNER_UIN });
  if (!ver.ok) {
    log('LOGIN_REJECTED reason=' + ver.reason);
    if (quickLoginInFlight) return finishQuickAttempt('identity_rejected', {
      code:'quick_login_identity_rejected', phase:'waiting-manual-login', message:'快登回调身份不匹配，已拦截。'
    });
    enterManualOffline({
      code: ver.reason,
      phase: 'waiting-manual-login',
      message: ver.reason === 'unexpected-owner-identity'
        ? '安全防线拦截：禁止登录主号，请换机器人小号重新登录'
        : '登录身份与绑定机器人不一致，已拦截'
    });
    return;
  }
  switchAccountPending = false;
  BOT_UIN = ver.uin;
  syncDeviceBirthForAccount(BOT_UIN);
  applyResolvedAccountToEnv({ botUin: ver.uin, ownerUin: OWNER_UIN, botUid: ver.uid }, process.env);
  authenticated = true;
  state.restoredPrompt = false;
  if (quickLoginInFlight) {
    recordQuickStage('authenticated', 'native.quick_login');
    quickAttempt.finish(true);
    quickAttempt = null;
  }
  try { fs.unlinkSync(SKIP_AUTO_QUICK_FLAG); } catch {}
  quickLoginInFlight = false;
  qrInFlight = false;
  state.uin = ver.uin;
  state.uid = ver.uid;
  state.canQuickLogin = state.quickRecord === 'eligible';
  state.quickLoginResultCode = null;
  state.needsManualLogin = false;
  state.offlineReason = '';
  state.offlineMessage = '';
  state.verifyUrl = '';
  state.verifyAt = 0;
  state.lastHealthyAt = Date.now();
  try { beginLoginObservation(state.lastHealthyAt); } catch { healthWriterState='degraded'; }
  void observeQuickPoint('T0');
  // 进程内重新扫码登录成功后，必须同步清空上一会话遗留的故障态（票据风暴/MSF 报错/保守异常/断连计时），
  // 否则心跳会在收到首条入站消息前立刻把刚登录好的会话再次判为 degraded / 未登录。
  state.msfStatus = 'online';
  state.lastMsfError = '';
  state.lastMsfErrorAt = 0;
  msfDisconnectedSince = 0;
  try { ssoStorm.noteHealthy(Date.now()); } catch {}
  try { healthAnomaly.noteForceRelogin(); } catch {}
  try { originalChat?.setProbeDegraded?.(false); } catch {}
  // 全新登录成功时重置上一会话遗留的红/黄风控状态（新设备首 24h 统一保持黄灯冷启动预热）
  const warmupOnLogin = computeColdStartWarmup();
  state.coldStartWarmup = warmupOnLogin;
  applyRiskDefenseLevel(
    warmupOnLogin.active && warmupOnLogin.firstDayGuard ? 'yellow' : 'green',
    warmupOnLogin.active && warmupOnLogin.firstDayGuard ? `cold_start_warmup_${warmupOnLogin.ageHours}h` : 'fresh_login_ok'
  );
  // 跨会话账号风险档案记账与温和提示（绝不强锁干扰用户使用）
  const rpSummary = riskProfileStore.noteLogin(state.uin);
  state.riskProfile = rpSummary;
  state.callbackStats = callbackObserver.snapshot();
  if (rpSummary.advisoryLevel !== 'normal') {
    monitorLog.record({
      code: 'RISK_HISTORY_ADVISORY',
      source:'local.history', evidence:'observed',
      message: `本地档案中最近 72h 有 ${rpSummary.recentKicks72h} 条下线记录，30 天有 ${rpSummary.recentKicks30d} 条；不代表平台结论`,
      meta: { recentKicks72h: rpSummary.recentKicks72h, recentKicks30d: rpSummary.recentKicks30d }
    });
  }
  egressMonitor.start({ proxyConfigured: Boolean(resolveActiveEgressProxyUrl()) });
  clearQrArtifacts();
  try {
    fs.writeFileSync(path.join(STATE, 'identity.json'),
      JSON.stringify({ uin: state.uin, uid: state.uid, at: new Date().toISOString() }), { mode: 0o600 });
  } catch {}
  save('authenticated');
  log('LOGIN_OK source=' + source);
  setTimeout(() => { void checkpointLoginDb('post-login'); }, 3000).unref();
  setImmediate(initializeSession);
}

const listener = {
  onQRCodeGetPicture(value) {
    if (authenticated || finished || !qrInFlight) return;
    try {
      const b64 = String(value?.pngBase64QrcodeData ?? '').replace(/^data:image\/png;base64,/, '');
      if (!b64) { log('qr picture without data'); return; }
      const bytes = Buffer.from(b64, 'base64');
      const next = path.join(STATE, 'qr.next');
      fs.writeFileSync(next, bytes, { mode: 0o600 });
      fs.renameSync(next, path.join(STATE, 'qr.png'));
      const cleanUrl = sanitizeQrUrl(value?.qrcodeUrl || '');
      if (cleanUrl) {
        const u = path.join(STATE, 'qr.url.next');
        fs.writeFileSync(u, cleanUrl, { mode: 0o600 });
        fs.renameSync(u, path.join(STATE, 'qr.url'));
      }
      save('qr-ready', {
        qrAt: Date.now(),
        needsManualLogin: true,
        offlineMessage: '二维码已就绪（约 2 分钟有效），请使用一键拉起 QQ 或相机扫码'
      });
      log('qr-ready bytes=' + bytes.length + ' hasUrl=' + Boolean(cleanUrl));
    } catch (e) { log('qr write fail ' + e.message); }
  },
  onQRCodeLoginPollingStarted() { log('qr-polling'); },
  onQRCodeSessionUserScaned() {
    if (finished || !qrInFlight) return;
    save('scanned', { offlineMessage: '已扫码，请在手机 QQ 上点击确认登录' });
    log('scanned');
    try { fs.unlinkSync(path.join(STATE, 'qr.url')); } catch {}
  },
  onQRCodeSessionFailed(t, c, msg) {
    log('qr-session-failed type=' + t + ' code=' + c + ' (按需出码策略：不自动循环刷码)');
    if (authenticated || finished || !qrInFlight) return;
    qrInFlight = false;
    clearQrArtifacts();
    const errMsg = String(msg ?? '').trim();
    // (type=1, code=3) 为明确过期；(type=1, code=5) 经实证常为风控/设备或协议参数拒签（腾讯统回「请下载最新版QQ」话术，不可盲目归咎版本）
    const expired = t === 1 && c === 3;
    const riskOrDeviceRejected = t === 1 && c === 5;
    const reason = expired
      ? 'qr_expired'
      : (riskOrDeviceRejected
        ? 'qr_risk_or_device_rejected'
        : (errMsg.includes('最新版') ? 'qr_client_update_required' : 'qr_session_failed'));
    healthEmit({
      kind: 'result', code: 'QR_SESSION_FAILED', evidence: 'observed', domain: 'qq_auth',
      source:'native.qr', sourceCode:c, rule: { id: 'qrSessionFailed', threshold: null, actual: c },
      snapshot: { phase: state.phase, errType: t, errCode: c, clientVer: CLIENT_VER, errMsg: errMsg.slice(0, 200) },
      detail: '扫码授权失败：type=' + t + ' code=' + c + (errMsg ? ' msg=' + errMsg.slice(0, 160) : '')
    });
    save('waiting-manual-login', {
      needsManualLogin: true,
      offlineReason: reason,
      offlineMessage: expired
        ? '二维码已过期，需要时请手动点击「获取二维码 / 一键拉起 QQ」'
        : (riskOrDeviceRejected
          ? '扫码会话未完成（type=1 code=5）' + (errMsg ? '：' + errMsg : '，具体原因未知')
          : (errMsg || '二维码授权未完成，请稍后手动重试'))
    });
  },
  onQRCodeLoginSucceed(value) { onAuthenticatedCommon(value, 'qr-or-quick'); },
  onLoginSuccess(value) { onAuthenticatedCommon(value, 'password-or-native'); },
  onUserLoggedIn(value) {
    const u = value?.uin ?? value?.selfUin ?? (typeof value === 'string' ? value : '');
    const uid = value?.uid ?? value?.selfUid ?? '';
    log('onUserLoggedIn hasIdentity=' + Boolean(u && uid));
    if (u && uid) onAuthenticatedCommon({ ...value, uin: u, uid }, 'user-logged-in');
  },
  onQRCodeSessionQuickLoginFailed(err) {
    if (finished || !quickAttempt?.finish || authenticated) return;
    log('quick-login-failed');
    rejectQuickAttempt(err?.result ?? err?.errCode, err?.errMsg ?? err?.loginErrorInfo?.errMsg,
      sanitizeVerifyUrl(err?.verifyUrl || err?.loginErrorInfo?.verifyUrl || ''), 'quick_callback');
  },
  onPasswordLoginFailed(err) {
    log('password-login-failed (deprecated)');
  },
  onLoginConnected() {
    loginConnected = true;
    quickChannelReady?.();
    log('login-connected');
    reportLoginReady();
  },
  // wrapper.node 真实回调名为 onLoginDisConnected（大写 C），同时保留小写别名防兼容差异
  onLoginDisConnected() {
    loginConnected = false;
    log('login-disconnected');
    state.msfStatus = 'login-disconnected';
  },
  onLoginDisconnected() {
    loginConnected = false;
    log('login-disconnected');
    state.msfStatus = 'login-disconnected';
  },
  onLoginFailed(e) {
    if (finished) return;
    if (quickLoginInFlight && !authenticated) {
      if (!quickAttempt?.finish) return;
      const code = e?.result ?? e?.errCode ?? '';
      rejectQuickAttempt(code, e?.errMsg ?? e?.loginErrorInfo?.errMsg, sanitizeVerifyUrl(e?.verifyUrl || e?.loginErrorInfo?.verifyUrl || ''), 'login_callback');
      return;
    }
    if (!qrInFlight && (state.quickLoginResultCode != null || (state.quickStage && state.quickStage !== 'idle'))) return;
    // 无操作号时不能证明回调属于哪次尝试。只隔离紧邻拒绝的同码通用通知；专属扫码回调、验证和其余错误照常处理。
    const age = quickRefusalAt == null ? -1 : Date.now() - quickRefusalAt;
    if (qrInFlight && !authenticated && age >= 0 && age <= 10000 && String(e?.result ?? e?.errCode) === '140022015'
        && !e?.verifyUrl && !e?.loginErrorInfo?.verifyUrl) {
      healthEmit({kind:'observation',code:'LOGIN_FAILURE_UNATTRIBUTED',source:'native.login',sourceCode:'140022015',
        domain:'qq_auth',evidence:'observed',snapshot:{phase:state.phase,elapsedMs:age},unknown:'通用回调未标明属于快登还是扫码'});
      return;
    }
    log('login-failed');
    if (!authenticated) {
      const vUrl = sanitizeVerifyUrl(e?.verifyUrl || e?.loginErrorInfo?.verifyUrl || '');
      enterManualOffline(classifyLoginError(e?.result ?? e?.errCode ?? '', e?.errMsg ?? e?.loginErrorInfo?.errMsg ?? '', vUrl));
    }
  },
  onLogoutSucceed() {
    log('logged-out');
  },
};
login.addKernelLoginListener(listener);
log('listener registered');
try { login.connect(); log('connect called'); } catch (e) { die('connect-failed', e); }

// 50s deadline is diagnostic only: the native channel never reported readiness, so nothing was attempted.
setTimeout(() => {
  if (finished || authenticated || loginChannelReported || qrInFlight || quickLoginInFlight) return;
  if (manualQrRequests?.pending() || manualQuickRequests.pending()) return;
  loginChannelReported = true;
  enterManualOffline({ phase: 'waiting-manual-login', code: 'login_channel_unconfirmed',
    message: '尚未收到 QQ 登录通道就绪回调；未尝试登录，请按需手动操作。' });
}, 50000).unref();

// ★ QQ 与 Agent 本体 / B 站彻底解耦：容器进程启动 5s 后若 QQ 仍未登录（如 token-expired / waiting-manual-login），
//   自动独立拉起 Agent 本体（41907）与 B 站行为层；若 5s 内快登成功则直接一步到位带新 token 启动（零 401 重连）。
setTimeout(() => {
  if (finished) return;
  try { startBiliWorker(); } catch (e) { log('early bili worker start failed: ' + (e?.message ?? e)); }
  if (WITH_AGENT && !agentProc && !agentInFlight && !agentSpawning) {
    void startAgent(null).catch(e => log('early decoupled agent start failed: ' + (e?.message ?? e)));
  }
}, 5000).unref();
setInterval(() => {
  if (!finished) { try { startBiliWorker(); } catch {} }
}, 15000).unref();

// Both command and file delivery must claim the same current click before a side effect.
async function handleManualQrRequest(request) {
  if (finished || !request || !manualQrRequests?.isCurrent(request) || manualQrRequests.hasReceipt(request, 'submitted')) return false;
  if (authenticated && !request.force) {
    manualQrRequests.claim(request, 'submitted'); // already online: consume without making a native call
    return false;
  }
  if ((!request.force && quickLoginInFlight) || (qrInFlight && state.phase === 'requesting-qr')) return false;
  if (initStarted || authenticated || quickLoginInFlight) {
    if (process.env?.WHALE_LISTENER_READ_ONLY === '1') return false; // The split GUI cannot hand off just its listener.
    if (!manualQrRequests.claim(request, 'handoff')) return false;
    finished = true;
    authenticated = false;
    try { originalChat?.close?.(); } catch {}
    try { await onebot?.close?.(); } catch {}
    originalChat = null;
    onebot = null;
    clearQrArtifacts();
    await checkpointLoginDb('manual_qr_handoff');
    save('recovering', { needsManualLogin: true, canQuickLogin: false, sessionId: null, onebot: null, msfStatus: '',
      offlineReason: 'manual_qr_handoff', offlineMessage: '正在释放旧会话，准备请求本次二维码…' });
    stopAuxiliaryWorkers();
    setTimeout(() => process.exit(MANUAL_QR_HANDOFF_EXIT), 150);
    return true;
  }
  // If a native call succeeds but its result is lost, do not resubmit after restart or timeout.
  if (!manualQrRequests.claim(request, 'submitted')) return false;
  loginChannelReported = true;
  return requestQrOnce('android-click') !== false;
}

// ------------------------------------------------------------------ 受控命令消费循环（500ms）
async function executeCommand(cmd) {
  const action = String(cmd?.action || '').trim();
  if (!action || finished) return;
  log('CMD_RECV action=' + action);
  if (action === 'force_relogin' && cmd?.mode === 'qr') return { ok:false, error:'login_intent_invalid' };
  if (action === 'manual_quick_login' || action === 'request_qr') {
    const quick = action === 'manual_quick_login', intent = cmd?.intent;
    const store = quick ? manualQuickRequests : manualQrRequests;
    if (!IS_LINUX_NATIVE || !store.isCurrent(intent) || store.hasReceipt(intent, 'submitted')) {
      return { ok:false, error:'login_intent_invalid' };
    }
    if ((quick && (qrInFlight || quickLoginInFlight || authenticated || initStarted || manualQrRequests.pending()))
        || (!quick && ((qrInFlight && state.phase === 'requesting-qr') || (!intent.force && (authenticated || quickLoginInFlight))))) {
      store.claim(intent, 'submitted'); // Retire a rejected cmd.json click even when there is no HTTP caller.
      return { ok:false, busy:true, error:'login_busy' };
    }
    const accepted = quick ? await submitManualQuickLogin(intent) : await handleManualQrRequest(intent);
    if (!accepted || (!quick && !finished && !authenticated && !qrInFlight)) {
      const error = quick && ['exception','unconfirmed'].includes(state.quickStage) ? 'login_unconfirmed'
        : quick && state.quickStage === 'cancelled' ? 'login_intent_invalid'
        : quick && ['not_submitted','unavailable','channel_timeout'].includes(state.quickStage) ? 'login_not_submitted'
        : 'login_rejected';
      return { ok:false, accepted:false, error };
    }
    const stage = finished ? 'handoff' : authenticated ? 'confirmed' : state.phase === 'qr-ready' ? 'qr-ready' : 'submitted';
    return { ok:true, accepted:true, intentId:intent.id, stage };
  }
  if (action === 'password_login' || action === 'submit_captcha') {
    const msg = '已移除账号密码登录，请使用「一键拉起 QQ / 扫码登录」或本机免扫码快登';
    log('CMD_DEPRECATED action=' + action + ' -> qr-only');
    return { ok: false, error: 'password_login_removed', message: msg };
  }
  if (action === 'wake_session') {
    const wakeReason = String(cmd?.reason || '').trim();
    if (wakeReason === 'network_available' && !networkRecoveryWakeOn()) {
      noteSelfHealSkipped('network_recovery_wake', { reason: wakeReason, mode: currentKeepAliveMode() });
      return { ok: true, mode: 'skipped-network-wake-disabled' };
    }
    if (authenticated && originalChat) {
      try {
        const info = await gentleSessionSync();
        if (!info?.invoked?.includes('msg.startMsgSync')) return {ok:false,mode:'sync_unconfirmed'};
        state.lastWakeAt = Date.now();
        log('CMD_WAKE_SESSION reason=' + wakeReason + ' ' + JSON.stringify(info ?? {}));
        return {ok:true,mode:'wake',awaitingTraffic:true};
      } catch (e) {
        log('CMD_WAKE_SESSION_ERR ' + (e?.message ?? e));
      }
    }
    return { ok: false, mode: 'sync_unconfirmed' };
  }
  if (action === 'hot_reconnect') {
    return await hotReconnectInProcess(String(cmd?.reason || 'manual'));
  }
  if (action === 'safe_logout' || action === 'switch_account' || action === 'force_relogin') {
    observationEpoch++;
    try { endLoginObservation(action); } catch {}
    const prevUin = state.uin || BOT_UIN;
    const hadSessionInit = initStarted;
    // 解耦：仅释放 QQ 协议与 OneBot 通道
    try { originalChat?.close?.(); } catch {}
    try { await onebot?.close?.(); } catch {}
    onebot = null;
    originalChat = null;
    authenticated = false;
    clearQrArtifacts();
    // 仅 switch_account 删除 identity.json；safe_logout 保留 identity.json 避免多账号时快登退化
    if (action === 'switch_account') {
      try { fs.unlinkSync(path.join(STATE, 'identity.json')); } catch {}
      switchAccountPending = true;
      BOT_UIN = '';
      try { if (prevUin && typeof login.resetLoginInfo === 'function') await login.resetLoginInfo(String(prevUin)); } catch {}
    }
    await checkpointLoginDb(action);
    // ★ Q7 根治同进程二次 session.init() 污染原生 C++ nt_1 单例：
    //   若本进程已初始化过 nt_1 会话，不再留在同进程原地等下次登录二次 init，而是写入一次性标记后优雅重启干净子进程（~2s）。
    if (hadSessionInit) {
      try {
        fs.writeFileSync(SKIP_AUTO_QUICK_FLAG, JSON.stringify({
          action,
          mode: String(cmd?.mode || ''),
          at: Date.now()
        }), { mode: 0o600 });
      } catch {}
      writeQuotaCountedFlag('user_' + action);
      save('recovering', {
        uin: null,
        uid: null,
        needsManualLogin: false,
        offlineReason: 'clean_reinit_' + action,
        offlineMessage: action === 'switch_account'
          ? '正在清理旧会话并准备切换新账号（约 2 秒）…'
          : (action === 'force_relogin'
            ? '正在重建干净 QQ 登录通道，请稍候扫码…'
            : '正在安全下线并释放原生会话（约 2 秒）…')
      });
      stopAuxiliaryWorkers();
      const exitCode = IS_LINUX_NATIVE ? CLEAN_REINIT_EXIT : 1;
      log('CLEAN_REINIT_EXIT action=' + action + ' exit=' + exitCode + ' (avoid in-process double session.init)');
      flushBotLogSync();
      setTimeout(() => process.exit(exitCode), 150).unref();
      return { ok: true, action, mode: 'clean-reinit' };
    }
    initStarted = false;
    initAccepted = false;
    botStarting = false;
    enterManualOffline({
      code: action === 'switch_account' ? 'switch_account' : 'manual_logout',
      phase: 'waiting-manual-login',
      message: action === 'switch_account'
        ? '已安全退出旧账号（聊天与记忆数据已完整保留），请扫码登录新账号'
        : (action === 'force_relogin'
          ? '已释放旧连接，请使用一键拉起 QQ 或扫码重新上线'
          : '已安全下线（聊天与记忆数据已完整保留），需要时随时可扫码重新上线')
    });
    return { ok: true, action };
  }
  return { ok: true };
}

/** 手动热重连只对现有会话请求轻同步，不升级为登录，不伪造在线证据。 */
async function hotReconnectInProcess(reason = 'manual') {
  log('HOT_RECONNECT start reason=' + reason + ' auth=' + authenticated + ' phase=' + state.phase + ' msf=' + state.msfStatus);
  if (finished || !authenticated || !originalChat || !onebot || isMsfTicketInvalidError(state.lastMsfError)) {
    return { ok: false, reason: 'manual_login_required' };
  }
  try {
    const wakeInfo = await originalChat.wakeSession?.({ syncOnly: true, networkStatus: null, toggleNetwork: false, force: false });
    const completed = Array.isArray(wakeInfo?.invoked) ? wakeInfo.invoked.length : 0;
    const timedOut = Array.isArray(wakeInfo?.timedOut) ? wakeInfo.timedOut.length : 0;
    const failed = Array.isArray(wakeInfo?.failed) ? wakeInfo.failed.length : 0;
    const syncCompleted = wakeInfo?.invoked?.includes?.('msg.startMsgSync') === true;
    if (completed > 0 || timedOut > 0) state.lastWakeAt = Date.now();
    healthEmit({ kind: 'action', code: syncCompleted ? 'QQ_MANUAL_GENTLE_WAKE' : 'QQ_MANUAL_GENTLE_WAKE_UNCONFIRMED',
      evidence: 'observed', domain: 'qq_auth', snapshot: { completed, timedOut, failed, syncCompleted },
      detail: syncCompleted ? '现有 QQ 会话的消息同步调用已返回，等真实收发验证；未发起登录。'
        : '现有 QQ 会话的消息同步尚无完成证据；未发起登录或重试。' });
    log('HOT_RECONNECT_WAKE reason=' + reason + ' syncCompleted=' + syncCompleted
      + ' completed=' + completed + ' timedOut=' + timedOut + ' failed=' + failed);
    return { ok: syncCompleted, mode: 'existing-session-wake', awaitingTraffic: syncCompleted || timedOut > 0, wakeInfo };
  } catch (e) {
    log('HOT_RECONNECT_WAKE_ERR ' + (e?.message ?? e));
    return { ok: false, reason: 'existing_session_wake_failed' };
  }
}

/** 启动仅监听回环网卡的受控毫秒级控制接口，替代 500ms 文件轮询延迟。 */
function startLocalControlServer() {
  const ctlToken = randomBytes(24).toString('hex');
  const expectedBuf = Buffer.from(ctlToken, 'utf8');
  ctlServer = http.createServer(async (req, res) => {
    const reply = (code, obj) => {
      if (res.destroyed) return;
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    const auth = String(req.headers.authorization || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const tokBuf = Buffer.from(token, 'utf8');
    if (tokBuf.length !== expectedBuf.length || !timingSafeEqual(tokBuf, expectedBuf)) {
      return reply(401, { ok: false, error: 'unauthorized' });
    }
    if (req.method === 'GET' && req.url === '/health') {
      return reply(200, {
        ok: true,
        phase: state.phase,
        uin: state.uin,
        canQuickLogin: state.canQuickLogin,
        msfStatus: state.msfStatus,
        lastHealthyAt: state.lastHealthyAt
      });
    }
    if (req.method === 'POST' && req.url === '/cmd') {
      try {
        let len = 0;
        const chunks = [];
        for await (const c of req) {
          len += c.length;
          if (len > 32 * 1024) return reply(413, { ok: false, error: 'too_large' });
          chunks.push(c);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const act = String(body?.action || '').trim();
        // 长耗时命令先立刻返回 200 ACK 并共享 cmdBusy 锁，避免 Java 1.8s 读超时触发 cmd.json 回退并发执行两遍
        const isLongCmd = ['hot_reconnect', 'safe_logout', 'switch_account', 'force_relogin'].includes(act);
        if (finished) return reply(409, { ok: false, error: 'exiting' });
        if (act === 'manual_quick_login' || act === 'request_qr') {
          if (cmdBusy) return reply(409, { ok:false, accepted:false, busy:true, error:'login_busy' });
          cmdBusy = true;
          const work = executeCommand(body).finally(() => { cmdBusy = false; });
          // Return early only for a slow operation. The lock belongs to work, not the HTTP deadline.
          let timer;
          try {
            const out = await Promise.race([work, new Promise(resolve => {
              timer = setTimeout(() => resolve({ ok:true, accepted:true, intentId:body.intent.id,
                stage:quickAttempt?.id === body.intent.id && quickAttempt.submittedAt ? 'submitted' : 'saved' }), 1800);
            })]);
            return reply(out?.ok ? 200 : 409, out || { ok:false, error:'login_unconfirmed' });
          } finally { clearTimeout(timer); }
        }
        if (isLongCmd) {
          if (cmdBusy) return reply(200, { ok: true, accepted: false, busy: true });
          cmdBusy = true;
          reply(200, { ok: true, accepted: true, action: act });
          Promise.resolve(executeCommand(body))
            .catch(e => log('CTL_CMD_EXEC_ERR ' + (e?.message ?? e)))
            .finally(() => { cmdBusy = false; });
          return;
        }
        const out = await executeCommand(body);
        return reply(200, out || { ok: true });
      } catch (e) {
        return reply(400, { ok: false, error: e?.message || 'bad_request' });
      }
    }
    reply(404, { ok: false, error: 'not_found' });
  });
  ctlServer.listen(0, '127.0.0.1', () => {
    const addr = ctlServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    if (port > 0) {
      try {
        const tmp = CTL_FILE + '.next';
        fs.writeFileSync(tmp, JSON.stringify({ port, token: ctlToken, pid: process.pid,
          // [layer: shell] The native loader has already cleared the launch environment.
          generation: state.loginGeneration || '' }), { mode: 0o600 });
        fs.renameSync(tmp, CTL_FILE);
        log('LOCAL_CTL_READY port=' + port);
      } catch {}
    }
  });
  ctlServer.unref?.();
}
startLocalControlServer();

let cmdBusy = false;
setInterval(() => {
  if (finished || cmdBusy) return;
  const qr = manualQrRequests?.pending();
  if (qr && !(qrInFlight && state.phase === 'requesting-qr') && (qr.force || !quickLoginInFlight)) {
    cmdBusy = true;
    void handleManualQrRequest(qr)
      .catch(e => log('QR_INTENT_ERR ' + (e?.message ?? e)))
      .finally(() => { cmdBusy = false; });
    return;
  }
  const quick = !qr && !finished && !qrInFlight && !quickLoginInFlight && manualQuickRequests.pending();
  if (quick) {
    cmdBusy = true;
    void submitManualQuickLogin(quick)
      .catch(e => log('QUICK_INTENT_ERR ' + (e?.message ?? e)))
      .finally(() => { cmdBusy = false; });
    return;
  }
  if (!fs.existsSync(CMD_FILE)) return;
  cmdBusy = true;
  let cmd = null;
  try {
    const raw = fs.readFileSync(CMD_FILE, 'utf8');
    // 立即删除命令文件（避免任何密码残留在磁盘上）
    try { fs.unlinkSync(CMD_FILE); } catch {}
    cmd = JSON.parse(raw);
  } catch (e) {
    try { fs.unlinkSync(CMD_FILE); } catch {}
    log('CMD_PARSE_ERR ' + (e?.message ?? e));
  }
  Promise.resolve(cmd ? executeCommand(cmd) : null)
    .catch(e => log('CMD_EXEC_ERR ' + (e?.message ?? e)))
    .finally(() => { cmdBusy = false; });
}, 500).unref();

// 文件大小采样不等于数据库 checkpoint，也不能证明快登凭据可用。
setInterval(() => {
  if (!finished && authenticated) void checkpointLoginDb('30m-timer');
}, 30 * 60_000).unref();

// ------------------------------------------------------------------ 会话初始化
let initStarted = false, initAccepted = false, readyTimer = null;
let msfDisconnectTimer = null;
let msfDisconnectedSince = 0;
let lastMsfFlapStormEmitAt = 0;
/** 最近一次收到**入站**事件的墙钟（A2 的第二重证据：入站静默）。0 = 进程启动后还没有任何入站。 */
let lastInboundAt = 0;
/** 最近一次主动探活的墙钟，用于按配置间隔节流（A1）。 */
let lastProbeAt = 0;
/** 本次在线片段里已经做过几次「温和唤醒」（B3：超过上限只告警，不升级成重启 QQ）。 */
let gentleWakeCount = 0;
/** 本次在线片段起点（用于 lastOutboundOkAt === 0 时兜底计算“开机后从未说过话”的出站静默时长）。 */
let onlineSegmentStartAt = 0;
/** 阶段首次被判成 degraded 的墙钟：用于「内核一直在线却卡在 degraded」的对账计时。 */
let degradedSinceAt = 0;

/**
 * ★ 2026-11-29 22:45 真机事故的直接根因：`save()` 里有 `Object.assign(state, extra)`，
 *   所以「内核报在线」那条分支里的 `save(phase, { msfStatus: 'online' })` 会把 `state.msfStatus`
 *   **改写成字符串 `'online'`**；而 5 秒后的唤醒探活分支只认 `'1'`，于是判成「内核不在线」，
 *   把刚刚恢复好的会话又按回 `degraded`，之后两小时没有任何东西再把它捞回来（机器人全程不说话）。
 *   ⇒ 判定必须是宽容的：内核说在线就是在线，不管它写成数字、字符串还是语义名。
 */
function msfLooksOnline() {
  const v = state.msfStatus;
  if (v === 1 || v === true) return true;
  const s = String(v ?? '').trim().toLowerCase();
  return s === '1' || s === 'online' || s === 'connected' || s === 'proxy-online';
}

/** 有限模式硬假死恢复状态：跟踪本段断链/票据风暴已做的温和唤醒次数、末次温和唤醒时刻与告警闩锁。 */
let limitedMsfGentleDone = 0;
let limitedMsfGentleAt = 0;
let limitedMsfAlerted = false;
let limitedHardFreezeCheckBusy = false;
let limitedSsoDegradedEmitted = false;

function resetLimitedMsfRecovery() {
  limitedMsfGentleDone = 0;
  limitedMsfGentleAt = 0;
  limitedMsfAlerted = false;
  limitedSsoDegradedEmitted = false;
}

/**
 * 有限模式零发包硬假死与连续 MSF 票据失效风暴检测（2026-12-01 升级）：
 * - 零主动 SSO 探活包（完全不打 get_stranger_info，零风控）；
 * - 严格双重本地硬证据（二选一）：
 *   ① MSF 明确断链持续 ≥ msfDownHoldMs(默认3分钟) 且 入站静默 ≥ inboundSilenceMs(默认3分钟)；
 *   ② 连续 MSF 票据失效错码风暴（-10003/-10004 ≥ 3 次未获任何入站/出站恢复）持续 ≥ msfDownHoldMs 且 入站静默 ≥ inboundSilenceMs（消除 `msfStatus=1` 假在线绿灯盲区）；
 * - 若判定为连续票据失效风暴，**不论自愈模式如何**都先如实脱离虚假 `agent-running` 绿灯态；
 * - 仅当 `selfHealOn()`（limited 模式）时执行克制三阶恢复（1 次不掐网温和唤醒 → 24h 唯一配额快登重拉 → 停手告警转人工）。
 */
async function evaluateLimitedMsfHardFreeze() {
  if (finished || !authenticated || !originalChat || limitedHardFreezeCheckBusy) return;
  const now = Date.now();
  const holdMs = KEEPALIVE && keepAliveModule ? keepAliveModule.valueOf(KEEPALIVE, 'judge.msfDownHoldMs') : 180_000;
  const silenceNeedMs = KEEPALIVE && keepAliveModule ? keepAliveModule.valueOf(KEEPALIVE, 'judge.inboundSilenceMs') : 180_000;
  const inboundRef = lastInboundAt > 0 ? lastInboundAt : (onlineSegmentStartAt > 0 ? onlineSegmentStartAt : msfDisconnectedSince);
  const inboundSilentMs = inboundRef > 0 ? Math.max(0, now - inboundRef) : 0;

  const msfDownActive = isMsfDisconnectedStatus(state.msfStatus) && msfDisconnectedSince > 0;
  const msfDownMs = msfDownActive ? (now - msfDisconnectedSince) : 0;
  const msfHardTrigger = msfDownActive && msfDownMs >= holdMs && inboundSilentMs >= silenceNeedMs;

  const stormEval = ssoStorm.evaluate({
    now,
    inboundSilentMs,
    holdMs,
    inboundSilenceNeedMs: silenceNeedMs
  });
  const stormTrigger = stormEval.dead;

  if (!msfDownActive && !stormEval.stormActive) {
    // ★ 2026-12-02 Q2：绝不在 onMSFStatusChange 翻回 1 的瞬间重置温和唤醒计数，必须等真实入站/出站健康或明确探活成功后再重置。
    return;
  }

  if (!selfHealOn()) {
    if (msfHardTrigger) {
      noteSelfHealSkipped('limited_msf_hard_freeze', { downMs: msfDownMs });
    }
    if (stormTrigger) {
      noteSelfHealSkipped('limited_sso_ticket_storm', { code: stormEval.lastCode, count: stormEval.count, holdMs: stormEval.activeDurationMs });
      if (!limitedSsoDegradedEmitted) {
        limitedSsoDegradedEmitted = true;
        save('degraded', {
          offlineReason: 'msf_ticket_invalid_' + (stormEval.lastCode || '-10003'),
          offlineMessage: '连续收到会话错误（' + (stormEval.lastCode || '未提供码') + ' ×' + stormEval.count + '）且未观察到新入站，保活关闭，请核对登录与收发。'
        });
      }
    }
    return;
  }

  if (!msfHardTrigger && !stormTrigger) return;

  limitedHardFreezeCheckBusy = true;
  try {
    const maxGentle = KEEPALIVE && keepAliveModule ? keepAliveModule.valueOf(KEEPALIVE, 'halfDead.maxGentleAttempts') : 1;
    const triggerKind = stormTrigger && !msfHardTrigger ? 'sso_ticket_storm' : 'msf_hard_freeze';
    const downMs = msfHardTrigger ? msfDownMs : stormEval.activeDurationMs;

    if (stormTrigger && !limitedSsoDegradedEmitted) {
      limitedSsoDegradedEmitted = true;
      limitedMsfAlerted = true;
      originalChat?.setProbeDegraded?.(true);
      const errCode = stormEval.lastCode || '-10003';
      state.incidentId = 'end-' + randomUUID();
      state.terminalEvidence = {source:'local.ticket_rule',sourceCode:stormEval.lastCode || null,observedAt:Date.now()};
      try { firstErrorWindow?.record('LOCAL_TICKET_STOP',{},state.terminalEvidence.observedAt); } catch {}
      // 票据错误连续出现且业务静默：结束本次不可用会话，保留原始错误。没有明确下线通知时不推断平台动机。
      // 此时不做温和唤醒或快登重建，等待人工。
      applyRiskDefenseLevel('red', 'sso_ticket_revoked_' + errCode);
      healthEmit({
        kind: 'judge', code: 'SSO_TICKET_STORM_OFFLINE', domain: 'qq_auth', evidence: 'observed',
        source:'local.ticket_rule', incidentId:state.incidentId, sourceCode:stormEval.lastCode || null,
        rule: { id: 'ssoTicketStorm', threshold: holdMs, actual: stormEval.activeDurationMs },
        snapshot: { phase: state.phase, msfStatus: state.msfStatus, errCode, count: stormEval.count, inboundSilentMs,
          firstErrorAt:stormEval.firstErrAt,lastErrorAt:stormEval.lastErrAt, silenceNeedMs,
          lastInboundAt:lastInboundAt || 0,lastOutboundOkAt:state.lastOutboundOkAt || 0,
          firstUnconfirmedAt:state.firstUnconfirmedAt || 0,unconfirmedSinceTraffic:state.unconfirmedSinceTraffic || 0 },
        decision: 'stop_session_and_wait_for_user',
        detail: '连续 ' + stormEval.count + ' 次 MSF 票据错误（' + errCode + '）持续 ' + Math.round(stormEval.activeDurationMs / 1000)
          + 's 且零入站 ' + Math.round(inboundSilentMs / 1000) + 's：停止本次会话，等待人工登录；未判断平台原因'
      });
      dumpBlackbox('sso-ticket-revoked-' + errCode + '-x' + stormEval.count);
      log('SSO_TICKET_STORM_REVOKED code=' + errCode + ' count=' + stormEval.count
        + ' durMs=' + stormEval.activeDurationMs + ' inboundSilentMs=' + inboundSilentMs
        + ' (skipped gentle-wake & quick-rebuild to protect account)');
      try {
        const fSnap = behaviorForensics.saveSnapshot({ reason: 'sso_ticket_storm', incidentId:state.incidentId });
        const topRej = (fSnap.topRejects60m || []).slice(0, 4).map((r) => `${r.key}×${r.count}`).join('、') || '无';
        const topAct = (fSnap.topActions60m || []).slice(0, 4).map((a) => `${a.action}×${a.count}`).join('、') || '无';
        monitorLog.record({
          code: 'PRE_OFFLINE_FORENSICS',
          incidentId:state.incidentId,source:'local.forensics',evidence:'observed',
          message: `本地停止前：5m状态变化 ${fSnap.msfFlaps5m} 次 · 60m接口[${topAct}] · 异常记录[${topRej}] · FD=${fSnap.fdCount ?? '-'}(memfd=${fSnap.memfdCount ?? '-'})`,
          meta: { reason: 'sso_ticket_revoked_' + errCode, msfFlaps5m: fSnap.msfFlaps5m, fdCount: fSnap.fdCount, memfdCount: fSnap.memfdCount }
        });
      } catch {}
      const revokedMsg = '连续 ' + stormEval.count + ' 次会话错误（末码 ' + errCode + '），本地保护已停止会话。请手动登录。';
      authenticated = false;
      if (initStarted) {
        // 释放旧会话并持久化待人工终态。用户操作前不拉起新的 QQ 进程。
        await cleanExitToManualLogin({
          action: 'sso_ticket_revoked',
          code: 'sso_ticket_revoked_' + errCode,
          phase: 'token-expired',
          message: revokedMsg
        });
      } else {
        enterManualOffline({
          phase: 'token-expired',
          code: 'sso_ticket_revoked_' + errCode,
          message: revokedMsg
        });
      }
      return;
    }

    // 票据风暴已在上方直接止损转人工；以下仅处理纯 MSF 断链硬假死（无票据作废错码）
    if (stormTrigger || stormEval.count > 0) return;

    // 阶 1：先做纯安全温和唤醒（绝不掐网，绝不伪造网络切换，绝不提前恢复绿灯；须等真实入站/出站或轻量确认验真）
    if (limitedMsfGentleDone < maxGentle) {
      if (limitedMsfGentleAt > 0 && now - limitedMsfGentleAt < 60_000) return;
      limitedMsfGentleDone += 1;
      limitedMsfGentleAt = now;
      const wakeResetEv = silence?.resetForReconnect?.('limited_gentle_wake');
      if (wakeResetEv) healthEmit(wakeResetEv);
      healthAnomaly.noteGentleWake(now);
      originalChat?.setProbeDegraded?.(true);
      // 诚实脱离假在线绿灯，明确告知处于温和唤醒待验真期（遵循 P3：不遮盖断链症状）
      save('degraded', {
        offlineReason: 'msf_disconnected_waking',
        offlineMessage: 'QQ 长连接持续中断，正在尝试同步消息，等待真实收发确认。'
      });
      const wakeInfo = await gentleSessionSync();
      if (!wakeInfo) return;
      state.lastWakeAt = now;
      log('LIMITED_GENTLE_WAKE ' + limitedMsfGentleDone + '/' + maxGentle
        + ' kind=' + triggerKind + ' downMs=' + downMs + ' inboundSilentMs=' + inboundSilentMs
        + ' ' + JSON.stringify(wakeInfo ?? {}));
      healthEmit({
        kind: 'action', code: 'LIMITED_GENTLE_WAKE', evidence: 'observed',
        rule: { id: 'limitedHardFreeze', threshold: holdMs, actual: downMs },
        snapshot: { phase: state.phase, msfStatus: state.msfStatus, kind: triggerKind, downMs, inboundSilentMs, attempt: limitedMsfGentleDone, maxGentle },
        action: { name: 'wakeSession', params: { toggleNetwork: false, force: false } },
        detail: wakeInfo.invoked?.includes('msg.startMsgSync') ? '消息同步调用已返回，等待真实收发确认' : '消息同步未确认，未请求重拨'
      });
      return;
    }

    // 温和唤醒后留 60 秒观察内核是否恢复
    if (limitedMsfGentleAt > 0 && now - limitedMsfGentleAt < 60_000) return;
    if (limitedMsfAlerted) return;

    // The existing-session wake did not restore traffic. Do not restart or authenticate on this evidence.
    limitedMsfAlerted = true;
    originalChat?.setProbeDegraded?.(true);
    healthEmit({
      kind: 'decision', code: 'WATCHDOG_NOTIFY_OFFLINE', evidence: 'observed', domain: 'qq_auth',
      rule: { id: 'existingSessionNotRecovered', threshold: null, actual: downMs },
      snapshot: { phase: state.phase, msfStatus: state.msfStatus, kind: triggerKind, downMs, inboundSilentMs },
      decision: 'await_manual_action', detail: 'QQ 现有连接尚未恢复，保留证据；未重新登录。'
    });
    save('degraded', { offlineReason: 'msf_disconnected_waiting_user',
      offlineMessage: 'QQ 长连接持续中断，轻同步后尚未恢复，请核查网络或手动登录。' });
    log('LIMITED_GIVE_UP kind=' + triggerKind);
  } catch (e) {
    log('LIMITED_HARD_FREEZE_ERR ' + (e?.message ?? e));
  } finally {
    limitedHardFreezeCheckBusy = false;
  }
}

function scheduleMsfDisconnectRecovery(rawStatus) {
  if (!msfDisconnectedSince) msfDisconnectedSince = Date.now();
  // 立刻落盘 msfStatus，彻底消除绿灯盲窗；有限/关闭模式下绝不在 15s 内抢发唤醒或主动 SSO 探活
  save(state.phase, { msfStatus: rawStatus });
  if (!selfHealOn()) {
    noteSelfHealSkipped('msf_disconnect_recovery', { status: String(rawStatus ?? '') });
    return;
  }
  log('MSF_DISCONNECT_TRACKING status=' + String(rawStatus ?? '') + ' mode=' + currentKeepAliveMode()
    + ' (等待严格硬假死双证据阈值，期间零主动探活发包)');
}

function initializeSession() {
  if (finished || !authenticated || initStarted) return;
  if (typeof login.getMachineGuid !== 'function') { die('machine-guid-unavailable'); return; }
  const guid = login.getMachineGuid();
  if (typeof guid !== 'string' || !guid) { die('machine-guid-invalid'); return; }
  save('initializing-session');
  log('initializing session guid=' + guid.slice(0, 8) + '…');
  const nativeConfig = {
    selfUin: BOT_UIN, selfUid: state.uid,
    desktopPathConfig: { account_path: GLOBAL },
    clientVer: CLIENT_VER, a2: '', d2: '', d2Key: '', machineId: MACHINE_ID, platform: CLIENT_PLATFORM_TYPE,
    platVer: CLIENT_PLAT_VER, appid: CLIENT_APPID,
    defaultFileDownloadPath: path.join(RUNTIME, 'downloads'),
    deviceInfo: { guid, buildVer: CLIENT_VER, localId: 2052, devName: CLIENT_HOST_NAME,
      devType: HOST_OS_META.devType, vendorName: HOST_OS_META.vendorName,
      osVer: HOST_OS_META.osVer,
      vendorOsName: HOST_OS_META.vendorOsName,
      setMute: false, vendorType: 0 },
    deviceConfig: '{"appearance":{"isSplitViewMode":true},"msg":{}}',
    rdeliveryConfig: { appKey: '', systemId: 0, appId: String(CLIENT_APPID), logicEnvironment: 'prod', platform: CLIENT_PLATFORM_TYPE,
      language: 'zh-CN', sdkVersion: '1.0.0', userId: String(BOT_UIN || ''), appVersion: CLIENT_VER,
      osVersion: HOST_OS_META.osVersion,
      bundleId: IS_WIN ? 'com.tencent.qq' : 'com.tencent.qq.linux',
      serverUrl: '', fixedAfterHitKeys: [''] },
  };
  const msfSegment = state.loginSegmentId;
  const depends = {
    onRegisterProxyOnlineResp: () => {
      if (msfSegment !== state.loginSegmentId || finished || state.terminalEvidence || state.loginEndedAt) return;
      log('MSF onRegisterProxyOnlineResp');
      const now = Date.now();
      const activeStorm = ssoStorm.snapshot().count >= 3;
      const anomalyEval = healthAnomaly.evaluate(now);
      const awaitingWakeVerify = Boolean(anomalyEval.postWakePending || anomalyEval.postWakeSilentSuspected);
      state.msfStatus = 'proxy-online';
      try { firstErrorWindow?.record('MSF_STATUS_CHANGE',{msfStatus:state.msfStatus},now); } catch {}
      if (awaitingWakeVerify || activeStorm) {
        log('MSF_PROXY_ONLINE_GUARDED awaitingWakeVerify=' + awaitingWakeVerify + ' activeStorm=' + activeStorm);
        return;
      }
      msfDisconnectedSince = 0;
      if (msfDisconnectTimer) { clearTimeout(msfDisconnectTimer); msfDisconnectTimer = null; }
      originalChat?.setMsfStatus?.('online');
    },
    onMSFStatusChange: (...args) => {
      if (msfSegment !== state.loginSegmentId) return;
      const {status:s, fields} = inspectMsfCallback(args, true);
      log('MSF onMSFStatusChange ' + s);
      const closing = !!(finished || state.terminalEvidence || state.loginEndedAt);
      healthEmit({
        kind: 'judge', code: 'MSF_STATUS_CHANGE', evidence: 'observed',
        source:'native.msf', rule: { id: 'msfStatusChange', threshold: null, actual: s },
        snapshot: { phase: state.phase, previous: state.msfStatus, msfStatus:s, closing, ...fields },
        detail: s
      });
      if (closing) return;
      const now = Date.now();
      state.msfStatus = s;
      try { firstErrorWindow?.record('MSF_STATUS_CHANGE',{msfStatus:s},now); } catch {}
      healthAnomaly.noteMsfStatus(s, now);
      behaviorForensics.recordMsf(s, now);
      if (isMsfDisconnectedStatus(s)) {
        originalChat?.setMsfStatus?.(s);
        scheduleMsfDisconnectRecovery(s);
      } else if (isMsfZeroStatus(s)) {
        originalChat?.setMsfStatus?.(s);
        // 持续 0 由 healthAnomaly 追踪；不在 1s 内抢判，仅落盘以便观测
        save(state.phase, { msfStatus: s });
      } else if (s === '1' || s === 'online' || s === 'connected') {
        const activeStorm = ssoStorm.snapshot().count >= 3;
        const anomalyEval = healthAnomaly.evaluate(now);
        if ((anomalyEval.msfFlapStorm || anomalyEval.msfMicroFlapCluster) && now - lastMsfFlapStormEmitAt >= 10 * 60_000) {
          lastMsfFlapStormEmitAt = now;
          const isStorm = anomalyEval.msfFlapStorm;
          log(`MSF_FLAP_STORM_OBSERVED flaps2m=${anomalyEval.msfFlaps2m} flaps10m=${anomalyEval.msfFlaps10m} threshold10m=${anomalyEval.msfFlap10mThreshold}`);
          applyRiskDefenseLevel('yellow', isStorm ? 'msf_flap_storm_2m' : 'msf_micro_flap_cluster_10m');
          monitorLog.record({
            code: 'RISK_YELLOW',
            message: `MSF 长连接近期频繁微闪断（2 分钟 ${anomalyEval.msfFlaps2m} 次 / 10 分钟 ${anomalyEval.msfFlaps10m} 次），已自动切入黄灯降速保护`,
            meta: { msfFlaps2m: anomalyEval.msfFlaps2m, msfFlaps10m: anomalyEval.msfFlaps10m }
          });
          healthEmit({
            kind: 'error', code: 'MSF_FLAP_STORM_OBSERVED', evidence: 'observed',
            rule: { id: isStorm ? 'msfFlapStorm2m' : 'msfMicroFlap10m', threshold: isStorm ? anomalyEval.msfFlapStormThreshold : anomalyEval.msfFlap10mThreshold, actual: isStorm ? anomalyEval.msfFlaps2m : anomalyEval.msfFlaps10m },
            snapshot: { phase: state.phase, msfFlaps2m: anomalyEval.msfFlaps2m, msfFlaps10m: anomalyEval.msfFlaps10m, outboundFailCount: anomalyEval.outboundFailCount },
            detail: `MSF 高频微闪断（2 分钟 ${anomalyEval.msfFlaps2m} 次 / 10 分钟 ${anomalyEval.msfFlaps10m} 次，已自动黄灯降速不重登）`
          });
        }
        const awaitingWakeVerify = Boolean(anomalyEval.postWakePending || anomalyEval.postWakeSilentSuspected);
        // ★ 2026-12-02 Q2 + 手机端假绿灯根治：
        //   1) 空抖动 0->1 / 2->1 绝不刷新 state.lastHealthyAt，也不清零唤醒恢复与出站连败审计；
        //   2) 处于温和唤醒待验真期或票据风暴期时，绝不提前通知 originalChat.setMsfStatus('online') 伪造在线！
        if (msfDisconnectTimer) { clearTimeout(msfDisconnectTimer); msfDisconnectTimer = null; }
        if (awaitingWakeVerify || activeStorm) {
          log('MSF_ONLINE_AWAITING_REAL_TRAFFIC postWakePending=' + anomalyEval.postWakePending
            + ' postWakeSilent=' + anomalyEval.postWakeSilentSuspected + ' activeStorm=' + activeStorm);
          save(state.phase, { msfStatus: s });
        } else {
          msfDisconnectedSince = 0;
          originalChat?.setMsfStatus?.('online');
          if (authenticated && state.phase === 'degraded' && !activeStorm && !anomalyEval.anyDegraded
              && !String(state.offlineReason || '').startsWith('post_wake_')
              && !String(state.offlineReason || '').startsWith('msf_disconnected_waking')
              && !String(state.offlineReason || '').startsWith('outbound_fail_')
              && !String(state.offlineReason || '').startsWith('msf_zero_')) {
            save(agentProc && agentProc.exitCode === null ? 'agent-running' : 'onebot-ready', {
              msfStatus: 'online', offlineReason: '', offlineMessage: '', needsManualLogin: false
            });
            healthEmit({
              kind: 'judge', code: 'MSF_ONLINE_TRUSTED', evidence: 'observed',
              rule: { id: 'msfOnlineCallback', threshold: null, actual: String(s) },
              snapshot: { phase: 'restore' },
              detail: '内核明确报在线→恢复显示阶段（未刷新 lastHealthyAt，等待真实收发证实）'
            });
            log('MSF_RECOVERED_ONLINE status=' + s + ' (zero-probe trust kernel)');
          }
        }
      }
    },
    onMSFSsoError: (...args) => {
      if (msfSegment !== state.loginSegmentId) return;
      const {fields, sourceCode, ticketCode, kicked, summary:msg} = inspectMsfCallback(args);
      log('MSF onMSFSsoError ' + msg);
      const is10003 = ticketCode === '-10003';
      const is10004 = ticketCode === '-10004';
      const closing = !!(finished || state.terminalEvidence || state.loginEndedAt);
      if (!closing && is10003) totalSsoErr10003Count += 1;
      const now = Date.now();
      if (!closing && ticketCode) ssoStorm.noteError(ticketCode, now);
      try {
        if (!closing && ticketCode) firstErrorWindow?.record('MSF_SSO_ERR',{ticketCode,msfStatus:state.msfStatus},now);
        if (!closing && kicked) firstErrorWindow?.record('MSF_KICKED',{msfStatus:state.msfStatus},now);
      } catch {}
      healthEmit({
        kind: 'judge', code: 'MSF_SSO_ERR', domain: 'qq_auth',
        experimental: is10004 || is10003,
        evidence: 'observed',
        source:'native.msf',sourceCode,
        rule: { id: 'msfSsoErr', threshold: null, actual: ticketCode || null },
        snapshot: { phase: state.phase, msfStatus: state.msfStatus, stormCount: ssoStorm.snapshot(now).count, closing,
          lastInboundAt:lastInboundAt || 0, lastOutboundOkAt:state.lastOutboundOkAt || 0,
          outboundAttempts:trafficBucket.outboundAttempts, outboundFail:trafficBucket.outboundFail, ...fields },
        detail: msg
      });
      // The first terminal observation owns the decision. Teardown callbacks are still evidence.
      if (closing) return;
      if (ticketCode) void observeQuickPoint('T1');
      state.lastMsfError = ticketCode || msg.slice(0, 200);
      state.lastMsfErrorAt = now;
      // ★ Q2/Q7 拍板：-10004 等未定案错误码先标明「测试观测」并开启 5 分钟伴随现象采集，绝不擅自改 phase；
      //   连续 3 次 -10003/-10004 风暴同步起观测并立即落盘状态，避免 msfStatus=1 假在线蒙蔽 UI。
      if (is10004) {
        scheduleSsoAnomalyObservation('-10004', msg);
      } else if (is10003 && ssoStorm.snapshot(now).count === 3) {
        scheduleSsoAnomalyObservation('-10003', msg);
      }
      if (ssoStorm.snapshot(now).count >= 3) {
        save(state.phase, { lastMsfError: state.lastMsfError, lastMsfErrorAt: state.lastMsfErrorAt });
      }
      if (kicked) {
        authenticated = false;
        enterManualOffline(classifyLoginError('1006501', msg));
      }
    },
    getGroupCode: () => { log('depends.getGroupCode called'); return ''; },
  };
  const dispatcher = { dispatchRequest: () => {}, dispatchCall: () => {}, dispatchCallWithJson: () => {} };
  const sessionListener = {
    onNTSessionCreate: () => {}, onGProSessionCreate: () => {}, onGetSelfTinyId: () => {},
    onUserOnlineResult: (res) => { log('onUserOnlineResult ' + JSON.stringify(res ?? null)); },
    onOpentelemetryInit(info) {
      log('onOpentelemetryInit is_init=' + (info?.is_init === true));
      if (info?.is_init === true) { initAccepted = true; setImmediate(completeReady); }
    },
    onSessionInitComplete(result) {
      log('onSessionInitComplete result=' + JSON.stringify(result ?? null));
      if (result === 0 || result === '0') { initAccepted = true; setImmediate(completeReady); }
      else save('session-init-unclassified');
    },
  };
  try {
    session.init(nativeConfig, depends, dispatcher, sessionListener);
    initStarted = true;
    save('starting-session');
    startup.start();
    save('waiting-session-ready');
    completeReady();
  } catch (e) { die('session-init-threw', e); }
}

let botStarting = false;
function completeReady() {
  if (finished || !initAccepted || botStarting || state.phase === 'session-ready') return;
  let msgService;
  try { msgService = session.getMsgService(); } catch (e) { die('getMsgService-threw', e); return; }
  if (msgService === null || msgService === undefined) { readyTimer = setTimeout(completeReady, 200); return; }
  const sessionId = typeof session.getSessionId === 'function' ? session.getSessionId() : null;
  if (typeof sessionId !== 'string' || !sessionId) { die('invalid-session-id'); return; }
  // 严格单次闩锁，彻底消除 onOpentelemetryInit 与 onSessionInitComplete 并发导致的双重 bridge attached
  botStarting = true;
  if (readyTimer) { clearTimeout(readyTimer); readyTimer = null; }
  state.sessionId = sessionId;
  save('session-ready');
  log('session ready id=' + sessionId.slice(0, 8) + '…');
  setImmediate(() => { void startBot().catch(e => {
    if (!finished && authenticated && !state.terminalEvidence && state.sessionId === sessionId) die('bot-start-failed', e);
  }); });
}

// ------------------------------------------------------------------ 机器人与零误杀看门狗
let heartbeatTimer = null;
let nativeWatchdogTimer = null;
let consoleWatchdogTimer = null;

async function startBot() {
  // [layer: shell-android] 登录和服务创建并不原子。原生下线/代次切换后，旧 Promise 不得发布地址、就绪事件或重新交接核心。
  const expectedSession = state.sessionId;
  const expectedSegment = state.loginSegmentId;
  const segmentHealth = (code, extra) => healthCountHook(code, extra, expectedSegment);
  const current = () => !finished && authenticated && !state.terminalEvidence && !state.loginEndedAt
    && state.sessionId === expectedSession && session.getSessionId() === expectedSession;
  if (!current()) return;
  // 兜底确保 /qq-onebot/node_modules 软链就绪，防止全新手机首装因 ESM 找不到 /opt/whale/node_modules/ws 崩溃
  try {
    const projNm = path.join(PROJECT, 'node_modules');
    const optNm = '/opt/whale/node_modules';
    if (!fs.existsSync(projNm) && fs.existsSync(optNm)) {
      fs.symlinkSync(optNm, projNm);
      log('linked ' + projNm + ' -> ' + optNm);
    }
    const projPkg = path.join(PROJECT, 'package.json');
    if (!fs.existsSync(projPkg) && fs.existsSync(PROJECT)) {
      fs.writeFileSync(projPkg, '{"name":"whale-onebot","type":"module","private":true}\n');
    }
  } catch (e) { log('ensure project node_modules warn: ' + (e?.message ?? e)); }
  const { createOriginalChatBridge } = await import(pathToFileURL(path.join(PROJECT, 'src/host/original-chat-bridge.mjs')).href);

  let imagePlacement;
  try {
    // 清理旧暂存 .asset（仅保留最新 80 份），防止 ImageStore 长期发送表情/图片后触顶 256 限制死锁
    try {
      const mediaDir = path.join(PROJECT, 'runtime', 'media');
      if (fs.existsSync(mediaDir)) {
        const assets = fs.readdirSync(mediaDir)
          .filter((n) => n.endsWith('.asset'))
          .map((n) => { const p = path.join(mediaDir, n); try { return { p, mt: fs.statSync(p).mtimeMs }; } catch { return null; } })
          .filter(Boolean)
          .sort((a, b) => b.mt - a.mt);
        for (let i = 80; i < assets.length; i++) {
          try { fs.unlinkSync(assets[i].p); } catch {}
        }
      }
    } catch {}
    const { ImageStore } = await import(pathToFileURL(path.join(PROJECT, 'src/media/image-store.mjs')).href);
    const { createNativeImagePlacement } = await import(pathToFileURL(path.join(PROJECT, 'src/media/native-image-placement.mjs')).href);
    const binding = w.NodeQQNTWrapperUtil;
    const util = typeof binding?.get === 'function' ? binding.get() : binding;
    if (typeof util?.copyFile === 'function') {
      imagePlacement = createNativeImagePlacement({
        store: new ImageStore({ projectRoot: PROJECT }),
        // NTQQ 初始化时 desktopGlobalPath / account_path 均指向 GLOBAL（如 /opt/whale/qq-state/global），
        // 富媒体目标路径由 SDK 在 GLOBAL 下生成；此前误传 path.join(RUNTIME, 'global') 导致每次发图/表情均越界失败。
        root: GLOBAL,
        copy: (source, destination) => util.copyFile(source, destination),
      });
      log('image placement ready');
    } else log('image placement unavailable (no copyFile)');
  } catch (e) { log('image placement setup failed: ' + e.message); }

  if (!current()) return;
  originalChat = createOriginalChatBridge({
    session,
    identity: { user_id: BOT_UIN, uid: state.uid, sessionId: expectedSession },
    clientVer: CLIENT_VER,
    stateDir: STATE,
    getProxyUrl: resolveActiveEgressProxyUrl,
    isCurrent: current,
    onUpdate: v => { if (v?.stage !== 'opened') log('bridge ' + v.stage + (v.code ? ' code=' + v.code : '')); },
    onDiagnostics: d => { state.diag = d; },
    // ★ D290 打点入口（只计数不下结论；实现层未接时该回调不会被调用，不影响原有路径）
    onHealthEvent: segmentHealth,
    onUnknown: v => { log('bridge unknown ' + JSON.stringify(v)); save('action-unknown'); },
    imagePlacement,
  });
  // 监听被踢下线原生事件（native-bridge/original-chat-bridge 发射事件名为 'event'，非 'notice'！）：
  // 立刻切换为 kicked-offline 并禁止自动重启/刷码
  if (typeof originalChat.on === 'function') {
    originalChat.on('event', (ev) => {
      if (ev?.meta_event_type === 'lifecycle' && ev?.reason === 'kicked_offline') {
        const observedAt = Date.now();
        if (state.sessionId !== expectedSession || finished || state.terminalEvidence || state.loginEndedAt) {
          healthEmit({kind:'observation', code:'NATIVE_KICKED_OFFLINE', source:'native.lifecycle',
            domain:'qq_auth', evidence:'observed', observedAt, loginSegmentId:state.sessionId === expectedSession ? state.loginSegmentId : '',
            snapshot:{closing:true}});
          return;
        }
        try {
          if (state.loginSegmentId === expectedSegment) firstErrorWindow?.record('NATIVE_KICKED_OFFLINE',{msfStatus:state.msfStatus},observedAt);
        } catch {}
        const ki = ev?.kick_info && typeof ev.kick_info === 'object' ? ev.kick_info : null;
        const kiSummary = ki
          ? ` title=${JSON.stringify(ki.tipsTitle || '')} desc=${JSON.stringify(ki.tipsDesc || '')} sameDevice=${String(ki.sameDevice)} appId=${ki.appId || ''} kickType=${ki.kickType || ''}`
          : '';
        log('NATIVE_KICKED_OFFLINE event received' + kiSummary);
        const detailDesc = desensitizeMonitorText([ki?.tipsTitle, ki?.tipsDesc].filter(Boolean).join('：'));
        state.incidentId = 'end-' + randomUUID();
        state.terminalEvidence = {source:'native.lifecycle',observedAt,message:detailDesc || '收到 QQ 下线通知，未提供提示正文',
          fields:{sameDevice:ki?.sameDevice ?? null,kickType:ki?.kickType || null,appId:ki?.appId || null}};
        state.riskProfile = riskProfileStore.recordKick({ code: 'KICKED_OFFLINE', msg: detailDesc || 'kicked_offline' });
        monitorLog.record({
          code: 'KICKED_OFFLINE', source:'native.lifecycle', evidence:'observed', incidentId:state.incidentId,
          message: state.terminalEvidence.message, unknown:'未确认登录失效的具体原因',
          meta: { sameDevice: ki?.sameDevice, kickType: ki?.kickType }
        });
        try {
          const fSnap = behaviorForensics.saveSnapshot({ reason: 'native_kicked_offline',incidentId:state.incidentId });
          const topRej = (fSnap.topRejects60m || []).slice(0, 4).map((r) => `${r.key}×${r.count}`).join('、') || '无';
          const topAct = (fSnap.topActions60m || []).slice(0, 4).map((a) => `${a.action}×${a.count}`).join('、') || '无';
          monitorLog.record({
            code: 'PRE_OFFLINE_FORENSICS',
            message: `下线通知前：5m状态变化 ${fSnap.msfFlaps5m} 次 · 60m接口[${topAct}] · 异常记录[${topRej}] · FD=${fSnap.fdCount ?? '-'}(memfd=${fSnap.memfdCount ?? '-'})`,
            source:'local.forensics', evidence:'observed', incidentId:state.incidentId,
            meta: { reason: 'native_kicked_offline', msfFlaps5m: fSnap.msfFlaps5m, fdCount: fSnap.fdCount, memfdCount: fSnap.memfdCount }
          });
        } catch {}
        applyRiskDefenseLevel('red', 'native_kicked_offline');
        authenticated = false;
        const kicked = {code:'native_kicked_offline',phase:'kicked-offline',message:state.terminalEvidence.message};
        if (initStarted) {
          void cleanExitToManualLogin({
            action: 'kicked_offline',
            code: kicked.code,
            phase: kicked.phase || 'kicked-offline',
            message: kicked.message
          });
        } else {
          enterManualOffline(kicked);
        }
      }
    });
  }
  await originalChat.attach();
  if (!current()) return;

  const envOneBotToken = ENV_ONEBOT_TOKEN;
  onebotToken = (envOneBotToken.length >= 16 && !/[\r\n]/.test(envOneBotToken))
    ? envOneBotToken
    : randomBytes(24).toString('hex');
  const { port: obPort, wsPort: obWsPort, skipped } = pickOneBotPorts();
  if (skipped.length) log('ONEBOT_PORTS skip=' + JSON.stringify(skipped));
  const { createOneBotService } = await import(pathToFileURL(path.join(PROJECT, 'src/service.mjs')).href);
  // Reuse the service's local action registry only after it loaded with this login's identity.
  try {
    const { ACTIONS } = await import(pathToFileURL(path.join(PROJECT, 'src/actions.mjs')).href);
    if (state.loginSegmentId === expectedSegment) firstErrorWindow?.setActions(ACTIONS);
  } catch {}
  if (!current()) return;
  try { fs.rmSync(path.join(PROJECT, 'runtime/outcomes/owner.lock'), { force: true }); } catch {}
  try {
    const outcomes = path.join(PROJECT, 'runtime/outcomes');
    const pendingFile = path.join(outcomes, 'pending.json');
    if (fs.existsSync(pendingFile)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const target = path.join(outcomes, 'pending.orphaned-' + stamp + '.json');
      let detail = '';
      try { const rec = JSON.parse(fs.readFileSync(pendingFile, 'utf8')); detail = ' action=' + (rec.action ?? '?') + ' time=' + (rec.time ?? '?'); } catch { detail = ' unreadable'; }
      fs.renameSync(pendingFile, target);
      log('OUTCOME_ORPHAN_QUARANTINED' + detail + ' -> ' + path.basename(target));
    }
  } catch (e) { log('outcome orphan quarantine failed: ' + (e?.message ?? e)); }
  const runtimeAntiRisk = loadAntiRiskRuntimeConfig();
  const candidate = await createOneBotService({
    bridge: originalChat,
    projectRoot: PROJECT, token: onebotToken,
    port: obPort, wsPort: obWsPort,
    authorizationPolicy: 'native-session', conversationPolicy: 'original',
    ...(LISTENER_READ_ONLY ? { readOnly: true } : {}),
    minimumWriteIntervalMs: runtimeAntiRisk.minimumWriteIntervalMs,
    writeJitterMaxMs: runtimeAntiRisk.writeJitterMaxMs,
    maxWritePaceWaitMs: runtimeAntiRisk.maxWritePaceWaitMs,
    globalMaxPerMinute: runtimeAntiRisk.globalMaxPerMinute,
    globalMaxPerHour: runtimeAntiRisk.globalMaxPerHour,
    lightStateMaxPerGroup5Min: runtimeAntiRisk.lightStateMaxPerGroup5Min,
    highRiskWriteMinGapMs: runtimeAntiRisk.highRiskWriteMinGapMs,
    highRiskDailyCap: runtimeAntiRisk.highRiskDailyCap,
    dedupWindowMs: runtimeAntiRisk.dedupWindowMs,
    dedupMaxTargets: runtimeAntiRisk.dedupMaxTargets,
    agentPlusCompatibility: true,
    // ★ D290 出站打点入口（只计数；实现层未接时不会被调用）
    onHealthEvent: segmentHealth,
  });
  if (!current()) {
    try { await candidate.close(); } catch { log('late OneBot service close failed'); }
    return;
  }
  onebot = candidate;
  // P2-3 新设备指纹冷启动保护：48h（0~12h 0.4x / 12~48h 0.7x）或 168h 新号档（0~24h 0.3x / 24~72h 0.5x / 72~168h 0.75x），首 24h 冻结高危写动作
  const warmupInit = computeColdStartWarmup();
  state.coldStartWarmup = warmupInit;
  onebot.core?.setRateScale?.(warmupInit.rateScale);
  onebot.core?.setColdStartFirstDay?.(warmupInit.firstDayGuard);
  if (warmupInit.active && warmupInit.firstDayGuard) {
    applyRiskDefenseLevel('yellow', `cold_start_warmup_${warmupInit.ageHours}h`);
  } else {
    onebot.core?.setRiskDefenseLevel?.(riskDefenseState.level);
  }
  const child = { port: onebot.address.port, wsPort: onebot.wsAddress.port };
  onlineSegmentStartAt = Date.now();
  save('onebot-ready', {
    onebot: { port: child.port, wsPort: child.wsPort, token: onebotToken },
    lastHealthyAt: Date.now(),
    msfStatus: 'online'
  });
  log('ONEBOT_READY http=' + child.port + ' ws=' + child.wsPort);
  healthEmit({code:'ONEBOT_READY',kind:'result',domain:'qq_auth',source:'local.protocol',evidence:'observed',detail:'本机 OneBot 服务就绪'});

  if (WITH_AGENT) {
    try { await startAgent(child); } catch (e) { if (!current()) return; log('agent start failed: ' + (e?.stack || e)); save('agent-failed', { agent: String(e?.message ?? e) }); }
    if (!current()) return;
  } else {
    // Q1 彻底拆树模式：内置机器人核心作为独立进程常驻运行，QQ 登录就绪后仅写入最新 OneBot 地址/令牌并热通知重连（零重启核心）
    try {
      const cfgFile = path.join(AGENT_DATA_DIR, 'config.json');
      let cfg = {};
      if (fs.existsSync(cfgFile)) {
        cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, ''));
        if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw Error('invalid agent configuration');
      }
      cfg.onebot = {
        ...(cfg.onebot || {}),
        enabled: true,
        wsUrl: `ws://127.0.0.1:${child.wsPort}`,
        httpUrl: `http://127.0.0.1:${child.port}`,
        accessToken: onebotToken,
        httpAccessToken: onebotToken
      };
      fs.mkdirSync(AGENT_DATA_DIR, { recursive: true });
      const tmp = `${cfgFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, cfgFile);
      const agentPort = Number(cfg?.server?.port) || AGENT_PORT_ENV || 41907;
      const agentToken = String(cfg?.server?.token || '').trim();
      const hdrs = { 'Content-Type': 'application/json', ...(agentToken ? { 'x-console-token': agentToken, Authorization: `Bearer ${agentToken}` } : {}) };
      const payload = JSON.stringify({
        persisted: true,
        enabled: true,
        wsUrl: `ws://127.0.0.1:${child.wsPort}`,
        httpUrl: `http://127.0.0.1:${child.port}`,
        accessToken: onebotToken
      });
      (async () => {
        for (let attempt = 1; attempt <= 4; attempt += 1) {
          if (!current()) return;
          try {
            const resp = await fetch(`http://127.0.0.1:${agentPort}/api/core/onebot/reconnect`, {
              method: 'POST',
              redirect: 'error',
              headers: hdrs,
              body: payload,
              signal: AbortSignal.timeout(4000)
            });
            const result = await resp.json().catch(() => null);
            if (resp.ok && result?.ok === true && result.enabled === true) {
              log(`STANDALONE_AGENT_ONEBOT_${result.verified ? 'RECONNECTED' : 'RECONNECT_ACCEPTED'} port=${agentPort} attempt=${attempt}`);
              return;
            }
            log(`STANDALONE_AGENT_ONEBOT_RECONNECT_HTTP status=${resp.status} attempt=${attempt}`);
            if (resp.status >= 400 && resp.status < 500) return;
          } catch (err) {
            log(`STANDALONE_AGENT_ONEBOT_RECONNECT_ERR attempt=${attempt} err=${err?.message || err}`);
          }
          if (attempt < 4) await new Promise((r) => setTimeout(r, 1500));
        }
      })();
    } catch (e) {
      log('notify standalone agent failed: ' + (e?.code || e?.name || 'unknown'));
    }
  }
  startBiliWorker();

  if (heartbeatTimer) clearInterval(heartbeatTimer);
  let heartbeatTickCount = 0;
  let replyPathWasSuspected = false;
  let postWakeVerifyBusy = false;
  let postWakeVerifyAttemptedForAt = 0;
  heartbeatTimer = setInterval(() => {
    if (finished) return;
    heartbeatTickCount += 1;
    // 每 60s 刷新冷启动预热倍率与首日高危护栏
    if (heartbeatTickCount % 20 === 0) {
      const warmupNow = computeColdStartWarmup();
      state.coldStartWarmup = warmupNow;
      onebot?.core?.setRateScale?.(warmupNow.rateScale);
      onebot?.core?.setColdStartFirstDay?.(warmupNow.firstDayGuard);
    }
    try { startBiliWorker(); } catch (e) { log('bili worker check failed: ' + e.message); }
    const d = state.diag ?? {};
    let phase = state.phase;
    const msfDownSustained = isMsfDisconnectedStatus(state.msfStatus)
      && msfDisconnectedSince > 0
      && (Date.now() - msfDisconnectedSince >= 15_000);
    const ssoStormPresent = ssoStorm.snapshot().count >= 3;
    const stormCountNow = ssoStorm.snapshot().count;
    if (stormCountNow >= 5) {
      applyRiskDefenseLevel('red', `sso_storm_${stormCountNow}`);
    } else if (stormCountNow >= 2 || msfDownSustained) {
      if (riskDefenseState.level === 'green') {
        applyRiskDefenseLevel('yellow', stormCountNow >= 2 ? `sso_errors_${stormCountNow}` : 'msf_down_sustained');
      }
    } else {
      evaluateRiskDefenseRecovery(Date.now());
    }
    const anomalyNow = authenticated ? healthAnomaly.evaluate(Date.now()) : null;
    const replyPathSuspected = anomalyNow?.replyPathSuspected === true;
    if (replyPathSuspected !== replyPathWasSuspected) {
      replyPathWasSuspected = replyPathSuspected;
      const anomaly = healthAnomaly.snapshot();
      healthEmit({
        kind: 'judge', code: replyPathSuspected ? 'QQ_REPLY_PATH_SUSPECTED' : 'QQ_REPLY_PATH_EVIDENCE_CHANGED',
        evidence: 'observed', domain: 'qq_chat', decision: 'observe_only',
        rule: { id: 'replyPathSuspected', threshold: anomalyNow?.msfFlapThreshold ?? null, actual: anomaly.recentMsfFlaps },
        snapshot: { phase: state.phase, msfStatus: String(state.msfStatus ?? ''),
          lastInboundAt, lastOutboundOkAt: Number(state.lastOutboundOkAt || 0), anomaly },
        detail: replyPathSuspected
          ? 'QQ 连接状态短时反复切换、有未确认发送且此后无收发证据；仅提示会话收发待验，不自动处理。'
          : 'QQ 收发待验判据已变化；是否恢复以真实收发为准。'
      });
    }
    if (authenticated && anomalyNow?.anyDegraded) {
      // 安静群/凌晨时段温和唤醒后 5 分钟零消息破局：若 MSF 在线且无票据风暴，允许执行 1 次轻量身份确认验真，避免无限期卡死 degraded
      const curWakeAt = healthAnomaly.snapshot().postWakeAt || 0;
      if (anomalyNow.postWakeSilentSuspected && msfLooksOnline() && stormCountNow === 0
          && !postWakeVerifyBusy && curWakeAt > 0 && postWakeVerifyAttemptedForAt !== curWakeAt
          && typeof originalChat?.probe === 'function') {
        postWakeVerifyBusy = true;
        postWakeVerifyAttemptedForAt = curWakeAt;
        void Promise.resolve(originalChat.probe()).then((res) => {
          const ok = Boolean(res && (res.online === true || res.user_id || res.uin));
          if (ok && !finished && authenticated && !state.unconfirmedSinceTraffic && !ssoStorm.snapshot().count) {
            healthAnomaly.noteVerifiedAlive(Date.now());
            originalChat?.setProbeDegraded?.(false);
            msfDisconnectedSince = 0;
            state.lastHealthyAt = Date.now();
            const nextPhase = agentProc && agentProc.exitCode === null ? 'agent-running' : 'onebot-ready';
            healthEmit({
              kind: 'judge', code: 'POST_WAKE_QUIET_VERIFIED_ALIVE', domain: 'qq_auth', evidence: 'observed',
              rule: { id: 'postWakeQuietVerify', threshold: null, actual: 1 },
              snapshot: { phase: state.phase, nextPhase, msfStatus: state.msfStatus },
              detail: '唤醒后 5 分钟未记录消息，本地身份检查返回，结束降级显示；实际收发待验证'
            });
            save(nextPhase, { msfStatus: 'online', offlineReason: '', offlineMessage: '', needsManualLogin: false });
            log('POST_WAKE_QUIET_VERIFIED_ALIVE recovered -> ' + nextPhase);
          }
        }).catch(() => {}).finally(() => {
          postWakeVerifyBusy = false;
        });
      }
      // ★ 2026-12-02 Q1/Q2 保守纯观测：唤醒后哑火 / 持续 MSF=0 / 连出 1504 如实标为疑似掉线并推送通知
      const reason = anomalyNow.reason;
      const outboundUnconfirmed = reason === 'outbound_fail_streak_1504';
      if (state.offlineReason !== reason || phase !== 'degraded') {
        const detailMsg = anomalyNow.postWakeSilentSuspected
          ? '唤醒后观察期内未记录入站或成功出站，业务状态待核对'
          : (outboundUnconfirmed
            ? `近期连续 ${anomalyNow.outboundFailCount} 次发送未获成功确认；最近一次返回 1504，交付结果未知`
            : (anomalyNow.outboundFailActive
              ? `近期消息发送连续失败（${anomalyNow.lastOutboundFailCode || 'unknown'} ×${anomalyNow.outboundFailCount}）`
              : `MSF=0 已持续 ${Math.round(anomalyNow.msfZeroHeldMs / 1000)}s，收发状态待核对`));
        const evCode = anomalyNow.postWakeSilentSuspected
          ? 'POST_WAKE_SILENT_OFFLINE'
          : (anomalyNow.outboundFailActive ? 'OUTBOUND_FAIL_STREAK' : 'MSF_ZERO_SUSTAINED');
        healthEmit({
          kind: 'judge', code: evCode, domain: 'qq_auth', evidence: 'observed',
          rule: { id: reason, threshold: null, actual: anomalyNow.outboundFailActive ? anomalyNow.outboundFailCount : anomalyNow.msfZeroHeldMs },
          snapshot: { phase: state.phase, msfStatus: state.msfStatus, anomaly: healthAnomaly.snapshot() },
          decision: 'notify_offline_observe_only',
          detail: detailMsg
        });
        originalChat?.setProbeDegraded?.(true,
          outboundUnconfirmed && !anomalyNow.msfZeroHeld && !ssoStormPresent ? 'outbound_unconfirmed' : undefined);
        if (anomalyNow.outboundFailActive && isMsfDisconnectedStatus(state.msfStatus)) {
          // MSF 明确断链 + 连续出站 1504：立即切换黄灯限流，避免 3 小时内继续反复打死通道吃 1504
          applyRiskDefenseLevel('yellow', 'msf_disconnected_outbound_1504');
        }
        phase = 'degraded';
        save('degraded', { offlineReason: reason, offlineMessage: detailMsg });
        log('CONSERVATIVE_ANOMALY_DEGRADED reason=' + reason + ' ' + detailMsg);
      }
    }
    if (authenticated && (msfDownSustained || ssoStormPresent)) {
      if (!selfHealOn()) {
        // 关闭模式仅记观测事件与离线提示，绝不触发自动唤醒或重启
        if (heartbeatTickCount % 10 === 0) {
          noteSelfHealSkipped('heartbeat_msf_down', { downMs: msfDisconnectedSince ? Date.now() - msfDisconnectedSince : 0 });
        }
      } else if (heartbeatTickCount % 10 === 0) {
        // 有限模式下每 30 秒由独立本地计数器触发检查「MSF 断链/票据风暴 + 零入站≥3m」严格硬假死
        void evaluateLimitedMsfHardFreeze();
        if (finished || !authenticated) return; // Do not overwrite a stop already begun by this heartbeat.
      }
    } else if (authenticated && phase !== 'degraded') {
      if (agentProc && agentProc.exitCode === null && agentProc.signalCode === null) phase = 'agent-running';
      else if (onebot) phase = 'onebot-ready';
    }
    // degraded 不能是单向门：包含 msf_zero_sustained 在内，只要内核明确持续在线 ≥120 秒且无票据风暴/哑火即对账恢复
    if (phase === 'degraded' && authenticated && msfLooksOnline() && stormCountNow === 0 && selfHealOn()
        && !anomalyNow?.postWakeSilentSuspected && !anomalyNow?.outboundFailActive
        && (state.offlineReason === 'native_probe_failed'
            || state.offlineReason === 'msf_disconnected'
            || state.offlineReason === 'msf_zero_sustained')) {
      if (!degradedSinceAt) degradedSinceAt = Date.now();
      else if (Date.now() - degradedSinceAt >= 120_000) {
        const stuckMs = Date.now() - degradedSinceAt;
        degradedSinceAt = 0;
        msfDisconnectedSince = 0;
        state.lastHealthyAt = Date.now();
        originalChat?.setProbeDegraded?.(false);
        phase = agentProc && agentProc.exitCode === null ? 'agent-running' : 'onebot-ready';
        healthEmit({
          kind: 'judge', code: 'DEGRADED_SELF_HEAL', evidence: 'observed',
          rule: { id: 'degradedReconcile', threshold: 120_000, actual: stuckMs },
          snapshot: { msfStatus: state.msfStatus, previousReason: state.offlineReason, nextPhase: phase },
          detail: '内核持续报在线而阶段卡在 degraded → 以内核为准恢复阶段'
        });
        save(phase, { msfStatus: 'online', offlineReason: '', offlineMessage: '', needsManualLogin: false });
        log('DEGRADED_SELF_HEAL stuckMs=' + stuckMs + ' prev=' + String(state.offlineReason || ''));
      }
    } else if (phase !== 'degraded') {
      degradedSinceAt = 0;
    }
    save(phase, { counters: {
      nativeReceiveCallbacks: d.nativeReceiveCallbacks ?? null, callbackProofRejected: d.callbackProofRejected ?? null,
      receiveCallbacks: d.receiveCallbacks ?? 0, updateCallbacks: d.updateCallbacks ?? 0,
      publishedEvents: d.publishedEvents ?? 0, publishedInboundChatMessages: d.publishedInboundChatMessages ?? null,
      lastPublishedInboundChatAt: d.lastPublishedInboundChatAt ?? null,
      lastPublishedInboundChatAgeMs: d.lastPublishedInboundChatAgeMs ?? null,
      maxPublishedInboundChatAgeMs: d.maxPublishedInboundChatAgeMs ?? null,
      projectionFailures: d.projectionFailures ?? 0,
      unknownActions: d.unknownActions ?? 0, attached: d.attached === true,
      agentAlive: !!(agentProc && agentProc.exitCode === null && agentProc.signalCode === null),
      agentAttempts,
    } });
  }, 3000);

  // ① 仅对已认证的原生通道检查健康度，不自动重启或快登。
  const processBootAt = Date.now();
  const restartStampFile = path.join(STATE, 'watchdog-restarts.json');
  const nativeWatchdog = createNativeWatchdogState({
    allowRestart: false,
    allowQuickLoginRestart: false,
    allowMsfDisconnectRecovery: true,
    allowZombieProbeRecovery: true,
    maxRestartsPerHour: 2,
    restartBackoffScheduleMs: [2 * 60_000, 10 * 60_000]
  });
  let nativeCheckInFlight = false;
  if (nativeWatchdogTimer) clearInterval(nativeWatchdogTimer);
  nativeWatchdogTimer = setInterval(async () => {
    if (finished || !authenticated || !onebot || nativeCheckInFlight) return;
    // ★ D291 自愈总开关（默认关）：关着就一次也不探、不判、不重启、不杀进程，只留一条节流事件。
    //   这不影响观测：入站/出站/静默象限/心跳/自检都照常落盘，"卡死"照样能被记录和统计。
    if (!selfHealOn()) { noteSelfHealSkipped('native_watchdog_tick'); return; }
    nativeCheckInFlight = true;
    try {
      // ── A1（2026-11-29 裁定）：**被动优先**。探活不是心跳：常态一次都不探，
      //    只有「MSF 明确不在线」或「出站静默已达阈值」时才探，并按配置间隔节流。
      //    当开机后从未成功发过消息（lastOutboundOkAt === 0）时，用在线片段起点兜底，避免永不触发 outbound-silent。
      const outboundRefAt = state.lastOutboundOkAt > 0 ? state.lastOutboundOkAt : onlineSegmentStartAt;
      const outboundSilenceMs = outboundRefAt > 0 ? Math.max(0, Date.now() - outboundRefAt) : 0;
      const probePlan = KEEPALIVE && keepAliveModule
        ? keepAliveModule.triggeredProbePlan(KEEPALIVE, { msfStatus: state.msfStatus, outboundSilenceMs })
        : { shouldProbe: true, intervalMs: 90_000, reason: 'no-config' };
      if (!probePlan.shouldProbe || ssoStorm.snapshot().count) return;
      if (lastProbeAt && Date.now() - lastProbeAt < probePlan.intervalMs) return;
      lastProbeAt = Date.now();
      const targetUid = /^\d{5,15}$/.test(String(BOT_UIN || state.uin || '')) ? Number(BOT_UIN || state.uin) : 0;
      const payload = targetUid > 0
        ? { action: 'get_stranger_info', params: { user_id: targetUid } }
        : { action: 'get_robot_uin_range', params: {} };
      const probe = await probeOneBotAction(child.port, onebotToken, payload, 12000);
      if (finished || !authenticated || ssoStorm.snapshot().count) return;
      if (probe && probe.status === 'ok') {
        nativeWatchdog.recordSuccess(Date.now());
        healthEmit({
          kind: 'judge', code: 'PROBE_OK', evidence: 'observed',
          rule: { id: 'probe90s', threshold: 12000, actual: 0 },
          snapshot: { phase: state.phase, msfStatus: state.msfStatus },
          detail: payload.action + ' 返回 OK，未验证消息送达'
        });
        if (state.unconfirmedSinceTraffic) return; // A profile lookup cannot settle a send or clear accompanying errors.
        state.lastHealthyAt = Date.now();
        state.lastMsfError = '';
        state.lastMsfErrorAt = 0;
        ssoStorm.noteHealthy(state.lastHealthyAt);
        resetLimitedMsfRecovery();
        msfDisconnectedSince = 0;
        if (msfDisconnectTimer) { clearTimeout(msfDisconnectTimer); msfDisconnectTimer = null; }
        originalChat?.setMsfStatus?.('online');
        originalChat?.setProbeDegraded?.(false);
        if (state.phase === 'degraded' || isMsfDisconnectedStatus(state.msfStatus)) {
          save(agentProc && agentProc.exitCode === null ? 'agent-running' : 'onebot-ready', {
            offlineReason: '', offlineMessage: '', needsManualLogin: false, msfStatus: 'online'
          });
        }
      } else {
        const now = Date.now();
        const ql = await probeQuickLoginAvailable();
        if (finished || !authenticated || ql.segment !== state.loginSegmentId) return;
        emitQuickObservation('watchdog', ql);
        state.canQuickLogin = ql.available;
        state.quickRecord = ql.record;
        state.quickFlag = ql.quickFlag;
        const recent = readRestartHistory(restartStampFile, now);
        const msfTicketInvalid = isMsfTicketInvalidError(state.lastMsfError);
        const msfDisconnected = isMsfDisconnectedStatus(state.msfStatus);
        // 2026-11-29 裁定（A2）：探活失败**不再单独把阶段打成 degraded**（那是假红灯，
        // 也是 11-28 那次「健康会话被判死」的入口）。只有三重证据同时成立才降级。
        const judgeInput = {
          msfDownHoldMs: msfDisconnectedSince > 0 ? (now - msfDisconnectedSince) : 0,
          inboundSilenceMs: lastInboundAt > 0 ? (now - lastInboundAt) : (processBootAt > 0 ? now - processBootAt : 0),
          canQuickLogin: ql.available === true
        };
        const judged = (KEEPALIVE && keepAliveModule)
          ? keepAliveModule.judgeDisconnect(KEEPALIVE, judgeInput)
          : { dead: false, evidence: judgeInput, got: 0, need: 3 };
        if (judged.dead) originalChat?.setProbeDegraded?.(true);
        // ★★ 2026-11-29 关键修复（真机现场：05:30 CST 明明 msfStatus=1 却被判 degraded，机器人整夜不说话）：
        //    在此之前，只要探活连续失败 4 次，看门狗就会走 notify_offline → `setProbeDegraded(true)`
        //    + `save('degraded', reason=native_probe_failed)`，于是**内核明明在线**，我们却把自己标成
        //    "不可用"，agent 随之停止回复。而 `get_stranger_info` 是个时好时坏的坏尺子
        //    （今晚 PROBE_OK 140 次 / PROBE_FAIL 4 次，只是偶尔超时）。
        //    按 A2/B2 的分级：**只有三重证据成立才算掉线**；证据不足时只记录、绝不改 phase。
        if (!judged.dead) {
          healthEmit({
            kind: 'judge', code: 'PROBE_FAIL_SUPPRESSED', evidence: 'observed',
            rule: { id: 'probeEvidence', threshold: judged.need, actual: judged.got },
            snapshot: { phase: state.phase, msfStatus: state.msfStatus, judgeEvidence: judged.evidence },
            detail: '证据不足（' + judged.got + '/' + judged.need + '）→ 不改 phase、不唤醒、不重启'
          });
          log('PROBE_FAIL_SUPPRESSED got=' + judged.got + '/' + judged.need
            + ' detail=' + String(probe?.error || probe?.retcode || 'unknown'));
          return;
        }
        // 当探活连续超时达到阈值（≥4 次 = 6 分钟）且既无 MSF 断链事件也无票据错码时，
        // 先核验本机外网 TCP 是否畅通：外网通而 QQ SSO 全死 = 实锤 NTQQ 假在线僵尸态。
        // 2026-11-29 裁定（A2）：**删除**「外网 TCP 通 + 探活失败 ≥4 次 ⇒ 假在线僵尸态」这条判据。
        // 它逻辑上等价于「只要探活失败就断网重拨」——因为手机外网本来就是通的，条件恒成立，
        // 于是每一次探活失败都会升级成一次 process.exit(1) 重登。它不是证据，是同义反复。
        const netProbe = { reachable: false, target: '' };
        const zombieProbeDetected = false;
        const decision = nativeWatchdog.recordFailure({
          phase: state.phase,
          uptimeMs: now - processBootAt,
          now,
          recentRestarts: recent,
          canQuickLogin: ql.available,
          offlineReason: state.offlineReason,
          msfTicketInvalid,
          msfDisconnected,
          zombieProbeDetected
        });
        log('NATIVE_WATCHDOG_FAIL count=' + nativeWatchdog.snapshot().consecutiveFails
          + ' decision=' + decision + ' canQuick=' + ql.available
          + ' msfInvalid=' + msfTicketInvalid + ' msfDown=' + msfDisconnected
          + ' zombie=' + zombieProbeDetected + (netProbe.target ? (' net=' + netProbe.target) : '')
          + ' detail=' + String(probe?.error || probe?.retcode || 'unknown'));
        healthEmit({
          kind: 'judge', code: 'PROBE_FAIL', evidence: 'observed',
          rule: { id: 'probe90s', threshold: 12000, actual: nativeWatchdog.snapshot().consecutiveFails },
          snapshot: {
            phase: state.phase, msfStatus: state.msfStatus, canQuickLogin: ql.available === true,
            msfTicketInvalid, msfDisconnected, zombieProbeDetected
          },
          decision,
          detail: String(probe?.error || probe?.retcode || 'unknown')
        });
        if (decision === 'wake') {
          try {
            // 2026-11-29 裁定（A1/A2/B3）：探活失败**不再作为判死依据**，因此这里也**不再强断网**。
            // 历史上这里用 force+toggleNetwork 去"踢僵尸 socket"，代价是每一个健康会话都被
            // 强行掐网一次（11-28 单日 23 次），制造 -10003 风暴并最终被服务端 -10004 踢下线。
            // 只请求消息同步，不切前后台、不触发原生重拨。
            const wakeInfo = await gentleSessionSync();
            if (!wakeInfo) return;
            state.lastWakeAt = Date.now();
            log('NATIVE_WATCHDOG_WAKE ' + JSON.stringify(wakeInfo ?? { invoked: [] }));
            healthEmit({
              kind: 'action', code: 'WATCHDOG_WAKE', evidence: 'observed',
              rule: { id: 'watchdogWake', threshold: 2, actual: nativeWatchdog.snapshot().consecutiveFails },
              snapshot: { phase: state.phase, msfStatus: state.msfStatus },
              // 与实际下发一致：2026-11-29 起探活失败只做温和唤醒（切前台 + 同步），
              // 不再 force、不再伪造网络变更。事件里必须记真实参数，不能记旧值。
              action: { name: 'wakeSession', params: { toggleNetwork: false, force: false } },
              detail: JSON.stringify(wakeInfo ?? { invoked: [] }).slice(0, 300)
            });
          } catch (e) {
            log('NATIVE_WATCHDOG_WAKE_ERR ' + (e?.message ?? e));
          }
        } else if (decision === 'quick_restart' || decision === 'restart') {
          // 探活和三重证据只说明会话未恢复，不能推出用户同意再登录。保留证据，不杀进程、不重登。
          healthEmit({
            kind: 'decision',
            code: 'WATCHDOG_RESTART_SUPPRESSED',
            evidence: 'observed',
            rule: { id: 'watchdogQuickRestart', threshold: 3, actual: judged ? judged.got : 0 },
            snapshot: {
              phase: state.phase, msfStatus: state.msfStatus, lastMsfError: String(state.lastMsfError || ''),
              zombieProbeDetected, restartsLastHour: recent.length,
              judgeEvidence: judged ? judged.evidence : null, judgeNeed: judged ? judged.need : 3
            },
            decision: 'await_manual_action',
            detail: '现有 QQ 连接未恢复；未重启、未重新登录，等待人工处理。'
          });
          log('NATIVE_WATCHDOG_RESTART_SUPPRESSED evidence='
            + (judged ? judged.got : 0) + '/' + (judged ? judged.need : 3)
            + ' detail=' + String(probe?.error || probe?.retcode || 'unknown'));
        } else if (decision === 'notify_offline') {
          originalChat?.setProbeDegraded?.(true);
          healthEmit({
            kind: 'decision', code: 'WATCHDOG_NOTIFY_OFFLINE', evidence: 'observed',
            rule: { id: 'watchdogNotifyOffline', threshold: 4, actual: nativeWatchdog.snapshot().consecutiveFails },
            snapshot: {
              phase: state.phase, msfStatus: state.msfStatus, canQuickLogin: ql.available === true,
              msfTicketInvalid, msfDisconnected
            },
            decision,
            detail: String(probe?.error || probe?.retcode || 'unknown')
          });
          dumpBlackbox('watchdog-notify-offline-' + String(probe?.error || probe?.retcode || 'unknown'));
          if (!ql.available) state.canQuickLogin = false;
          const budgetHit = recent.length >= 2 || (recent.length > 0 && (now - Math.max(...recent)) < 10 * 60_000);
          // 不能快登、普通网络半开或限频预算用尽：立即发高优告警（绝不盲目杀进程推进 140022015！）
          save('degraded', {
            canQuickLogin: Boolean(ql.available),
            needsManualLogin: !ql.available,
            offlineReason: msfTicketInvalid
              ? ('msf_ticket_invalid_' + state.lastMsfError)
              : (msfDisconnected
                ? 'msf_disconnected'
                : (ql.available ? 'native_probe_failed' : 'session_expired_no_quick_login')),
            offlineMessage: msfTicketInvalid
              ? 'QQ 会话错误（' + state.lastMsfError + '），请核对连接及登录状态。'
              : (!ql.available
                ? 'QQ 原生连接异常，本机快登记录未确认。请核对连接及登录状态。'
                : (budgetHit
                  ? 'QQ 原生通道持续异常且本小时自动恢复已达冷却/上限，请检查网络或点此热重连'
                  : (msfDisconnected
                    ? 'QQ 长连接（MSF）持续断开且原生唤醒未恢复，请检查网络或点此热重连'
                    : 'QQ 原生通道探活连续超时（已保护快登票据未重启），请检查网络或点此热重连')))
          });
        }
      }
    } catch (e) {
      log('NATIVE_WATCHDOG_ERR ' + (e?.message ?? e));
    } finally {
      nativeCheckInFlight = false;
    }
  }, 90_000);
  nativeWatchdogTimer.unref?.();

  // ② agent 控制台独立看门狗（每 60s 测 /api/chats）：只精准杀并重拉 agentProc，绝不断 QQ 原生会话。
  let consoleCheckInFlight = false;
  if (consoleWatchdogTimer) clearInterval(consoleWatchdogTimer);
  consoleWatchdogTimer = setInterval(async () => {
    if (!WITH_AGENT || finished || consoleCheckInFlight) return;
    if (!agentProc || agentProc.exitCode !== null || agentProc.signalCode !== null) return;
    consoleCheckInFlight = true;
    try {
      const cPort = agentConsolePort();
      const code = await probeHttpGet('127.0.0.1', cPort, '/api/chats', 5000);
      const now = Date.now();
      if (code === 200) {
        const res = consoleWatchdog.recordHealthy({ now, startedAt: lastAgentStartedAt });
        if (res.shouldResetAttempts && agentAttempts > 0) {
          log('AGENT_CONSOLE_HEALTHY reset agentAttempts ' + agentAttempts + ' -> 0');
          agentAttempts = 0;
        }
      } else {
        const res = consoleWatchdog.recordFailure({ now, startedAt: lastAgentStartedAt });
        if (!res.ignoredInGrace) {
          log('AGENT_CONSOLE_WATCHDOG_FAIL code=' + code + ' count=' + consoleWatchdog.snapshot().consecutiveFails);
        }
        if (res.restartAgentOnly && agentProc && agentProc.exitCode === null) {
          // 挂起（进程还在但控制台无响应）只有「全面」才允许处理；有限只恢复确切退出的组件。
          if (!componentPlan().recoverHung) {
            log('AGENT_CONSOLE_WATCHDOG_HUNG mode=' + currentKeepAliveMode() + ' (observe only)');
            healthEmit({ kind: 'decision', code: 'COMPONENT_HANG_SKIPPED', evidence: 'observed', domain: 'process',
              rule: { id: 'agentConsoleHang', threshold: null, actual: consoleWatchdog.snapshot().consecutiveFails },
              snapshot: { mode: currentKeepAliveMode(), component: 'agent' }, decision: 'observe_only',
              detail: '保活模式未允许处理挂起组件：只记录，不重启' });
          } else {
            const deadPid = agentProc.pid;
            log('AGENT_CONSOLE_WATCHDOG_KILL pid=' + deadPid + ' (保留 QQ 原生会话不掉线)');
            try { process.kill(deadPid, 'SIGKILL'); } catch {}
          }
        }
      }
    } catch (e) {
      log('AGENT_CONSOLE_WATCHDOG_ERR ' + (e?.message ?? e));
    } finally {
      consoleCheckInFlight = false;
    }
  }, 60_000);
  consoleWatchdogTimer.unref?.();
}

function probeHttpGet(host, port, reqPath, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.request({
      host, port, path: reqPath, method: 'GET', timeout: timeoutMs,
      headers: { Host: `${host}:${port}` }
    }, (res) => { res.resume(); resolve(res.statusCode || 0); });
    req.on('error', () => resolve(0));
    req.on('timeout', () => { req.destroy(); resolve(0); });
    req.end();
  });
}

function probeOneBotAction(port, token, bodyObj, timeoutMs) {
  return new Promise((resolve) => {
    const body = JSON.stringify(bodyObj);
    const req = http.request({
      host: '127.0.0.1', port, path: '/', method: 'POST', timeout: timeoutMs,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        authorization: 'Bearer ' + token
      }
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(raw)); }
        catch { resolve({ error: 'invalid-json', httpStatus: res.statusCode }); }
      });
    });
    req.on('error', (e) => resolve({ error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }); });
    req.end(body);
  });
}

let agentAttempts = 0;
let lastAgentStartedAt = 0;
const consoleWatchdog = createAgentConsoleWatchdogState();
let agentInFlight = false;
let agentSpawning = false;
let agentAttachedToken = '';
let agentAttachedSelfId = '';

// ------------------------------------------------------------------ 运行端依赖兜底
// 内置核心 bot-core-*.zip 按打包契约不含 node_modules；新装内置环境下必须以相对路径软链指向
// /opt/whale/node_modules（例如 ../../opt/whale/node_modules），确保宿主机 Android Java 层与
// proot 容器内双侧都能解析（绝对路径在宿主机视角会变成悬空坏链），且绝不覆盖用户真实目录。
const AGENT_NM_CANDIDATES = ['/opt/whale/node_modules', '/qq-onebot/node_modules'];
const AGENT_NM_REQUIRED = ['ws', 'jce', 'silk-wasm', 'undici', 'node-html-parser'];

function ensureAgentNodeModules(appDir = AGENT_APP_DIR, candidates = AGENT_NM_CANDIDATES) {
  const nmPath = path.join(appDir, 'node_modules');
  const pkgFile = path.join(appDir, 'package.json');
  if (!fs.existsSync(appDir)) return { ok: false, linked: false, source: '', target: '', missing: [], reason: 'agent-app missing' };
  try {
    if (!fs.existsSync(pkgFile)) {
      fs.writeFileSync(pkgFile, '{"name":"whale-agent-app","type":"module","private":true}\n');
      log('ensure agent package.json written: ' + pkgFile);
    }
  } catch (e) { log('ensure agent package.json warn: ' + (e?.message ?? e)); }

  const missingIn = (dir) => AGENT_NM_REQUIRED.filter((m) => !fs.existsSync(path.join(dir, m)));

  let nmLstat = null;
  try { nmLstat = fs.lstatSync(nmPath); } catch {}
  if (nmLstat) {
    const isLink = nmLstat.isSymbolicLink();
    const targetExists = fs.existsSync(nmPath);
    if (targetExists) {
      const missing = missingIn(nmPath);
      if (missing.length === 0) return { ok: true, linked: false, source: nmPath, target: isLink ? fs.readlinkSync(nmPath) : '', missing: [] };
      if (!isLink) {
        log('ensure agent node_modules incomplete (missing=' + missing.join(',') + '), keeping real dir');
        return { ok: false, linked: false, source: nmPath, target: '', missing };
      }
    } else if (!isLink) {
      return { ok: false, linked: false, source: nmPath, target: '', missing: [...AGENT_NM_REQUIRED] };
    }
    try { fs.unlinkSync(nmPath); log('ensure agent node_modules stale/broken link removed'); }
    catch (e) { log('ensure agent node_modules unlink warn: ' + (e?.message ?? e)); }
  }

  const tryLink = (src, allowPartial) => {
    if (!fs.existsSync(src)) return null;
    const missing = missingIn(src);
    if (!allowPartial && missing.length > 0) return null;
    if (allowPartial && missing.includes('ws')) return null;
    // 统一使用相对路径软链，兼顾宿主机 Android 与 proot 视角
    const relTarget = path.relative(appDir, src) || src;
    try {
      fs.symlinkSync(relTarget, nmPath);
      log('linked ' + nmPath + ' -> ' + relTarget + (missing.length ? (' (partial, missing=' + missing.join(',') + ')') : ''));
      return { ok: true, linked: true, source: src, target: relTarget, missing };
    } catch (e) {
      log('link ' + nmPath + ' -> ' + relTarget + ' failed: ' + (e?.message ?? e));
      return null;
    }
  };

  for (const src of candidates) {
    const res = tryLink(src, false);
    if (res) return res;
  }
  for (const src of candidates) {
    const res = tryLink(src, true);
    if (res) return res;
  }
  log('ensure agent node_modules failed: no usable source in ' + candidates.join(','));
  return { ok: false, linked: false, source: '', target: '', missing: [...AGENT_NM_REQUIRED] };
}

function readTail(file, maxBytes = 2048) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size === 0) return '';
    const start = Math.max(0, st.size - maxBytes);
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(Math.min(maxBytes, st.size - start));
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
}

function agentConsolePort() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(AGENT_DATA_DIR, 'config.json'), 'utf8'));
    const p = Number(cfg?.server?.port);
    if (Number.isFinite(p) && p > 0) return p;
  } catch { /* default */ }
  return 41907;
}

function consoleReadyProbe(port, startedAt) {
  if (!port) return;
  const deadline = startedAt + 10 * 60 * 1000;
  let done = false;
  const tick = async () => {
    if (done) return;
    if (Date.now() > deadline) {
      done = true;
      log('CONSOLE_READY timeout(10min) — 控制台一直没起来');
      return;
    }
    try {
      const code = await new Promise((resolve) => {
        const req = http.get({
          host: '127.0.0.1',
          port,
          path: '/api/chats',
          timeout: 3000,
          headers: { Host: '127.0.0.1:' + port },
        }, (res) => { res.resume(); resolve(res.statusCode || 0); });
        req.on('error', () => resolve(0));
        req.on('timeout', () => { req.destroy(); resolve(0); });
      });
      if (code === 200) {
        done = true;
        log('CONSOLE_READY after=+' + Math.round((Date.now() - startedAt) / 1000) + 's');
        return;
      }
    } catch {}
    setTimeout(() => { void tick(); }, 2000).unref?.();
  };
  setTimeout(() => { void tick(); }, 2000).unref?.();
}

let biliWorkerProc = null;
let biliWorkerTries = 0;
function startBiliWorker() {
  // On Android the verified Bilibili run now owns its worker. A QQ logout must
  // not terminate it, nor may a second QQ startup create a second poller.
  if (!IS_LINUX_NATIVE || process.env.WHALE_BILI_EXTERNAL_WORKER === '1') return;
  if (biliWorkerProc || biliWorkerTries >= 5) return;
  const entry = path.join(AGENT_APP_DIR, 'src/features/bili-behavior/worker.mjs');
  const dataDir = AGENT_DATA_DIR;
  if (!fs.existsSync(entry)) return;
  let endpoint = false;
  try { endpoint = fs.existsSync(path.join(dataDir, 'bili-protocol.json')); } catch { endpoint = false; }
  if (!endpoint) return;
  biliWorkerTries++;
  const startedAt = Date.now();
  const out = fs.openSync(path.join(RUNTIME, 'bili-worker.log'), 'a', 0o600);
  try {
    biliWorkerProc = spawn(process.execPath, [entry, dataDir], {
      cwd: AGENT_APP_DIR,
      stdio: ['ignore', out, out],
      env: { PATH: CHILD_PATH_ENV, HOME: AGENT_HOME_DIR, TMPDIR: path.join(AGENT_HOME_DIR, 'tmp'), TZ: 'Asia/Shanghai',
        QQ_AGENT_DATA_DIR: dataDir },
    });
  } finally {
    try { fs.closeSync(out); } catch {}
  }
  const procRef = biliWorkerProc;
  log('BILI_WORKER_STARTED pid=' + procRef.pid);
  procRef.on('exit', (code, sig) => {
    log('BILI_WORKER_EXIT code=' + code + ' signal=' + sig);
    if (Date.now() - startedAt > 5 * 60_000) biliWorkerTries = 0;
    if (biliWorkerProc === procRef) biliWorkerProc = null;
    if (!finished) setTimeout(() => { try { startBiliWorker(); } catch (e) { log('bili worker retry failed: ' + e.message); } }, 15000).unref?.();
  });
  procRef.on('error', (e) => log('BILI_WORKER_ERROR ' + e.message));
}

async function startAgent(child) {
  const wantToken = (child && child.port && child.wsPort && onebotToken) ? String(onebotToken) : '';
  const procAlive = Boolean(agentProc && agentProc.exitCode === null && agentProc.signalCode === null);
  if (agentSpawning) {
    log('agent spawn already in progress, skip');
    return;
  }
  const wantSelfId = cleanUin(state.uin || BOT_UIN || '');
  if (procAlive) {
    // 关键修复：若 Agent 之前在 qq-detached 态启动、持旧 OneBot token、或 QQ 换号导致 selfId 变化，
    // 必须平滑重启 Agent 注入最新 token 与 WHALE_STANDALONE_SELF_ID，避免永久 401 或 LOCAL_ACCOUNT_GUARD！
    const tokenChanged = Boolean(wantToken && wantToken !== agentAttachedToken);
    const selfIdChanged = Boolean(wantSelfId && wantSelfId !== agentAttachedSelfId);
    if (tokenChanged || selfIdChanged) {
      log('AGENT_REATTACH_ON_QQ_LOGIN reason=' + (tokenChanged ? 'token' : 'selfId') + ' (prevTok=' + (agentAttachedToken ? 'set' : 'detached') + ' prevSelf=' + (agentAttachedSelfId || 'none') + ')');
      const oldProc = agentProc;
      agentProc = null;
      agentInFlight = false;
      agentAttempts = 0;
      try { oldProc.kill('SIGTERM'); } catch {}
      await new Promise((r) => setTimeout(r, 1500));
      try { if (oldProc.exitCode === null && oldProc.signalCode === null) oldProc.kill('SIGKILL'); } catch {}
      // 登录后留 3s 缓冲待 NTQQ onSessionInitComplete 与离线消息同步落稳，避免 Agent 重连首秒抢发积压消息吃 1504
      await new Promise((r) => setTimeout(r, 3000));
    } else {
      log('agent already running with matching token, skip');
      return;
    }
  } else if (agentInFlight) {
    log('agent start already in flight, skip');
    return;
  }
  if (agentAttempts >= 6) { log('agent attempts exhausted'); return; }
  agentSpawning = true;
  agentInFlight = true;
  agentAttempts++;
  const appDir = AGENT_APP_DIR;
  const entry = path.join(appDir, 'src/server.js');
  if (!fs.existsSync(entry)) { log('agent entry missing: ' + entry); save('agent-missing'); agentSpawning = false; agentInFlight = false; return; }
  const nmState = ensureAgentNodeModules(appDir);
  if (!nmState.ok) {
    log('AGENT_DEPS_MISSING ok=false linked=' + nmState.linked + ' missing=' + nmState.missing.join(','));
  }

  fs.mkdirSync(AGENT_DATA_DIR, { recursive: true, mode: 0o700 });
  const cfgFile = path.join(AGENT_DATA_DIR, 'config.json');
  if (!fs.existsSync(cfgFile)) {
    const defPort = AGENT_PORT_ENV;
    fs.writeFileSync(cfgFile, JSON.stringify({ server: { host: '127.0.0.1', port: defPort }, runtime: { mode: 'active', paused: false } }, null, 2) + '\n', { mode: 0o600 });
  }
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  const before = { mode: cfg.runtime?.mode, paused: cfg.runtime?.paused };
  const UPDATE_REPO = 'https://github.com/18477514055/whale-onebot.git';
  const prevRepo = cfg.autoUpdate?.repository;
  cfg.autoUpdate = { ...(cfg.autoUpdate ?? {}), repository: UPDATE_REPO,
    snowluma: { ...(cfg.autoUpdate?.snowluma ?? {}), enabled: false } };
  if (prevRepo && prevRepo !== UPDATE_REPO) log('autoUpdate 仓库已改回本项目（原值 ' + prevRepo + '，原则 P6：不跟随上游）');
  const existingCatchup = Number(cfg.onebot?.catchupReplyWindowMs);
  if (child && child.port && child.wsPort) {
    const tok = onebotToken || '';
    cfg.onebot = { ...(cfg.onebot ?? {}), wsUrl: 'ws://127.0.0.1:' + child.wsPort,
      httpUrl: 'http://127.0.0.1:' + child.port, accessToken: tok, httpAccessToken: tok,
      catchupReplyWindowMs: Number.isFinite(existingCatchup) && existingCatchup >= 0 ? existingCatchup : 1800000 };
  }
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + '\n');
  // 兜底确保容器内 /etc/resolv.conf 存在且非空，避免重装/冷启瞬间运行端 fetch 报 EAI_AGAIN
  try {
    const resolvPath = '/etc/resolv.conf';
    const hasResolv = fs.existsSync(resolvPath) && fs.readFileSync(resolvPath, 'utf8').trim().length > 0;
    if (!hasResolv) {
      fs.writeFileSync(resolvPath, 'nameserver 223.5.5.5\nnameserver 119.29.29.29\nnameserver 114.114.114.114\noptions timeout:2 attempts:2\n');
      log('RESOLV_CONF_FALLBACK written');
    }
  } catch {}
  log('agent config patched onebot=' + (child ? (child.port + '/' + child.wsPort) : 'detached') + ' runtime=' + JSON.stringify(before));
  try {
    if (!INSTANCE_LOCK_ONLY) {
      const victims = [];
      for (const d of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(d)) continue;
        const pid = Number(d);
        if (pid === process.pid || pid === process.ppid) continue;
        let cmd = '';
        try { cmd = fs.readFileSync('/proc/' + d + '/cmdline', 'utf8'); } catch { continue; }
        if (!cmd.includes('--whale-binding-worker') && !cmd.includes('--whale-standalone-agent') && cmd.includes('agent-app/src/server.js')) { try { process.kill(pid, 'SIGKILL'); victims.push(pid); } catch {} }
      }
      if (victims.length) log('killed residual agents: ' + victims.join(','));
      await new Promise(r => setTimeout(r, 1200));
    }
    fs.rmSync(path.join(AGENT_DATA_DIR, '.server.lock'), { force: true });
  } catch (e) { log('agent cleanup failed: ' + e.message); }

  const agentTmpDir = path.join(AGENT_HOME_DIR, 'tmp');
  fs.mkdirSync(agentTmpDir, { recursive: true });
  const out = fs.openSync(path.join(RUNTIME, 'agent-stdout.log'), 'a', 0o600);
  const err = fs.openSync(path.join(RUNTIME, 'agent-stderr.log'), 'a', 0o600);
  const cfgTextTimeout = Number(cfg.onebot?.textTimeoutMs);
  const textTimeoutMs = Number.isSafeInteger(cfgTextTimeout) && cfgTextTimeout >= 1000 && cfgTextTimeout <= 600000
    ? cfgTextTimeout : 120000;
  const mergedNodeOpts = [
    String(process.env.NODE_OPTIONS || '').trim(),
    '--dns-result-order=ipv4first',
    '--network-family-autoselection-attempt-timeout=500'
  ].filter(Boolean).filter((v, idx, arr) => arr.indexOf(v) === idx).join(' ');
  const agentEnv = {
    PATH: CHILD_PATH_ENV, HOME: AGENT_HOME_DIR, TMPDIR: agentTmpDir, TZ: 'Asia/Shanghai',
    QQ_AGENT_DATA_DIR: AGENT_DATA_DIR,
    WHALE_HEALTH_DIR: HEALTH_DIR,
    WHALE_HEALTH_BOOT_ID: BOOT_ID,
    WHALE_ONEBOT_TEXT_TIMEOUT_MS: String(textTimeoutMs),
    NODE_OPTIONS: mergedNodeOpts,
  };
  for (const k of [
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
    'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'NPM_CONFIG_REGISTRY', 'UV_INDEX_URL'
  ]) {
    if (process.env[k]) agentEnv[k] = process.env[k];
  }
  if (process.env.QQ_SQLITE_VEC_PATH) agentEnv.QQ_SQLITE_VEC_PATH = process.env.QQ_SQLITE_VEC_PATH;
  if (child && child.port && child.wsPort && onebotToken) {
    agentEnv.WHALE_ONEBOT_TOKEN = onebotToken;
    agentEnv.WHALE_ONEBOT_WS_URL = 'ws://127.0.0.1:' + child.wsPort;
    agentEnv.WHALE_ONEBOT_HTTP_URL = 'http://127.0.0.1:' + child.port;
  }
  const activeSelfId = cleanUin(state.uin || BOT_UIN || '');
  if (activeSelfId) {
    agentEnv.WHALE_STANDALONE_SELF_ID = activeSelfId;
  }
  agentAttachedToken = wantToken;
  agentAttachedSelfId = activeSelfId;
  let proc;
  try {
    proc = spawn(process.execPath, [entry], {
      cwd: appDir,
      stdio: ['ignore', out, err],
      env: agentEnv,
    });
  } finally {
    try { fs.closeSync(out); } catch {}
    try { fs.closeSync(err); } catch {}
  }
  log('agent textTimeoutMs=' + textTimeoutMs + ' mode=' + (child ? 'qq-attached' : 'qq-detached'));
  agentProc = proc;
  agentSpawning = false;
  proc.on('exit', (code, sig) => {
    log('AGENT_EXIT code=' + code + ' signal=' + sig);
    let stderrSnippet = '';
    if (code !== 0 || sig) {
      const rawTail = readTail(path.join(RUNTIME, 'agent-stderr.log'), 2048).trim();
      if (rawTail) {
        stderrSnippet = rawTail.split(/\r?\n/).slice(-12).join(' | ').slice(0, 800);
        log('AGENT_EXIT_STDERR ' + stderrSnippet);
      }
      if (agentAttempts <= 1) {
        const nm = ensureAgentNodeModules(appDir);
        log('AGENT_DEPS_CHECK ok=' + nm.ok + ' linked=' + nm.linked + ' target=' + (nm.target || '-') + ' missing=' + (nm.missing.join(',') || '-'));
      }
    }
    // 只有当前仍是该进程句柄时才触发自动重拉（避免被 reattach 替换掉的旧进程重复触发）
    if (agentProc !== proc) return;
    if (!finished && (code !== 0 || sig)) {
      healthEmit({
        kind: 'error',
        code: 'AGENT_EXIT_ABNORMAL',
        domain: 'process',
        evidence: 'observed',
        rule: { id: 'agentExit', threshold: 0, actual: Number(code ?? -1) },
        snapshot: { phase: state.phase, code, signal: sig || '' },
        detail: `主 Agent 进程异常退出（code=${code} signal=${sig || 'none'}）${stderrSnippet ? '：' + stderrSnippet.slice(0, 240) : ''}`
      });
    }
    agentProc = null;
    agentInFlight = false;
    agentAttachedToken = '';
    agentAttachedSelfId = '';
    // Agent 是与登录无关的独立组件：有限/全面允许重启已退出的进程，关闭模式只留证。
    if (!finished && componentPlan().restartExited) {
      const liveChild = (authenticated && onebot) ? { port: onebot.address.port, wsPort: onebot.wsAddress.port } : null;
      setTimeout(() => { void startAgent(liveChild).catch(e => log('agent retry failed: ' + e.message)); }, 5000).unref();
    } else if (!finished) {
      log('AGENT_EXIT mode=' + currentKeepAliveMode() + ' (no auto restart)');
      healthEmit({ kind: 'decision', code: 'COMPONENT_RESTART_SKIPPED', evidence: 'observed', domain: 'process',
        rule: { id: 'agentExit', threshold: null, actual: Number(code ?? -1) },
        snapshot: { mode: currentKeepAliveMode(), component: 'agent' }, decision: 'observe_only',
        detail: '保活模式=关闭：Agent 已退出，只记录不重启' });
    }
  });
  proc.on('error', e => log('AGENT_ERROR ' + e.message));
  if (child) save('agent-started', { agent: { pid: proc.pid } });
  else state.agent = { pid: proc.pid };
  const agentStartedAt = Date.now();
  lastAgentStartedAt = agentStartedAt;
  consoleWatchdog.resetForNewProcess();
  log('AGENT_STARTED pid=' + proc.pid);
  consoleReadyProbe(agentConsolePort(), agentStartedAt);
}
