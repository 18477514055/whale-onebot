/**
 * [layer: shell-desktop] 新用户 4 目标部署管理器（常驻「设置 → 添加/部署机器」与首次引导中心）。
 *
 * 新用户部署流程的既定规则：
 * 1. 本机 Windows / 本机 Linux：
 *    -> 免配对，直接记录为本机操控，走本机流程；
 * 2. 本机 WSL 2（Windows 推荐，自动探测 Debian/Ubuntu 并在 ext4 拉起）：
 *    -> 免配对，直接记录为本机操控，走本机回环/WSL 桥流程；
 * 3. 云服务器 & 本地服务器 / 其他电脑 / 手机：
 *    -> 全部走 M2 加密远程 P2P 流程（支持 SSH 自动推送或单行命令/扫码配对）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Wsl2Bridge, detectWslEnvironment, DEFAULT_WSL_DAEMON_PORT } from './wsl2-bridge.mjs';
import { buildOneLineInstallCommand, deployOverSsh } from './ssh-deployer.mjs';

/**
 * 打包态安全的本地 QQNT 探测回退（避免 app.asar 内静态 ../../linux/... 导入在打包后抛 ERR_MODULE_NOT_FOUND）。
 * 主进程启动时会通过 codeRoot 动态导入 linux/daemon/qq-client.mjs 并注入 findInstalledQqAppDir。
 */
function fallbackFindInstalledQqAppDir(whaleHome = '') {
  if (process.platform !== 'win32') return { installed: false, ready: false, version: '' };
  const candidates = [];
  if (whaleHome) {
    candidates.push(path.join(whaleHome, 'qq-client', 'app'));
    candidates.push(path.join(whaleHome, 'qq-client'));
  }
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  candidates.push(path.join(pf, 'Tencent', 'QQNT'), path.join(pf86, 'Tencent', 'QQNT'));
  for (const dir of candidates) {
    try {
      if (!fs.existsSync(dir)) continue;
      const directWrapper = path.join(dir, 'resources', 'app', 'wrapper.node');
      if (fs.existsSync(directWrapper)) return { installed: true, ready: true, version: 'NT', appDir: dir };
      const versionsDir = path.join(dir, 'versions');
      if (fs.existsSync(versionsDir)) {
        const vers = fs.readdirSync(versionsDir).filter((v) => fs.existsSync(path.join(versionsDir, v, 'resources', 'app', 'wrapper.node'))).sort().reverse();
        if (vers.length) return { installed: true, ready: true, version: vers[0], appDir: path.join(versionsDir, vers[0]) };
      }
    } catch {}
  }
  return { installed: false, ready: false, version: '' };
}

/**
 * 本机 Windows 原生运行端适配器（M2 已落地：自研 onebot-node-host.dll + Win32 loader.node + 免安装官方 exe 解包 / 复用本机 QQNT）。
 * 支持 M4 桌面双角色：本机直跑 QQ/B站/抖音机器人 + 兼任多端 P2P 主控与被控。
 */
export class WindowsRuntimeAdapter {
  static capability({ repoRoot = '', whaleHome = '', findInstalledQqAppDir = null } = {}) {
    const baseRoot = repoRoot ? path.resolve(repoRoot) : path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
    const winNativeDir = path.join(baseRoot, 'windows', 'native', 'x64');
    const hasLoader = fs.existsSync(path.join(winNativeDir, 'loader.node'));
    const hasHostDll = fs.existsSync(path.join(winNativeDir, 'onebot-node-host.dll'));
    const nativeReady = hasLoader && hasHostDll;
    const probeQq = typeof findInstalledQqAppDir === 'function' ? findInstalledQqAppDir : fallbackFindInstalledQqAppDir;
    let qqInfo = { installed: false, ready: false, version: '' };
    try {
      if (process.platform === 'win32') qqInfo = probeQq(whaleHome) || qqInfo;
    } catch {}
    return {
      supported: nativeReady,
      qqProtocolReady: nativeReady,
      qqInstalled: Boolean(qqInfo.installed),
      qqReady: Boolean(qqInfo.ready),
      qqVersion: qqInfo.version || '',
      agentControlReady: true,
      dualRoleReady: true,
      nativeDir: winNativeDir,
      note: nativeReady
        ? (qqInfo.installed
          ? `本机 Windows 原生运行时已就绪（QQ v${qqInfo.version || 'NT'}），支持免配对本机直跑机器人，同时作为双角色主控/被控与手机、Linux 双向互通。`
          : '本机 Windows 原生扩展已就绪，首次启动可一键免安装解包官方 QQ 或复用本机 QQNT，支持双角色主控与被控。')
        : '本机 Windows 原生扩展尚未编译（需运行 node scripts/build-windows-native.mjs），当前仍可作为多端主控或一键部署至本机 WSL 2。'
    };
  }
}

