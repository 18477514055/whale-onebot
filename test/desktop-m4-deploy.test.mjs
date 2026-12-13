/**
 * [layer: shell-desktop] M4 跨端桌面控制台、4 目标部署管理器、本机 WSL 2 免配对桥接、
 * SSH 双模式部署、一键新建机器人与 Linux 自包含 tar.gz 发行包综合验证。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseWslListOutput, winToWslPath, detectWslEnvironment } from '../desktop/deploy/wsl2-bridge.mjs';
import { buildOneLineInstallCommand, extractPairUriFromOutput, buildSshArgs } from '../desktop/deploy/ssh-deployer.mjs';
import { DeployTargetManager, WindowsRuntimeAdapter } from '../desktop/deploy/target-manager.mjs';
import { WhaleLinuxDaemon } from '../linux/daemon/host-daemon.mjs';
import { P2pHostServer } from '../linux/p2p/host-server.mjs';
import { ControllerPool } from '../linux/p2p/controller-pool.mjs';
import { encodeQrMatrix } from '../linux/web-ui/src/utils/qrSvg.js';
import { parseQqHealth, isSafeTencentUrl } from '../linux/web-ui/src/utils/qqHealth.js';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const makeTmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test('WSL 2 parser handles UTF-16LE wsl.exe output & winToWslPath conversion', () => {
  const sample = '  NAME      STATE           VERSION\r\n* Debian    Running         2\r\n  Ubuntu    Stopped         2\r\n  Legacy    Stopped         1\r\n';
  const utf16 = Buffer.from('\uFEFF' + sample, 'utf16le');
  const distros = parseWslListOutput(utf16);
  assert.equal(distros.length, 3);
  assert.deepEqual(distros[0], { name: 'Debian', state: 'Running', version: 2, isDefault: true });
  assert.deepEqual(distros[1], { name: 'Ubuntu', state: 'Stopped', version: 2, isDefault: false });
  assert.equal(winToWslPath('D:\\qq-onebot\\linux\\daemon'), '<repo>/linux/daemon');

  if (process.platform === 'win32') {
    const live = detectWslEnvironment();
    assert.equal(live.supportedHost, true);
    assert.ok(Array.isArray(live.wsl2Distros));
  }
});

test('WindowsRuntimeAdapter detects M2 native QQ runtime & SSH deployer validates inputs and parses pair URI', () => {
  const cap = WindowsRuntimeAdapter.capability({ repoRoot: REPO_ROOT });
  const hasWinNative = fs.existsSync(path.join(REPO_ROOT, 'windows', 'native', 'x64', 'loader.node'))
    && fs.existsSync(path.join(REPO_ROOT, 'windows', 'native', 'x64', 'onebot-node-host.dll'));
  assert.equal(cap.supported, hasWinNative);
  assert.equal(cap.qqProtocolReady, hasWinNative);
  assert.equal(cap.agentControlReady, true);
  assert.equal(cap.dualRoleReady, true);

  const cmd = buildOneLineInstallCommand({ mirrorPrefix: 'https://hk.gh-proxy.org', p2pPort: 41988 });
  assert.match(cmd, /hk\.gh-proxy\.org/);
  assert.match(cmd, /whale-onebot-linux-/);
  assert.match(cmd, /\.\/bin\/whale pair/);

  const uri = extractPairUriFromOutput('ok\n│ whale-pair://v1?pkc=ABC123&s=XYZ&e=1999999999 │\ndone');
  assert.equal(uri, 'whale-pair://v1?pkc=ABC123&s=XYZ&e=1999999999');

  const args = buildSshArgs({ host: '10.0.0.8', port: 2222, username: 'ubuntu', keyPath: '~/.ssh/id_ed25519' });
  assert.ok(args.includes('-p') && args.includes('2222') && args.includes('ubuntu@10.0.0.8'));
  assert.throws(() => buildSshArgs({ host: 'bad;rm -rf /', username: 'root' }), /无效/);
});

test('DeployTargetManager 4-target catalog, /api/wizard/test-llm & /api/wizard/create-bot E2E', async () => {
  const dir = makeTmp('whale-m4-wizard-');
  // 启动本地 Mock OpenAI LLM 端点用于测连通性
  const mockLlm = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'chatcmpl-test', choices: [{ message: { content: 'ok' } }] }));
  });
  await new Promise((r) => mockLlm.listen(0, '127.0.0.1', r));
  const llmPort = mockLlm.address().port;

  const d = new WhaleLinuxDaemon({ repoRoot: REPO_ROOT, host: '127.0.0.1', port: 0, whaleHome: dir });
  const p2pHost = new P2pHostServer({ daemon: d, host: '127.0.0.1', port: 0, deviceName: 'M4-Test-Hub' });
  await p2pHost.start();
  const pool = new ControllerPool({ stateDir: d.supervisor.paths.stateDir, identity: p2pHost.identity, deviceName: p2pHost.deviceName });
  d.attachP2P({ p2pHost, controllerPool: pool });
  // Do not start/stop a developer's WSL daemon or reuse the model gateway's port.
  const ports = [http.createServer(), http.createServer()];
  await Promise.all(ports.map(s => new Promise((resolve, reject) => s.once('error', reject).listen(0, '127.0.0.1', resolve))));
  const [wslPort, p2pPort] = ports.map(s => s.address().port);
  await Promise.all(ports.map(s => new Promise(resolve => s.close(resolve))));
  const dm = new DeployTargetManager({ stateDir: d.supervisor.paths.stateDir, repoRoot: REPO_ROOT, wslPort });
  dm.wslBridge.p2pPort = p2pPort;
  const startIsolated = dm.wslBridge.startAndEnsure.bind(dm.wslBridge);
  const whaleHome = `/tmp/whale-m4-${process.pid}-${Date.now()}`;
  dm.wslBridge.startAndEnsure = opts => startIsolated({ ...opts, whaleHome });
  d.attachDeployManager(dm);

  try {
    const addr = await d.start();
    const cat = await (await fetch(`${addr.url}/api/deploy/catalog`)).json();
    assert.equal(cat.ok, true);
    assert.equal(cat.onboarded, false);
    assert.ok(cat.targets.some((t) => t.id === 'cloud-server' && t.controlMode === 'remote-p2p'));
    assert.ok(cat.targets.some((t) => t.id === 'local-server' && t.controlMode === 'remote-p2p'));
    if (process.platform === 'win32') {
      assert.ok(cat.targets.some((t) => t.id === 'local-wsl2' && t.needsPairing === false && t.controlMode === 'local'));
      assert.ok(cat.targets.some((t) => t.id === 'local-windows' && t.dualRole === true && t.needsPairing === false));
    }

    // 测模型连通性
    const llmTest = await (await fetch(`${addr.url}/api/wizard/test-llm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: `http://127.0.0.1:${llmPort}/v1`, apiKey: 'sk-test', model: 'gpt-4o-mini' })
    })).json();
    assert.equal(llmTest.ok, true);

    // 并列一键新建机器人（从零开箱，不搬迁旧数据）
    const created = await (await fetch(`${addr.url}/api/wizard/create-bot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetPeerId: 'local',
        name: '新用户首发测试号',
        roleText: '友善幽默的测试伙伴',
        baseUrl: `http://127.0.0.1:${llmPort}/v1`,
        model: 'gpt-4o-mini',
        platforms: ['qq', 'bili'],
        autoStartAgent: false
      })
    })).json();
    assert.equal(created.ok, true);
    assert.equal(created.bot.name, '新用户首发测试号');
    const cfgPath = path.join(created.bot.paths.dataDir, 'config.json');
    const savedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(savedCfg.persona.botName, '新用户首发测试号');
    assert.equal(savedCfg.llm.model, 'gpt-4o-mini');

    // 若本机为 Windows 且装有 WSL 2 发行版，实测「本机 WSL 2 免配对一键部署 + 跨桥 RPC + 5项自检」端到端闭环！
    if (process.platform === 'win32' && cat.targets.find((t) => t.id === 'local-wsl2')?.available) {
      const dep = await (await fetch(`${addr.url}/api/deploy/local-wsl2`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      })).json();
      assert.equal(dep.ok, true, dep.error);
      assert.equal(dep.peer.peerId, 'local-wsl2');
      assert.equal(dep.peer.controlMode, 'local');

      const peersRes = await (await fetch(`${addr.url}/api/peers`)).json();
      const wslPeer = peersRes.peers.find((p) => p.peerId === 'local-wsl2');
      assert.ok(wslPeer && wslPeer.connected && wslPeer.isLocal && wslPeer.needsPairing === false);

      const snapRes = await (await fetch(`${addr.url}/api/peers/local-wsl2/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'system.snapshot', params: {} })
      })).json();
      assert.equal(snapRes.ok, true);
      assert.equal(snapRes.result.os, 'linux');

      const wslDoc = await (await fetch(`${addr.url}/api/peers/local-wsl2/host/doctor`)).json();
      assert.equal(wslDoc.ok, true);
      assert.ok(wslDoc.checks.length >= 5);
    }
  } finally {
    await d.stop();
    await new Promise((r) => mockLlm.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Linux x64 self-contained release bundle dist/whale-onebot-linux-x64-1.3.0.tar.gz integrity', (t) => {
  const tarPath = path.join(REPO_ROOT, 'dist', 'whale-onebot-linux-x64-1.3.0.tar.gz');
  if (!fs.existsSync(tarPath)) {
    t.skip('Prebuilt dist bundle not present in clean source checkout (run pack-linux-release.mjs to build)');
    return;
  }
  assert.ok(fs.statSync(tarPath).size > 20 * 1024 * 1024, 'Bundle should include Node v24 runtime (>20 MB)');
  const listing = execFileSync('tar', ['-tzf', tarPath], { encoding: 'utf8' });
  for (const mustHave of [
    'runtime/bin/node',
    'linux/native/x64/loader.node',
    'linux/native/x64/libonebot-node-host.so',
    'linux/native/x64/libwhale-device.so',
    'linux/web-ui/dist/index.html',
    'runtime-core/config-schema.json',
    'bin/whale',
    'install.sh'
  ]) {
    assert.ok(listing.includes(mustHave), `Missing expected bundle entry: ${mustHave}`);
  }
});

test('Desktop QR SVG generator & QQ health/anomaly/Tencent URL guards work accurately', () => {
  // 1) QR encoder produces valid square finder patterns for pair URIs and long verify URLs
  for (const txt of [
    'whale-pair://v1?pkc=ABCDEFG123456&s=xyz&e=1999999999',
    'https://ssl.captcha.qq.com/cap_union_new_show?aid=16&sid=test-very-long-session-id-1234567890'
  ]) {
    const { size, modules } = encodeQrMatrix(txt);
    assert.ok(size >= 21 && (size - 17) % 4 === 0, `unexpected QR size ${size}`);
    assert.equal(modules.length, size);
    // 左上定位块 7x7 外黑圈与中心 3x3 黑块
    for (let i = 0; i < 7; i++) {
      assert.equal(modules[0][i], 1);
      assert.equal(modules[6][i], 1);
      assert.equal(modules[i][0], 1);
      assert.equal(modules[i][6], 1);
    }
    assert.equal(modules[3][3], 1);
    assert.equal(modules[1][1], 0);
  }

  // 2) QQ 健康状态解析：唤醒后哑火 / 连出 1504 / 持续 MSF=0 绝不报在线绿灯，且识别官方安全域名
  assert.equal(isSafeTencentUrl('https://ti.qq.com/safe/verify?sid=1'), true);
  assert.equal(isSafeTencentUrl('https://evil.example.com/phish'), false);

  const wakeDead = parseQqHealth({
    containerRunning: true,
    botStateJson: JSON.stringify({
      phase: 'agent-running',
      uin: '100000001',
      msfStatus: '1',
      health: { anomaly: { postWakeSilentSuspected: true } }
    })
  });
  assert.equal(wakeDead.online, false);
  assert.match(wakeDead.badge, /疑似哑火/);
  assert.match(wakeDead.silenceAlertBadge, /唤醒后零入站/);

  const fail1504 = parseQqHealth({
    containerRunning: true,
    botStateJson: JSON.stringify({
      phase: 'agent-running',
      uin: '100000001',
      msfStatus: '1',
      health: { anomaly: { outboundFailCount: 2, lastOutboundFailCode: '1504' } }
    })
  });
  assert.equal(fail1504.online, false);
  assert.match(fail1504.badge, /1504/);
});

test('M4 Desktop Dual-Role Bidirectional Control: PC controls Phone AND Phone controls PC over P2P', async () => {
  const pcDir = makeTmp('whale-m4-dual-pc-');
  const phoneDir = makeTmp('whale-m4-dual-phone-');

  const pcDaemon = new WhaleLinuxDaemon({ repoRoot: REPO_ROOT, host: '127.0.0.1', port: 0, whaleHome: pcDir });
  const pcP2p = new P2pHostServer({ daemon: pcDaemon, host: '127.0.0.1', port: 0, deviceName: 'Desktop-Windows-DualRole' });
  await pcP2p.start();
  const pcPool = new ControllerPool({ stateDir: pcDaemon.supervisor.paths.stateDir, identity: pcP2p.identity, deviceName: pcP2p.deviceName, myOs: 'windows' });
  pcDaemon.attachP2P({ p2pHost: pcP2p, controllerPool: pcPool });

  const phoneDaemon = new WhaleLinuxDaemon({ repoRoot: REPO_ROOT, host: '127.0.0.1', port: 0, whaleHome: phoneDir });
  const phoneP2p = new P2pHostServer({ daemon: phoneDaemon, host: '127.0.0.1', port: 0, deviceName: 'Android-Phone-Peer' });
  await phoneP2p.start();
  const phonePool = new ControllerPool({ stateDir: phoneDaemon.supervisor.paths.stateDir, identity: phoneP2p.identity, deviceName: phoneP2p.deviceName, myOs: 'android' });
  phoneDaemon.attachP2P({ p2pHost: phoneP2p, controllerPool: phonePool });

  try {
    await pcDaemon.start();
    await phoneDaemon.start();

    // 方向 1：电脑管手机（PC 作为主控配对连接 Phone 被控端）
    const phonePair = phoneP2p.createPairingTicket();
    const pcToPhone = await pcPool.pairAndConnect({
      uri: phonePair.uri,
      endpointOverride: `127.0.0.1:${phoneP2p.listenPort}`,
      os: 'android'
    });
    const phoneSnap = await pcPool.callRpc(pcToPhone.peerId, 'system.snapshot', {});
    assert.ok(phoneSnap && phoneSnap.os);
    const phoneCreated = await pcPool.callRpc(pcToPhone.peerId, 'bots.create', { name: '电脑远程建的手机Bot', platforms: ['qq'] });
    assert.ok(phoneCreated?.bot?.id || phoneCreated?.id);

    // 方向 2：手机管电脑（Phone 反向配对连接 PC 桌面端作为被控端）
    const pcPair = pcP2p.createPairingTicket();
    const phoneToPc = await phonePool.pairAndConnect({
      uri: pcPair.uri,
      endpointOverride: `127.0.0.1:${pcP2p.listenPort}`,
      os: 'windows'
    });
    const pcSnap = await phonePool.callRpc(phoneToPc.peerId, 'system.snapshot', {});
    assert.ok(pcSnap && pcSnap.os);
    const pcCreated = await phonePool.callRpc(phoneToPc.peerId, 'bots.create', { name: '手机远程建的电脑Bot', platforms: ['qq'] });
    assert.ok(pcCreated?.bot?.id || pcCreated?.id);

    // 核验双方本地状态均真实落盘
    assert.ok(phoneDaemon.supervisor.listBots().some((b) => b.name === '电脑远程建的手机Bot'));
    assert.ok(pcDaemon.supervisor.listBots().some((b) => b.name === '手机远程建的电脑Bot'));
  } finally {
    pcPool.closeAll();
    phonePool.closeAll();
    await pcDaemon.stop();
    await phoneDaemon.stop();
    fs.rmSync(pcDir, { recursive: true, force: true });
    fs.rmSync(phoneDir, { recursive: true, force: true });
  }
});
