#!/usr/bin/env node
// [layer: shell-android] 健康事件基座验收（离线可跑，不碰设备、不联网）
// 契约：docs/2026-11-28-健康事件契约.md
// 用法：node scripts/verify-health-base.mjs      退出码 0=全过
// ⚠️ 本文件含中文：**只能用 edit/write 工具改**，禁止 PowerShell Get-Content|Set-Content 往返（会毁编码）。

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
// 真源：android/ 与 src/；android/app/assets/ 是被 .gitignore 忽略的构建产物
const HEALTH = path.join(ROOT, 'android', 'health');
const WRITER = path.join(ROOT, 'android', 'container-health-writer.mjs');
const BOT_JS = path.join(ROOT, 'android', 'container-bot.mjs');
const BOT_JS_MIRROR = path.join(ROOT, 'android', 'app', 'assets', 'container-bot.mjs');
const APP_SRC = path.join(ROOT, 'android', 'app', 'src');

const results = [];
const check = (name, fn) => {
  try {
    const d = fn();
    results.push({ name, ok: true, detail: d === undefined ? '' : String(d) });
  } catch (e) {
    results.push({ name, ok: false, detail: String(e?.message || e) });
  }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const read = (p) => fs.readFileSync(p, 'utf8');

const { createEventLog, makeEvent, serializeEvent, fingerprint, EVIDENCE, CODE } = await import(
  'file://' + path.join(HEALTH, 'events.mjs').replace(/\\/g, '/')
);
const { createSilenceTracker } = await import('file://' + path.join(HEALTH, 'settlement.mjs').replace(/\\/g, '/'));

const T0 = 1_700_000_000_000;
const mkClock = () => { let n = T0; return { get: () => n, adv: (ms) => { n += ms; } }; };

// ---------------------------------------------------------------- C1 证据三档
check('C1a inferred 缺 evidenceRef 降级为 unknown 且留痕', () => {
  const ev = makeEvent({ src: 'container', bootId: 'b', kind: 'judge', code: 'PROBE_FAIL', evidence: EVIDENCE.INFERRED });
  assert(ev.evidence === EVIDENCE.UNKNOWN, '未降级，实际=' + ev.evidence);
  assert(String(ev.detail).includes('EVIDENCE_VALIDATION'), '缺留痕');
  return 'evidence=unknown';
});
check('C1b inferred 带 evidenceRef 原样通过', () => {
  const ev = makeEvent({ src: 'container', bootId: 'b', kind: 'judge', code: 'PROBE_FAIL', evidence: EVIDENCE.INFERRED, evidenceRef: 'a.mjs:1' });
  assert(ev.evidence === EVIDENCE.INFERRED, '实际=' + ev.evidence);
  return 'evidence=inferred';
});
check('C1c unknown 缺说明被拦并补写', () => {
  const ev = makeEvent({ src: 'container', bootId: 'b', kind: 'judge', code: 'PROBE_FAIL', evidence: EVIDENCE.UNKNOWN });
  assert(ev.evidence === EVIDENCE.UNKNOWN && String(ev.unknown).length > 0, '未写明不知道什么');
  return 'unknown 已说明';
});

// ---------------------------------------------------------------- C2 指纹与序列化
check('C2a fingerprint 稳定且可区分', () => {
  assert(fingerprint('A', 'r1', 'p') === fingerprint('A', 'r1', 'p'), '同输入不稳定');
  assert(fingerprint('A', 'r1') !== fingerprint('A', 'r2'), '不同 ruleId 相同');
  return 'ok';
});
check('C2b serializeEvent 单行、超长裁剪后关键字段不丢', () => {
  const line = serializeEvent(makeEvent({
    src: 'container', bootId: 'b', kind: 'judge', code: 'PROBE_OK',
    rule: { id: 'probe90s', threshold: 12000, actual: 3 }, snapshot: { big: 'x'.repeat(5000) }
  }));
  assert(!line.includes('\n'), '含换行');
  assert(line.length <= 4096, '未裁剪 length=' + line.length);
  const back = JSON.parse(line);
  assert(back.code === 'PROBE_OK' && back.rule?.id === 'probe90s' && back.evidence === 'observed', '关键字段丢失');
  return 'length=' + line.length;
});

// ---------------------------------------------------------------- C3 四象限
const settleWith = (setup, thresholdMs = 600_000) => {
  const c = mkClock();
  const t = createSilenceTracker({ thresholdMs, bootId: 'b', clock: c.get });
  t.onlineStart(); setup(t); c.adv(thresholdMs + 1);
  return t.tick();
};
check('C3a 有入站+有成功出站 => SILENCE_NONE', () => {
  const v = settleWith((t) => { t.noteInboundMessage(3); t.noteOutboundAttempt(1); t.noteOutboundOk(1); });
  assert(v?.code === CODE.SILENCE_NONE, '实际=' + v?.code);
  return v.code;
});
check('C3b 有入站+零出站 => SILENT_NO_REPLY / no_attempt', () => {
  const v = settleWith((t) => { t.noteInboundMessage(3); });
  assert(v?.code === CODE.SILENT_NO_REPLY, '实际=' + v?.code);
  assert(v.reasonClass === 'no_attempt', '实际=' + v.reasonClass);
  return v.code + '/' + v.reasonClass;
});
check('C3c 有入站+尝试失败 => SILENT_NO_REPLY / attempt_failed', () => {
  const v = settleWith((t) => { t.noteInboundMessage(2); t.noteOutboundAttempt(2); t.noteOutboundFail('1500'); });
  assert(v?.code === CODE.SILENT_NO_REPLY && v.reasonClass === 'attempt_failed', '实际=' + v?.code + '/' + v?.reasonClass);
  return v.code + '/' + v.reasonClass;
});
check('C3d 零入站+有出站 => INBOUND_STALL_SUSPECT（仅规则，原因未知）', () => {
  const v = settleWith((t) => { t.noteOutboundAttempt(1); t.noteOutboundOk(1); });
  assert(v?.code === CODE.INBOUND_STALL_SUSPECT, '实际=' + v?.code);
  assert(v.evidence === EVIDENCE.UNKNOWN, 'evidence=' + v.evidence);
  assert(String(v.evidenceRef).length > 0, '缺 evidenceRef');
  assert(String(v.unknown).includes('无法证明'), 'unknown=' + v.unknown);
  return v.code;
});
check('C3e 零入站零出站 => QUIET_IDLE 且仍产出事件', () => {
  const v = settleWith(() => {});
  assert(v?.code === CODE.QUIET_IDLE && v.evidence === EVIDENCE.OBSERVED, '实际=' + v?.code);
  return v.code;
});

// ---------------------------------------------------------------- C4 断线暂停
check('C4 断线不累计、恢复后继续累计', () => {
  const c = mkClock();
  const t = createSilenceTracker({ thresholdMs: 600_000, bootId: 'b', clock: c.get });
  t.onlineStart(); t.noteInboundMessage(1); c.adv(300_000);
  t.onlineEnd(); t.noteInboundMessage(5); c.adv(300_001);
  const p = t.peek();
  assert(p.onlineMs === 300_000, 'onlineMs=' + p.onlineMs);
  assert(p.inboundMessages === 1, '断线期间被计入=' + p.inboundMessages);
  t.onlineStart(); c.adv(300_000);
  const v = t.tick();
  assert(v?.code, '恢复后未结算');
  return 'onlineMs=300000 / 恢复后=' + v.code;
});

// ---------------------------------------------------------------- C5 通道降级
check('C5 溢出先丢采样、事件不丢、留 EVENT_DROPPED_SAMPLE', () => {
  const c = mkClock();
  const log = createEventLog({ src: 'c', bootId: 'b', eventCap: 4, sampleEveryMs: 0, clock: c.get });
  for (let i = 0; i < 64; i += 1) log.sample({ kind: 'judge', code: CODE.PROBE_OK });
  for (let i = 0; i < 6; i += 1) log.emit({ kind: 'judge', code: CODE.PROBE_FAIL });
  const lines = log.drain();
  assert(lines[0].includes('PROBE_FAIL'), '事件未排在采样之前');
  assert(lines.some((l) => l.includes('EVENT_DROPPED_SAMPLE')), '缺降级留痕');
  const kept = lines.filter((l) => l.includes('PROBE_FAIL')).length;
  assert(kept >= 4, '事件被丢只剩 ' + kept);
  return 'events kept=' + kept;
});

// ---------------------------------------------------------------- C7 接线与禁改项
check('C7a 容器脚本已接基座且 4 处禁改项未动', () => {
  const s = read(BOT_JS);
  assert(s.includes("import('./health/events.mjs')"), '缺 events 接入');
  assert(s.includes("import('./health/settlement.mjs')"), '缺 settlement 接入');
  assert(s.includes('--whale-health-writer'), '缺 writer 白名单标记');
  assert(s.includes('onHealthEvent'), '缺打点回调接线');
  assert(s.includes('}, 90_000);'), '★ 90s 探活间隔被改动（本轮不允许）');
  assert(s.includes('maxRestartsPerHour: 2'), '★ 重登预算被改动（本轮不允许）');
  assert(s.includes('restartBackoffScheduleMs: [2 * 60_000, 10 * 60_000]'), '★ backoff 被改动（本轮不允许）');
  return 'health wired / 禁改项均在';
});
check('C7b 容器脚本两份镜像同内容', () => {
  const a = fs.readFileSync(BOT_JS); const b = fs.readFileSync(BOT_JS_MIRROR);
  assert(a.length === b.length && Buffer.compare(a, b) === 0, '内容不同，需重新同步');
  return 'bytes=' + a.length;
});
check('C7c writer 文件名不含 container-bot.mjs', () => {
  assert(!path.basename(WRITER).includes('container-bot.mjs'), '会命中误杀规则');
  assert(read(WRITER).includes('--whale-health-writer'), '缺白名单标记');
  return path.basename(WRITER);
});

// ---------------------------------------------------------------- C8 P4 静态接线
check('C8a 容器侧阈值热更新走独立配置文件', () => {
  const s = read(BOT_JS);
  assert(s.includes("'health-config.json'"), '缺独立配置文件路径');
  assert(s.includes('readSilenceThreshold'), '缺阈值读取');
  assert(s.includes('CONFIG_CHANGED'), '缺变更留痕');
  assert(s.includes('setThreshold'), '缺阈值热更新');
  return 'health-config.json + CONFIG_CHANGED + setThreshold';
});
check('C8b Android 侧有独立事件写盘器与自检采样', () => {
  const writer = path.join(APP_SRC, 'com', 'whaleonebot', 'HealthEventWriter.java');
  const svc = path.join(APP_SRC, 'com', 'whaleonebot', 'ContainerService.java');
  assert(fs.existsSync(writer), '缺 HealthEventWriter.java');
  const w = read(writer);
  assert(w.includes('android-events-'), 'App 事件文件名必须区别于容器侧');
  assert(w.includes('EVIDENCE_VALIDATION'), '缺证据三档校验');
  const s = read(svc);
  for (const need of ['startSelfCheckSampler', 'SELFCHECK_SAMPLE', 'SELFCHECK_FLIP', 'LOCAL_FREEZE',
    'writeHealthConfig', 'readHealthConfigSilenceMs', 'pickAndroidEventsFile']) {
    assert(s.includes(need), '缺 ' + need);
  }
  return 'writer + sampler + freeze + config + merge';
});
check('C8c App 事件文件不会抢走容器侧选择器', () => {
  const s = read(path.join(APP_SRC, 'com', 'whaleonebot', 'ContainerService.java'));
  assert(s.includes('n.startsWith("events-")'), 'pickEventsFile 前缀规则变了');
  assert(!'android-events-'.startsWith('events-'), '命名冲突');
  return '互不干扰';
});
check('C8d 登录健康中心有阈值入口且写明留痕语义', () => {
  const ui = read(path.join(APP_SRC, 'com', 'whaleonebot', 'ui', 'LoginHealthScreen.java'));
  assert(ui.includes('applySilenceThreshold'), '缺阈值入口');
  assert(ui.includes('readHealthConfigSilenceMs'), '缺当前阈值显示');
  assert(ui.includes('留痕'), '缺留痕说明');
  return '入口 + 显示 + 留痕';
});

// ---------------------------------------------------------------- C10 诊断包
check('C10 诊断包导出已接线且带脱敏与有界读取', () => {
  const bundle = path.join(APP_SRC, 'com', 'whaleonebot', 'HealthBundle.java');
  assert(fs.existsSync(bundle), '缺 HealthBundle.java');
  const b = read(bundle);
  assert(b.includes('EvidenceBundle.quick('), '快报未走统一匿名导出');
  const zip = read(path.join(APP_SRC, 'com', 'whaleonebot', 'EvidenceBundle.java'));
  for (const f of ['EvidenceRedactor', 'gaps.jsonl', 'index.json', 'ZipOutputStream']) assert(zip.includes(f), '缺证据包要素 ' + f);
  assert(b.includes('MAX_EVENTS_BYTES') && b.includes('MAX_LOG_BYTES'), '缺读取上限');
  assert(b.includes('android-events-'), '未包含 App 侧事件');
  assert(read(path.join(APP_SRC, 'com', 'whaleonebot', 'ui', 'LoginHealthScreen.java')).includes('HealthBundle.export'), 'UI 未接入口');
  const cli = path.join(ROOT, 'scripts', 'export-health-bundle.mjs');
  assert(fs.existsSync(cli), '缺 adb 拉取脚本');
  assert(!/adb.*(reboot|install|uninstall|force-stop|am start)/.test(read(cli)), '★ 拉取脚本必须只读');
  return '脱敏 + 有界 + 入口 + 只读 CLI';
});

// ---------------------------------------------------------------- C9 七类注入仿真
check('C9 七类问题都落成事件且无「无证据归因」', () => {
  const c = mkClock();
  const log = createEventLog({ src: 'container', bootId: 'b-inject', clock: c.get });
  const push = (code, extra = {}) => log.emit({ kind: extra.kind || 'judge', code, ...extra });
  push(CODE.PROBE_FAIL, { rule: { id: 'probe90s', threshold: 12000, actual: 3 }, detail: 'socket hang up' });
  push(CODE.MSF_SSO_ERR, { rule: { id: 'msfSsoErr', threshold: null, actual: '-10004' }, detail: '-10004' });
  push(CODE.WATCHDOG_QUICK_RESTART, { kind: 'decision', rule: { id: 'watchdogQuickRestart', threshold: 4, actual: 4 } });
  push(CODE.CONSOLE_WATCHDOG_RESTART, { kind: 'action', rule: { id: 'consoleWatchdog', threshold: 3, actual: 3 } });
  push(CODE.LOCAL_FREEZE, { rule: { id: 'heartbeatAge', threshold: 30000, actual: 48000 } });
  {
    const t = createSilenceTracker({ thresholdMs: 600_000, bootId: 'b-inject', clock: c.get });
    t.onlineStart(); t.noteInboundMessage(2); c.adv(600_001); log.emit(t.tick());
  }
  {
    const t = createSilenceTracker({ thresholdMs: 600_000, bootId: 'b-inject', clock: c.get });
    t.onlineStart(); t.noteOutboundAttempt(1); t.noteOutboundFail('1500'); c.adv(600_001); log.emit(t.tick());
  }
  const evs = log.drain().map((l) => JSON.parse(l));
  const codes = new Set(evs.map((e) => e.code));
  for (const need of ['PROBE_FAIL', 'MSF_SSO_ERR', 'WATCHDOG_QUICK_RESTART', 'CONSOLE_WATCHDOG_RESTART',
    'LOCAL_FREEZE', 'SILENT_NO_REPLY', 'INBOUND_STALL_SUSPECT']) {
    assert(codes.has(need), '缺事件码 ' + need);
  }
  for (const e of evs) {
    assert(['observed', 'inferred', 'unknown'].includes(e.evidence), e.code + ' 缺证据档位');
    if (e.evidence === 'inferred') assert(String(e.evidenceRef || '').trim(), e.code + ' inferred 缺 ref');
    if (e.evidence === 'unknown') assert(String(e.unknown || '').trim(), e.code + ' unknown 未说明');
  }
  const inferred = evs.filter((e) => e.evidence === 'inferred').map((e) => e.code);
  assert(inferred.length === 0 && evs.some(e => e.code === 'INBOUND_STALL_SUSPECT' && e.evidence === 'unknown'), '不从零入站推断故障');
  return evs.length + ' 条 / ' + codes.size + ' 个码 / 无自动原因推断';
});

// ---------------------------------------------------------------- C6 writer 端到端
async function checkWriter() {
  const dir = path.join(os.tmpdir(), 'whale-health-writer-' + process.pid);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn(process.execPath, [WRITER, '--whale-health-writer', dir], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const msgs = [];
  child.on('message', (m) => msgs.push(m));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    await wait(500);
    child.send({ t: 'lines', lines: ['{"x":1}', '{"x":2}'] });
    await wait(300);
    child.send({ t: 'lines', lines: ['{"x":3}'] });
    await wait(300);
    const files = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'));
    assert(files.length === 1, '应只有一个按天文件，实际=' + files.length);
    const body = fs.readFileSync(path.join(dir, files[0]), 'utf8').trim().split('\n');
    assert(body.length === 3, '应 3 行，实际=' + body.length);
    assert(msgs.some((m) => m.t === 'ready'), '缺 ready 握手');
    assert(msgs.filter((m) => m.t === 'ack').length === 2, 'ack 次数不对');
    return 'file=' + files[0] + ' lines=' + body.length;
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    await wait(200);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- C11 Java 真编译
function checkJavaCompile() {
  const sdk = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : '';
  const jar = sdk ? path.join(sdk, 'platforms', 'android-36', 'android.jar') : '';
  if (!jar || !fs.existsSync(jar)) return null;   // 缺工具链 => SKIP
  const srcs = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.java')) srcs.push(p);
    }
  })(APP_SRC);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'javac-app-'));
  try {
    // 不用 @argfile：Windows 路径的反斜杠在 argfile 里会被当转义
    execFileSync('javac', ['-nowarn', '-proc:none', '-encoding', 'UTF-8', '-source', '8', '-target', '8',
      '-cp', jar, '-d', out, ...srcs], { stdio: 'pipe', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return srcs.length + ' 个 java 文件编译通过（android-36）';
  } catch (err) {
    const msg = String((err.stdout || '') + (err.stderr || ''));
    const first = msg.split(/\r?\n/).filter((l) => /error:/.test(l)).slice(0, 5).join(' | ');
    throw new Error('编译失败：' + (first || err.message || 'unknown'));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

const settle = (name, fn) => {
  if (fn === null) { results.push({ name, ok: true, detail: 'SKIP（缺工具链，不是失败）' }); return; }
  results.push({ name, ok: true, detail: fn });
};
await checkWriter().then((d) => results.push({ name: 'C6 writer 子进程落盘（IPC + 按天分文件）', ok: true, detail: d }),
  (e) => results.push({ name: 'C6 writer 子进程落盘（IPC + 按天分文件）', ok: false, detail: String(e?.message || e) }));
check('C11 Java 真编译（android.jar，不是语法检查）', () => {
  const r = checkJavaCompile();
  if (r === null) { return 'SKIP（本机无 android.jar）'; }
  return r;
});

check('C12 已打好包时：APK 内含健康资产（打包链验证）', () => {
  const apk = process.env.WHALE_TEST_APK || path.join(ROOT, 'android', 'out', 'whale-onebot-debug.apk');
  if (process.env.WHALE_TEST_APK) assert(fs.existsSync(apk), '指定的候选包不存在');
  if (!fs.existsSync(apk)) return 'SKIP（还没有构建产物；跑 android/build.ps1 后再验）';
  const sdk = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : '';
  const aapt = sdk ? path.join(sdk, 'build-tools', '36.0.0', 'aapt.exe') : '';
  if (!aapt || !fs.existsSync(aapt)) return 'SKIP（缺 aapt，无法列出包内资产）';
  const list = execFileSync(aapt, ['list', apk], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  for (const need of ['assets/health/events.mjs', 'assets/health/settlement.mjs',
    'assets/container-health-writer.mjs', 'assets/container-bot.mjs']) {
    assert(list.includes(need), 'APK 内缺 ' + need);
  }
  return '4 个健康资产均在包内（' + Math.round(fs.statSync(apk).size / 1024 / 1024) + ' MB）';
});

// ---------------------------------------------------------------- 汇总
const pass = results.filter((r) => r.ok).length;
const fail = results.length - pass;
console.log('\n=== 健康事件基座验收 ===');
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? '  —— ' + r.detail : ''}`);
console.log(`\n合计 ${results.length} 项：通过 ${pass} / 失败 ${fail}`);
if (fail > 0) { console.log('结论：不通过。'); process.exit(1); }
console.log('结论：离线验收项全部通过。真机注入 4 例需单独批准（会掉登录态）。');
