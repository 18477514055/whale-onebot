import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditClientConsistency } from '../src/protocol/consistency.mjs';
import {
  MonitorEventLog,
  RiskProfileStore,
  EgressIpMonitor,
  CallbackObserver,
  translateMonitorEvent
} from '../src/protocol/monitor-telemetry.mjs';
import { normalizeProxyUrl, maskProxyUrl, createProxiedFetch } from '../src/bridge/proxy-fetch.mjs';
import { createOneBotService } from '../src/service.mjs';
import { NativeBridge } from '../src/bridge/native-bridge.mjs';
import { EventEmitter } from 'node:events';

test('M1-1: auditClientConsistency 放行自洽字段并精准检出内核串/跨架构/Android UA 矛盾', () => {
  const good = auditClientConsistency({
    platform: 'linux',
    arch: 'x64',
    unameRelease: '6.1.0-28-amd64',
    platVer: 'Linux 6.1.0-28-amd64',
    clientVer: '3.2.36-55173',
    pkgVersion: '3.2.36-55173',
    appid: '537404088',
    pkgAppid: '537404088',
    initOsVersion: 'Debian GNU/Linux 12 (bookworm)',
    rdeliveryOsVersion: 'Debian GNU/Linux 12 (bookworm)',
    deviceOsVer: 'Debian GNU/Linux 12 (bookworm)',
    vendorOsName: 'Debian',
    bundledId: 'com.tencent.qq.linux',
    hostName: 'debian-desktop-072e',
    webCgiUa: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 QQ/3.2.36-55173 Safari/537.36'
  });
  assert.equal(good.ok, true);
  assert.equal(good.mismatchCount, 0);

  const bad = auditClientConsistency({
    platform: 'linux',
    arch: 'x64',
    unameRelease: '6.1.0-28-arm64',
    platVer: 'Linux 6.1.0-28-arm64',
    clientVer: '3.2.36-55173',
    pkgVersion: '3.2.35-54395',
    appid: '537404088',
    pkgAppid: '537391511',
    initOsVersion: '#1 SMP PREEMPT_DYNAMIC Debian 6.1.119-1',
    rdeliveryOsVersion: 'Debian GNU/Linux 12 (bookworm)',
    deviceOsVer: 'Windows 11',
    vendorOsName: 'Debian',
    bundledId: 'com.tencent.qq.win32',
    hostName: 'localhost',
    webCgiUa: 'Mozilla/5.0 (Linux; Android 13; Mobile)'
  });
  assert.equal(bad.ok, false);
  const ids = new Set(bad.mismatches.map((m) => m.id));
  assert.equal(ids.has('arch_kernel_match'), true);
  assert.equal(ids.has('os_version_consistent'), true);
  assert.equal(ids.has('device_os_match'), true);
  assert.equal(ids.has('bundle_id_match'), true);
  assert.equal(ids.has('web_cgi_ua_match'), true);
  assert.equal(ids.has('hostname_valid'), true);
});