export class DeployTargetManager {
  constructor({ stateDir, repoRoot, wslPort = DEFAULT_WSL_DAEMON_PORT, findInstalledQqAppDir = null }) {
    this.stateDir = path.resolve(stateDir);
    this.repoRoot = path.resolve(repoRoot);
    this.findInstalledQqAppDir = typeof findInstalledQqAppDir === 'function' ? findInstalledQqAppDir : null;
    this.storePath = path.join(this.stateDir, 'deployed-targets.json');
    this.wslBridge = new Wsl2Bridge({ repoRoot: this.repoRoot, port: wslPort });
    this._state = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.storePath)) {
        return JSON.parse(fs.readFileSync(this.storePath, 'utf8')) || { localTargets: {}, onboarded: false };
      }
    } catch {}
    return { localTargets: {}, onboarded: false };
  }

  _save() {
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    const tmp = `${this.storePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this._state, null, 2));
    fs.renameSync(tmp, this.storePath);
  }

  /** 返回当前宿主环境下全部 4 类部署目标的实时状态与能力描述。 */
  async getCatalog() {
    const isWin = process.platform === 'win32';
    const isLinux = process.platform === 'linux';
    const wslEnv = isWin ? detectWslEnvironment() : null;
    const wslHealth = isWin ? await this.wslBridge.probeHealth() : { online: false, info: null };
    const winCap = WindowsRuntimeAdapter.capability({
      repoRoot: this.repoRoot,
      whaleHome: path.dirname(this.stateDir),
      findInstalledQqAppDir: this.findInstalledQqAppDir
    });

    const targets = [];
    if (isWin) {
      targets.push({
        id: 'local-windows',
        kind: 'local-windows',
        title: winCap.supported ? '本机 Windows（推荐 · 双角色本机直跑 + 双向互通）' : '本机 Windows（原生扩展待构建）',
        subtitle: winCap.note,
        controlMode: 'local',
        needsPairing: false,
        recommended: Boolean(winCap.supported),
        available: Boolean(winCap.supported),
        reservedInterface: false,
        dualRole: true,
        deployed: Boolean(winCap.supported),
        online: true,
        meta: winCap
      });
      targets.push({
        id: 'local-wsl2',
        kind: 'local-wsl2',
        title: '本机 WSL 2（Linux 原生容器 · 免配对直控）',
        subtitle: wslEnv.wsl2Distros.length
          ? `已检测到 ${wslEnv.wsl2Distros.map((d) => d.name).join(' / ')}，一键在 Linux ext4 自动部署并免配对接入`
          : '未检测到 WSL 2 发行版，点击查看一键安装引导（wsl --install -d Debian）',
        controlMode: 'local',
        needsPairing: false,
        recommended: !winCap.supported,
        available: wslEnv.wsl2Distros.length > 0,
        deployed: Boolean(this._state.localTargets['local-wsl2']),
        online: wslHealth.online,
        meta: {
          wslEnv,
          bridge: this.wslBridge.status(),
          recorded: this._state.localTargets['local-wsl2'] || null
        }
      });
    } else if (isLinux) {
      targets.push({
        id: 'local-linux',
        kind: 'local-linux',
        title: '本机 Linux（推荐 · 免配对本机直控）',
        subtitle: `直接在当前 Linux 机器（${os.hostname()}）运行完整宿主管家与三平台协议端`,
        controlMode: 'local',
        needsPairing: false,
        recommended: true,
        available: true,
        deployed: true,
        online: true,
        meta: { hostname: os.hostname(), arch: process.arch }
      });
    }

    targets.push({
      id: 'cloud-server',
      kind: 'cloud-server',
      title: '云服务器（24 小时在线 · 远程 P2P 操控）',
      subtitle: '支持桌面端 SSH 自动推送并免手抄配对，或复制单行命令手动部署后扫码/粘贴配对码',
      controlMode: 'remote-p2p',
      needsPairing: true,
      recommended: false,
      available: true,
      meta: { oneLineCommand: buildOneLineInstallCommand() }
    });

    targets.push({
      id: 'local-server',
      kind: 'local-server',
      title: '本地服务器 / 局域网电脑 / 手机（远程 P2P 操控）',
      subtitle: '局域网旧电脑、NAS、树莓派或 Android 手机：支持 SSH、单行命令或直接粘贴 whale-pair:// 配对码',
      controlMode: 'remote-p2p',
      needsPairing: true,
      recommended: false,
      available: true,
      meta: { oneLineCommand: buildOneLineInstallCommand() }
    });

    return {
      hostPlatform: process.platform,
      hostArch: process.arch,
      hostname: os.hostname(),
      onboarded: Boolean(this._state.onboarded),
      localTargets: this._state.localTargets,
      targets
    };
  }

  /** 部署并记录「本机 WSL 2」为免配对本机操控节点。 */
  async deployLocalWsl2({ distro } = {}) {
    const res = await this.wslBridge.startAndEnsure({ distro });
    this._state.localTargets['local-wsl2'] = {
      peerId: 'local-wsl2',
      kind: 'local-wsl2',
      name: `本机 WSL 2 (${res.distro})`,
      distro: res.distro,
      os: 'linux',
      controlMode: 'local',
      baseUrl: res.url,
      deployedAt: Date.now()
    };
    this._state.onboarded = true;
    this._save();
    return {
      ok: true,
      peer: this._state.localTargets['local-wsl2'],
      info: res.info,
      alreadyRunning: res.alreadyRunning
    };
  }

  /** 停止「本机 WSL 2」宿主管家与全部运行中机器人（可选彻底关闭 WSL 2 发行版虚拟机释放内存）。 */
  async stopLocalWsl2({ distro, terminateDistro = false } = {}) {
    const targetDistro = distro || this._state.localTargets['local-wsl2']?.distro || undefined;
    const res = await this.wslBridge.stop({ distro: targetDistro, terminateDistro: Boolean(terminateDistro) });
    return {
      ok: true,
      ...res
    };
  }

  /** 获取本机直控 WSL 2 节点（Windows 只要检测到已装 WSL 2 发行版即展示卡片，方便界面一键开关）。 */
  async getLocalWsl2Peer() {
    const rec = this._state.localTargets['local-wsl2'];
    const health = await this.wslBridge.probeHealth();
    const wslEnv = process.platform === 'win32' ? detectWslEnvironment() : null;
    const hasWsl2 = Boolean(wslEnv?.wsl2Distros?.length > 0);
    if (!rec && !health.online && !hasWsl2) return null;
    const distro = rec?.distro || this.wslBridge.activeDistro || wslEnv?.recommendedDistro || 'Debian';
    return {
      peerId: 'local-wsl2',
      deviceId: health.info?.id || 'local-wsl2',
      name: rec?.name || `本机 WSL 2 (${distro})`,
      distro,
      os: 'linux',
      isLocal: true,
      controlMode: 'local',
      needsPairing: false,
      connected: health.online,
      rttMs: health.online ? 1 : null,
      transport: 'local-wsl2-loopback',
      baseUrl: this.wslBridge.baseUrl(),
      botCount: health.info?.botCount ?? 0,
      hostInfo: health.info
    };
  }

  markOnboarded() {
    this._state.onboarded = true;
    this._save();
    return true;
  }

  getOneLineScript(opts = {}) {
    return {
      command: buildOneLineInstallCommand(opts),
      notes: '在目标 Linux 服务器执行后，复制终端输出的 whale-pair://v1?... 配对码粘贴到桌面端即可完成加密接入。'
    };
  }

  async deployRemoteSsh(opts, controllerPool) {
    const res = await deployOverSsh(opts);
    let pairedPeer = null;
    if (res.pairUri && controllerPool) {
      try {
        pairedPeer = await controllerPool.pairAndConnect({
          uri: res.pairUri,
          endpointOverride: res.endpointOverride,
          os: 'linux'
        });
      } catch (err) {
        return { ...res, autoPairError: err?.message || String(err) };
      }
    }
    this._state.onboarded = true;
    this._save();
    return { ...res, pairedPeer };
  }

  async stopManaged() {
    await this.wslBridge.stop();
  }
}
