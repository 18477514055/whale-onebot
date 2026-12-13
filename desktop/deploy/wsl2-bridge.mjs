/**
 * [layer: shell-desktop] Windows -> 本机 WSL 2 全自动免配对托管桥（M4-Q3）。
 *
 * 职责：
 * - 自动解析 `wsl.exe -l -v`（正确处理 UTF-16LE 输出与 BOM），识别全部已安装 WSL 2 发行版；
 * - 未安装 WSL 2 时返回标准化一键安装指引命令（`wsl --install -d Debian`）；
 * - 自动在选定发行版的 Linux 原生 ext4（`~/.local/share/whale-onebot`）中启动 `host-daemon.mjs`
 *   （监听 `127.0.0.1:41919`，避免与 Windows 桌面主控 Hub `41909` 冲突），免配对直接走本机回环操控；
 * - 支持状态探活、日志查看与桌面端退出时的优雅停机。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

export const DEFAULT_WSL_DAEMON_PORT = 41919;
export const DEFAULT_WSL_P2P_PORT = 41988;

/** 将 Windows 路径（如 <repo>）转为 WSL 路径（<repo>）。 */
export function winToWslPath(winPath) {
  const norm = String(winPath || '').replace(/\\/g, '/');
  const m = norm.match(/^([A-Za-z]):\/(.*)$/);
  if (!m) return norm;
  return `/mnt/${m[1].toLowerCase()}/${m[2]}`;
}

/** 解析 `wsl -l -v` 原始二进制输出（兼容 UTF-16LE 与 UTF-8）。 */
export function parseWslListOutput(rawBufferOrStr) {
  let text;
  if (Buffer.isBuffer(rawBufferOrStr)) {
    // Windows wsl.exe 默认输出 UTF-16LE（每隔一个字节为 0x00）
    let nullBytes = 0;
    const sample = Math.min(rawBufferOrStr.length, 120);
    for (let i = 1; i < sample; i += 2) {
      if (rawBufferOrStr[i] === 0) nullBytes++;
    }
    text = nullBytes > sample / 6
      ? rawBufferOrStr.toString('utf16le')
      : rawBufferOrStr.toString('utf8');
  } else {
    text = String(rawBufferOrStr || '');
  }
  text = text.replace(/^\uFEFF/, '').replace(/\0/g, '');
  const distros = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^NAME\s+STATE\s+VERSION/i.test(line)) continue;
    const isDefault = line.startsWith('*');
    const cleaned = line.replace(/^\*\s*/, '').trim();
    const m = cleaned.match(/^(.+?)\s{2,}(Running|Stopped|Installing|Converting)\s+(\d+)$/i)
      || cleaned.match(/^(\S+)\s+(Running|Stopped|Installing|Converting)\s+(\d+)$/i);
    if (!m) continue;
    distros.push({
      name: m[1].trim(),
      state: m[2].trim(),
      version: Number(m[3]),
      isDefault
    });
  }
  return distros;
}

export function detectWslEnvironment() {
  if (process.platform !== 'win32') {
    return {
      supportedHost: false,
      wslInstalled: false,
      distros: [],
      wsl2Distros: [],
      recommendedDistro: '',
      installCommand: ''
    };
  }
  try {
    const raw = execFileSync('wsl.exe', ['-l', '-v'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 6000 });
    const distros = parseWslListOutput(raw);
    const wsl2Distros = distros.filter((d) => d.version === 2);
    const preferred = wsl2Distros.find((d) => d.isDefault)
      || wsl2Distros.find((d) => /debian|ubuntu/i.test(d.name))
      || wsl2Distros[0]
      || null;
    return {
      supportedHost: true,
      wslInstalled: true,
      distros,
      wsl2Distros,
      recommendedDistro: preferred?.name || '',
      installCommand: wsl2Distros.length ? '' : 'wsl --install -d Debian'
    };
  } catch (err) {
    return {
      supportedHost: true,
      wslInstalled: false,
      error: err?.message || 'wsl.exe not available',
      distros: [],
      wsl2Distros: [],
      recommendedDistro: '',
      installCommand: 'wsl --install -d Debian'
    };
  }
}

