#!/usr/bin/env node
/**
 * [layer: shell-linux] `whale` Linux 全功能 CLI（对齐需求报告 L4 / L10 / L14）。
 *
 * 子命令：
 *   whale doctor                     运行 Linux 5 项健康自检（systemd / linger / ext4+WAL / 网络 / 运行核）
 *   whale daemon [--host ...]        前台启动宿主管家 Daemon + Web SPA + P2P 监听
 *   whale status                     查询运行中的 Daemon、本机 Bot 与已配对多设备列表
 *   whale start [botId] [--role all|agent|qq|bili]
 *   whale stop [botId] [--role all|agent|qq|bili]
 *   whale qr [botId]                 获取 QQ 登录二维码并在终端渲染 ANSI 字符码（零图形依赖）
 *   whale pair [--uri whale-pair://] 生成本机配对码，或配对远端 Android/Linux/Windows 节点
 *   whale peers                      列出所有可并行操控的设备（本机 + 已配对多端）
 *   whale logs [botId] [--role agent|qq|bili]
 *   whale diag [--out diag.json]     导出脱敏全栈健康诊断包
 *   whale service install|uninstall|unit
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runLinuxDoctor, detectOfficialElectronEnv, renderSystemdUnit, installUserSystemdService, uninstallUserSystemdService } from '../daemon/network-and-doctor.mjs';
import { installOfficialQq, unpackDebRootless, unpackWindowsExeRootless, findInstalledQqAppDir } from '../daemon/qq-client.mjs';
import { CredentialVault } from '../daemon/vault.mjs';
import { BotSupervisor } from '../daemon/bot-registry.mjs';
import { ExtensionLibrary } from '../daemon/extension-library.mjs';
import { resolveWhalePaths } from '../../runtime-core/paths.mjs';
import { renderQrTerminal } from '../../runtime-core/qr-terminal.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const args = process.argv.slice(2);
const cmd = args[0] || 'help';
const flag = (k, d = '') => {
  const i = args.indexOf('--' + k);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d;
};

const baseUrl = flag('url', process.env.WHALE_DAEMON_URL || `http://127.0.0.1:${process.env.WHALE_PORT || 41909}`);
let token = flag('token', process.env.WHALE_DAEMON_TOKEN || '');

function resolveLocalDaemonToken(paths) {
  if (token) return token;
  try {
    const u = new URL(baseUrl);
    if (['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) {
      const vault = new CredentialVault(paths.secretsDir);
      const t = vault.get('daemon:token');
      if (t) token = t;
    }
  } catch {}
  return token;
}

function apiCall(method, apiPath, body = null) {
  return new Promise((resolve, reject) => {
    const u = new URL(apiPath, baseUrl);
    const payload = body != null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const headers = { 'Accept': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    const req = http.request({
      hostname: u.hostname,
      port: u.port || 80,
      path: u.pathname + u.search,
      method,
      headers,
      timeout: 15000
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: res.statusCode, data: JSON.parse(text) });
        } catch {
          resolve({ status: res.statusCode, text });
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Daemon request timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}

/** 使用零依赖 UTF-8 矩阵渲染真实可扫终端二维码（回退到纯文本框）。 */
function renderTerminalQrBox(title, uri) {
  try {
    console.log(renderQrTerminal(uri, { title }));
    return;
  } catch {}
  const line = '─'.repeat(Math.min(72, Math.max(40, uri.length + 4)));
  console.log(`┌${line}┐`);
  console.log(`│ ${title}`);
  console.log(`├${line}┤`);
  console.log(`│ ${uri}`);
  console.log(`└${line}┘`);
}

function printDoctor(report) {
  const icons = { ok: '✅', warn: '⚠️ ', error: '❌', info: 'ℹ️ ' };
  console.log(`\nWhale OneBot Linux 5 项健康自检（总评：${report.overall.toUpperCase()}）`);
  console.log('─'.repeat(66));
  for (const c of report.checks) {
    console.log(`${icons[c.status] || '•'} [${c.id}] ${c.name}`);
    console.log(`   ${c.detail}`);
  }
  console.log('');
}