test('M1-2: MonitorEventLog 人话翻译与脱敏 + RiskProfileStore 跨重启持久档案 + CallbackObserver', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-m1-mon-'));
  try {
    const log = new MonitorEventLog(dir, { botId: 'bot-test' });
    const ev1 = log.record({ code: '1006501', message: '账号触发安全校验 Bearer secret_token_123456' });
    assert.equal(ev1.category, 'offline');
    assert.equal(ev1.severity, 'critical');
    assert.match(ev1.title, /1006501/);
    assert.ok(!ev1.detail.includes('secret_token_123456'));

    const tr1429 = translateMonitorEvent('SEND_RATE_BLOCKED');
    assert.equal(tr1429.category, 'error');
    assert.match(tr1429.title, /1429/);

    const rp1 = new RiskProfileStore(dir);
    rp1.noteLogin('123456789');
    rp1.recordKick({ code: '1006501', msg: 'security' });
    const rp2 = new RiskProfileStore(dir);
    const sum = rp2.summary();
    assert.equal(sum.recentKicks72h, 1);
    assert.equal(sum.advisoryLevel, 'high');
    assert.equal(sum.uinMask, '123***89');

    const cbObs = new CallbackObserver(log);
    const wrapped = cbObs.wrap('O3.getOnAmgomDataPiece');
    wrapped('sample');
    wrapped('sample2');
    assert.equal(cbObs.snapshot().counts['O3.getOnAmgomDataPiece'], 2);
    const recent = log.readRecent(10);
    assert.ok(recent.some((e) => e.code === 'CALLBACK_OBSERVED'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M1-3: EgressIpMonitor 出口 IP 基线记录与跳变/抖动归档进监测中心', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-m1-egress-'));
  try {
    const log = new MonitorEventLog(dir, { botId: 'bot-net' });
    const ips = ['1.2.3.4', '5.6.7.8', '9.10.11.12'];
    let idx = 0;
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ip: ips[idx++] })
    });
    const mon = new EgressIpMonitor(dir, { monitorLog: log, fetchImpl: mockFetch });
    const s1 = await mon.probeOnce({ isLoginBaseline: true });
    assert.equal(s1.loginIp, '1.2.3.4');
    assert.equal(s1.changedSinceLogin, false);

    const s2 = await mon.probeOnce();
    assert.equal(s2.currentIp, '5.6.7.8');
    assert.equal(s2.changedSinceLogin, true);

    const s3 = await mon.probeOnce();
    assert.equal(s3.changesLast30m, 2);

    const codes = log.readRecent(10).map((e) => e.code);
    assert.ok(codes.includes('EGRESS_IP_READY'));
    assert.ok(codes.includes('EGRESS_IP_CHANGED'));
    assert.ok(codes.includes('EGRESS_IP_FLAP'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M1-4: proxy-fetch URL 规范化、脱敏与直连透传', async () => {
  assert.equal(normalizeProxyUrl('socks5://user:pass@127.0.0.1:1080'), 'socks5://user:pass@127.0.0.1:1080');
  assert.equal(normalizeProxyUrl('ftp://bad.host:21'), '');
  assert.equal(maskProxyUrl('http://alice:supersecret@127.0.0.1:7890'), 'http://alice:***@127.0.0.1:7890');
  let called = 0;
  const fn = createProxiedFetch({
    proxyUrl: '',
    baseFetch: async () => { called += 1; return { ok: true, status: 200 }; }
  });
  const res = await fn('https://example.com');
  assert.equal(res.ok, true);
  assert.equal(called, 1);
});

