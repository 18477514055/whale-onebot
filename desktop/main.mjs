/**
 * [layer: shell-desktop] Whale OneBot Electron 跨端桌面主进程（Windows / Linux）。
 *
 * 核心能力：
 * - 单实例锁 + 异常安全兜底（启动失败必落日志、弹原生错误框并干净退出，绝不滞留僵尸进程）；
 * - 内嵌本地多端主控 Hub（WhaleLinuxDaemon + P2P ControllerPool + 跨端更新器 + 多目标部署管理器）；
 * - 单窗口浏览器式多标签页控制台（不再拆出多窗口），系统托盘菜单通过 IPC 无刷新导航；
 * - 持久化桌面端专属设置（托盘关闭行为、开机自启、告警通知、缩放、标签页恢复、镜像与代理）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, shell } from 'electron';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_DESKTOP_SETTINGS = Object.freeze({
  closeToTray: true,
  autoLaunch: false,
  desktopNotifications: true,
  restoreTabsOnStartup: true,
  uiScale: 100,
  mirrorPreset: 'auto', // 'auto' | 'direct' | 'hk-gh-proxy' | 'cdn-gh-proxy' | 'custom'
  customMirror: '',
  hfMirror: 'https://hf-mirror.com',
  modelScopeEnabled: true,
  proxyUrl: '',
  p2pPort: process.platform === 'win32' ? 41989 : 41988,
  fontId: 'lxgw-wenkai',
  bgOverlayOpacity: 55,
  cardOpacity: 82,
  bgBlurPx: 6,
  bgMotionPaused: false
});

function resolveRuntimeRoots() {
  const packagedRuntime = path.join(process.resourcesPath || '', 'app-runtime');
  const devRepoRoot = path.resolve(__dirname, '..');
  const isPackaged = app.isPackaged && fs.existsSync(path.join(packagedRuntime, 'linux', 'daemon', 'host-daemon.mjs'));
  const repoRoot = process.env.WHALE_REPO_ROOT && fs.existsSync(process.env.WHALE_REPO_ROOT)
    ? path.resolve(process.env.WHALE_REPO_ROOT)
    : (isPackaged ? packagedRuntime : devRepoRoot);
  const bundledNodeWin = path.join(repoRoot, 'runtime', 'node.exe');
  const bundledNodeLinux = path.join(repoRoot, 'runtime', 'bin', 'node');
  const nodeBin = process.platform === 'win32'
    ? (fs.existsSync(bundledNodeWin) ? bundledNodeWin : undefined)
    : (fs.existsSync(bundledNodeLinux) ? bundledNodeLinux : undefined);
  return {
    isPackaged,
    codeRoot: isPackaged ? packagedRuntime : devRepoRoot,
    repoRoot,
    nodeBin,
    webDistDir: isPackaged
      ? path.join(packagedRuntime, 'linux', 'web-ui', 'dist')
      : path.join(devRepoRoot, 'linux', 'web-ui', 'dist')
  };
}

let daemon = null;
let daemonUrl = '';
let whaleHomeDir = '';
let mainWindow = null;
let tray = null;
let isQuitting = false;
let desktopSettings = { ...DEFAULT_DESKTOP_SETTINGS };

function startupLogPath() {
  try {
    return path.join(app.getPath('userData'), 'startup-error.log');
  } catch {
    return path.join(os.tmpdir(), 'whale-onebot-startup-error.log');
  }
}

function appendStartupLog(level, msg) {
  try {
    const file = startupLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `[${new Date().toISOString()}] [${level}] ${msg}\n`, 'utf8');
  } catch {}
}

function settingsFilePath() {
  return path.join(app.getPath('userData'), 'desktop-settings.json');
}

function loadDesktopSettings() {
  try {
    const file = settingsFilePath();
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        desktopSettings = { ...DEFAULT_DESKTOP_SETTINGS, ...parsed };
      }
    }
  } catch (err) {
    appendStartupLog('WARN', `loadDesktopSettings failed: ${err?.message || err}`);
  }
  return { ...desktopSettings };
}

function saveDesktopSettings(patch = {}) {
  const next = { ...desktopSettings };
  if (typeof patch.closeToTray === 'boolean') next.closeToTray = patch.closeToTray;
  if (typeof patch.autoLaunch === 'boolean') next.autoLaunch = patch.autoLaunch;
  if (typeof patch.desktopNotifications === 'boolean') next.desktopNotifications = patch.desktopNotifications;
  if (typeof patch.restoreTabsOnStartup === 'boolean') next.restoreTabsOnStartup = patch.restoreTabsOnStartup;
  if (Number.isFinite(Number(patch.uiScale))) {
    next.uiScale = Math.max(80, Math.min(130, Math.round(Number(patch.uiScale))));
  }
  if (typeof patch.mirrorPreset === 'string') next.mirrorPreset = patch.mirrorPreset;
  if (typeof patch.customMirror === 'string') next.customMirror = patch.customMirror.trim();
  if (typeof patch.hfMirror === 'string') next.hfMirror = patch.hfMirror.trim();
  if (typeof patch.modelScopeEnabled === 'boolean') next.modelScopeEnabled = patch.modelScopeEnabled;
  if (typeof patch.proxyUrl === 'string') next.proxyUrl = patch.proxyUrl.trim();
  if (Number.isInteger(Number(patch.p2pPort)) && Number(patch.p2pPort) >= 1024 && Number(patch.p2pPort) <= 65535) {
    next.p2pPort = Number(patch.p2pPort);
  }
  if (typeof patch.fontId === 'string' && patch.fontId.trim()) next.fontId = patch.fontId.trim();
  if (Number.isFinite(Number(patch.bgOverlayOpacity))) {
    next.bgOverlayOpacity = Math.max(10, Math.min(92, Math.round(Number(patch.bgOverlayOpacity))));
  }
  if (Number.isFinite(Number(patch.cardOpacity))) {
    next.cardOpacity = Math.max(45, Math.min(100, Math.round(Number(patch.cardOpacity))));
  }
  if (Number.isFinite(Number(patch.bgBlurPx))) {
    next.bgBlurPx = Math.max(0, Math.min(24, Math.round(Number(patch.bgBlurPx))));
  }
  if (typeof patch.bgMotionPaused === 'boolean') next.bgMotionPaused = patch.bgMotionPaused;
  desktopSettings = next;

  try {
    const file = settingsFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(desktopSettings, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    appendStartupLog('WARN', `saveDesktopSettings failed: ${err?.message || err}`);
  }

  // 应用开机自启（仅打包态修改系统登录项，避免开发模式写入 electron.exe）
  if (app.isPackaged && (process.platform === 'win32' || process.platform === 'darwin')) {
    try {
      app.setLoginItemSettings({ openAtLogin: Boolean(desktopSettings.autoLaunch) });
    } catch {}
  }

  // 即时应用缩放比例
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.setZoomFactor((desktopSettings.uiScale || 100) / 100);
    } catch {}
  }

  // 即时将 5 项镜像/外网下载代理设置同步给内嵌 daemon（proxyUrl 仅限外网模型/更新下载，绝不注入 QQ 长连接）
  if (daemon && typeof daemon.applyNetworkSettings === 'function') {
    try { daemon.applyNetworkSettings(desktopSettings); } catch {}
  }

  return { ...desktopSettings };
}

function loadIcon() {
  for (const name of ['app-icon.png', 'whale-onebot-app.ico', 'app-icon.ico']) {
    const p = path.join(__dirname, 'icons', name);
    if (fs.existsSync(p)) {
      const img = nativeImage.createFromPath(p);
      if (!img.isEmpty()) return img;
    }
  }
  return nativeImage.createEmpty();
}

async function startEmbeddedHub() {
  const { codeRoot, repoRoot, nodeBin, webDistDir } = resolveRuntimeRoots();
  appendStartupLog('INFO', `startEmbeddedHub isPackaged=${app.isPackaged} codeRoot=${codeRoot} repoRoot=${repoRoot}`);

  const imp = (rel) => import(pathToFileURL(path.join(codeRoot, rel)).href);
  const deployImp = (rel) => import(pathToFileURL(path.join(__dirname, rel)).href);

  // ★ 核心模块必须齐全，缺一个就不该带着半残的功能起来（会在界面上显示成"什么都没有"）。
  const [
    { WhaleLinuxDaemon },
    { P2pHostServer },
    { ControllerPool },
    backupInterop,
    { LinuxCoreUpdater }
  ] = await Promise.all([
    imp('linux/daemon/host-daemon.mjs'),
    imp('linux/p2p/host-server.mjs'),
    imp('linux/p2p/controller-pool.mjs'),
    imp('linux/daemon/backup-interop.mjs'),
    imp('linux/daemon/updater.mjs')
  ]);

  // ★ 可选模块：任何一个加载失败只降级对应功能，绝不连累主窗口 ——
  //   历史事故：target-manager 里一个越界的相对 import 让整个 startEmbeddedHub 抛错，
  //   结果是"进程活着、窗口永远不出现"，用户只能看到双击没反应。
  const optional = async (label, loader, fallback) => {
    try {
      return await loader();
    } catch (err) {
      appendStartupLog('WARN', `optional module "${label}" unavailable: ${err?.message || err}`);
      return fallback;
    }
  };

  const { findInstalledQqAppDir } = await optional(
    'linux/daemon/qq-client.mjs',
    () => imp('linux/daemon/qq-client.mjs'),
    { findInstalledQqAppDir: () => null }
  );
  const { DeployTargetManager } = await optional(
    'deploy/target-manager.mjs',
    () => deployImp('deploy/target-manager.mjs'),
    { DeployTargetManager: null }
  );

  whaleHomeDir = process.env.WHALE_HOME || path.join(app.getPath('userData'), 'whale-home');
  const p2pPort = Number(desktopSettings.p2pPort || (process.platform === 'win32' ? 41989 : 41988));

  daemon = new WhaleLinuxDaemon({
    repoRoot,
    nodeBin,
    webDistDir,
    whaleHome: whaleHomeDir,
    host: '127.0.0.1',
    port: Number(process.env.WHALE_PORT || 41909),
    p2pPort
  });

  // 挂载双向对等 P2P 引擎（若端口占用则退回随机端口保证桌面端永不启动失败）
  let p2pHost = null;
  try {
    p2pHost = new P2pHostServer({ daemon, port: p2pPort, deviceName: `${os.hostname()} (${process.platform === 'win32' ? 'Windows' : 'Linux'})` });
    await p2pHost.start();
  } catch (err) {
    appendStartupLog('WARN', `p2p host on port ${p2pPort} failed (${err?.message || err}), falling back to random port`);
    p2pHost = new P2pHostServer({ daemon, port: 0, deviceName: `${os.hostname()}` });
    await p2pHost.start();
  }
  const controllerPool = new ControllerPool({
    stateDir: daemon.supervisor.paths.stateDir,
    identity: p2pHost.identity,
    deviceName: p2pHost.deviceName,
    myOs: process.platform === 'win32' ? 'windows' : 'linux'
  });
  daemon.attachP2P({ p2pHost, controllerPool });

  // 挂载备份与 D297 电脑端隔离更新器
  daemon.attachM3({
    backupInterop,
    updater: new LinuxCoreUpdater({ whaleHome: whaleHomeDir, repoRoot: codeRoot })
  });

  // 挂载多目标部署管理器（注入 findInstalledQqAppDir，杜绝 app.asar 相对路径越界）
  if (DeployTargetManager) {
    try {
      const deployManager = new DeployTargetManager({
        stateDir: daemon.supervisor.paths.stateDir,
        repoRoot,
        findInstalledQqAppDir
      });
      daemon.attachDeployManager(deployManager);
    } catch (err) {
      appendStartupLog('WARN', `deploy manager init failed: ${err?.message || err}`);
    }
  } else {
    appendStartupLog('WARN', 'deploy manager skipped: module unavailable (部署功能将不可用)');
  }

  // 若固定端口 41909 已被占用，自动回落到系统分配端口
  try {
    const addr = await daemon.start();
    daemonUrl = addr.url;
  } catch {
    daemon.port = 0;
    const addr = await daemon.start();
    daemonUrl = addr.url;
  }
  if (typeof daemon.applyNetworkSettings === 'function') {
    try { daemon.applyNetworkSettings(desktopSettings); } catch {}
  }
  appendStartupLog('INFO', `daemon ready at ${daemonUrl}`);
  return daemonUrl;
}

function isSafeTencentVerifyUrl(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s.startsWith('https://') || s.length > 2048) return false;
  try {
    const h = new URL(s).hostname.toLowerCase();
    return h === 'qq.com' || h.endsWith('.qq.com')
      || h === 'tencent.com' || h.endsWith('.tencent.com')
      || h === 'gtimg.com' || h.endsWith('.gtimg.com')
      || h === 'gtimg.cn' || h.endsWith('.gtimg.cn');
  } catch {
    return false;
  }
}

function extractCaptchaPayloadFromUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const u = new URL(rawUrl.replace(/^(jsbridge|mqqapi|wtloginmqq):\/\//i, 'https://qq.com/'));
    const picks = [u.searchParams];
    if (u.hash) picks.push(new URLSearchParams(u.hash.replace(/^#\/?/, '')));
    const flat = {};
    for (const sp of picks) {
      for (const [k, v] of sp.entries()) {
        if (!v) continue;
        if ((k === 'p' || k === 'data' || k === 'result') && v.trim().startsWith('{')) {
          try { Object.assign(flat, JSON.parse(v)); } catch {}
        } else {
          flat[k] = v;
        }
      }
    }
    const ticket = String(flat.ticket || flat.sig || flat.proofWaterSig || '').trim();
    const randStr = String(flat.randstr || flat.randStr || flat.proofWaterRand || '').trim();
    const sid = String(flat.sid || flat.proofWaterSid || '').trim();
    const newDeviceLoginSig = String(flat.newDeviceLoginSig || flat.new_device_login_sig || flat.deviceCheckSucceedSig || flat.newDeviceCheckSig || '').trim();
    const unusualDeviceCheckSig = String(flat.unusualDeviceCheckSig || flat.unusual_device_check_sig || flat.unusualDeviceCheckSucceedSig || '').trim();
    if (ticket || newDeviceLoginSig || unusualDeviceCheckSig) {
      return { ticket, randStr, sid, newDeviceLoginSig, unusualDeviceCheckSig };
    }
  } catch {}
  return null;
}

function openVerifyModalWindow(verifyUrl) {
  return new Promise((resolve) => {
    if (!isSafeTencentVerifyUrl(verifyUrl)) {
      resolve({ ok: false, error: '验证地址不在腾讯官方 HTTPS 安全白名单内' });
      return;
    }
    let settled = false;
    let initialSid = '';
    try { initialSid = new URL(verifyUrl).searchParams.get('sid') || ''; } catch {}
    const win = new BrowserWindow({
      width: 480,
      height: 680,
      parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
      title: 'QQ 安全滑块 / 新设备验证',
      icon: loadIcon(),
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      webPreferences: {
        partition: `verify-${Date.now()}`,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (payload && !payload.sid && initialSid) payload.sid = initialSid;
      resolve(payload);
      try { if (!win.isDestroyed()) win.close(); } catch {}
    };
    const inspectUrl = (url) => {
      const hit = extractCaptchaPayloadFromUrl(url);
      if (hit) {
        finish({ ok: true, captured: true, ...hit });
        return true;
      }
      return false;
    };
    win.webContents.on('will-navigate', (ev, url) => {
      if (inspectUrl(url) || (!isSafeTencentVerifyUrl(url) && !url.startsWith('about:'))) ev.preventDefault();
    });
    win.webContents.on('will-redirect', (ev, url) => {
      if (inspectUrl(url) || (!isSafeTencentVerifyUrl(url) && !url.startsWith('about:'))) ev.preventDefault();
    });
    win.webContents.on('did-navigate', (_ev, url) => inspectUrl(url));
    win.webContents.on('console-message', (_ev, _lvl, message) => {
      if (typeof message === 'string' && message.startsWith('__WHALE_CAPTCHA__:')) {
        try {
          const d = JSON.parse(message.slice('__WHALE_CAPTCHA__:'.length));
          if (d && (d.ticket || d.newDeviceLoginSig || d.unusualDeviceCheckSig)) {
            finish({ ok: true, captured: true, ...d });
          }
        } catch {}
      }
    });
    const hookScript = `(function(){try{if(window.__whaleCapHook)return;window.__whaleCapHook=1;
      var emit=function(d){try{if(!d)return;
        if(typeof d==='string'){var tr=d.trim();if(tr[0]==='{'){d=JSON.parse(tr);}else if(tr.indexOf('=')>0){var sp=new URLSearchParams(tr.replace(/^[?#]/,''));var o={};sp.forEach(function(v,k){o[k]=v;});d=o;}else{return;}}
        if(d.data&&typeof d.data==='object')d=Object.assign({},d,d.data);
        if(d.result&&typeof d.result==='object')d=Object.assign({},d,d.result);
        var t=String(d.ticket||d.sig||d.proofWaterSig||'').trim();
        var r=String(d.randstr||d.randStr||d.proofWaterRand||'').trim();
        var s=String(d.sid||d.proofWaterSid||'').trim();
        var nd=String(d.newDeviceLoginSig||d.new_device_login_sig||d.deviceCheckSucceedSig||d.newDeviceCheckSig||'').trim();
        var ud=String(d.unusualDeviceCheckSig||d.unusual_device_check_sig||d.unusualDeviceCheckSucceedSig||'').trim();
        if(t||nd||ud){console.log('__WHALE_CAPTCHA__:'+JSON.stringify({ticket:t,randStr:r,sid:s,newDeviceLoginSig:nd,unusualDeviceCheckSig:ud}));}
      }catch(_){}};
      window.addEventListener('message',function(e){emit(e.data);});
      if(!window.mqq){window.mqq={ui:{},data:{}};}else{window.mqq.ui=window.mqq.ui||{};}
      var op=window.mqq.ui.popBack;
      window.mqq.ui.popBack=function(a){emit(a);if(op)return op.apply(this,arguments);};
      var ocl=window.mqq.ui.closeWebViews;
      window.mqq.ui.closeWebViews=function(a){emit(a);if(ocl)return ocl.apply(this,arguments);};
      var oi=window.mqq.invoke;
      window.mqq.invoke=function(ns,api,a){emit(a);if(typeof oi==='function')return oi.apply(this,arguments);};
      var oc=window.capDestroy;window.capDestroy=function(a){emit(a);if(oc)return oc.apply(this,arguments);};
      var ob=window.capCallback;window.capCallback=function(a){emit(a);if(ob)return ob.apply(this,arguments);};
      var ox=XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.send=function(){this.addEventListener('load',function(){try{if(this.responseText&&this.responseText[0]==='{'&&(this.responseText.indexOf('ticket')>=0||this.responseText.indexOf('newDevice')>=0||this.responseText.indexOf('unusualDevice')>=0))emit(this.responseText);}catch(_){}});return ox.apply(this,arguments);};
      if(window.fetch){var of=window.fetch;window.fetch=function(){return of.apply(this,arguments).then(function(res){try{res.clone().text().then(function(txt){if(txt&&txt[0]==='{'&&(txt.indexOf('ticket')>=0||txt.indexOf('newDevice')>=0||txt.indexOf('unusualDevice')>=0))emit(txt);}).catch(function(){});}catch(_){}return res;});};}
    }catch(_){}})();`;
    const injectAll = () => {
      try {
        for (const frame of win.webContents.mainFrame.framesInSubtree) {
          frame.executeJavaScript(hookScript).catch(() => {});
        }
      } catch {}
    };
    win.webContents.on('dom-ready', injectAll);
    win.webContents.on('did-finish-load', injectAll);
    win.webContents.setWindowOpenHandler(({ url }) => {
      inspectUrl(url);
      if (isSafeTencentVerifyUrl(url)) win.loadURL(url).catch(() => {});
      return { action: 'deny' };
    });
    win.on('closed', () => finish({ ok: true, captured: false, manualCompleted: true, ticket: '', randStr: '', sid: initialSid, newDeviceLoginSig: '', unusualDeviceCheckSig: '' }));
    win.loadURL(verifyUrl).catch((err) => finish({ ok: false, error: err?.message || '验证页加载失败' }));
  });
}

function createMainWindow(urlPath = '/') {
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    title: 'Whale OneBot · 跨端多设备控制台',
    icon: loadIcon(),
    autoHideMenuBar: true,
    backgroundColor: '#fdf7ee',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  win.webContents.on('did-finish-load', () => {
    try {
      win.webContents.setZoomFactor((desktopSettings.uiScale || 100) / 100);
    } catch {}
  });
  win.loadURL(`${daemonUrl}${urlPath}`);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('close', (e) => {
    if (!isQuitting && tray && desktopSettings.closeToTray !== false) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  return win;
}

function showAndNavigate(payload = null) {
  let created = false;
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (!daemonUrl) return;
    mainWindow = createMainWindow('/');
    created = true;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (payload) {
    const sendNav = () => {
      try {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('whale:navigate', payload);
        }
      } catch {}
    };
    if (created || mainWindow.webContents.isLoading()) {
      mainWindow.webContents.once('did-finish-load', sendNav);
    } else {
      sendNav();
    }
  }
}

function createTray() {
  try {
    const icon = loadIcon();
    tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon.resize({ width: 16, height: 16 }));
    tray.setToolTip('Whale OneBot 桌面控制台（运行中）');
    const menu = Menu.buildFromTemplate([
      { label: '打开主控制台', click: () => showAndNavigate() },
      { label: '部署新设备 / 本机环境', click: () => showAndNavigate({ page: 'deploy', newTab: false }) },
      { label: '一键部署机器人', click: () => showAndNavigate({ page: 'new-bot', newTab: false }) },
      { label: '模型库', click: () => showAndNavigate({ page: 'models', newTab: false }) },
      { label: '桌面设置', click: () => showAndNavigate({ page: 'desktop-settings', newTab: false }) },
      { type: 'separator' },
      {
        label: '完全退出 Whale OneBot',
        click: () => {
          isQuitting = true;
          app.quit();
        }
      }
    ]);
    tray.setContextMenu(menu);
    tray.on('double-click', () => showAndNavigate());
  } catch (err) {
    appendStartupLog('WARN', `createTray failed: ${err?.message || err}`);
    tray = null;
  }
}

process.on('uncaughtException', (err) => {
  appendStartupLog('FATAL', `uncaughtException: ${err?.stack || err}`);
});
process.on('unhandledRejection', (reason) => {
  appendStartupLog('FATAL', `unhandledRejection: ${reason?.stack || reason}`);
});

// 只连接模式独立于普通桌面的整个生命周期，连部署管理器也不加载。
const WSL_ORIGIN = 'http://127.0.0.1:41919';

async function checkWslTarget() {
  const response = await fetch(`${WSL_ORIGIN}/api/host/info`, {
    redirect: 'error', signal: AbortSignal.timeout(5000), cache: 'no-store'
  });
  if (response.status !== 200) throw new Error(`运行端检查失败（HTTP ${response.status}）`);
  const info = await response.json();
  if (info?.ok !== true || info.os !== 'linux' || info.platform !== 'linux' ||
      info.host !== '127.0.0.1' || info.port !== 41919 || info.requireToken !== false) {
    throw new Error('目标不是预期的 Linux 回环运行端');
  }
  if (info.version !== app.getVersion()) throw new Error(`运行端版本与桌面 ${app.getVersion()} 不一致`);
  const home = info.whaleHome;
  if (typeof home !== 'string' || !path.posix.isAbsolute(home) || path.posix.normalize(home) !== home ||
      !home.endsWith('/.local/share/whale-onebot') || info.activeBotId !== 'bot-local-1') {
    throw new Error('运行端数据目录或当前机器人不匹配');
  }
  if (info.p2pListening !== true) throw new Error('运行端 P2P 未就绪，无法提交扫码请求');
}

function failWslAttach(err) {
  try {
    dialog.showErrorBox('Whale OneBot · WSL 连接失败',
      `${err.message}\n请检查 Debian 运行端 ${WSL_ORIGIN} 后重试。不会自动部署或启动其他实例。`);
  } finally { app.exit(1); }
}

async function attachWsl() {
  if (process.platform !== 'win32') throw new Error('--attach-wsl 仅支持 Windows');
  const profile = path.join(app.getPath('appData'), 'Whale OneBot WSL');
  fs.mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  if (!app.requestSingleInstanceLock()) return app.quit();
  app.on('window-all-closed', () => app.quit());
  app.on('second-instance', async () => {
    try {
      await checkWslTarget();
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } catch (err) { failWslAttach(err); }
  });
  await app.whenReady();
  app.setAppUserModelId('com.whaleonebot.desktop.wsl');
  Menu.setApplicationMenu(null);
  await checkWslTarget();
  // 与浏览器直连相同：不注入桌面 preload、IPC、托盘或本机设置。
  const win = mainWindow = new BrowserWindow({
    width: 1360, height: 860, minWidth: 1024, minHeight: 680, show: false,
    title: 'Whale OneBot · Debian WSL 2', icon: loadIcon(), autoHideMenuBar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'whale-wsl' }
  });
  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  for (const event of ['will-navigate', 'will-redirect', 'will-attach-webview']) {
    wc.on(event, e => e.preventDefault());
  }
  wc.session.webRequest.onBeforeRequest(({ url }, done) => {
    let allow = false;
    try {
      const u = new URL(url);
      allow = u.protocol === 'data:' || (u.origin === WSL_ORIGIN && !u.username && !u.password &&
        u.pathname !== '/api/host/shutdown' && !u.pathname.startsWith('/api/deploy/'));
    } catch {}
    done({ cancel: !allow });
  });
  await win.loadURL(`${WSL_ORIGIN}/`);
  win.show();
}

if (process.argv.includes('--attach-wsl')) {
  attachWsl().catch(failWslAttach);
} else if (!app.requestSingleInstanceLock()) {
  // 已有实例持锁：第二实例只负责把主窗口顶到前面（见 second-instance），自己静默退出。
  // 这里必须留日志 —— 否则用户看到的就是"双击没反应"，排查时毫无线索。
  appendStartupLog('INFO', 'another instance holds the single-instance lock; handing off and exiting');
  app.quit();
} else {
  app.on('second-instance', () => {
    showAndNavigate();
  });

  app.whenReady().then(async () => {
    try {
      if (process.platform === 'win32') app.setAppUserModelId('com.whaleonebot.desktop');
      Menu.setApplicationMenu(null);
      loadDesktopSettings();
      await startEmbeddedHub();

      ipcMain.handle('whale:focus-main-window', () => {
        showAndNavigate();
        return { ok: true };
      });
      ipcMain.handle('whale:get-desktop-info', () => ({
        version: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        isPackaged: app.isPackaged,
        daemonUrl,
        whaleHome: whaleHomeDir,
        userDataDir: app.getPath('userData'),
        startupLogPath: startupLogPath()
      }));
      ipcMain.handle('whale:get-desktop-settings', () => ({ ...desktopSettings }));
      ipcMain.handle('whale:set-desktop-settings', (_ev, patch) => saveDesktopSettings(patch || {}));
      ipcMain.handle('whale:pick-media-file', async (_ev, opts = {}) => {
        const kind = opts?.kind === 'font' ? 'font' : 'background';
        const filters = kind === 'font'
          ? [{ name: '字体文件', extensions: ['ttf', 'otf', 'woff2', 'woff'] }]
          : [
              { name: '图片 / 动图 / 视频背景', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'mp4', 'webm'] },
              { name: '图片与动图', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif'] },
              { name: '视频背景', extensions: ['webm', 'mp4'] }
            ];
        const res = await dialog.showOpenDialog(mainWindow || undefined, {
          title: kind === 'font' ? '选择本地字体文件' : '选择自定义背景（图片 / GIF / 视频）',
          properties: ['openFile'],
          filters
        });
        if (res.canceled || !res.filePaths?.length) return { canceled: true };
        const filePath = res.filePaths[0];
        return {
          canceled: false,
          filePath,
          name: path.basename(filePath),
          ext: path.extname(filePath).toLowerCase()
        };
      });
      ipcMain.handle('whale:open-data-dir', async () => {
        if (!whaleHomeDir) return { ok: false, error: '数据目录尚未初始化' };
        fs.mkdirSync(whaleHomeDir, { recursive: true });
        const errMsg = await shell.openPath(whaleHomeDir);
        return errMsg ? { ok: false, error: errMsg } : { ok: true, path: whaleHomeDir };
      });
      ipcMain.handle('whale:open-external', async (_ev, url) => {
        const s = String(url || '').trim();
        if (!/^https?:\/\//i.test(s)) return { ok: false, error: '仅允许打开 http/https 外部链接' };
        await shell.openExternal(s);
        return { ok: true };
      });
      ipcMain.handle('whale:export-desktop-logs', () => {
        const logFile = startupLogPath();
        const text = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-65536) : '';
        return {
          ok: true,
          logFile,
          version: app.getVersion(),
          platform: process.platform,
          arch: process.arch,
          daemonUrl,
          whaleHome: whaleHomeDir,
          content: text
        };
      });
      ipcMain.handle('whale:quit-app', () => {
        isQuitting = true;
        app.quit();
        return { ok: true };
      });

      createTray();
      mainWindow = createMainWindow('/');
    } catch (err) {
      const msg = err?.stack || err?.message || String(err);
      appendStartupLog('FATAL', `startup failed: ${msg}`);
      try {
        dialog.showErrorBox(
          'Whale OneBot 桌面控制台启动失败',
          `启动内置服务时发生异常，控制台无法继续运行：\n\n${err?.message || err}\n\n详细日志已写入：\n${startupLogPath()}`
        );
      } catch {}
      isQuitting = true;
      app.exit(1);
    }
  });

  app.on('window-all-closed', () => {
    if (isQuitting || !tray || desktopSettings.closeToTray === false) {
      app.quit();
    }
  });

  let daemonStopping = false;
  app.on('before-quit', (event) => {
    isQuitting = true;
    if (daemon && !daemonStopping) {
      event.preventDefault();
      daemonStopping = true;
      const d = daemon;
      daemon = null;
      Promise.resolve(d.stop()).catch(() => {}).finally(() => {
        app.quit();
      });
    }
  });
}
