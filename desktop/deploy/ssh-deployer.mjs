/**
 * [layer: shell-desktop] 云服务器 / 本地服务器双模式远程部署器（M4-Q4）。
 *
 * 双模式并存：
 * 1. 「复制单行安装脚本」：生成可在任意 Linux 服务器（x64 / arm64）直接执行的单行安装命令，
 *    自动部署自包含包、注册 systemd --user 并在末尾打印 60 秒 whale-pair://v1 配对码；
 * 2. 「桌面端内置 SSH 自动推送部署」：通过系统 OpenSSH 客户端（支持私钥或显式密钥文件）远程执行安装、
 *    自动从远端输出捕获 whale-pair://v1 配对码并直接交由 ControllerPool 完成端到端加密 P2P 配对。
 */
import { spawn } from 'node:child_process';

export const DEFAULT_LINUX_RELEASE_BASE =
  'https://github.com/18477514055/whale-onebot/releases/latest/download';

export function buildOneLineInstallCommand({
  releaseBaseUrl = DEFAULT_LINUX_RELEASE_BASE,
  installDir = '$HOME/.local/share/whale-onebot',
  p2pPort = 41988,
  httpPort = 41909,
  mirrorPrefix = ''
} = {}) {
  const base = mirrorPrefix ? `${mirrorPrefix.replace(/\/$/, '')}/${releaseBaseUrl}` : releaseBaseUrl;
  return `ARCH=$(uname -m); TAG=$([ "$ARCH" = "aarch64" ] && echo arm64 || echo x64); `
    + `mkdir -p "${installDir}" && cd "${installDir}" && `
    + `curl -fSL "${base}/whale-onebot-linux-\${TAG}-1.3.0.tar.gz" -o whale.tar.gz && `
    + `tar -xzf whale.tar.gz && bash ./install.sh --port ${httpPort} --p2p-port ${p2pPort} && `
    + `./bin/whale pair`;
}

/** 从远端 SSH 输出文本中提取 whale-pair://v1 配对码。 */
export function extractPairUriFromOutput(outputText) {
  const m = String(outputText || '').match(/whale-pair:\/\/v1\?[^\s"'<>]+/);
  return m ? m[0] : '';
}

/** 构造安全的 OpenSSH 命令行参数（绝不在日志中输出密码或私钥内容）。 */
export function buildSshArgs({ host, port = 22, username = 'root', keyPath = '' }) {
  if (!host || !/^[A-Za-z0-9._:\-[\]]+$/.test(host)) {
    throw new Error('无效的服务器主机地址');
  }
  if (!username || !/^[A-Za-z0-9._-]+$/.test(username)) {
    throw new Error('无效的 SSH 用户名');
  }
  const numPort = Number(port);
  if (!Number.isInteger(numPort) || numPort < 1 || numPort > 65535) {
    throw new Error('无效的 SSH 端口');
  }
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-p', String(numPort)
  ];
  if (keyPath && String(keyPath).trim()) {
    args.push('-i', String(keyPath).trim());
  }
  args.push(`${username}@${host}`);
  return args;
}

/**
 * 通过本机系统 `ssh` 执行一键远程部署，并尝试自动捕获远端输出的 `whale-pair://v1` 配对码。
 * 注意：不接受明文命令行密码参数（防进程列表泄露）；需要密码认证的机器提示改用私钥或复制单行命令。
 */
export function deployOverSsh({
  host,
  port = 22,
  username = 'root',
  keyPath = '',
  releaseBaseUrl = DEFAULT_LINUX_RELEASE_BASE,
  mirrorPrefix = '',
  p2pPort = 41988,
  httpPort = 41909,
  timeoutMs = 120_000
}) {
  const remoteCmd = buildOneLineInstallCommand({ releaseBaseUrl, mirrorPrefix, p2pPort, httpPort });
  const sshArgs = [...buildSshArgs({ host, port, username, keyPath }), remoteCmd];
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', sshArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('SSH 远程部署超时（120 秒），请改用复制单行命令手动部署'));
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`调用系统 ssh 失败：${err.message}`));
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      const pairUri = extractPairUriFromOutput(stdout + '\n' + stderr);
      if (code === 0 || pairUri) {
        resolve({
          ok: true,
          exitCode: code,
          pairUri,
          endpointOverride: `${host}:${p2pPort}`,
          outputTail: (stdout + '\n' + stderr).slice(-2000)
        });
      } else {
        reject(new Error(`SSH 部署退出 code=${code}：${(stderr || stdout).slice(-600)}`));
      }
    });
  });
}
