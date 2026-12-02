/**
 * [layer: shell-desktop] Whale OneBot Electron 跨端桌面主进程（Windows / Linux）。
 *
 * 核心能力：
 * - 单实例锁 + 内嵌本地多端主控 Hub（WhaleLinuxDaemon + P2P ControllerPool + 4 目标部署管理器）；
 * - 本机 Windows 留原生 QQ 接口并全自动托管本机 WSL 2（免配对回环直连）；本机 Linux 直接免配对本机托管；
 * - 三合一多设备操控：主窗口顶栏切换 + 双栏分屏 + 每台设备独立原生 BrowserWindow 窗口；
 * - 系统托盘常驻（点击关闭最小化到托盘，右键菜单直达主控台/部署机器/新建机器人/完全退出）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, shell } from 'electron';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 兼容开发模式（仓库根目录）与 electron-builder 打包模式（resources/app-runtime），彻底移除硬编码开发路径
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
let mainWindow = null;
let tray = null;
let isQuitting = false;
const deviceWindows = new Map(); // peerId -> BrowserWindow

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
  const imp = (rel) => import(pathToFileURL(path.join(codeRoot, rel)).href);
  const deployImp = (rel) => import(pathToFileURL(path.join(__dirname, rel)).href);

  const [
    { WhaleLinuxDaemon },
    { P2pHostServer },
    { ControllerPool },
    backupInterop,
    { LinuxCoreUpdater },
    { DeployTargetManager }
  ] = await Promise.all([
    imp('linux/daemon/host-daemon.mjs'),
    imp('linux/p2p/host-server.mjs'),
    imp('linux/p2p/controller-pool.mjs'),
    imp('linux/daemon/backup-interop.mjs'),
    imp('linux/daemon/updater.mjs'),
    deployImp('deploy/target-manager.mjs')
  ]);

  const whaleHome = process.env.WHALE_HOME || path.join(app.getPath('userData'), 'whale-home');
  const p2pPort = process.platform === 'win32' ? 41989 : 41988;

  daemon = new WhaleLinuxDaemon({
    repoRoot,
    nodeBin,
    webDistDir,
    whaleHome,
    host: '127.0.0.1',
    port: Number(process.env.WHALE_PORT || 41909),
    p2pPort
  });

  // 挂载 M2 双向 P2P 引擎（若端口占用则退回随机端口保证桌面端永不启动失败）
  let p2pHost = new P2pHostServer({ daemon, port: p2pPort, deviceName: `${os.hostname()} (${process.platform === 'win32' ? 'Windows' : 'Linux'})` });
  try {
    await p2pHost.start();
  } catch {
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

  // 挂载 M3 备份与更新互通
  daemon.attachM3({
    backupInterop,
    updater: new LinuxCoreUpdater({ whaleHome, repoRoot: codeRoot })
  });

  // 挂载 M4 四目标部署管理器（含本机 WSL 2 免配对托管桥）
  const deployManager = new DeployTargetManager({
    stateDir: daemon.supervisor.paths.stateDir,
    repoRoot
  });
  daemon.attachDeployManager(deployManager);

  // 若固定端口 41909 已被占用，自动回落到系统分配端口
  try {
    const addr = await daemon.start();
    daemonUrl = addr.url;
  } catch {
    daemon.port = 0;
    const addr = await daemon.start();
    daemonUrl = addr.url;
  }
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

function createWindow(urlPath = '/', { title = 'Whale OneBot · 跨端多设备控制台', width = 1320, height = 840, isMain = false } = {}) {
  const win = new BrowserWindow({
    width,
    height,
    minWidth: 960,
    minHeight: 640,
    title,
    icon: loadIcon(),
    autoHideMenuBar: true,
    backgroundColor: '#fdf7ee',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  win.loadURL(`${daemonUrl}${urlPath}`);
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  if (isMain) {
    win.on('close', (e) => {
      if (!isQuitting && tray) {
        e.preventDefault();
        win.hide();
      }
    });
  }
  return win;
}

function openOrFocusDeviceWindow(peerId, name) {
  const existing = deviceWindows.get(peerId);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return { ok: true, reused: true };
  }
  const win = createWindow(`/?peer=${encodeURIComponent(peerId)}`, {
    title: `Whale OneBot · ${name || peerId}`,
    width: 1180,
    height: 780,
    isMain: false
  });
  deviceWindows.set(peerId, win);
  win.on('closed', () => deviceWindows.delete(peerId));
  return { ok: true, reused: false };
}

function createTray() {
  const icon = loadIcon();
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon.resize({ width: 16, height: 16 }));
  tray.setToolTip('Whale OneBot 桌面控制台（运行中）');
  const menu = Menu.buildFromTemplate([
    {
      label: '打开主控制台',
      click: () => {
        if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createWindow('/', { isMain: true });
        mainWindow.show();
        mainWindow.focus();
      }
    },
    {
      label: '部署新机器 / 本机 WSL 2',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.loadURL(`${daemonUrl}/?view=deploy`);
          mainWindow.show();
          mainWindow.focus();
        }
      }
    },
    {
      label: '一键新建机器人',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.loadURL(`${daemonUrl}/?view=new-bot`);
          mainWindow.show();
          mainWindow.focus();
        }
      }
    },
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
  tray.on('double-click', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    if (process.platform === 'win32') app.setAppUserModelId('com.whaleonebot.desktop');
    Menu.setApplicationMenu(null);
    await startEmbeddedHub();

    ipcMain.handle('whale:open-device-window', (_ev, { peerId, title }) => openOrFocusDeviceWindow(peerId, title));
    ipcMain.handle('whale:open-verify-window', (_ev, verifyUrl) => openVerifyModalWindow(verifyUrl));
    ipcMain.handle('whale:focus-main-window', () => {
      if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); }
      return { ok: true };
    });
    ipcMain.handle('whale:get-desktop-info', () => ({
      version: app.getVersion(),
      platform: process.platform,
      daemonUrl,
      openWindows: 1 + deviceWindows.size
    }));

    createTray();
    mainWindow = createWindow('/', { isMain: true });
  });

  app.on('before-quit', async () => {
    isQuitting = true;
    if (daemon) {
      try { await daemon.stop(); } catch {}
      daemon = null;
    }
  });
}
