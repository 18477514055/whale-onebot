#!/usr/bin/env node
/**
 * [layer: shell-linux] 「双号零篡改 GUI 模式」托管总控入口（取代旧改 package.json 方案）。
 *
 * 架构：
 * - 账号 A（听筒号 / Listener）：拉起内部 `android/container-bot.mjs` 并强制 `WHALE_LISTENER_READ_ONLY=1`
 *   （协议内核物理级只读锁，0 发言、0 写包，只负责高效收消息与查群/成员元数据）；
 * - 账号 B（发言号 / Speaker）：通过 `X11GuiDriver` 在不可见 `Xvfb + openbox` 中启动 100% 零篡改原版 `/opt/QQ/qq`
 *   （0 文件改动、0 WHALE_* 环境变量、0 LD_PRELOAD、独立干净目录、SUID sandbox、Ctrl+Q 优雅退出防 Bugly 崩溃）；
 * - 对外在标准 `botPort` / `botWsPort` 提供 100% 兼容的 OneBot 11 服务（复用 OneBotCore 168h 冷启动与全套限频护栏），
 *   并在 `127.0.0.1:<botPort + 200>` 提供虚拟屏实时截屏预览、鼠标点击/键盘透传、发言号 QQ 绑定与双号状态控制。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createOneBotService } from '../../src/service.mjs';
import { PROTECTED_ACCOUNT } from '../../src/actions.mjs';
import { X11GuiDriver, resolveCleanOfficialQqBin, resolveCleanProfileHome } from './x11-gui-driver.mjs';
import { SplitGuiBridge } from './split-bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const STATE = path.resolve(process.env.WHALE_STATE_DIR || path.join(os.homedir(), '.local', 'share', 'whale-onebot', 'qq-state', 'bot-local-1'));
const HOME_DIR = path.resolve(process.env.WHALE_HOME || path.join(os.homedir(), '.local', 'share', 'whale-onebot'));
const BOT_ID = String(process.env.WHALE_BOT_ID || path.basename(STATE) || 'bot-local-1');
const AGENT_DATA_DIR = path.resolve(process.env.WHALE_AGENT_DATA_DIR || path.join(HOME_DIR, 'instance-data', 'core-local-1'));
const OB_PORT = Number(process.env.WHALE_ONEBOT_PORT || process.env.WHALE_BOT_PORT || 3001);
const OB_WS_PORT = Number(process.env.WHALE_ONEBOT_WS_PORT || (OB_PORT + 1));
const OB_TOKEN = String(process.env.WHALE_ONEBOT_TOKEN || '').trim() || crypto.randomBytes(24).toString('hex');

// 内部只读听筒号端口与本机虚拟屏控制辅助端口
const LISTENER_PORT = OB_PORT + 100;
const LISTENER_WS_PORT = OB_WS_PORT + 100;
const GUI_HELPER_PORT = OB_PORT + 200;
const LISTENER_TOKEN = crypto.randomBytes(24).toString('hex');

const LISTENER_STATE = path.join(STATE, 'listener');
const BOT_JSON = path.join(STATE, 'bot.json');
const SPLIT_CFG_FILE = path.join(STATE, 'split-gui-config.json');
const CMD_FILE = path.join(STATE, 'cmd.json');
const SCREEN_PNG = path.join(STATE, 'speaker-screen.png');
const QR_PNG = path.join(STATE, 'qr.png');
const QR_URL = path.join(STATE, 'qr.url');
const DEVICE_BIRTH_FILE = path.join(STATE, 'device-birth.json');

fs.mkdirSync(STATE, { recursive: true, mode: 0o700 });
fs.mkdirSync(LISTENER_STATE, { recursive: true, mode: 0o700 });

function log(msg) {
  console.log(`[${new Date().toISOString()}] [split-gui] ${msg}`);
}

function readJsonSafe(file, fallback = null) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return fallback; }
}

function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function loadSplitConfig() {
  return readJsonSafe(SPLIT_CFG_FILE, { speakerUin: '' }) || { speakerUin: '' };
}

function saveSplitConfig(patch) {
  const cur = loadSplitConfig();
  const next = { ...cur, ...patch, updatedAt: Date.now() };
  writeJsonAtomic(SPLIT_CFG_FILE, next);
  return next;
}

function loadAntiRiskConfig() {
  const defaults = {
    coldStartHours: 168,
    globalMaxPerMinute: 6,
    globalMaxPerHour: 90,
    minimumWriteIntervalMs: 1200,
    writeJitterMaxMs: 1200,
    maxWritePaceWaitMs: 45_000,
    dedupWindowMs: 600_000,
    dedupMaxTargets: 2
  };
  const raw = readJsonSafe(path.join(AGENT_DATA_DIR, 'config.json'), {});
  const ar = raw?.antiRisk || {};
  const send = raw?.send || {};
  const clamp = (v, lo, hi, fb) => (Number.isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Math.round(Number(v)))) : fb);
  return {
    coldStartHours: clamp(ar.coldStartHours, 0, 720, defaults.coldStartHours),
    globalMaxPerMinute: clamp(send.globalMaxPerMinute, 0, 60, defaults.globalMaxPerMinute),
    globalMaxPerHour: clamp(send.globalMaxPerHour, 0, 1800, defaults.globalMaxPerHour),
    minimumWriteIntervalMs: clamp(send.minimumWriteIntervalMs, 0, 10_000, defaults.minimumWriteIntervalMs),
    writeJitterMaxMs: clamp(send.writeJitterMaxMs, 0, 10_000, defaults.writeJitterMaxMs),
    maxWritePaceWaitMs: clamp(send.maxWritePaceWaitMs, 1000, 120_000, defaults.maxWritePaceWaitMs),
    dedupWindowMs: clamp(send.dedupWindowMs, 0, 3_600_000, defaults.dedupWindowMs),
    dedupMaxTargets: clamp(send.dedupMaxTargets, 0, 20, defaults.dedupMaxTargets)
  };
}

const ANTI_RISK = loadAntiRiskConfig();

function computeColdStart(uin = '') {
  const uinStr = String(uin || '').trim();
  const now = Date.now();
  let birthAt = now;
  const saved = readJsonSafe(DEVICE_BIRTH_FILE, null);
  if (saved?.birthAt > 0 && (!saved.uin || !uinStr || String(saved.uin) === uinStr)) {
    birthAt = Number(saved.birthAt);
    if (uinStr && !saved.uin) writeJsonAtomic(DEVICE_BIRTH_FILE, { ...saved, uin: uinStr });
  } else {
    writeJsonAtomic(DEVICE_BIRTH_FILE, { birthAt, mode: 'split-gui', ...(uinStr ? { uin: uinStr } : {}) });
  }
  const totalHours = Math.max(0, Number(ANTI_RISK.coldStartHours) || 0);
  const ageHours = Math.max(0, (now - birthAt) / 3_600_000);
  const active = totalHours > 0 && ageHours < totalHours;
  const rateScale = !active ? 1.0 : (totalHours > 48 ? (ageHours < 24 ? 0.3 : (ageHours < 72 ? 0.5 : 0.75)) : (ageHours < 12 ? 0.4 : 0.7));
  return { birthAt, ageHours: Math.round(ageHours * 10) / 10, totalHours, active, firstDayGuard: active && ageHours < Math.min(24, totalHours), rateScale, rateFactor: rateScale };
}

async function readBodyJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return {}; }
}

async function main() {
  const splitCfg = loadSplitConfig();
  const state = {
    pid: process.pid,
    qqRunMode: 'split-gui',
    phase: 'starting',
    updatedAt: Date.now(),
    uin: splitCfg.speakerUin || '',
    uid: '',
    needsManualLogin: true,
    offlineReason: '',
    offlineMessage: '双号零篡改 GUI 模式启动中…',
    msfStatus: 'connecting',
    coldStartWarmup: computeColdStart(splitCfg.speakerUin),
    onebot: { port: OB_PORT, wsPort: OB_WS_PORT, token: OB_TOKEN },
    splitGui: {
      guiHelperPort: GUI_HELPER_PORT,
      speakerUin: splitCfg.speakerUin || '',
      speakerRunning: false,
      speakerDisplay: '',
      speakerBin: '',
      speakerSandboxReady: false,
      speakerCleanPath: false,
      listenerOnline: false,
      listenerUin: '',
      listenerPhase: 'starting',
      sendStats: { total: 0, ok: 0, failed: 0, lastSentAt: 0 }
    }
  };
  const saveState = (phase, extra = {}) => {
    state.phase = phase;
    state.updatedAt = Date.now();
    Object.assign(state, extra);
    writeJsonAtomic(BOT_JSON, state);
  };
  saveState('starting');

  // 1) 启动 账号 B（发言号）：100% 零篡改原版官方 QQ（Xvfb + openbox，干净环境白名单）
  const qqBinPath = resolveCleanOfficialQqBin({ whaleHome: HOME_DIR });
  const profileHome = resolveCleanProfileHome(BOT_ID);
  const guiDriver = new X11GuiDriver({ qqBinPath, profileHome, log });
  const speakerInfo = await guiDriver.start();
  state.clientVer = speakerInfo.version;
  state.splitGui.speakerRunning = true;
  state.splitGui.speakerDisplay = speakerInfo.display;
  state.splitGui.speakerBin = speakerInfo.qqBinPath;
  state.splitGui.speakerSandboxReady = speakerInfo.sandboxReady;
  state.splitGui.speakerCleanPath = speakerInfo.cleanPath;
  log(`SPEAKER_READY display=${speakerInfo.display} bin=${speakerInfo.qqBinPath} sandbox=${speakerInfo.sandboxReady}`);

  // 2) 启动 账号 A（听筒号）：现有免注入 container-bot.mjs + 物理级 WHALE_LISTENER_READ_ONLY=1
  //    注意：仅给听筒号子进程加载 libgnutls.so.30（腾讯 wrapper.node/libbugly.so 依赖），绝不污染账号 B 发言号白名单环境！
  const listenerScript = path.join(REPO_ROOT, 'android', 'container-bot.mjs');
  const listenerPreload = [];
  const archDir = process.arch === 'arm64' ? 'arm64' : 'x64';
  const runtimeLibDir = process.env.WHALE_RUNTIME_LIB_DIR || path.join(REPO_ROOT, 'runtime', 'lib');
  for (const gnutls of [
    path.join(runtimeLibDir, 'libgnutls.so.30'),
    '/usr/lib/x86_64-linux-gnu/libgnutls.so.30',
    '/usr/lib/aarch64-linux-gnu/libgnutls.so.30'
  ]) {
    if (fs.existsSync(gnutls)) { listenerPreload.push(gnutls); break; }
  }
  const listenerNativeDir = process.env.WHALE_NATIVE_DIR || path.join(REPO_ROOT, 'linux', 'native', archDir);
  const listenerEnv = {
    ...process.env,
    WHALE_LISTENER_READ_ONLY: '1',
    WHALE_STATE_DIR: LISTENER_STATE,
    WHALE_NATIVE_DIR: listenerNativeDir,
    WHALE_LOADER_PATH: path.join(listenerNativeDir, 'loader.node'),
    WHALE_BOT_PORT: String(LISTENER_PORT),
    WHALE_ONEBOT_PORT: String(LISTENER_PORT),
    WHALE_ONEBOT_WS_PORT: String(LISTENER_WS_PORT),
    WHALE_ONEBOT_TOKEN: LISTENER_TOKEN,
    WHALE_INSTANCE_LOCK_ONLY: '1',
    ...(listenerPreload.length ? { LD_PRELOAD: [ ...listenerPreload, process.env.LD_PRELOAD ].filter(Boolean).join(':') } : {})
  };
  const listenerLogPath = path.join(STATE, 'listener.log');
  const listenerProc = spawn(process.execPath, [listenerScript], {
    env: listenerEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  listenerProc.stdout?.on('data', (d) => { try { fs.appendFileSync(listenerLogPath, d); } catch {} });
  listenerProc.stderr?.on('data', (d) => { try { fs.appendFileSync(listenerLogPath, d); } catch {} });
  listenerProc.on('exit', (code, sig) => log(`LISTENER_EXIT code=${code} sig=${sig}`));
  log(`LISTENER_STARTED pid=${listenerProc.pid} port=${LISTENER_PORT} (readOnly=true)`);

  // 3) 建立双号桥接并按需拉起标准 OneBot 11 服务
  const bridge = new SplitGuiBridge({
    guiDriver,
    listenerPort: LISTENER_PORT,
    listenerWsPort: LISTENER_WS_PORT,
    listenerToken: LISTENER_TOKEN,
    speakerUin: splitCfg.speakerUin || '',
    log
  });
  bridge.connectListenerWs();

  let onebot = null;
  let startingOnebot = false;
  const ensureOneBotReady = async () => {
    if (onebot || startingOnebot) return;
    const effUin = bridge.effectiveSelfUin();
    if (!effUin) return;
    if (PROTECTED_ACCOUNT && String(effUin) === String(PROTECTED_ACCOUNT)) {
      log('SAFETY_BLOCK: refused protected owner account');
      return;
    }
    startingOnebot = true;
    try {
      process.env.QQ_BOT_UIN = String(effUin);
      process.env.WHALE_BOT_UIN = String(effUin);
      onebot = await createOneBotService({
        bridge,
        projectRoot: STATE,
        token: OB_TOKEN,
        host: '127.0.0.1',
        port: OB_PORT,
        wsPort: OB_WS_PORT,
        authorizationPolicy: 'native-session',
        conversationPolicy: 'original',
        minimumWriteIntervalMs: ANTI_RISK.minimumWriteIntervalMs,
        writeJitterMaxMs: ANTI_RISK.writeJitterMaxMs,
        maxWritePaceWaitMs: ANTI_RISK.maxWritePaceWaitMs,
        globalMaxPerMinute: ANTI_RISK.globalMaxPerMinute,
        globalMaxPerHour: ANTI_RISK.globalMaxPerHour,
        dedupWindowMs: ANTI_RISK.dedupWindowMs,
        dedupMaxTargets: ANTI_RISK.dedupMaxTargets,
        agentPlusCompatibility: true
      });
      const w = computeColdStart(effUin);
      onebot.core?.setRateScale?.(w.rateScale);
      onebot.core?.setColdStartFirstDay?.(w.firstDayGuard);
      if (w.firstDayGuard) onebot.core?.setRiskDefenseLevel?.('yellow');
      log(`ONEBOT_READY(split-gui) effUin=${String(effUin).slice(0, 3)}*** http=${onebot.address.port} ws=${onebot.wsAddress.port}`);
    } catch (err) {
      log(`START_ONEBOT_WARN ${err.message}`);
    } finally {
      startingOnebot = false;
    }
  };

  bridge.on('listener_connected', () => { void ensureOneBotReady(); });

  const sendListenerCmd = (payload) => {
    const f = path.join(LISTENER_STATE, 'cmd.json');
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(tmp, f);
  };

  // 4) 本机回环虚拟屏控制 & 实时截图预览 HTTP 服务（127.0.0.1:<botPort+200>）
  const guiServer = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const p = u.pathname;
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    try {
      if (p === '/status' && req.method === 'GET') {
        const diag = await guiDriver.inspectDiagnostics().catch(() => null);
        return sendJson(200, { ok: true, splitGui: state.splitGui, diag, phase: state.phase, onebotReady: Boolean(onebot) });
      }
      if (p === '/screen.png' && req.method === 'GET') {
        await guiDriver.captureScreen(SCREEN_PNG);
        const png = fs.readFileSync(SCREEN_PNG);
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
        return res.end(png);
      }
      if (p === '/click' && req.method === 'POST') {
        const b = await readBodyJson(req);
        const out = await guiDriver.clickAt(b.x, b.y, { button: b.button || 1, doubleClick: Boolean(b.doubleClick) });
        return sendJson(200, out);
      }
      if (p === '/scroll' && req.method === 'POST') {
        const b = await readBodyJson(req);
        const out = await guiDriver.scrollAt(b.x, b.y, b.deltaY, { deltaX: b.deltaX, steps: b.steps });
        return sendJson(200, out);
      }
      if (p === '/restore-window' && req.method === 'POST') {
        const out = await guiDriver.restoreWindow();
        return sendJson(200, out);
      }
      if (p === '/stop-speaker' && req.method === 'POST') {
        const out = await guiDriver.stopSpeakerOnly();
        state.splitGui.speakerRunning = false;
        return sendJson(200, out);
      }
      if (p === '/restart-speaker' && req.method === 'POST') {
        const out = await guiDriver.restartSpeakerOnly();
        state.splitGui.speakerRunning = true;
        return sendJson(200, out);
      }
      if (p === '/key' && req.method === 'POST') {
        const b = await readBodyJson(req);
        const out = await guiDriver.pressKey(b.key);
        return sendJson(200, out);
      }
      if (p === '/text' && req.method === 'POST') {
        const b = await readBodyJson(req);
        const out = await guiDriver.pasteText(b.text || '');
        return sendJson(200, out);
      }
      if (p === '/speaker-uin' && req.method === 'POST') {
        const b = await readBodyJson(req);
        const uin = String(b.uin || '').trim();
        if (!/^\d{5,12}$/.test(uin)) return sendJson(400, { ok: false, error: '请输入合法的发言号 QQ 号码（5~12位数字）' });
        if (PROTECTED_ACCOUNT && uin === String(PROTECTED_ACCOUNT)) {
          return sendJson(403, { ok: false, error: '安全防线拦截：禁止绑定主号' });
        }
        saveSplitConfig({ speakerUin: uin });
        bridge.setSpeakerUin(uin);
        state.splitGui.speakerUin = uin;
        state.uin = uin;
        void ensureOneBotReady();
        return sendJson(200, { ok: true, speakerUin: uin });
      }
      if (p === '/test-send' && req.method === 'POST') {
        const b = await readBodyJson(req);
        const isGroup = Boolean(b.group_id);
        const targetId = String(isGroup ? b.group_id : b.user_id || '').trim();
        const text = String(b.text || '').trim();
        if (!targetId || !text) return sendJson(400, { ok: false, error: '请填写群号/QQ号与测试正文' });
        const out = await guiDriver.sendMessage({
          targetKey: `${isGroup ? 'group' : 'private'}:${targetId}`,
          searchQuery: targetId,
          text
        });
        return sendJson(200, out);
      }
      if (p === '/listener/qr' && req.method === 'POST') {
        sendListenerCmd({ action: 'request_qr' });
        return sendJson(200, { ok: true });
      }
      if (p === '/listener/quick-login' && req.method === 'POST') {
        sendListenerCmd({ action: 'manual_quick_login' });
        return sendJson(200, { ok: true });
      }
      return sendJson(404, { ok: false, error: 'not_found' });
    } catch (err) {
      return sendJson(500, { ok: false, error: err?.message || String(err) });
    }
  });
  await new Promise((resolve) => guiServer.listen(GUI_HELPER_PORT, '127.0.0.1', resolve));
  log(`GUI_HELPER_LISTENING http://127.0.0.1:${GUI_HELPER_PORT}`);

  // 5) 同步听筒号二维码/状态 + 轮询 cmd.json
  let stopping = false;
  const syncTimer = setInterval(() => {
    if (stopping) return;
    const lBot = readJsonSafe(path.join(LISTENER_STATE, 'bot.json'), null);
    if (lBot) {
      state.splitGui.listenerPhase = lBot.phase || 'unknown';
      state.splitGui.listenerUin = lBot.uin || bridge.listenerUin || '';
      state.splitGui.listenerOnline = Boolean(lBot.phase === 'onebot-ready' || bridge.listenerOnline);
      // 透出听筒号的二维码到主状态目录，方便原有控制台二维码区块直接展示听筒号二维码
      const lQrPng = path.join(LISTENER_STATE, 'qr.png');
      const lQrUrl = path.join(LISTENER_STATE, 'qr.url');
      if (lBot.phase === 'qr-ready' && fs.existsSync(lQrPng)) {
        try { fs.copyFileSync(lQrPng, QR_PNG); } catch {}
        if (fs.existsSync(lQrUrl)) try { fs.copyFileSync(lQrUrl, QR_URL); } catch {}
        state.qrAt = lBot.qrAt || Date.now();
      }
    }
    state.splitGui.speakerRunning = guiDriver.isRunning();
    state.splitGui.sendStats = { ...guiDriver.sendStats };

    // 处理常规控制台下发的 cmd.json（默认转发给听筒号处理二维码/快登）
    if (fs.existsSync(CMD_FILE)) {
      try {
        const cmd = JSON.parse(fs.readFileSync(CMD_FILE, 'utf8'));
        fs.unlinkSync(CMD_FILE);
        const a = String(cmd?.action || '');
        if (a === 'request_qr' || a === 'manual_quick_login' || a === 'quick_login' || a === 'force_relogin' || a === 'safe_logout') {
          sendListenerCmd(cmd);
        }
      } catch {}
    }

    const effUin = bridge.effectiveSelfUin();
    if (effUin && !onebot) void ensureOneBotReady();

    const bothReady = Boolean(onebot && state.splitGui.listenerOnline && state.splitGui.speakerRunning && state.splitGui.speakerUin);
    const nextPhase = bothReady
      ? 'onebot-ready'
      : (lBot?.phase === 'qr-ready' ? 'qr-ready' : 'waiting-manual-login');
    const msg = bothReady
      ? '双号零篡改 GUI 模式已就绪（听筒号只读收消息 + 原版官方 QQ 后台 GUI 发消息）'
      : (!state.splitGui.listenerOnline
        ? '步骤 1/2：请先扫码登录「账号 A · 听筒号」（严格只读，绝不发消息），并在右侧虚拟屏扫码登录「账号 B · 发言号」'
        : (!state.splitGui.speakerUin
          ? '步骤 2/2：听筒号已在线！请在下方「发言号虚拟屏」扫码登录原版官方 QQ，并填入发言号 QQ 号码完成绑定'
          : '正在初始化 OneBot 11 双号路由…'));
    saveState(nextPhase, {
      uin: String(effUin || ''),
      needsManualLogin: !bothReady,
      msfStatus: state.splitGui.listenerOnline ? 'online' : 'connecting',
      offlineMessage: msg,
      lastHealthyAt: bothReady ? Date.now() : state.lastHealthyAt
    });
  }, 1500);
  syncTimer.unref?.();

  const shutdown = async (sig) => {
    if (stopping) return;
    stopping = true;
    log(`SHUTDOWN signal=${sig}`);
    clearInterval(syncTimer);
    try { guiServer.close(); } catch {}
    try { await onebot?.close?.(); } catch {}
    try { await bridge.close(); } catch {}
    if (listenerProc && listenerProc.exitCode === null) {
      try { listenerProc.kill('SIGTERM'); } catch {}
    }
    await guiDriver.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[split-gui] FATAL:', err?.stack || err);
  process.exit(1);
});
