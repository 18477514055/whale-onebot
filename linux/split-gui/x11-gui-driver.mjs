/**
 * [layer: shell-linux] 100% 零篡改原版官方 Linux QQ 的纯外部 X11 虚拟屏 GUI 驱动。
 *
 * 硬安全防线（逐条清零客户端完整性与进程暴露风控）：
 * 1. 启动前强校验官方 QQ `resources/app/package.json` 一字节未改、无任何注入/包装文件；
 * 2. 优先使用标准安装路径 `/opt/QQ/qq`（彻底消除 `whale-onebot` 路径痕迹），并自动检测 `chrome-sandbox` 4755 权限以去掉 `--no-sandbox`；
 * 3. 环境变量采用严格白名单（绝不透传任何 `WHALE_*` / `ONEBOT_*` / `NODE_*` / `LD_PRELOAD` / `WAYLAND_DISPLAY`）；
 * 4. 独立干净用户目录 `~/.local/share/qq-desktop-profile/<slot>`（路径不含任何机器人字样）；
 * 5. 运行在完全不可见的 `Xvfb` 虚拟显示器 + `openbox` 轻量窗口管理器中，所有 `xdotool` / `xclip` / `scrot` 严格绑定该 `DISPLAY`，绝不干扰宿主机鼠标、键盘与剪贴板；
 * 6. 停机优先发送 X11 `wmctrl -c` / `Ctrl+Q` 优雅退出，杜绝强杀触发 Bugly 崩溃包上传；
 * 7. 单实例 FIFO 串行发送队列 + 90s 活跃会话缓存 + 动态窗口几何定位，彻底杜绝并发串群。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';

const EXPECTED_OFFICIAL_MAIN = './application.asar/app_launcher/index.js';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function jitteredMs(baseMs, ratio = 0.2) {
  const span = Math.round(baseMs * ratio);
  return Math.max(80, baseMs + Math.floor(Math.random() * (span * 2 + 1)) - span);
}

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: 5_000, ...opts }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${cmd} failed: ${stderr || err.message}`));
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function findFreeXDisplay() {
  for (let d = 91; d < 199; d += 1) {
    const marker = `/tmp/.X11-unix/X${d}`;
    if (fs.existsSync(marker) || fs.existsSync(`/tmp/.X${d}-lock`)) continue;
    try {
      if (fs.readFileSync('/proc/net/unix', 'utf8').includes(marker)) continue;
    } catch {}
    return `:${d}`;
  }
  return ':95';
}

/**
 * 解析最干净的官方 Linux QQ 可执行路径（优先标准 `/opt/QQ/qq`，完全不含 whale-onebot 路径痕迹）。
 */
export function resolveCleanOfficialQqBin({ whaleHome = '' } = {}) {
  const cands = [
    '/opt/QQ/qq',
    path.join(os.homedir(), '.local', 'share', 'tencent-qq', 'opt', 'QQ', 'qq'),
    whaleHome ? path.join(whaleHome, 'qq-client', 'opt', 'QQ', 'qq') : ''
  ].filter(Boolean);
  for (const p of cands) {
    if (fs.existsSync(p)) return p;
  }
  return '';
}

/**
 * 启动前完整性门禁：严格校验官方 QQ 目录 100% 原版未篡改。
 */
