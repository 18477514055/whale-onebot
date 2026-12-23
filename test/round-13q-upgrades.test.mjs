import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { OneBotCore } from '../src/core.mjs';
import { EXPECTED_ACCOUNT } from '../src/actions.mjs';
import { WebCgiClient } from '../src/bridge/web-cgi.mjs';
import { BotSupervisor } from '../linux/daemon/bot-registry.mjs';
import { DEFAULT_CONFIG, SAFE_BEHAVIOR_RESET_KEYS } from '../input/agent-app/src/core/config-legacy.js';
import { P2pHostServer } from '../linux/p2p/host-server.mjs';

class FakeBridge extends EventEmitter {
  constructor() {
    super();
    this.calls = [];
  }
  capabilities() {
    return ['send_group_msg', 'send_private_msg', 'send_msg', 'set_group_kick', 'get_login_info', 'get_status'];
  }
  async probe() {
    return {
      online: true,
      authenticated: true,
      sessionAuthorized: true,
      online_known: true,
      user_id: Number(EXPECTED_ACCOUNT),
      uid: 'u_testbot12345',
      sessionId: 'sess-anti-risk-1'
    };
  }
  async call(action, params) {
    this.calls.push({ action, params });
    return { message_id: this.calls.length };
  }
}

test('13Q-A: OneBotCore enforces P1 global rate cap, cross-chat 10-min dedup, and P3 risk defense levels', async () => {
  let now = 10_000;
  const bridge = new FakeBridge();
  const core = new OneBotCore({
    bridge,
    authorizationPolicy: 'native-session',
    conversationPolicy: 'original',
    minimumWriteIntervalMs: 850,
    writeJitterMaxMs: 950,
    globalMaxPerMinute: 4,
    globalMaxPerHour: 120,
    dedupWindowMs: 600_000,
    dedupMaxTargets: 2,
    clock: () => now
  });

  // 1) Cross-chat dedup: dedupMaxTargets=2 allows 2 distinct groups, blocks the 3rd distinct group
  const r1 = await core.dispatch({ action: 'send_group_msg', params: { group_id: 10001, message: '欢迎加入我们的新群公告通知' } });
  assert.equal(r1.retcode, 0);
  now += 2500;
  const r2 = await core.dispatch({ action: 'send_group_msg', params: { group_id: 10002, message: '欢迎加入我们的新群公告通知' } });
  assert.equal(r2.retcode, 0);
  now += 2500;
  const r3 = await core.dispatch({ action: 'send_group_msg', params: { group_id: 10003, message: '欢迎加入我们的新群公告通知' } });
  assert.equal(r3.retcode, 1429);
  assert.match(r3.wording || '', /duplicate/i);
  assert.equal(core.metrics.dedupBlocked, 1);

  // 2) Yellow defense halves per-minute cap (4 -> 2); we already sent 2 in this minute so next distinct text is blocked
  core.setRiskDefenseLevel('yellow');
  assert.equal(core.getRiskDefenseLevel(), 'yellow');
  now += 4000;
  const rYellow = await core.dispatch({ action: 'send_group_msg', params: { group_id: 10004, message: '完全不同的正常消息' } });
  assert.equal(rYellow.retcode, 1429);
  assert.match(rYellow.wording || '', /rate cap/i);

  // 3) Red defense pauses all outbound writes immediately even after minute window passes
  now += 70_000;
  core.setRiskDefenseLevel('red');
  const rRed = await core.dispatch({ action: 'send_group_msg', params: { group_id: 10005, message: '红灯期尝试发消息' } });
  assert.equal(rRed.retcode, 1429);
  assert.match(rRed.wording || '', /RED/i);

  // 4) Back to green allows sends again
  core.setRiskDefenseLevel('green');
  const rGreen = await core.dispatch({ action: 'send_group_msg', params: { group_id: 10005, message: '恢复绿灯后发送成功' } });
  assert.equal(rGreen.retcode, 0);
  core.close();
});