async function main() {
  const paths = resolveWhalePaths({ home: flag('home', process.env.WHALE_HOME), runtime: 'linux' });
  if (cmd === 'extensions') {
    // The browser route intentionally demands a same-origin UI. CLI only reads its own home.
    console.log(JSON.stringify(new ExtensionLibrary(paths.home, REPO_ROOT).read(),null,2));
    return;
  }
  resolveLocalDaemonToken(paths);
  if (cmd === 'auth-url') {
    const t = resolveLocalDaemonToken(paths);
    const host = flag('host', process.env.WHALE_PUBLIC_HOST || '127.0.0.1');
    const port = flag('port', String(process.env.WHALE_PORT || 41909));
    if (!t) {
      console.error('[whale] 未找到本地 daemon:token（请先启动过一次 whale daemon）');
      process.exit(1);
    }
    const url = `http://${host}:${port}/?token=${encodeURIComponent(t)}`;
    console.log('\nWhale OneBot 免密控制台地址（访问后会自动保存令牌并隐藏 URL 参数）：');
    console.log(url);
    console.log('');
    return;
  }

  if (cmd === 'quickstart') {
    console.log('\n=== Whale OneBot 一键快速部署向导 (quickstart) ===\n');
    const report = runLinuxDoctor({
      whaleHome: paths.home,
      repoRoot: REPO_ROOT,
      nativeDir: process.env.WHALE_NATIVE_DIR || (process.platform === 'win32'
        ? path.join(REPO_ROOT, 'windows', 'native', 'x64')
        : path.join(REPO_ROOT, 'linux', 'native', process.arch === 'arm64' ? 'arm64' : 'x64'))
    });
    printDoctor(report);
    const qqInfo = findInstalledQqAppDir(paths.home);
    if (!qqInfo || !qqInfo.ready) {
      console.log('⚠️  尚未检测到 QQ 客户端，正在尝试自动免 root 安装...');
      try {
        await installOfficialQq(paths.home, { onLog: (m) => console.log(`   ${m}`) });
        console.log('✅ QQ 客户端安装就绪');
      } catch (e) {
        console.log(`⚠️  QQ 自动安装跳过（${e?.message || e}），可稍后运行 whale qq-install`);
      }
    } else {
      console.log(`✅ QQ 客户端已就绪：${qqInfo.appDir} (${qqInfo.version || 'unknown'})`);
    }
    const botName = flag('name', '我的小鲸机器人');
    const preset = flag('preset', 'daily-balanced');
    const groupsRaw = flag('groups', '');
    const allowGroups = groupsRaw ? groupsRaw.split(/[,\s]+/).filter((x) => /^\d{5,15}$/.test(x)) : [];
    console.log(`\n正在通过本地守护进程创建机器人「${botName}」（行为预设：${preset}）...`);
    try {
      const r = await apiCall('POST', '/api/wizard/create-bot', {
        targetPeerId: 'local',
        name: botName,
        behaviorPreset: preset,
        allowGroups,
        platforms: ['qq'],
        autoStartAgent: true,
        autoStartProtocol: true
      });
      if (r.status >= 200 && r.status < 300 && r.data?.ok) {
        console.log(`✅ 机器人创建并启动成功：${r.data.bot?.name || botName} (${r.data.bot?.id || ''})`);
        const t = resolveLocalDaemonToken(paths);
        const port = flag('port', String(process.env.WHALE_PORT || 41909));
        if (t) {
          console.log(`\n👉 打开浏览器访问控制台：http://127.0.0.1:${port}/?token=${encodeURIComponent(t)}`);
        }
        console.log('👉 如需直接在终端扫码登录 QQ，请运行：whale qr --request\n');
        return;
      }
      console.error('❌ 创建失败：', r.data?.error || r.text || `HTTP ${r.status}`);
      process.exit(1);
    } catch (e) {
      console.error('❌ 无法连接本机 whale daemon（请先运行 whale daemon）：', e?.message || e);
      process.exit(1);
    }
  }

  if (cmd === 'doctor') {
    const report = runLinuxDoctor({
      whaleHome: paths.home,
      repoRoot: REPO_ROOT,
      nativeDir: process.env.WHALE_NATIVE_DIR || (process.platform === 'win32'
        ? path.join(REPO_ROOT, 'windows', 'native', 'x64')
        : path.join(REPO_ROOT, 'linux', 'native', process.arch === 'arm64' ? 'arm64' : 'x64'))
    });
    if (args.includes('--json')) console.log(JSON.stringify(report, null, 2));
    else printDoctor(report);
    process.exit(report.overall === 'error' ? 1 : 0);
  }

  if (cmd === 'service') {
    const sub = args[1] || 'unit';
    const daemonScript = path.join(REPO_ROOT, 'linux', 'daemon', 'host-daemon.mjs');
    const opts = {
      nodeBin: process.execPath,
      daemonScript,
      whaleHome: paths.home,
      host: flag('host', '127.0.0.1'),
      port: Number(flag('port', '41909')),
      p2pPort: Number(flag('p2p-port', '41988'))
    };
    if (sub === 'install') {
      const out = installUserSystemdService(opts);
      console.log(`已写入 user systemd 服务：${out.unitFile}（daemon-reload: ${out.reloadOk ? '成功' : '跳过'}）`);
      console.log('启动命令：systemctl --user start whale-onebot.service');
      return;
    }
    if (sub === 'uninstall') {
      const out = uninstallUserSystemdService();
      console.log(`已卸载 systemd 服务：${out.unitFile}（existed=${out.existed}）`);
      return;
    }
    console.log(renderSystemdUnit(opts));
    return;
  }

  if (cmd === 'qq-mode') {
    const sup = new BotSupervisor({ repoRoot: REPO_ROOT, whaleHome: paths.home });
    const targetMode = (args[1] || '').trim().toLowerCase();
    if (targetMode) {
      const res = sup.setQqRunMode(targetMode);
      console.log(`已切换全局 QQ 运行模式 → ${res.meta?.name || res.mode} (${res.mode})（重启运行中的 QQ 机器人后生效）`);
    } else {
      const cur = sup.getQqRunMode();
      const env = detectOfficialElectronEnv({ whaleHome: paths.home });
      console.log(`当前全局 QQ 运行模式：${cur === 'split-gui' ? '双号零篡改 GUI 模式 (split-gui)' : '轻量原生模式 (native-wrapper)'}`);
      console.log(`双号零篡改 GUI 环境检测：${env.ready ? `✅ 已就绪 (${env.qqBinPath} · SUID沙箱=${env.sandboxReady} · 主机名=${env.hostname})` : `⚠ ${env.reason}`}`);
      if (env.supported && !env.ready) console.log(`安装指引：${env.installHint}`);
    }
    return;
  }

  if (cmd === 'qq-install') {
    const debPath = flag('deb', '');
    const exePath = flag('exe', '');
    const arch = flag('arch', process.arch);
    if (exePath) {
      console.log(`[whale] 正在免安装解包本地 Windows QQ .exe：${exePath}`);
      const info = await unpackWindowsExeRootless(path.resolve(exePath), paths.qqClientDir);
      console.log(JSON.stringify({ ok: true, qq: info }, null, 2));
      return;
    }
    if (debPath) {
      console.log(`[whale] 正在免 root 解包本地 QQ .deb：${debPath}`);
      const info = await unpackDebRootless(path.resolve(debPath), paths.qqClientDir);
      console.log(JSON.stringify({ ok: true, qq: info }, null, 2));
      return;
    }
    const existing = findInstalledQqAppDir(paths.home);
    if (existing.installed && !args.includes('--force')) {
      console.log(JSON.stringify({ ok: true, reused: true, qq: existing }, null, 2));
      return;
    }
    console.log(`[whale] 正在从官方源下载并免安装解包 QQ (${process.platform}/${arch}) 到 ${paths.qqClientDir} ...`);
    let lastPct = -1;
    const info = await installOfficialQq(paths.home, {
      arch,
      onProgress: ({ downloaded, total }) => {
        if (!total) return;
        const pct = Math.floor((downloaded / total) * 10) * 10;
        if (pct !== lastPct && pct % 20 === 0) {
          lastPct = pct;
          console.log(`[whale] 下载进度 ${pct}% (${(downloaded / 1024 / 1024).toFixed(1)} / ${(total / 1024 / 1024).toFixed(1)} MB)`);
        }
      }
    });
    console.log(JSON.stringify({ ok: true, qq: info }, null, 2));
    return;
  }

  if (cmd === 'daemon') {
    const { startDaemonCli } = await import('../daemon/host-daemon.mjs');
    await startDaemonCli(args.slice(1));
    return;
  }

  if (cmd === 'status') {
    const [info, bots, peers] = await Promise.all([
      apiCall('GET', '/api/host/info'),
      apiCall('GET', '/api/host/bots'),
      apiCall('GET', '/api/peers')
    ]);
    console.log(JSON.stringify({ host: info.data, bots: bots.data?.bots, peers: peers.data?.peers }, null, 2));
    return;
  }

  if (cmd === 'start' || cmd === 'stop') {
    const bots = await apiCall('GET', '/api/host/bots');
    const botId = (args[1] && !args[1].startsWith('--')) ? args[1] : bots.data?.activeBotId;
    const role = flag('role', cmd === 'start' ? 'agent' : 'all');
    const res = await apiCall('POST', `/api/host/bots/${encodeURIComponent(botId)}/${cmd}`, { role });
    console.log(JSON.stringify(res.data, null, 2));
    return;
  }

  if (cmd === 'qr') {
    const bots = await apiCall('GET', '/api/host/bots');
    const botId = (args[1] && !args[1].startsWith('--')) ? args[1] : bots.data?.activeBotId;
    if (!botId || bots.data?.ok !== true) throw new Error('未确认目标机器人');
    if (args.includes('--request')) {
      const old = bots.data.bots?.find(b=>b.id===botId)?.runtime?.qq?.qrUrl;
      const ack = await apiCall('POST', `/api/host/bots/${encodeURIComponent(botId)}/qq/cmd`, { action: 'request_qr' });
      if (ack.data?.ok !== true || !ack.data.intentId) throw new Error(ack.data?.error || '未确认取码请求');
      for (let i = 0; i < 25; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const polled = await apiCall('GET', `/api/host/bots/${encodeURIComponent(botId)}`);
        const u = polled.data?.bot?.runtime?.qq?.qrUrl;
        if (u && u !== old) {
          renderTerminalQrBox(`QQ 登录二维码（${botId}）`, u);
          return;
        }
      }
      throw new Error('未确认新二维码，请核对状态；未自动重新请求');
    }
    const st = await apiCall('GET', `/api/host/bots/${encodeURIComponent(botId)}`);
    const qrUrl = st.data?.bot?.runtime?.qq?.qrUrl;
    if (!qrUrl) {
      console.log(`当前状态：${st.data?.bot?.runtime?.qq?.state || 'stopped'}（尚未生成二维码，可先执行 whale start ${botId} --role qq，再执行 whale qr ${botId} --request）`);
      return;
    }
    renderTerminalQrBox(`QQ 登录二维码（${botId}）`, qrUrl);
    return;
  }

  if (cmd === 'pair') {
    const uri = flag('uri', '');
    if (uri) {
      const res = await apiCall('POST', '/api/peers/pair', { uri });
      console.log(JSON.stringify(res.data, null, 2));
    } else {
      const res = await apiCall('POST', '/api/peers/pair-info', {});
      if (res.data?.uri) renderTerminalQrBox('本机 P2P 被控配对码（60 秒有效）', res.data.uri);
      else console.log(JSON.stringify(res.data, null, 2));
    }
    return;
  }

  if (cmd === 'peers') {
    const res = await apiCall('GET', '/api/peers');
    console.log(JSON.stringify(res.data, null, 2));
    return;
  }

  if (cmd === 'logs') {
    const bots = await apiCall('GET', '/api/host/bots');
    const botId = (args[1] && !args[1].startsWith('--')) ? args[1] : bots.data?.activeBotId;
    const role = flag('role', 'agent');
    const res = await apiCall('GET', `/api/host/bots/${encodeURIComponent(botId)}/logs?role=${encodeURIComponent(role)}&limit=100`);
    console.log((res.data?.lines || []).join('\n'));
    return;
  }

  if (cmd === 'quick-login') {
    const bots = await apiCall('GET', '/api/host/bots');
    const botId = (args[1] && !args[1].startsWith('--')) ? args[1] : bots.data?.activeBotId;
    if (!botId || bots.data?.ok !== true) throw new Error('未确认目标机器人');
    const res = await apiCall('POST', `/api/host/bots/${encodeURIComponent(botId)}/qq/quick-login`, {});
    if (res.data?.ok !== true || !res.data.intentId) throw new Error(res.data?.error || '未确认快登请求');
    const {mode,stage,intentId}=res.data;
    console.log(JSON.stringify({ok:true,mode,stage,intentId}, null, 2));
    return;
  }

  if (cmd === 'verify-run') {
    const sup = new BotSupervisor({ repoRoot: REPO_ROOT, whaleHome: paths.home });
    const botId = (args[1] && !args[1].startsWith('--')) ? args[1] : sup.loadRegistry().activeBotId;
    const bot = sup.getBot(botId);
    if (!bot) {
      console.error(`[whale] 未找到机器人：${botId || '(空)'}`);
      process.exit(1);
    }
    const status = sup.getBotStatus(botId);
    if (status.runtime.qq.runMode === 'split-gui') {
      throw new Error('双号模式的听筒和发言记录不能合并验收，请分别核对各自的登录段。');
    }
    const healthDir = status.paths.healthDir;
    if (!fs.existsSync(healthDir)) {
      console.error(`[whale] 尚未产生健康事件目录：${healthDir}`);
      process.exit(1);
    }
    const { spawnSync } = await import('node:child_process');
    const passArgs = [path.join(REPO_ROOT, 'scripts', 'verify-login-run.mjs'), healthDir];
    const hours = flag('hours', '');
    if (hours) passArgs.push('--hours', hours);
    const runNum = flag('run', '');
    if (runNum) passArgs.push('--run', runNum);
    if (args.includes('--json')) passArgs.push('--json');
    const r = spawnSync(process.execPath, passArgs, { stdio: 'inherit' });
    process.exit(r.status ?? 1);
  }

  if (cmd === 'diag') {
    const res = await apiCall('GET', '/api/host/health-archive/export');
    const content = typeof res.text === 'string' ? res.text : JSON.stringify(res.data, null, 2);
    const outFile = flag('out', '');
    if (outFile) {
      fs.writeFileSync(outFile, content, 'utf8');
      console.log(`已导出脱敏诊断包至 ${outFile}`);
    } else {
      console.log(content);
    }
    return;
  }

  console.log(`Whale OneBot Cross-Platform CLI (Linux / Windows)
用法：
  whale doctor [--json]                        宿主机 5 项健康自检
  whale auth-url [--host 127.0.0.1 --port 41909] 打印带 Token 免登控制台地址
  whale quickstart [--name X --preset daily-balanced --groups 12345] 终端一步建机向导
  whale qq-install [--arch x64|arm64] [--deb|--exe] 官方 QQ 客户端免安装解包
  whale daemon [--host 127.0.0.1 --port 41909] 启动宿主管家守护进程
  whale status                                 查看宿主、本机 Bot 与多端状态
  whale start [botId] [--role agent|qq|bili|all]
  whale stop  [botId] [--role all|agent|qq|bili]
  whale qr          [botId] [--request]        终端显示 QQ 登录二维码（--request 按需触发一次）
  whale quick-login [botId]                    按需触发一次手动免扫码快登（不注销凭据、不自动重试）
  whale verify-run  [botId] [--hours 24|168] [--json] 离线复算登录段、终止路径与分钟双轨
  whale extensions                             查看本机全局扩展库（插件/MCP/技能）
  whale pair  [--uri whale-pair://v1?...]      生成本机 60s 配对码或配对远端节点
  whale peers                                  列出所有已连接/已配对的多端设备
  whale logs  [botId] [--role agent|qq|bili]   查看实时日志
  whale diag  [--out diag.json]                导出脱敏全栈健康诊断包
  whale service install|uninstall|unit         管理 Linux systemd --user 后台服务`);
}

main().catch((err) => {
  console.error('[whale]', err?.message || err);
  process.exit(1);
});
