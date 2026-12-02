/**
 * [layer: environment] 跨端共享运行路径与环境解析器（Android proot 与 Linux 原生共用）：
 * - 未传 WHALE_HOME / WHALE_* 时 100% 回落既有 Android proot 路径（零回归）；
 * - Linux 原生模式下统一按 WHALE_HOME 解析独立目录，自动开启目录排他锁（禁用全机 /proc 误杀）并保留完整系统 PATH。
 */
import os from 'node:os';
import path from 'node:path';

export function defaultLinuxHome(env = process.env) {
  if (env.WHALE_HOME && String(env.WHALE_HOME).trim()) {
    return path.resolve(String(env.WHALE_HOME).trim());
  }
  if (process.platform === 'win32') {
    const localApp = env.LOCALAPPDATA && String(env.LOCALAPPDATA).trim();
    return path.join(localApp ? path.resolve(localApp) : path.join(os.homedir(), 'AppData', 'Local'), 'whale-onebot');
  }
  const xdg = env.XDG_DATA_HOME && String(env.XDG_DATA_HOME).trim();
  const base = xdg ? path.resolve(xdg) : path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'whale-onebot');
}

export function resolveRuntimePaths({ env = process.env, argv = process.argv, repoRoot = '' } = {}) {
  const slotArg = (Array.isArray(argv) ? argv : [])
    .find((a) => String(a).startsWith('--slot='))
    ?.slice('--slot='.length)
    .replace(/[^A-Za-z0-9_-]/g, '') || '';

  const isLinuxNative = String(env.WHALE_RUNTIME || '').toLowerCase() === 'linux'
    || Boolean(env.WHALE_HOME && String(env.WHALE_HOME).trim());

  const whaleHome = isLinuxNative ? defaultLinuxHome(env) : '/opt/whale';
  const stateBase = env.WHALE_STATE_DIR
    ? path.resolve(env.WHALE_STATE_DIR)
    : (isLinuxNative
      ? (slotArg ? path.join(whaleHome, 'qq-state-slots', slotArg) : path.join(whaleHome, 'qq-state'))
      : (slotArg ? path.join('/opt/whale/qq-state-slots', slotArg) : '/opt/whale/qq-state'));

  const projectDir = env.WHALE_PROJECT_DIR
    ? path.resolve(env.WHALE_PROJECT_DIR)
    : (repoRoot ? path.resolve(repoRoot) : (isLinuxNative ? whaleHome : '/qq-onebot'));

  const qqRoot = env.WHALE_QQ_DIR
    ? path.resolve(env.WHALE_QQ_DIR)
    : (isLinuxNative ? path.join(whaleHome, 'qq-client', 'opt', 'QQ') : '/opt/QQ');

  const agentAppDir = env.WHALE_AGENT_APP_DIR
    ? path.resolve(env.WHALE_AGENT_APP_DIR)
    : (repoRoot ? path.join(path.resolve(repoRoot), 'input', 'agent-app') : (isLinuxNative ? path.join(whaleHome, 'agent-app') : '/input/agent-app'));

  const agentDataDir = env.WHALE_AGENT_DATA_DIR
    ? path.resolve(env.WHALE_AGENT_DATA_DIR)
    : (isLinuxNative ? path.join(whaleHome, 'agent-data') : '/agent/data');

  const agentHomeDir = env.WHALE_AGENT_HOME_DIR
    ? path.resolve(env.WHALE_AGENT_HOME_DIR)
    : (isLinuxNative ? path.join(whaleHome, 'agent-home') : '/agent/home');

  const archDir = process.arch === 'arm64' ? 'arm64' : 'x64';
  const loaderPath = env.WHALE_LOADER_PATH
    ? path.resolve(env.WHALE_LOADER_PATH)
    : (isLinuxNative ? path.join(whaleHome, 'runtime', 'native', archDir, 'loader.node') : '/opt/whale/native/loader.node');

  const wrapperPath = env.WHALE_WRAPPER_PATH
    ? path.resolve(env.WHALE_WRAPPER_PATH)
    : path.join(qqRoot, 'resources', 'app', 'wrapper.node');

  const qqPackageJson = env.WHALE_QQ_PACKAGE_JSON
    ? path.resolve(env.WHALE_QQ_PACKAGE_JSON)
    : path.join(qqRoot, 'resources', 'app', 'package.json');

  const deviceDir = env.WHALE_DEVICE_DIR
    ? path.resolve(env.WHALE_DEVICE_DIR)
    : path.join(whaleHome, 'device');

  const runtimeDir = env.WHALE_RUNTIME_DIR
    ? path.resolve(env.WHALE_RUNTIME_DIR)
    : (slotArg || isLinuxNative ? path.join(stateBase, 'runtime') : path.join(projectDir, 'runtime'));

  const healthWriterPath = env.WHALE_HEALTH_WRITER
    ? path.resolve(env.WHALE_HEALTH_WRITER)
    : (repoRoot ? path.join(path.resolve(repoRoot), 'android', 'container-health-writer.mjs') : '/opt/whale/container-health-writer.mjs');

  const biliProtocolDir = env.WHALE_BILI_PROTOCOL_DIR
    ? path.resolve(env.WHALE_BILI_PROTOCOL_DIR)
    : (isLinuxNative ? path.join(whaleHome, 'bili-protocol') : '/opt/whale/bili-protocol');

  const childPathEnv = env.WHALE_CHILD_PATH
    ? String(env.WHALE_CHILD_PATH)
    : (isLinuxNative ? (env.PATH || '/usr/local/bin:/usr/bin:/bin') : '/bin');

  const instanceLockOnly = env.WHALE_INSTANCE_LOCK_ONLY === '1' || isLinuxNative;

  return {
    isLinuxNative,
    slot: slotArg,
    whaleHome,
    stateDir: stateBase,
    globalDir: path.join(stateBase, 'global'),
    runtimeDir,
    projectDir,
    qqRoot,
    loaderPath,
    wrapperPath,
    qqPackageJson,
    deviceDir,
    agentAppDir,
    agentDataDir,
    agentHomeDir,
    healthWriterPath,
    biliProtocolDir,
    childPathEnv,
    instanceLockOnly
  };
}

/**
 * 供 Linux Daemon / CLI / M2 P2P / M3 互通统一使用的目录集合解析器（兼容 resolveRuntimePaths）。
 */
export function resolveWhalePaths({ home, runtime = 'linux', env = process.env } = {}) {
  const mergedEnv = {
    ...env,
    WHALE_RUNTIME: runtime,
    ...(home ? { WHALE_HOME: path.resolve(home) } : {})
  };
  const rt = resolveRuntimePaths({ env: mergedEnv });
  const whaleHome = rt.whaleHome;
  return {
    ...rt,
    runtime: rt.isLinuxNative ? 'linux' : 'android',
    home: whaleHome,
    logsDir: path.join(whaleHome, 'logs'),
    secretsDir: path.join(whaleHome, 'secrets'),
    coresDir: path.join(whaleHome, 'cores'),
    backupsDir: path.join(whaleHome, 'backups'),
    qqClientDir: path.join(whaleHome, 'qq-client')
  };
}