test('M1-5: service.mjs 正确向 OneBotCore 透传 lightStateMaxPerGroup5Min', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-m1-svc-'));
  try {
    const fakeBridge = Object.assign(new EventEmitter(), {
      attached: true,
      capabilities: () => ['mark_group_msg_as_read'],
      probe: async () => ({ user_id: 200000001, nickname: 'test', online: true }),
      call: async () => ({}),
      detach: () => {}
    });
    const svc = await createOneBotService({
      bridge: fakeBridge,
      projectRoot: dir,
      token: '0123456789abcdef0123456789abcdef',
      port: 0,
      wsPort: 0,
      startOffline: true,
      lightStateMaxPerGroup5Min: 7
    });
    try {
      assert.equal(svc.core.lightStateMaxPerGroup5Min, 7);
    } finally {
      await svc.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M1-6: NativeBridge 持久化读缓存（members 命中缓存与入退群失效）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-m1-cache-'));
  try {
    let nativeMemberCalls = 0;
    const fakeSession = {
      getSessionId: () => 'sess-1',
      getMsgService: () => ({}),
      getGroupService: () => ({
        getAllMemberList: async () => {
          nativeMemberCalls += 1;
          const m = new Map();
          m.set('u_1001', { uid: 'u_1001', uin: '10001', nick: 'Alice', cardName: 'A', role: 2 });
          return { errCode: 0, result: { finish: true, infos: m } };
        }
      })
    };
    const { currentBotUin } = await import('../src/config/account.mjs');
    const botUin = Number(currentBotUin());
    const bridge = new NativeBridge({
      session: fakeSession,
      identityProbe: async () => ({ user_id: botUin, uid: 'u_bot', sessionId: 'sess-1', online: true }),
      authorizationPolicy: 'native-session',
      conversationPolicy: 'original',
      stateDir: dir,
      readCacheTtlMs: 60_000
    });
    bridge.identity = { user_id: botUin, uid: 'u_bot', sessionId: 'sess-1' };
    bridge.probe = async () => bridge.identity;
    bridge.attached = true;
    bridge.generation = 1;
    bridge.group = fakeSession.getGroupService();

    const r1 = await bridge.members('998877', { signal: new AbortController().signal }, false);
    const r2 = await bridge.members('998877', { signal: new AbortController().signal }, false, { uin: '10001', uid: 'u_1001' });
    assert.equal(r1.length, 1);
    assert.equal(r2.length, 1);
    assert.equal(nativeMemberCalls, 1, '第二次查单人应直接命中成员缓存，不再扫全群');

    // 入退群通知触发对应群缓存失效
    bridge.emitNotice({ post_type: 'notice', notice_type: 'group_increase', group_id: 998877, user_id: 10002 });
    const r3 = await bridge.members('998877', { signal: new AbortController().signal }, false);
    assert.equal(r3.length, 1);
    assert.equal(nativeMemberCalls, 2, '收到入群通知后应失效旧缓存并重新拉取');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M1-7: android/container-bot.mjs 严禁硬编码 ../src/ 静态导入，按 PROJECT 动态解析防止安卓 proot 秒退', () => {
  const botSrc = fs.readFileSync(new URL('../android/container-bot.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(
    botSrc,
    /^\s*import\s+[\s\S]*?from\s+['"]\.\.\/src\//m,
    'android/container-bot.mjs 在安卓容器内位于 /opt/whale/，静态 ../src/ 导入会触发 ERR_MODULE_NOT_FOUND 秒退'
  );
  assert.match(botSrc, /resolveProjectModuleUrl\('src\/protocol\/consistency\.mjs'\)/);
  assert.match(botSrc, /resolveProjectModuleUrl\('src\/protocol\/monitor-telemetry\.mjs'\)/);
  assert.match(botSrc, /resolveProjectModuleUrl\('src\/bridge\/proxy-fetch\.mjs'\)/);
  assert.match(botSrc, /resolveProjectModuleUrl\('src\/bridge\/web-cgi\.mjs'\)/);
});

test('M1-8: ContainerService 对 legacy 与内置环境均无条件同步最新 loader.node（避免缺 RTLD_GLOBAL libgnutls 致 libbugly 报错）', () => {
  const csSrc = fs.readFileSync(
    new URL('../android/app/src/com/whaleonebot/ContainerService.java', import.meta.url),
    'utf8'
  );
  assert.match(
    csSrc,
    /extractAssetAlways\("native\/libwhale-device\.so"[\s\S]{0,650}extractAssetAlways\("native\/loader\.node"/,
    'legacy rootfs 也必须与 libwhale-device.so 一同更新 loader.node，避免 undefined symbol: gnutls_free'
  );
});

test('M1-9: 补齐 NodeContextifyContextMetrics1 导出、legacy 同步 libonebot-node-host.so 且 QqDebFetch 优先使用小写 /qqfile/qqntv2/', () => {
  const hostSrc = fs.readFileSync(new URL('../src/native/node-host.cc', import.meta.url), 'utf8');
  assert.match(hostSrc, /int NodeContextifyContextMetrics1\(char\*\* out_list, int max_count, int max_len\)/);
  assert.match(hostSrc, /application\.asar\/app_launcher\/index\.js/);

  const buildSrc = fs.readFileSync(new URL('../scripts/build-linux-native.mjs', import.meta.url), 'utf8');
  assert.match(buildSrc, /NodeContextifyContextMetrics1;/);

  const csSrc = fs.readFileSync(new URL('../android/app/src/com/whaleonebot/ContainerService.java', import.meta.url), 'utf8');
  assert.match(csSrc, /extractAssetAlways\("native\/loader\.node"[\s\S]{0,300}extractAssetAlways\("native\/libonebot-node-host\.so"/);

  const fetchSrc = fs.readFileSync(new URL('../android/app/src/com/whaleonebot/ui/QqDebFetch.java', import.meta.url), 'utf8');
  assert.match(fetchSrc, /replace\("\/qqfile\/QQNTV2\/",\s*"\/qqfile\/qqntv2\/"\)/);
});

test('M1-10: 补齐 PerfTrace 导出、只读查询频控、MSF 10m 微闪断/1006507 黄灯降速与 EgressIpMonitor 防双栈假跳变', async () => {
  const hostSrc = fs.readFileSync(new URL('../src/native/node-host.cc', import.meta.url), 'utf8');
  assert.match(hostSrc, /int PerfTrace\(/);
  const buildSrc = fs.readFileSync(new URL('../scripts/build-linux-native.mjs', import.meta.url), 'utf8');
  assert.match(buildSrc, /PerfTrace;/);

  // 1) MSF 10 分钟微闪断窗口聚类检测
  const { createHealthAnomalyTracker } = await import('../android/container-watchdog.mjs');
  const tracker = createHealthAnomalyTracker({ msfFlap10mThreshold: 6, msfFlapStormThreshold: 5 });
  const base = 1_700_000_000_000;
  for (let i = 0; i < 6; i += 1) {
    tracker.noteMsfStatus('0', base + i * 90_000);
    tracker.noteMsfStatus('1', base + i * 90_000 + 50);
  }
  const ev = tracker.evaluate(base + 6 * 90_000);
  assert.equal(ev.msfFlapStorm, false, '2 分钟内不足 5 次不触发 2m 风暴');
  assert.equal(ev.msfFlaps10m, 6);
  assert.equal(ev.msfMicroFlapCluster, true, '10 分钟内 6 次微闪断应触发聚类预警');

  // 2) EgressIpMonitor 不应把 IPv4 <-> IPv6 同宽带双栈探测误判为跳变
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-egress-v4v6-'));
  try {
    let call = 0;
    const fakeFetch = async () => {
      call += 1;
      const body = call === 1 ? JSON.stringify({ ip: '117.135.93.16' }) : '2409:8a1e:70d2:6120::1';
      return { ok: true, status: 200, text: async () => body };
    };
    const mlog = new MonitorEventLog(dir);
    const em = new EgressIpMonitor(dir, { monitorLog: mlog, fetchImpl: fakeFetch });
    await em.probeOnce({ isLoginBaseline: true });
    await em.probeOnce({ isLoginBaseline: false });
    const snap = em.snapshot();
    assert.equal(snap.changes.length, 0, 'IPv4 与 IPv6 跨地址族不应记为出口 IP 跳变');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3) core.mjs 原生只读查询温和频控与 1006507 信号透传
  const coreSrc = fs.readFileSync(new URL('../src/protocol/core.mjs', import.meta.url), 'utf8');
  assert.match(coreSrc, /HEAVY_NATIVE_READ_ACTIONS/);
  assert.match(coreSrc, /Native read rate cap reached/);
  assert.match(coreSrc, /NATIVE_REJECTED_SIGNAL/);

  const botSrc = fs.readFileSync(new URL('../android/container-bot.mjs', import.meta.url), 'utf8');
  assert.match(botSrc, /native_rejected_1006507/);
  assert.match(botSrc, /msfMicroFlapCluster/);
});

test('M1-11: device-identity.c 拦截 fopen/task-tid maps、剥离 PRoot rootfs 前缀并阻断公网 IPv6 防 18 秒闪断', () => {
  const devSrc = fs.readFileSync(new URL('../src/native/device-identity.c', import.meta.url), 'utf8');
  assert.match(devSrc, /FILE \*fopen\(const char \*path, const char \*mode\)/);
  assert.match(devSrc, /FILE \*fopen64\(const char \*path, const char \*mode\)/);
  assert.match(devSrc, /int connect\(int sockfd, const struct sockaddr \*addr, socklen_t addrlen\)/);
  assert.match(devSrc, /int getaddrinfo\(/);
  assert.match(devSrc, /WHALE_MSF_IPV4_ONLY/);
  assert.match(devSrc, /is_global_unicast_ipv6/);
  assert.match(devSrc, /\/files\/rootfs\//);
  assert.match(devSrc, /strncmp\(after_owner, "task\/", 5\)/);

  const csSrc = fs.readFileSync(new URL('../android/app/src/com/whaleonebot/ContainerService.java', import.meta.url), 'utf8');
  assert.match(csSrc, /WHALE_MSF_IPV4_ONLY=1/);
  assert.match(csSrc, /precedence ::ffff:0:0\/96/);

  const botSrc = fs.readFileSync(new URL('../android/container-bot.mjs', import.meta.url), 'utf8');
  assert.match(botSrc, /MSF_IPV6_CACHE_CLEARED/);
  assert.match(botSrc, /fs\.openSync\(WRAPPER,\s*'r'\)/);
});

test('M1-12: 表情云端熔断、合并转发按需防双击、多群串行逐群已读、夜间模式隐藏安全线与监测中心行为回放', async () => {
  // 1) 夜间模式隐藏安全线判定（支持跨午夜区间，响应概率减半、每分钟 3 条、全局 10 条）
  const { evaluateNightMode } = await import('../input/agent-app/src/core/util.js');
  const nightCfg = { antiRisk: { enabled: true, nightMode: { enabled: true, start: '23:30', end: '07:00' } } };
  // 北京时间 02:15 (UTC 18:15 前一天)
  const at0215 = Date.UTC(2026, 11, 17, 18, 15, 0);
  const resNight = evaluateNightMode(nightCfg, at0215);
  assert.equal(resNight.active, true);
  assert.equal(resNight.probScale, 0.5);
  assert.equal(resNight.maxPerMinute, 3);
  assert.equal(resNight.globalMaxPerMinute, 3);
  assert.equal(resNight.globalMaxPerHour, 10);
  // 北京时间 14:00 (UTC 06:00)
  const at1400 = Date.UTC(2026, 11, 18, 6, 0, 0);
  assert.equal(evaluateNightMode(nightCfg, at1400).active, false);

  // 2) 合并转发遇到原生拒绝（result=5/1500）禁止补打第二次 message_id 且命中 10 分钟负缓存
  const { readForwardMessages } = await import('../input/agent-app/src/onebot/forward-reader.js');
  let calls = 0;
  const fakeOnebot = {
    async call(action) {
      calls += 1;
      assert.equal(action, 'get_forward_msg');
      throw new Error('OneBot get_forward_msg 失败: retcode=1500 Native operation rejected');
    }
  };
  await assert.rejects(() => readForwardMessages(fakeOnebot, 999881, [{ type: 'forward', data: { id: 'fwd_00000000000000000000000000000001_1' } }]));
  assert.equal(calls, 1, '原生拒绝后严禁补发第二次 get_forward_msg({ message_id })');
  const cached = await readForwardMessages(fakeOnebot, 999881, [{ type: 'forward', data: { id: 'fwd_00000000000000000000000000000001_1' } }]);
  assert.deepEqual(cached, [], '同一转发 10 分钟内应命中负缓存不再重复打原生接口');
  assert.equal(calls, 1);

  // 3) BehaviorForensicsTracker 统计 action/原生拒绝码并原子落盘 forensics-latest.json
  const { BehaviorForensicsTracker, MONITOR_EVENT_CATALOG } = await import('../src/protocol/monitor-telemetry.mjs');
  assert.ok(MONITOR_EVENT_CATALOG.PRE_OFFLINE_FORENSICS);
  const fdir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-forensics-'));
  try {
    const ft = new BehaviorForensicsTracker(fdir);
    ft.recordAction('send_group_msg', { ok: true, retcode: 0 });
    ft.recordAction('get_forward_msg', { ok: false, retcode: 1500, nativeResult: 5 });
    ft.recordMsf('0');
    const snap = ft.saveSnapshot({ reason: 'kicked_1006501' });
    assert.equal(snap.msfFlaps5m, 1);
    assert.equal(snap.topRejects60m[0].key, 'get_forward_msg:r5');
    assert.equal(fs.existsSync(path.join(fdir, 'forensics-latest.json')), true);
  } finally {
    fs.rmSync(fdir, { recursive: true, force: true });
  }

  // 4) 静态回归：表情熔断 + 串行逐群已读 + 双端夜间模式开关（不暴露隐藏安全线）
  const stSrc = fs.readFileSync(new URL('../input/agent-app/src/onebot/sticker-manager.js', import.meta.url), 'utf8');
  assert.match(stSrc, /this\.syncFailAt/);
  assert.match(stSrc, /this\.qqWriteBlockedUntil/);
  const sndSrc = fs.readFileSync(new URL('../input/agent-app/src/onebot/sender.js', import.meta.url), 'utf8');
  assert.match(sndSrc, /this\._readQueue/);
  assert.match(sndSrc, /#drainReadQueue/);
  assert.match(sndSrc, /cooldown1504Until/);
  const schemaSrc = fs.readFileSync(new URL('../runtime-core/config-schema.json', import.meta.url), 'utf8');
  assert.match(schemaSrc, /antiRisk\.nightMode\.enabled/);
  assert.match(schemaSrc, /antiRisk\.nightMode\.start/);
  assert.match(schemaSrc, /antiRisk\.nightMode\.end/);
});

test('M1-13 (v1.3.16): P0-1 机器人核心去读风暴与生命周期按需补历史 + P0-2/P1 手机壳加固回归', async () => {
  // 1) binding-monitor：已验证在线态 0 次多余 get_login_info 轮询
  const { monitorBinding } = await import('../input/agent-app/src/core/binding-monitor.js');
  let loginCalls = 0;
  const fakeOb = {
    connected: true,
    dualVerified: true,
    onStatus() {},
    async call(action) {
      if (action === 'get_login_info') loginCalls += 1;
      return {};
    }
  };
  monitorBinding(fakeOb);
  assert.equal(loginCalls, 0, 'binding-monitor 初始化及在线已验身态不得立刻打 get_login_info');

  // 2) store.findMemberName 走本地 SQLite 毫秒级命中（0 网络）
  const { ChatStore } = await import('../input/agent-app/src/core/store.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-m13-'));
  try {
    const store = new ChatStore(0, { dataDir: tmpDir, filename: 'msg.sqlite' });
    store.appendIncoming('group:123456', {
      mid: '1001',
      ts: Date.now(),
      senderId: '777888',
      senderName: '小鲸测试员',
      text: '大家好'
    });
    assert.equal(store.findMemberName('group:123456', '777888'), '小鲸测试员');
    assert.equal(store.findMemberName('group:123456', '999999'), null);
    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3) 静态架构契约：取消登录扫 12 群、改生命周期开头按需单群补历史、移除空闲探活与逐群 get_group_info
  const appSrc = fs.readFileSync(new URL('../input/agent-app/src/console/app.js', import.meta.url), 'utf8');
  assert.match(appSrc, /catchUpChatOnLifecycleStart/);
  assert.match(appSrc, /MEMBER_NAMES_CACHE_FILE/);
  assert.match(appSrc, /store\.findMemberName/);
  assert.doesNotMatch(appSrc, /onebot\.call\(\s*['"]get_robot_uin_range['"]/);
  assert.doesNotMatch(appSrc, /onebot\.call\(\s*['"]get_stranger_info['"]/);
  assert.doesNotMatch(appSrc, /scheduleCatchUp\(\)/);

  const orchSrc = fs.readFileSync(new URL('../input/agent-app/src/core/orchestrator.js', import.meta.url), 'utf8');
  assert.match(orchSrc, /GROUP_NAMES_CACHE_FILE/);
  assert.match(orchSrc, /warmGroupNamesFromList/);
  assert.match(orchSrc, /ensureChatHistoryOnCycleStart/);
  assert.doesNotMatch(orchSrc, /this\.onebot\.getGroupInfo\(/);

  // 4) Android 手机壳：默认启用 PRoot seccomp（不再硬编码 PROOT_NO_SECCOMP=1）、动态 DNS、WakeLock 续租、flock、脱敏
  const csSrc = fs.readFileSync(new URL('../android/app/src/com/whaleonebot/ContainerService.java', import.meta.url), 'utf8');
  assert.match(csSrc, /isSeccompFallbackEnabled/);
  assert.match(csSrc, /PROOT_SECCOMP=enabled/);
  assert.match(csSrc, /syncDynamicResolvConf/);
  assert.match(csSrc, /WAKE_LOCK_RENEW_PERIOD_MS/);
  assert.match(csSrc, /tryAcquireInstanceLock/);
  assert.match(csSrc, /LogSecretRedactor\.redact/);
});