test('13Q-B: WebCgiClient sends desktop Electron/Chrome UA (never Android Mobile) and Referer + rate limit', async () => {
  const seenHeaders = [];
  const fakeFetch = async (url, init) => {
    seenHeaders.push({ url, headers: init?.headers || {} });
    return {
      status: 200,
      headers: { get: () => '', getSetCookie: () => [] },
      text: async () => JSON.stringify({ ec: 0, create: [], manage: [], join: [] })
    };
  };
  const client = new WebCgiClient({
    getUin: () => '222222222',
    getTipOff: () => ({ getPskey: async () => ({ domainPskeyMap: { 'qun.qq.com': 'testpskey123456' } }) }),
    fetchImpl: fakeFetch,
    minIntervalMs: 0,
    maxPerMinute: 2
  });

  await client.getGroupList({ noCache: true });
  assert.equal(seenHeaders.length, 1);
  const ua = String(seenHeaders[0].headers['user-agent'] || '');
  assert.ok(!/Android|Mobile/i.test(ua), `UA must not be Android/Mobile, got: ${ua}`);
  assert.match(ua, /Electron\/|Chrome\//);
  assert.match(String(seenHeaders[0].headers.referer || ''), /^https:\/\/qun\.qq\.com\//);

  await client.getGroupList({ noCache: true });
  await assert.rejects(() => client.getGroupList({ noCache: true }), /rate cap/i);
});

test('13Q-C: config-legacy.js P1 defaults match calibrated baseline and SAFE_BEHAVIOR_RESET_KEYS excludes secrets/whitelist/persona/admin', () => {
  assert.equal(DEFAULT_CONFIG.send.maxPerMinute, 6);
  assert.equal(DEFAULT_CONFIG.send.maxPerHour, 80);
  assert.equal(DEFAULT_CONFIG.send.globalMaxPerMinute, 10);
  // Unconfigured runtime, not the separately selected 180/h preset.
  assert.equal(DEFAULT_CONFIG.send.globalMaxPerHour, 150);
  assert.match(fs.readFileSync('android/container-bot.mjs','utf8'), /globalMaxPerHour:\s*150\b/);
  assert.match(fs.readFileSync('src/protocol-standalone.mjs','utf8'), /globalMaxPerHour:\s*150\b/);
  assert.equal(DEFAULT_CONFIG.send.dedupWindowMs, 600000);
  assert.equal(DEFAULT_CONFIG.send.dedupMaxTargets, 3);
  assert.equal(DEFAULT_CONFIG.antiRisk.enabled, true);
  assert.equal(DEFAULT_CONFIG.antiRisk.autoReadReceipt.enabled, true);
  assert.equal(DEFAULT_CONFIG.antiRisk.sleepPresence.enabled, true);
  assert.equal(DEFAULT_CONFIG.humanize.enabled, true);
  assert.equal(DEFAULT_CONFIG.proactive.enabled, true);

  for (const protectedKey of ['api', 'providers', 'providerKeys', 'allow', 'deny', 'persona', 'admin', 'cannedReplies', 'mcp', 'plugins', 'workPartition']) {
    assert.ok(!SAFE_BEHAVIOR_RESET_KEYS.includes(protectedKey), `Reset keys must NEVER include ${protectedKey}`);
  }
});

test('13Q-D: BotSupervisor assigns natural desktop hostname + fixed MAC (never deb-arm64-*)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-reg-13q-'));
  try {
    const reg = new BotSupervisor({ repoRoot: path.resolve('.'), whaleHome: tmp });
    const bot = reg.createBot({ name: 'AntiRiskBot' });
    assert.ok(bot.fakeHostname && !/^deb-(arm64|x64)-/.test(bot.fakeHostname), `Bad hostname: ${bot.fakeHostname}`);
    // 物理网卡全局单播真实 OUI（低两位必须为 0，严禁 0x02 LAA 虚拟网卡位）
    assert.match(bot.fakeMac || '', /^[0-9a-f][048c](:[0-9a-f]{2}){5}$/i);
    assert.equal(reg.countRunningQq(), 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('13Q-E: P2pHostServer persists Bilibili 36 settings & Douyin config/queue to local disk (no empty stubs)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-rpc-13q-'));
  try {
    const sup = new BotSupervisor({ repoRoot: path.resolve('.'), whaleHome: tmp });
    const bot = sup.createBot({ name: 'CrossPlatBot', platforms: ['bilibili', 'douyin'] });
    const memVault = new Map();
    const fakeDaemon = {
      repoRoot: path.resolve('.'),
      supervisor: sup,
      vault: {
        get: (k) => memVault.get(k) || null,
        set: (k, v) => { memVault.set(k, v); },
        delete: (k) => { memVault.delete(k); }
      }
    };
    const rpc = new P2pHostServer({ daemon: fakeDaemon });

    const biliBefore = await rpc.dispatchLocalRpc('bili.settingsGet', { botId: bot.id });
    assert.equal(biliBefore.ok, true);
    const biliSaved = await rpc.dispatchLocalRpc('bili.settingsSet', {
      botId: bot.id,
      settings: { enabled: true, mode: 'active', pollIntervalSec: 180, dailyReplyCap: 15 }
    });
    assert.equal(biliSaved.ok, true);
    const biliAfter = await rpc.dispatchLocalRpc('bili.settingsGet', { botId: bot.id });
    assert.equal(biliAfter.settings.enabled, true);
    assert.equal(biliAfter.settings.pollIntervalSec, 180);

    const dyCfg = await rpc.dispatchLocalRpc('douyin.configSet', {
      botId: bot.id,
      config: { browseEnabled: true, dailyBrowseBudget: 25, actions: { comment: 'auto' } }
    });
    assert.equal(dyCfg.ok, true);
    const dyLoaded = await rpc.dispatchLocalRpc('douyin.configGet', { botId: bot.id });
    assert.equal(dyLoaded.config.browseEnabled, true);
    assert.equal(dyLoaded.config.dailyBrowseBudget, 25);
    assert.equal(dyLoaded.config.actions.comment, 'auto');

    const qAdd = await rpc.dispatchLocalRpc('douyin.queueAdd', { botId: bot.id, url: 'https://www.douyin.com/video/7400000000000000001' });
    assert.equal(qAdd.ok, true);
    const qGet = await rpc.dispatchLocalRpc('douyin.queueGet', { botId: bot.id });
    assert.equal(qGet.items.length, 1);
    const firstUrl = typeof qGet.items[0] === 'string' ? qGet.items[0] : qGet.items[0]?.url;
    assert.match(firstUrl || '', /douyin\.com\/video\//);

    const qClr = await rpc.dispatchLocalRpc('douyin.queueClear', { botId: bot.id });
    assert.equal(qClr.ok, true);
    const qAfter = await rpc.dispatchLocalRpc('douyin.queueGet', { botId: bot.id });
    assert.equal(qAfter.items.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('13Q-F: build-release-views.mjs fails fast if a core entry is missing file or manifestSha256', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-views-13q-'));
  try {
    const brokenIndex = path.join(tmp, 'broken-index.json');
    fs.writeFileSync(brokenIndex, JSON.stringify({
      schemaVersion: 2,
      current: '1.2.39',
      components: {
        core: [{ version: '1.2.39', sha256: 'a'.repeat(64), url: 'https://example.com/bot-core-1.2.39.zip' }]
      }
    }), 'utf8');
    let failed = false;
    let errText = '';
    try {
      execFileSync(process.execPath, [path.resolve('scripts/build-release-views.mjs'), '--full', brokenIndex, '--out', path.join(tmp, 'views')], { encoding: 'utf8', stdio: 'pipe' });
    } catch (e) {
      failed = true;
      errText = String(e.stderr || e.stdout || e.message);
    }
    assert.equal(failed, true, 'build-release-views.mjs must fail when core entry lacks file/manifestSha256');
    assert.match(errText, /file|manifestSha256/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
