/**
 * [layer: shell-linux] Linux 网络代理/TUN 检测、5 项开机自检（whale doctor）与 systemd 服务生成器。
 *
 * ★ 保活层有意分叉声明（D292 / 2026-12-02 35 题对齐结论 6 / P4-6）：
 *   PC/Linux 保活走本模块的 systemd --user（Restart=always + loginctl enable-linger）与宿主管家进程监管，
 *   与 Android 手机端受省电/Doze 约束的 keepalive-config.mjs 有意分叉，请勿强行统一。
 *
 * 设计对齐需求报告 L10 / L13 / L14：
 * - 通过 /proc/net/route、网络接口名（tun/utun/wg/tailscale/singbox/mihomo）与代理环境变量识别代理/TUN/Tailscale；
 * - 5 项健康自检：systemd 状态、loginctl enable-linger、ext4/WAL 与磁盘空间、直连/代理网络、运行核完整性；
 * - 生成并安装标准 systemd --user 单元（以及可选系统级 unit 模板）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { findInstalledQqAppDir } from './qq-client.mjs';

function execTextSafe(cmd, args = []) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 4000 }).trim();
  } catch {
    return '';
  }
}

export function detectLinuxNetwork() {
  const ifaces = os.networkInterfaces();
  const names = Object.keys(ifaces);
  const lanIps = [];
  const ipv6Ips = [];
  const tunnelIfaces = [];
  let tailscaleIp = '';

  for (const [name, list] of Object.entries(ifaces)) {
    const low = name.toLowerCase();
    const isTun = /^(tun|tap|utun|wg|tailscale|clash|mihomo|singbox|meta|ppp|zt)/i.test(low);
    if (isTun) tunnelIfaces.push(name);
    for (const item of list || []) {
      if (item.internal) continue;
      if (item.family === 'IPv4') {
        if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(item.address) || low.includes('tailscale')) {
          if (!tailscaleIp) tailscaleIp = item.address;
        }
        if (!isTun) lanIps.push(item.address);
      } else if (item.family === 'IPv6' && !item.address.startsWith('fe80:')) {
        ipv6Ips.push(item.address);
      }
    }
  }

  // 解析 /proc/net/route 判断默认路由出口网卡
  let defaultRouteIface = '';
  if (process.platform === 'linux' && fs.existsSync('/proc/net/route')) {
    try {
      const lines = fs.readFileSync('/proc/net/route', 'utf8').split(/\r?\n/).slice(1);
      for (const line of lines) {
        const cols = line.trim().split(/\s+/);
        if (cols.length >= 2 && cols[1] === '00000000') {
          defaultRouteIface = cols[0];
          break;
        }
      }
    } catch {}
  }

  const envProxies = {
    http: process.env.HTTP_PROXY || process.env.http_proxy || '',
    https: process.env.HTTPS_PROXY || process.env.https_proxy || '',
    all: process.env.ALL_PROXY || process.env.all_proxy || ''
  };
  const hasEnvProxy = Boolean(envProxies.http || envProxies.https || envProxies.all);
  const tunDefaultRoute = Boolean(defaultRouteIface && /^(tun|utun|clash|mihomo|singbox|wg)/i.test(defaultRouteIface));
  const proxyActive = hasEnvProxy || tunDefaultRoute;

  return {
    platform: process.platform,
    hostname: os.hostname(),
    defaultRouteIface,
    lanIps,
    ipv6Ips,
    tailscaleIp,
    tunnelIfaces,
    envProxies,
    proxyActive,
    networkMode: proxyActive ? 'proxy-or-tun' : (tailscaleIp ? 'direct+tailscale' : 'direct'),
    interfaces: names
  };
}

export function detectFilesystemInfo(targetDir) {
  const resolved = path.resolve(targetDir);
  let fsType = 'unknown';
  let isDrvFs = false;
  let freeBytes = null;
  let totalBytes = null;

  if (process.platform === 'linux') {
    if (/^\/mnt\/[a-z](\/|$)/i.test(resolved)) {
      isDrvFs = true;
      fsType = '9p/drvfs';
    } else if (fs.existsSync('/proc/mounts')) {
      try {
        const mounts = fs.readFileSync('/proc/mounts', 'utf8').split(/\r?\n/);
        let bestLen = -1;
        for (const line of mounts) {
          const parts = line.split(/\s+/);
          if (parts.length < 3) continue;
          const mp = parts[1];
          const type = parts[2];
          if ((resolved === mp || resolved.startsWith(mp === '/' ? '/' : mp + '/')) && mp.length > bestLen) {
            bestLen = mp.length;
            fsType = type;
          }
        }
        if (/^(9p|drvfs|cifs|smb)/i.test(fsType)) isDrvFs = true;
      } catch {}
    }
  }

  try {
    const stat = fs.statfsSync(fs.existsSync(resolved) ? resolved : path.dirname(resolved));
    freeBytes = Number(stat.bavail) * Number(stat.bsize);
    totalBytes = Number(stat.blocks) * Number(stat.bsize);
  } catch {}

  let walWritable = false;
  try {
    fs.mkdirSync(resolved, { recursive: true });
    const probeA = path.join(resolved, `.wal-probe-${process.pid}-a`);
    const probeB = path.join(resolved, `.wal-probe-${process.pid}-b`);
    fs.writeFileSync(probeA, 'ok');
    fs.linkSync(probeA, probeB);
    fs.unlinkSync(probeA);
    fs.unlinkSync(probeB);
    walWritable = true;
  } catch {}

  return { path: resolved, fsType, isDrvFs, freeBytes, totalBytes, walWritable };
}

export function detectSplitGuiEnv({ whaleHome } = {}) {
  const home = path.resolve(whaleHome || path.join(os.homedir(), '.local', 'share', 'whale-onebot'));
  const isLinux = process.platform === 'linux';
  const installHint = 'sudo apt-get update && sudo apt-get install -y xvfb openbox xdotool xclip scrot wmctrl xauth libgcrypt20 libgnutls30t64 libgssapi-krb5-2 libgtk-3-0t64 libnss3 libgbm1 libasound2t64 libxshmfence1 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 libxtst6 fonts-noto-cjk';
  if (!isLinux) {
    return {
      supported: false,
      ready: false,
      platform: process.platform,
      xvfbPath: '',
      qqBinPath: '',
      missingTools: [],
      missingLibs: [],
      sandboxReady: false,
      cleanPath: false,
      integrityOk: false,
      reason: process.platform === 'win32'
        ? 'Windows 宿主机请先一键打开「本机 WSL 2」，在 WSL 2 节点内启用双号零篡改 GUI 模式（完全后台、绝不抢 Windows 键鼠）。'
        : `当前宿主机 ${process.platform} 暂不支持 Xvfb 虚拟屏 GUI 模式`,
      installHint
    };
  }
  const reqTools = ['Xvfb', 'openbox', 'xdotool', 'xclip', 'scrot', 'wmctrl'];
  const toolPaths = {};
  const missingTools = [];
  for (const t of reqTools) {
    const p = execTextSafe('which', [t]);
    if (p) toolPaths[t] = p;
    else missingTools.push(t);
  }
  const qqInfo = findInstalledQqAppDir(home);
  // 优先检测标准 /opt/QQ/qq（零 whale-onebot 路径痕迹）
  const qqBinCandidates = [
    '/opt/QQ/qq',
    path.join(os.homedir(), '.local', 'share', 'tencent-qq', 'opt', 'QQ', 'qq'),
    qqInfo?.appDir ? path.resolve(qqInfo.appDir, '..', '..', 'qq') : '',
    path.join(home, 'qq-client', 'opt', 'QQ', 'qq')
  ].filter(Boolean);
  const qqBinPath = qqBinCandidates.find((p) => fs.existsSync(p)) || '';
  const missingLibs = [];
  let integrityOk = false;
  let sandboxReady = false;
  let cleanPath = false;
  let qqVer = qqInfo?.version || '';
  if (qqBinPath) {
    const qqRoot = path.dirname(qqBinPath);
    cleanPath = !/whale-onebot|onebot|napcat|llonebot/i.test(qqBinPath);
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(qqRoot, 'resources', 'app', 'package.json'), 'utf8'));
      qqVer = String(pkg.version || qqVer);
      integrityOk = pkg.main === './application.asar/app_launcher/index.js'
        && !fs.existsSync(path.join(qqRoot, 'resources', 'app', 'whale-electron-entry.cjs'));
    } catch {}
    try {
      const st = fs.statSync(path.join(qqRoot, 'chrome-sandbox'));
      sandboxReady = st.uid === 0 && (st.mode & 0o4000) !== 0;
    } catch {}
    const lddOut = execTextSafe('ldd', [qqBinPath]);
    for (const line of lddOut.split(/\r?\n/)) {
      const m = /^\s*([^\s]+)\s*=>\s*not found/i.exec(line);
      if (m && m[1]) missingLibs.push(m[1]);
    }
  }
  const rawHost = String(os.hostname() || '').trim();
  const isLocalhost = !rawHost || rawHost.toLowerCase() === 'localhost';
  const ready = Boolean(missingTools.length === 0 && qqBinPath && integrityOk && missingLibs.length === 0);
  const reason = !qqBinPath
    ? '尚未安装官方 Linux QQ 客户端（请先运行 whale qq-install 并复制到 /opt/QQ）'
    : (!integrityOk
      ? '官方 QQ package.json 非原版（零篡改门禁要求恢复官方原版 package.json）'
      : (missingTools.length > 0
        ? `缺少虚拟屏 X11 工具：${missingTools.join(', ')}`
        : (missingLibs.length > 0
          ? `官方 QQ 缺少 ${missingLibs.length} 个图形共享库（如 ${missingLibs.slice(0, 4).join(', ')}）`
          : (isLocalhost
            ? '环境已就绪，但当前 Linux 主机名为 localhost（建议在 /etc/wsl.conf 配置英文桌面 hostname）'
            : `环境已就绪（零篡改原版 ${qqBinPath} · 沙箱 ${sandboxReady ? 'SUID 已启用' : '降级模式'}）`))));
  return {
    supported: true,
    ready,
    platform: process.platform,
    hostname: rawHost,
    isLocalhost,
    xvfbPath: toolPaths.Xvfb || '',
    toolPaths,
    missingTools,
    qqBinPath,
    qqVersion: qqVer,
    missingLibs,
    sandboxReady,
    cleanPath,
    integrityOk,
    reason,
    installHint
  };
}
export const detectOfficialElectronEnv = detectSplitGuiEnv;

export function runLinuxDoctor({ whaleHome, repoRoot, nativeDir, nodeBin } = {}) {
  const checks = [];
  const home = path.resolve(whaleHome || path.join(os.homedir(), '.local', 'share', 'whale-onebot'));
  const archTag = process.arch === 'arm64' ? 'arm64' : 'x64';
  const natDir = nativeDir || (repoRoot ? path.join(repoRoot, 'linux', 'native', archTag) : '');

  // 1. systemd 状态
  let pid1 = '';
  if (process.platform === 'linux' && fs.existsSync('/proc/1/comm')) {
    try { pid1 = fs.readFileSync('/proc/1/comm', 'utf8').trim(); } catch {}
  }
  const userSystemctl = process.platform === 'linux' ? execTextSafe('systemctl', ['--user', 'is-system-running']) : '';
  const systemdOk = pid1 === 'systemd';
  checks.push({
    id: 'systemd',
    name: 'systemd 后台托管',
    status: systemdOk ? 'ok' : (process.platform === 'linux' ? 'warn' : 'info'),
    detail: systemdOk
      ? `PID 1 为 systemd（user bus: ${userSystemctl || 'available'}）`
      : (process.platform === 'linux' ? `当前 PID 1=${pid1 || 'unknown'}，WSL2 可在 /etc/wsl.conf 启用 systemd=true` : `当前宿主机为 ${process.platform}，跳过 systemd`)
  });

  // 2. loginctl enable-linger
  const username = os.userInfo().username;
  const lingerFile = `/var/lib/systemd/linger/${username}`;
  const lingerEnabled = process.platform === 'linux' && fs.existsSync(lingerFile);
  checks.push({
    id: 'linger',
    name: 'loginctl enable-linger 防注销杀进程',
    status: lingerEnabled ? 'ok' : (process.platform === 'linux' ? 'warn' : 'info'),
    detail: lingerEnabled
      ? `用户 ${username} 已开启 linger，SSH 退出后服务继续驻留`
      : (process.platform === 'linux' ? `未开启 linger，建议执行：sudo loginctl enable-linger ${username}` : '非 Linux 宿主机，无需 linger')
  });

  // 3. 文件系统 ext4 / WAL 硬链接锁 / 磁盘空间
  const fsInfo = detectFilesystemInfo(home);
  const freeGb = fsInfo.freeBytes != null ? (fsInfo.freeBytes / (1024 ** 3)).toFixed(1) : '?';
  const fsOk = !fsInfo.isDrvFs && fsInfo.walWritable && (fsInfo.freeBytes == null || fsInfo.freeBytes > 512 * 1024 * 1024);
  checks.push({
    id: 'filesystem',
    name: '文件系统（ext4 / SQLite WAL / 磁盘空间）',
    status: fsInfo.isDrvFs ? 'error' : (fsOk ? 'ok' : 'warn'),
    detail: fsInfo.isDrvFs
      ? `数据目录位于 ${fsInfo.path}（${fsInfo.fsType}），严禁将运行态/SQLite WAL 放于 /mnt/* 挂载盘，请迁至 Linux 原生 ext4`
      : `${fsInfo.path}（${fsInfo.fsType}，硬链接锁 ${fsInfo.walWritable ? '正常' : '异常'}，剩余 ${freeGb} GB）`,
    meta: fsInfo
  });

  // 4. 网络直连 / 代理 / TUN / Tailscale
  const net = detectLinuxNetwork();
  checks.push({
    id: 'network',
    name: '网络出口与代理/TUN 识别',
    status: net.proxyActive ? 'warn' : 'ok',
    detail: net.proxyActive
      ? `检测到代理/TUN（默认路由 ${net.defaultRouteIface || 'env'}，隧道接口：${net.tunnelIfaces.join(',') || '无'}）；QQ 协议建议直连以防风控`
      : `直连网络正常（LAN: ${net.lanIps.slice(0, 2).join(', ') || '无'}${net.tailscaleIp ? ` · Tailscale: ${net.tailscaleIp}` : ''}）`,
    meta: net
  });

  // 5. 运行核完整性（Node v24 / 原生扩展 / QQ wrapper.node / vec0 / ffmpeg）
  const isWin = process.platform === 'win32';
  const resolvedNatDir = nativeDir || (repoRoot
    ? (isWin ? path.join(repoRoot, 'windows', 'native', 'x64') : path.join(repoRoot, 'linux', 'native', archTag))
    : '');
  const hasLoader = Boolean(resolvedNatDir && fs.existsSync(path.join(resolvedNatDir, 'loader.node')));
  const hasHostSo = Boolean(resolvedNatDir && fs.existsSync(path.join(resolvedNatDir, isWin ? 'onebot-node-host.dll' : 'libonebot-node-host.so')));
  const hasDeviceSo = isWin ? true : Boolean(resolvedNatDir && fs.existsSync(path.join(resolvedNatDir, 'libwhale-device.so')));
  const hasVec0 = Boolean(resolvedNatDir && fs.existsSync(path.join(resolvedNatDir, isWin ? 'vec0.dll' : 'vec0.so')));
  const qqInfo = findInstalledQqAppDir(home);
  const ffmpegPath = process.platform === 'linux' ? execTextSafe('which', ['ffmpeg']) : '';
  const nativeOk = hasLoader && hasHostSo && hasDeviceSo;
  const nativeSummary = isWin ? (nativeOk ? '2/2 就绪(Win32)' : '缺失') : (nativeOk ? '3/3 就绪' : '缺失');
  const qqInstallHint = isWin ? '未安装(.exe可免安装解包或复用本机QQNT)' : '未安装(.deb可一键拉取)';
  checks.push({
    id: 'runtime',
    name: '运行核与原生依赖完整性',
    status: nativeOk ? (qqInfo.installed ? 'ok' : 'warn') : 'error',
    detail: `Node ${process.version} (${nodeBin || process.execPath}) · 原生扩展 ${nativeSummary} · QQ ${qqInfo.installed ? (qqInfo.ready ? `已就绪 v${qqInfo.version}` : `缺依赖 ${qqInfo.missingLibs.join(',')}`) : qqInstallHint} · vec0 ${hasVec0 ? '已就绪' : '降级FTS5'} · ffmpeg ${ffmpegPath ? '已装' : '未装(可选)'}`,
    meta: { hasLoader, hasHostSo, hasDeviceSo, hasVec0, qqInfo, ffmpegPath: ffmpegPath || null }
  });

  // 6. 双号零篡改 GUI 模式（Xvfb + openbox + xdotool + 100% 未改原版 /opt/QQ）
  const sgEnv = detectSplitGuiEnv({ whaleHome: home });
  checks.push({
    id: 'split-gui',
    name: '双号零篡改 GUI 模式环境（Xvfb + X11 工具链 + 原版 /opt/QQ）',
    status: sgEnv.ready ? (sgEnv.isLocalhost ? 'warn' : 'ok') : 'info',
    detail: sgEnv.ready
      ? `已就绪（${sgEnv.qqBinPath} v${sgEnv.qqVersion} · 零篡改=${sgEnv.integrityOk} · SUID沙箱=${sgEnv.sandboxReady} · 主机名=${sgEnv.hostname}）`
      : `${sgEnv.reason}${sgEnv.supported && (sgEnv.missingTools.length > 0 || sgEnv.missingLibs.length > 0) ? `；安装指引：${sgEnv.installHint}` : ''}`,
    meta: sgEnv
  });

  const overall = checks.some((c) => c.status === 'error')
    ? 'error'
    : checks.some((c) => c.status === 'warn') ? 'warn' : 'ok';

  return {
    checkedAt: Date.now(),
    overall,
    checks
  };
}

export function renderSystemdUnit({ nodeBin, daemonScript, whaleHome, host = '127.0.0.1', port = 41909, p2pPort = 41988 } = {}) {
  return `[Unit]
Description=Whale OneBot Linux Host Daemon & Multi-Device P2P Hub
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${nodeBin} ${daemonScript} --host ${host} --port ${port} --p2p-port ${p2pPort}
Environment=WHALE_RUNTIME=linux
Environment=WHALE_HOME=${whaleHome}
Restart=always
RestartSec=3
LimitNOFILE=65535
NoNewPrivileges=true

[Install]
WantedBy=default.target
`;
}

export function installUserSystemdService(opts) {
  const unitDir = path.join(os.homedir(), '.config', 'systemd', 'user');
  fs.mkdirSync(unitDir, { recursive: true });
  const unitFile = path.join(unitDir, 'whale-onebot.service');
  const content = renderSystemdUnit(opts);
  fs.writeFileSync(unitFile, content, 'utf8');
  let reloadOk = false;
  if (process.platform === 'linux') {
    try {
      execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore', timeout: 5000 });
      execFileSync('systemctl', ['--user', 'enable', 'whale-onebot.service'], { stdio: 'ignore', timeout: 5000 });
      reloadOk = true;
    } catch {}
  }
  return { unitFile, content, reloadOk };
}

export function uninstallUserSystemdService() {
  const unitFile = path.join(os.homedir(), '.config', 'systemd', 'user', 'whale-onebot.service');
  if (process.platform === 'linux') {
    try { execFileSync('systemctl', ['--user', 'disable', '--now', 'whale-onebot.service'], { stdio: 'ignore', timeout: 5000 }); } catch {}
  }
  const existed = fs.existsSync(unitFile);
  if (existed) fs.unlinkSync(unitFile);
  if (process.platform === 'linux') {
    try { execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore', timeout: 5000 }); } catch {}
  }
  return { unitFile, existed };
}