function httpGetJson(url, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
  });
}

function httpPostJson(url, payload = {}, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request(url, {
      method: 'POST',
      timeout: timeoutMs,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch {
          resolve({ status: res.statusCode, data: null });
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.write(body);
    req.end();
  });
}

export class Wsl2Bridge {
  constructor({ repoRoot, port = DEFAULT_WSL_DAEMON_PORT, p2pPort = DEFAULT_WSL_P2P_PORT } = {}) {
    this.repoRoot = path.resolve(repoRoot);
    this.port = port;
    this.p2pPort = p2pPort;
    this.child = null;
    this.activeDistro = '';
    this.logs = [];
    this.lastError = '';
  }

  baseUrl() {
    return `http://127.0.0.1:${this.port}`;
  }

  _appendLog(chunk) {
    const lines = String(chunk || '').split(/\r?\n/).filter(Boolean);
    for (const l of lines) {
      this.logs.push(l);
      if (this.logs.length > 200) this.logs.shift();
    }
  }

  async probeHealth() {
    try {
      const res = await httpGetJson(`${this.baseUrl()}/api/host/info`, 1800);
      if (res.status === 200 && res.data?.ok) {
        return { online: true, info: res.data };
      }
    } catch {}
    return { online: false, info: null };
  }

  async startAndEnsure({ distro, whaleHome = '$HOME/.local/share/whale-onebot' } = {}) {
    const env = detectWslEnvironment();
    if (!env.supportedHost) throw new Error('WSL 2 托管仅在 Windows 宿主机上可用');
    const targetDistro = distro || env.recommendedDistro;
    if (!targetDistro) {
      throw new Error('未检测到可用的 WSL 2 发行版，请先在管理员终端执行：wsl --install -d Debian');
    }

    // 若已在 WSL 2 中运行，直接复用（免重复拉起）
    const existing = await this.probeHealth();
    if (existing.online) {
      this.activeDistro = targetDistro;
      return {
        ok: true,
        alreadyRunning: true,
        distro: targetDistro,
        url: this.baseUrl(),
        info: existing.info
      };
    }

    const wslRepo = winToWslPath(this.repoRoot);
    const bundledNodeWin = path.join(this.repoRoot, '.tools', 'node-v24.20.0-linux-x64', 'bin', 'node');
    const daemonScriptWsl = `${wslRepo}/linux/daemon/host-daemon.mjs`;
    // 智能选择 Linux Node：优先开发仓 .tools → 已安装用户运行核 → /opt/whale-onebot → 系统 PATH
    const pickNodeCmd = fs.existsSync(bundledNodeWin)
      ? `"${wslRepo}/.tools/node-v24.20.0-linux-x64/bin/node"`
      : 'NODE_BIN=""; for c in "$HOME/.local/share/whale-onebot/runtime/bin/node" "$HOME/.local/share/whale-onebot/app/runtime/bin/node" "/opt/whale-onebot/runtime/bin/node" "$(command -v node || true)"; do if [ -n "$c" ] && [ -x "$c" ]; then NODE_BIN="$c"; break; fi; done; if [ -z "$NODE_BIN" ]; then echo "NO_LINUX_NODE_FOUND" >&2; exit 127; fi; exec "$NODE_BIN"';

    const wslArgs = fs.existsSync(bundledNodeWin)
      ? [
        '-d', targetDistro, '--',
        '/usr/bin/env',
        'WHALE_RUNTIME=linux',
        ...(whaleHome && !whaleHome.includes('$') ? [`WHALE_HOME=${whaleHome}`] : []),
        `${wslRepo}/.tools/node-v24.20.0-linux-x64/bin/node`,
        daemonScriptWsl,
        '--host', '127.0.0.1',
        '--port', String(this.port),
        '--p2p-port', String(this.p2pPort)
      ]
      : [
        '-d', targetDistro, '--',
        '/bin/bash', '-lc',
        `export WHALE_RUNTIME=linux; ${whaleHome && !whaleHome.includes('$') ? `export WHALE_HOME=${JSON.stringify(whaleHome)};` : ''} ${pickNodeCmd} ${JSON.stringify(daemonScriptWsl)} --host 127.0.0.1 --port ${this.port} --p2p-port ${this.p2pPort}`
      ];

    this.lastError = '';
    this.activeDistro = targetDistro;
    this.child = spawn('wsl.exe', wslArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.child.stdout?.on('data', (d) => this._appendLog(d.toString('utf8')));
    this.child.stderr?.on('data', (d) => this._appendLog(d.toString('utf8')));
    this.child.on('exit', (code) => {
      this._appendLog(`[wsl2-bridge] daemon exited code=${code}`);
      if (code && code !== 0) this.lastError = `WSL2 daemon exited code=${code}`;
      this.child = null;
    });

    // 等待 WSL 2 内 Daemon 就绪（最多 10 秒）
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const check = await this.probeHealth();
      if (check.online) {
        return {
          ok: true,
          alreadyRunning: false,
          distro: targetDistro,
          url: this.baseUrl(),
          info: check.info
        };
      }
      if (!this.child) break;
    }
    throw new Error(`WSL 2 (${targetDistro}) 守护进程启动超时：${this.lastError || this.logs.slice(-4).join(' | ')}`);
  }

  async stop({ distro, terminateDistro = false } = {}) {
    const env = detectWslEnvironment();
    const targetDistro = distro || this.activeDistro || env.recommendedDistro || '';

    // 1) 优先通过回环接口通知 WSL2 宿主管家优雅停掉全部机器人（含官方拟人模式 Xvfb/QQ）后自退出
    try {
      const h = await this.probeHealth();
      if (h.online) {
        await httpPostJson(`${this.baseUrl()}/api/host/shutdown`, { reason: 'console-wsl2-stop' }, 5000).catch(() => {});
        for (let i = 0; i < 16; i += 1) {
          await new Promise((r) => setTimeout(r, 250));
          const again = await this.probeHealth();
          if (!again.online) break;
        }
      }
    } catch {}

    // 2) 若仍由当前进程持有子句柄则补发信号清理
    if (this.child && this.child.exitCode === null) {
      try { this.child.kill('SIGTERM'); } catch {}
      await new Promise((r) => setTimeout(r, 300));
      if (this.child && this.child.exitCode === null) {
        try { this.child.kill('SIGKILL'); } catch {}
      }
      this.child = null;
    }

    // 3) 若系外部/systemd 拉起的同端口守护进程仍在监听，补发 TERM 精准停止该端口守护进程
    if (process.platform === 'win32' && targetDistro) {
      try {
        const still = await this.probeHealth();
        if (still.online) {
          execFileSync('wsl.exe', [
            '-d', targetDistro, '--',
            '/bin/bash', '-lc',
            `systemctl --user stop whale-onebot.service 2>/dev/null || true; pkill -TERM -f "host-daemon\\.mjs.*--port ${this.port}" 2>/dev/null || true`
          ], { stdio: 'ignore', timeout: 8000, windowsHide: true });
          await new Promise((r) => setTimeout(r, 800));
        }
      } catch {}

      // 4) 若用户显式选择「彻底关闭 WSL 2 虚拟机」，执行 wsl --terminate 释放内存
      if (terminateDistro) {
        try {
          execFileSync('wsl.exe', ['--terminate', targetDistro], { stdio: 'ignore', timeout: 10000, windowsHide: true });
        } catch {}
      }
    }

    const after = await this.probeHealth();
    return {
      ok: true,
      stopped: !after.online,
      online: after.online,
      distro: targetDistro,
      terminated: Boolean(terminateDistro)
    };
  }

  status() {
    return {
      activeDistro: this.activeDistro,
      port: this.port,
      p2pPort: this.p2pPort,
      managedPid: this.child?.pid || null,
      lastError: this.lastError,
      recentLogs: this.logs.slice(-30)
    };
  }
}