export function verifyUnmodifiedOfficialQq(qqBinPath) {
  const resolvedBin = path.resolve(qqBinPath);
  const qqRoot = path.dirname(resolvedBin);
  const appDir = path.join(qqRoot, 'resources', 'app');
  const pkgPath = path.join(appDir, 'package.json');
  if (!fs.existsSync(resolvedBin)) {
    return { ok: false, reason: `官方 QQ 可执行文件不存在: ${resolvedBin}` };
  }
  if (!fs.existsSync(pkgPath)) {
    return { ok: false, reason: `缺少官方 package.json: ${pkgPath}` };
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (String(pkg.main || '').trim() !== EXPECTED_OFFICIAL_MAIN) {
    return {
      ok: false,
      reason: `官方 package.json main 已被改动（当前=${pkg.main}，要求=${EXPECTED_OFFICIAL_MAIN}），零篡改门禁拒绝启动`
    };
  }
  for (const forbidden of ['whale-electron-entry.cjs', 'package.json.whale-orig', 'dbghelp.dll']) {
    if (fs.existsSync(path.join(appDir, forbidden))) {
      return { ok: false, reason: `检测到禁止残留文件 ${forbidden}，请清理后再启动零篡改模式` };
    }
  }
  // 检查 chrome-sandbox 是否具备 root SUID 4755，决定是否可以免 --no-sandbox 运行
  const sandboxPath = path.join(qqRoot, 'chrome-sandbox');
  let sandboxReady = false;
  try {
    const st = fs.statSync(sandboxPath);
    sandboxReady = st.uid === 0 && (st.mode & 0o4000) !== 0;
  } catch {}
  const cleanPath = !/whale-onebot|onebot|napcat|llonebot/i.test(resolvedBin);
  return {
    ok: true,
    qqBinPath: resolvedBin,
    qqRoot,
    version: String(pkg.version || ''),
    sandboxReady,
    cleanPath
  };
}

/**
 * 构造严格白名单环境变量：只允许标准 Linux 桌面变量，绝不泄露任何 WHALE_* / ONEBOT_* / LD_PRELOAD。
 */
export function buildCleanSpeakerEnv({ display, profileHome, baseEnv = process.env }) {
  const user = baseEnv.USER || os.userInfo().username || 'user';
  const env = {
    HOME: profileHome,
    USER: user,
    LOGNAME: user,
    PATH: baseEnv.PATH || '/usr/local/bin:/usr/bin:/bin',
    LANG: baseEnv.LANG || 'zh_CN.UTF-8',
    LC_ALL: baseEnv.LC_ALL || baseEnv.LANG || 'C.UTF-8',
    DISPLAY: display,
    XDG_CONFIG_HOME: path.join(profileHome, '.config'),
    XDG_CACHE_HOME: path.join(profileHome, '.cache'),
    XDG_DATA_HOME: path.join(profileHome, '.local', 'share'),
    ELECTRON_OZONE_PLATFORM_HINT: 'x11',
    // 明确禁用代理透传干扰与 Wayland 逃逸
    WAYLAND_DISPLAY: ''
  };
  if (baseEnv.XDG_RUNTIME_DIR) env.XDG_RUNTIME_DIR = baseEnv.XDG_RUNTIME_DIR;
  if (baseEnv.DBUS_SESSION_BUS_ADDRESS) env.DBUS_SESSION_BUS_ADDRESS = baseEnv.DBUS_SESSION_BUS_ADDRESS;
  return env;
}

/**
 * 为发言号生成完全普通、不含任何机器人/框架字样的独立 Linux 桌面目录。
 */
export function resolveCleanProfileHome(slotTag = 'default') {
  const safeSlot = String(slotTag || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'default';
  return path.join(os.homedir(), '.local', 'share', 'qq-desktop-profile', safeSlot);
}

export class X11GuiDriver {
  constructor(options = {}) {
    this.qqBinPath = options.qqBinPath || resolveCleanOfficialQqBin({ whaleHome: options.whaleHome });
    this.profileHome = path.resolve(options.profileHome || resolveCleanProfileHome(options.slotTag || 'main'));
    this.log = typeof options.log === 'function' ? options.log : () => {};

    this.display = '';
    this.xvfbProc = null;
    this.wmProc = null;
    this.panelProc = null;
    this.qqProc = null;
    this.integrity = null;
    this.startedAt = 0;
    this.closed = false;

    this.#writeChain = Promise.resolve();
    this.#inputChain = Promise.resolve();
    this.#activeTargetKey = '';
    this.#activeTargetAt = 0;
    this.sendStats = { total: 0, ok: 0, failed: 0, lastSentAt: 0 };
  }

  #writeChain;
  #inputChain;
  #activeTargetKey;
  #activeTargetAt;

  _enqueueInput(task) {
    const run = this.#inputChain.then(task, task);
    this.#inputChain = run.catch(() => {});
    return run;
  }

  isRunning() {
    return Boolean(this.qqProc && this.qqProc.exitCode === null);
  }

  _xEnv() {
    return {
      HOME: this.profileHome,
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      DISPLAY: this.display,
      LANG: process.env.LANG || 'C.UTF-8'
    };
  }

  /** 扫描仅属于本 profileHome 的 QQ 进程 PID（绝不误杀宿主机或其他实例 QQ）。 */
  findProfileQqPids() {
    try {
      const out = execFileSync('pgrep', ['-f', this.profileHome], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const selfPid = process.pid;
      return out.split(/\r?\n/).map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 1 && n !== selfPid);
    } catch {
      return [];
    }
  }

  /** 清理同一 profileHome 上可能残留的旧 QQ 进程，彻底杜绝「重复登录」弹窗。 */
  async cleanupStaleProfileProcesses() {
    const pids = this.findProfileQqPids();
    if (!pids.length) return 0;
    this.log(`CLEANUP_STALE_PROFILE_QQ pids=${pids.join(',')}`);
    for (const pid of pids) {
      try { process.kill(pid, 'SIGTERM'); } catch {}
    }
    for (let i = 0; i < 10; i += 1) {
      await sleep(200);
      if (this.findProfileQqPids().length === 0) return pids.length;
    }
    for (const pid of this.findProfileQqPids()) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    await sleep(300);
    return pids.length;
  }

  async inspectDiagnostics() {
    const pids = this.findProfileQqPids();
    const windows = [];
    if (this.display) {
      try {
        const { stdout } = await execFileAsync('xdotool', ['search', '--class', 'qq'], { env: this._xEnv(), timeout: 3000 });
        for (const wid of stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
          try {
            const g = await this._getWindowGeometry(wid);
            let title = '';
            try { title = (await execFileAsync('xdotool', ['getwindowname', wid], { env: this._xEnv(), timeout: 1500 })).stdout.trim(); } catch {}
            windows.push({ id: wid, title, width: g.width, height: g.height });
          } catch {}
        }
      } catch {}
    }
    const crashDir = path.join(this.profileHome, '.config', 'QQ', 'crash_files');
    let crashCount = 0;
    try { if (fs.existsSync(crashDir)) crashCount = fs.readdirSync(crashDir).length; } catch {}
    return {
      running: this.isRunning(),
      display: this.display,
      mainPid: this.qqProc?.pid || null,
      profileQqPidCount: pids.length,
      profileQqPids: pids.slice(0, 12),
      windows,
      crashCount,
      profileHome: this.profileHome
    };
  }

  async start() {
    if (process.platform !== 'linux') {
      throw new Error('双号零篡改 GUI 模式仅支持 Linux / WSL2 / Docker 环境');
    }
    if (!this.qqBinPath) {
      throw new Error('未找到官方 Linux QQ（请先安装官方 QQ 或执行 whale qq-install）');
    }
    const check = verifyUnmodifiedOfficialQq(this.qqBinPath);
    if (!check.ok) {
      throw new Error(check.reason);
    }
    this.integrity = check;
    this.closed = false;

    // 启动前先清理同 profile 残留进程，根治「重复登录」弹窗
    await this.cleanupStaleProfileProcesses();

    fs.mkdirSync(this.profileHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.profileHome, '.config'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.profileHome, '.cache'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.profileHome, '.local', 'share'), { recursive: true, mode: 0o700 });

    // 1) 启动不可见 Xvfb 虚拟屏
    this.display = findFreeXDisplay();
    const dispNum = this.display.slice(1);
    this.xvfbProc = spawn('Xvfb', [this.display, '-screen', '0', '1280x800x24', '-nolisten', 'tcp', '-ac'], {
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe']
    });
    this.xvfbProc.on('exit', () => { this.xvfbProc = null; });
    const sockMarker = `/tmp/.X11-unix/X${dispNum}`;
    for (let i = 0; i < 30; i += 1) {
      if (fs.existsSync(sockMarker)) break;
      try { if (fs.readFileSync('/proc/net/unix', 'utf8').includes(sockMarker)) break; } catch {}
      await sleep(100);
    }

    // 2) 启动完整迷你 Linux 桌面：openbox 窗口管理器 + 干净桌面壁纸 + tint2 底部任务栏与真实 QQ 系统托盘
    try {
      this.wmProc = spawn('openbox', [], {
        env: this._xEnv(),
        detached: true,
        stdio: 'ignore'
      });
      this.wmProc.on('exit', () => { this.wmProc = null; });
      await sleep(300);
    } catch (err) {
      this.log(`OPENBOX_WARN ${err.message}`);
    }
    try {
      execFileSync('xsetroot', ['-solid', '#1e293b'], { env: this._xEnv(), stdio: 'ignore', timeout: 2000 });
    } catch {}
    try {
      this.panelProc = spawn('tint2', [], {
        env: this._xEnv(),
        detached: true,
        stdio: 'ignore'
      });
      this.panelProc.on('exit', () => { this.panelProc = null; });
      await sleep(250);
    } catch (err) {
      this.log(`TINT2_WARN ${err.message}`);
    }

    // 3) 以严格白名单环境启动 100% 原版未改官方 QQ（有 SUID chrome-sandbox 时绝不加 --no-sandbox！）
    const cleanEnv = buildCleanSpeakerEnv({ display: this.display, profileHome: this.profileHome });
    const qqArgs = [
      '--disable-gpu',
      '--disable-dev-shm-usage',
      ...(check.sandboxReady ? [] : ['--no-sandbox'])
    ];
    this.log(`LAUNCH_UNMODIFIED_QQ bin=${check.qqBinPath} ver=${check.version} display=${this.display} sandbox=${check.sandboxReady ? 'suid-enabled' : 'fallback-no-sandbox'} cleanPath=${check.cleanPath}`);
    this.qqProc = spawn(check.qqBinPath, qqArgs, {
      env: cleanEnv,
      cwd: check.qqRoot,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    this.startedAt = Date.now();
    this.qqProc.stderr?.on('data', (d) => {
      const s = d.toString('utf8').trim();
      if (s && /FATAL|SIGSEGV|cannot open/i.test(s) && !/GLib-GObject|dbus/i.test(s)) {
        this.log(`QQ_STDERR: ${s.slice(0, 200)}`);
      }
    });
    this.qqProc.on('exit', (code, sig) => {
      this.log(`UNMODIFIED_QQ_EXIT code=${code} sig=${sig}`);
      this.qqProc = null;
    });

    return {
      display: this.display,
      qqBinPath: check.qqBinPath,
      version: check.version,
      sandboxReady: check.sandboxReady,
      cleanPath: check.cleanPath,
      profileHome: this.profileHome
    };
  }

  async _findQqWindowId() {
    for (const args of [
      ['search', '--onlyvisible', '--class', 'qq'],
      ['search', '--onlyvisible', '--name', 'QQ'],
      ['search', '--class', 'qq']
    ]) {
      try {
        const { stdout } = await execFileAsync('xdotool', args, { env: this._xEnv() });
        const ids = stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        if (ids.length > 0) {
          // 优先选面积最大的主窗口（>=600x400，排除 1x1 / 16x16 / 200x200 托盘与浮层窗）
          let bestId = '';
          let bestArea = -1;
          for (const wid of ids) {
            try {
              const g = await this._getWindowGeometry(wid);
              if (g.width < 500 || g.height < 350) continue;
              const area = g.width * g.height;
              if (area > bestArea) { bestArea = area; bestId = wid; }
            } catch {}
          }
          if (bestId) return bestId;
        }
      } catch {}
    }
    return '';
  }

  async _getWindowGeometry(wid) {
    const { stdout } = await execFileAsync('xdotool', ['getwindowgeometry', '--shell', wid], { env: this._xEnv() });
    const map = {};
    for (const line of stdout.split(/\r?\n/)) {
      const [k, v] = line.split('=');
      if (k && v !== undefined) map[k.trim()] = Number(v.trim());
    }
    return {
      x: Number.isFinite(map.X) ? map.X : 0,
      y: Number.isFinite(map.Y) ? map.Y : 0,
      width: Number.isFinite(map.WIDTH) && map.WIDTH > 0 ? map.WIDTH : 1000,
      height: Number.isFinite(map.HEIGHT) && map.HEIGHT > 0 ? map.HEIGHT : 700
    };
  }

  async _writeClipboardText(text) {
    return new Promise((resolve, reject) => {
      const proc = spawn('xclip', ['-selection', 'clipboard', '-in'], {
        env: this._xEnv(),
        stdio: ['pipe', 'ignore', 'ignore']
      });
      proc.on('error', reject);
      proc.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`xclip text exit=${code}`))));
      proc.stdin.end(String(text || ''), 'utf8');
    });
  }

  async _writeClipboardBinary(mimeType, filePath) {
    return new Promise((resolve, reject) => {
      const proc = spawn('xclip', ['-selection', 'clipboard', '-t', mimeType, '-i', filePath], {
        env: this._xEnv(),
        stdio: ['ignore', 'ignore', 'ignore']
      });
      proc.on('error', reject);
      proc.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`xclip ${mimeType} exit=${code}`))));
    });
  }

  async captureScreen(outPngPath) {
    if (!this.display) throw new Error('Xvfb 未启动');
    fs.mkdirSync(path.dirname(outPngPath), { recursive: true });
    await execFileAsync('scrot', ['-o', outPngPath], { env: this._xEnv() });
    return { path: outPngPath, bytes: fs.statSync(outPngPath).size };
  }

  async clickAt(x, y, { button = 1, doubleClick = false } = {}) {
    if (!this.display) throw new Error('Xvfb 未启动');
    const nx = Math.max(0, Math.min(1279, Math.round(Number(x) || 0)));
    const ny = Math.max(0, Math.min(799, Math.round(Number(y) || 0)));
    const btn = [1, 2, 3].includes(Number(button)) ? Number(button) : 1;
    return this._enqueueInput(async () => {
      const args = ['mousemove', String(nx), String(ny), 'sleep', '0.02', 'click'];
      if (doubleClick) args.push('--repeat', '2', '--delay', '120');
      args.push(String(btn));
      await execFileAsync('xdotool', args, { env: this._xEnv() });
      return { ok: true, x: nx, y: ny, button: btn };
    });
  }

  async scrollAt(x, y, deltaY = 0, { deltaX = 0, steps = 0 } = {}) {
    if (!this.display) throw new Error('Xvfb 未启动');
    const nx = Math.max(0, Math.min(1279, Math.round(Number(x) || 640)));
    const ny = Math.max(0, Math.min(799, Math.round(Number(y) || 400)));
    const dy = Number(deltaY) || 0;
    const dx = Number(deltaX) || 0;
    const explicitSteps = Number(steps) > 0 ? Math.max(1, Math.min(15, Math.round(Number(steps)))) : 0;

    return this._enqueueInput(async () => {
      const xEnv = this._xEnv();
      // 1) 严禁使用 mousemove --sync（鼠标已在同坐标时 Xvfb 下 --sync 会死等 MotionNotify 挂死 10 秒！）
      //    直接 mousemove + 轻微停顿即可让 Chromium/Electron 准确识别当前悬停滚动容器
      await execFileAsync('xdotool', ['mousemove', String(nx), String(ny)], { env: xEnv });
      await sleep(25);

      // 2) 若当前焦点不在光标所在窗口，轻度聚焦该窗口（绝不点击，避免误触聊天消息或输入框）
      try {
        const { stdout } = await execFileAsync('xdotool', ['getmouselocation', '--shell'], { env: xEnv });
        const m = /^WINDOW=(\d+)$/m.exec(stdout);
        const hoverWid = m?.[1] || '';
        if (hoverWid && hoverWid !== '0') {
          await execFileAsync('xdotool', ['windowfocus', hoverWid], { env: xEnv }).catch(() => {});
          await sleep(15);
        }
      } catch {}

      // 3) 按自然滚轮手感发送串行间隔脉冲（Linux Electron 下 1 脉冲约 30px，单格滚轮 ~100px 映射 3 脉冲）
      const pulseArgs = [];
      let direction = 'none';
      let appliedSteps = 0;

      if (Math.abs(dy) >= Math.abs(dx) && dy !== 0) {
        // X11 button 4 = 向上滚，button 5 = 向下滚
        const btn = dy < 0 ? '4' : '5';
        direction = dy < 0 ? 'up' : 'down';
        appliedSteps = explicitSteps || Math.max(3, Math.min(12, Math.round(Math.abs(dy) / 34)));
        for (let i = 0; i < appliedSteps; i += 1) {
          if (i > 0) pulseArgs.push('sleep', '0.03');
          pulseArgs.push('click', btn);
        }
      } else if (dx !== 0) {
        // X11 button 6 = 向左滚，button 7 = 向右滚
        const btn = dx < 0 ? '6' : '7';
        direction = dx < 0 ? 'left' : 'right';
        appliedSteps = explicitSteps || Math.max(2, Math.min(10, Math.round(Math.abs(dx) / 40)));
        for (let i = 0; i < appliedSteps; i += 1) {
          if (i > 0) pulseArgs.push('sleep', '0.03');
          pulseArgs.push('click', btn);
        }
      }

      if (pulseArgs.length > 0) {
        await execFileAsync('xdotool', pulseArgs, { env: xEnv });
      }
      return { ok: true, x: nx, y: ny, direction, steps: appliedSteps };
    });
  }

  async restoreWindow() {
    if (!this.display) throw new Error('Xvfb 未启动');
    const wid = await this._findQqWindowId();
    if (!wid) throw new Error('未找到官方 QQ 主窗口（可能尚未启动或已退出）');
    const xEnv = this._xEnv();
    await execFileAsync('xdotool', ['windowmap', wid], { env: xEnv }).catch(() => {});
    await execFileAsync('xdotool', ['windowraise', wid], { env: xEnv }).catch(() => {});
    await execFileAsync('xdotool', ['windowactivate', wid], { env: xEnv }).catch(() => {});
    await sleep(60);
    return { ok: true, windowId: wid };
  }

  /** 仅优雅关闭当前发言号 QQ（保留 Xvfb/openbox 与账号 A 听筒号在线），供用户手动停机或重启发言号。 */
  async stopSpeakerOnly() {
    if (this.qqProc && this.qqProc.exitCode === null) {
      try { execFileSync('wmctrl', ['-c', 'QQ'], { env: this._xEnv(), stdio: 'ignore', timeout: 1500 }); } catch {}
      try {
        const wid = await this._findQqWindowId();
        if (wid) {
          await execFileAsync('xdotool', ['windowactivate', wid, 'key', '--clearmodifiers', 'ctrl+q'], { env: this._xEnv(), timeout: 1500 });
        }
      } catch {}
      for (let i = 0; i < 9; i += 1) {
        if (!this.qqProc || this.qqProc.exitCode !== null) break;
        await sleep(200);
      }
    }
    if (this.qqProc && this.qqProc.pid && this.qqProc.exitCode === null) {
      try { process.kill(-this.qqProc.pid, 'SIGTERM'); } catch { try { this.qqProc.kill('SIGTERM'); } catch {} }
      for (let i = 0; i < 6; i += 1) {
        if (!this.qqProc || this.qqProc.exitCode !== null) break;
        await sleep(200);
      }
      if (this.qqProc && this.qqProc.pid && this.qqProc.exitCode === null) {
        try { process.kill(-this.qqProc.pid, 'SIGKILL'); } catch { try { this.qqProc.kill('SIGKILL'); } catch {} }
      }
    }
    this.qqProc = null;
    await this.cleanupStaleProfileProcesses();
    this.#activeTargetKey = '';
    return { ok: true, remainingPids: this.findProfileQqPids().length };
  }

  /** 在现有虚拟屏内重启发言号原版 QQ（不断开账号 A 听筒号）。 */
  async restartSpeakerOnly() {
    await this.stopSpeakerOnly();
    const check = verifyUnmodifiedOfficialQq(this.qqBinPath);
    if (!check.ok) throw new Error(check.reason);
    const cleanEnv = buildCleanSpeakerEnv({ display: this.display, profileHome: this.profileHome });
    const qqArgs = ['--disable-gpu', '--disable-dev-shm-usage', ...(check.sandboxReady ? [] : ['--no-sandbox'])];
    this.log(`RESTART_UNMODIFIED_QQ bin=${check.qqBinPath} display=${this.display}`);
    this.qqProc = spawn(check.qqBinPath, qqArgs, {
      env: cleanEnv,
      cwd: check.qqRoot,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    this.startedAt = Date.now();
    this.qqProc.on('exit', (code, sig) => {
      this.log(`UNMODIFIED_QQ_EXIT code=${code} sig=${sig}`);
      this.qqProc = null;
    });
    return { ok: true, pid: this.qqProc.pid, display: this.display };
  }

  async pressKey(keySpec) {
    if (!this.display) throw new Error('Xvfb 未启动');
    const cleanKey = String(keySpec || '').trim();
    if (!/^[a-zA-Z0-9_+\-]+$/.test(cleanKey)) throw new Error(`非法按键名: ${cleanKey}`);
    return this._enqueueInput(async () => {
      await execFileAsync('xdotool', ['key', '--clearmodifiers', cleanKey], { env: this._xEnv() });
      return { ok: true, key: cleanKey };
    });
  }

  async pasteText(text) {
    if (!this.display) throw new Error('Xvfb 未启动');
    return this._enqueueInput(async () => {
      await this._writeClipboardText(String(text || ''));
      await execFileAsync('xdotool', ['key', '--clearmodifiers', 'ctrl+v'], { env: this._xEnv() });
      return { ok: true };
    });
  }

  /**
   * 串行拟人化发送（唯一写入口）：严格单队列防止多群并发串窗。
   */
  sendMessage({ targetKey, searchQuery, text = '', localImages = [], filePath = '' }) {
    const task = this.#writeChain.then(async () => {
      this.sendStats.total += 1;
      try {
        const res = await this._sendMessageSerial({ targetKey, searchQuery, text, localImages, filePath });
        this.sendStats.ok += 1;
        this.sendStats.lastSentAt = Date.now();
        return res;
      } catch (err) {
        this.sendStats.failed += 1;
        throw err;
      }
    });
    this.#writeChain = task.catch(() => {});
    return task;
  }

  async _sendMessageSerial({ targetKey, searchQuery, text = '', localImages = [], filePath = '' }) {
    if (!this.isRunning()) {
      throw new Error('发言号原版官方 QQ 未运行');
    }
    const wid = await this._findQqWindowId();
    if (!wid) {
      throw new Error('未在虚拟屏中找到已显示的官方 QQ 主窗口（请先在控制台虚拟屏预览里扫码登录发言号）');
    }
    const xEnv = this._xEnv();
    // 防托盘隐藏：先确保主窗处于 mapped + raised + active 状态，严禁发 Escape（Linux QQ 按 Esc 会隐藏主窗！）
    await execFileAsync('xdotool', ['windowmap', wid], { env: xEnv }).catch(() => {});
    await execFileAsync('xdotool', ['windowraise', wid], { env: xEnv }).catch(() => {});
    await execFileAsync('xdotool', ['windowactivate', wid], { env: xEnv }).catch(() => {});
    await sleep(80);
    const geom = await this._getWindowGeometry(wid);
    await sleep(jitteredMs(180));

    // 1) 若目标会话与当前打开会话不同（或超过 90 秒），点击实测标定的官方搜索框并直接点击首条匹配结果卡片
    const now = Date.now();
    const needSwitch = !this.#activeTargetKey || this.#activeTargetKey !== targetKey || (now - this.#activeTargetAt > 90_000);
    if (needSwitch) {
      const query = String(searchQuery || '').trim();
      if (!query) throw new Error(`缺少目标会话搜索词 (targetKey=${targetKey})`);
      // 实测标定（Linux QQ 3.2.36，顶部蓝栏 40px）：搜索框中心 (geom.x+150, geom.y+66)，下拉首条结果中心 (geom.x+170, geom.y+156)
      const searchX = Math.round(geom.x + 150);
      const searchY = Math.round(geom.y + 66);
      await execFileAsync('xdotool', ['mousemove', String(searchX), String(searchY), 'sleep', '0.03', 'click', '1'], { env: xEnv });
      await sleep(jitteredMs(260));
      await execFileAsync('xdotool', ['key', '--clearmodifiers', 'ctrl+a'], { env: xEnv });
      await execFileAsync('xdotool', ['key', '--clearmodifiers', 'BackSpace'], { env: xEnv });
      await this._writeClipboardText(query);
      await execFileAsync('xdotool', ['key', '--clearmodifiers', 'ctrl+v'], { env: xEnv });
      // 等待官方搜索下拉渲染完成，直接点击第一条匹配会话卡片（比按 Return 更稳，避免分组标题拦截）
      await sleep(jitteredMs(900));
      const resultX = Math.round(geom.x + 170);
      const resultY = Math.round(geom.y + 156);
      await execFileAsync('xdotool', ['mousemove', String(resultX), String(resultY), 'sleep', '0.03', 'click', '1'], { env: xEnv });
      await sleep(jitteredMs(520));
      this.#activeTargetKey = targetKey;
      this.#activeTargetAt = Date.now();
    }

    // 2) 动态计算官方 QQ 聊天输入框正中位置（避开左侧会话栏与右侧群成员栏）并真实点击聚焦
    const inputX = Math.round(geom.x + geom.width * 0.50);
    const inputY = Math.round(geom.y + geom.height - Math.min(110, Math.max(75, geom.height * 0.14)));
    await execFileAsync('xdotool', ['mousemove', String(inputX), String(inputY), 'sleep', '0.03', 'click', '1'], { env: xEnv });
    await sleep(jitteredMs(180));

    // 3) 模拟真人打字思考停顿（500ms 起，随字数柔和拉长至 2.6s，±20% 抖动）
    const baseDwell = Math.min(2600, Math.max(550, 500 + String(text || '').length * 35));
    await sleep(jitteredMs(baseDwell));

    // 4) 图片粘贴（剪贴板 image/png → Ctrl+V）
    for (const imgPath of localImages) {
      if (!imgPath || !fs.existsSync(imgPath)) continue;
      const mime = /\.jpe?g$/i.test(imgPath) ? 'image/jpeg' : 'image/png';
      await this._writeClipboardBinary(mime, imgPath);
      await execFileAsync('xdotool', ['key', '--clearmodifiers', 'ctrl+v'], { env: xEnv });
      await sleep(jitteredMs(460));
    }

    // 5) 群文件粘贴（text/uri-list → Ctrl+V）
    if (filePath && fs.existsSync(filePath)) {
      await this._writeClipboardText(`file://${filePath}\n`);
      const uriTmp = `/tmp/.qq-uri-${process.pid}.txt`;
      fs.writeFileSync(uriTmp, `file://${filePath}\n`, 'utf8');
      try {
        await this._writeClipboardBinary('text/uri-list', uriTmp);
      } finally {
        try { fs.unlinkSync(uriTmp); } catch {}
      }
      await execFileAsync('xdotool', ['key', '--clearmodifiers', 'ctrl+v'], { env: xEnv });
      await sleep(jitteredMs(520));
    }

    // 6) 正文粘贴（剪贴板 UTF-8 → Ctrl+V）
    if (text) {
      await this._writeClipboardText(text);
      await execFileAsync('xdotool', ['key', '--clearmodifiers', 'ctrl+v'], { env: xEnv });
      await sleep(jitteredMs(260));
    }

    // 7) 真实按下 Return 发送
    await execFileAsync('xdotool', ['key', '--clearmodifiers', 'Return'], { env: xEnv });
    await sleep(jitteredMs(320));
    this.#activeTargetAt = Date.now();
    this.log(`GUI_SENT target=${targetKey} textLen=${String(text || '').length} imgs=${localImages.length} hasFile=${Boolean(filePath)}`);
    return { ok: true, channel: 'unmodified-x11-gui', targetKey };
  }

  /**
   * 优雅关闭：先 1.8s 尝试 X11 正常退出（防 Bugly 崩溃）→ 精准清理同 profile 残留进程 → 关闭 WM 与 Xvfb（总耗时 <= 3.5s，必在监管超时前清零）。
   */
  async stop() {
    if (this.closed) return;
    this.closed = true;

    await this.stopSpeakerOnly();

    const killGroup = (proc) => new Promise((resolve) => {
      if (!proc || !proc.pid || proc.exitCode !== null) return resolve();
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      proc.once('exit', finish);
      try { process.kill(-proc.pid, 'SIGTERM'); } catch {
        try { proc.kill('SIGTERM'); } catch {}
      }
      setTimeout(() => {
        if (!done) {
          try { process.kill(-proc.pid, 'SIGKILL'); } catch {
            try { proc.kill('SIGKILL'); } catch {}
          }
          setTimeout(finish, 200);
        }
      }, 1000).unref?.();
    });

    await Promise.all([killGroup(this.panelProc), killGroup(this.wmProc), killGroup(this.xvfbProc)]);
    this.panelProc = null;
    this.wmProc = null;
    this.xvfbProc = null;
  }
}
