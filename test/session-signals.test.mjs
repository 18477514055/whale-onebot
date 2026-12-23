import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, mkdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ui = fileURLToPath(new URL('../android/app/src/com/whaleonebot/ui/', import.meta.url));
const archive = fileURLToPath(new URL('../evidence/13030-20261222-2237-quick2257.zip', import.meta.url));
const id = 'login-00000000-1111-2222-3333-444444444444';
const T = Date.UTC(2026, 11, 22, 0), M = 60000, MiB = 1024 ** 2;
const flow = (i, fields = {}, meta = {}) => ({ code: 'FLOW_MINUTE', loginSegmentId: id, src: 'agent',
  platform: 'qq', tsWall: T + (i + 1) * M - 1, bootId: 'PRIVATE_CORE',
  snapshot: { startMs: T + i * M, endMs: T + (i + 1) * M, connectedMs: M, partial: false,
    unresolved: 0, groupIn: 4, modelError: 0, ...fields }, ...meta });
const traffic = (i, fields = {}) => ({ code: 'TRAFFIC_MINUTE', loginSegmentId: id, src: 'container',
  bootId: 'PRIVATE_CONTAINER', tsWall: T + (i + 1) * M, windowStartAt: T + i * M,
  windowEndAt: T + (i + 1) * M, partial: false, coverageMs: M, inboundMessages: 0,
  operationResults: {}, resource: { loopP95Ms: 104, fdSoftLimit: 512 }, ...fields });

test('纯 JVM 登录分钟轨信号', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'session-signals-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const probe = join(dir, 'SignalProbe.java');
  writeFileSync(probe, `package com.whaleonebot.ui;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.zip.*;
public final class SignalProbe {
  public static void main(String[] args) throws Exception {
    File dir = new File(args[0]);
    if (args.length == 5) {
      try (ZipFile z = new ZipFile(args[4])) {
        java.util.Enumeration<? extends ZipEntry> entries = z.entries();
        while (entries.hasMoreElements()) {
          ZipEntry e = entries.nextElement();
          String name = new File(e.getName()).getName();
          if (!name.equals("flow-20261222.jsonl") && !name.equals("traffic-20261222.jsonl")) continue;
          try (BufferedReader r = new BufferedReader(new InputStreamReader(z.getInputStream(e), StandardCharsets.UTF_8));
               Writer out = new OutputStreamWriter(new FileOutputStream(new File(dir, name)), StandardCharsets.UTF_8)) {
            String line;
            while ((line = r.readLine()) != null) {
              if (line.contains("ref-2")) out.write(line.replace("\\\"ref-2\\\"", "\\\"" + args[1] + "\\\"") + "\\n");
            }
          }
        }
      }
    }
    for (String s : SessionSignals.read(dir, args[1], Long.parseLong(args[2]), Long.parseLong(args[3]))) {
      System.out.write((s + "\\n").getBytes(StandardCharsets.UTF_8));
    }
    System.out.flush();
  }
}`);
  execFileSync('javac', ['--release', '8', '-Xlint:-options', '-encoding', 'UTF-8', '-d', dir,
    join(ui, 'BotConfigJson.java'), join(ui, 'SessionSignals.java'), probe], { stdio: 'inherit' });
  function run({ flows = [], protocol = [], segment = id, from = T, to = T + 2 * M, replay = false, large = false } = {}) {
    const root = mkdtempSync(join(dir, 'health-'));
    function write(track, rows) {
      if (rows.length) writeFileSync(join(root, track + '-20261222.jsonl'), rows.map(row =>
        typeof row === 'string' ? row : JSON.stringify(row)).join('\n'));
    }
    write('flow', flows);
    write('traffic', protocol);
    if (large) {
      const file = join(root, 'traffic-20261222.jsonl');
      truncateSync(file, 17 * MiB);
      appendFileSync(file, '\n' + JSON.stringify(traffic(1, { inboundMessages: 5 })) + '\n');
    }
    mkdirSync(join(root, 'flow-20251201.jsonl')); // old, unrelated directory must not affect quality
    const out = execFileSync('java', ['-Xmx48m', '-cp', dir, 'com.whaleonebot.ui.SignalProbe', root,
      segment, String(from), String(to), ...(replay ? [archive] : [])], { encoding: 'utf8' });
    assert.doesNotMatch(out, /PRIVATE|login-|ref-2|sk-raw|123456789/);
    return out;
  }

  await t.test('仅 QQ、同来源和同登录段；阶段和十五分钟不重计，连续计数不累加', () => {
    const other = id.replace('1111', '5555');
    const f = flow(0, { effective: 3, modelStart: 2, modelReturn: 1, modelError: 1, toolError: 2,
      historyStart: 1, history: 20, historyDuplicatePage: 1, duplicate: 7, catchup: 2, submit: 3,
      protocolReturn: 2, protocolReject: 1, messageId: 1, sendError: 1, sendUnknown: 1, pending: 8,
      oldestAgeMs: 73000, lagMs: 930, writeErrors: 2, dropped: 4, raw: 'PRIVATE' }, { platform: 'QQ' });
    const p = traffic(0, { inboundMessages: 9, outboundAttempts: 1, outboundFail: 1,
      operationResults: { acceptedWithoutReceipt: 1 }, fdCount: 90, memfdCount: 5, accountId: 123456789 });
    const out = run({ flows: [flow(1, { effective: 0, pending: 3, writeErrors: 2, dropped: 4 }), f, f,
      ...[{ code: 'FLOW_15M' }, { code: 'FLOW_STAGE' }, { src: 'container' }, { src: undefined },
        { platform: undefined }, { platform: 'bilibili' }, { loginSegmentId: other }, { _segmentScope: 'time_only' }]
        .map(meta => flow(0, { groupIn: 9999 }, meta))],
    protocol: [traffic(1, { fdCount: 99, memfdCount: 8, platform: 'qq', resource: { loopP95Ms: 120,
      fdSoftLimit: 512, rssBytes: 64 * MiB, heapBytes: 16 * MiB, availableBytes: 512 * MiB } }), p, p,
    ...[{ platform: 'douyin' }, { src: 'agent' }, { src: undefined }, { loginSegmentId: '' }]
      .map(meta => traffic(0, { inboundMessages: 9999, ...meta }))] });
    assert.doesNotMatch(out, /冲突|损坏|9999/);
    for (const s of ['重复桶已去重', '群入 8 · 有效 3', '模型启动 ≥2 · 返回 ≥1 · 错误 1', '工具错误 ≥2',
      '全重复页 ≥1 · 重复 ≥7 · 较早 ≥2', '发送错误 ≥1（其中未知 ≥1）', '待处理 8', '最老 1分13秒',
      '循环延迟峰 930 ms', '丢弃 4 · 写错 2', '入站 9', '无回执受理 1', 'FD 首→末 90→99 · 峰 99',
      'memfd 首→末 5→8', 'P95 峰 120 ms', '连续零入站 1分0秒', 'RSS / 堆 64 / 16 MiB']) assert.ok(out.includes(s), s + '\n' + out);
  });

  await t.test('跨界末桶不裁切计数；缺口、缺字段打断静默；真实短尾单列不完整', () => {
    const out = run({ to: T + 4 * M + 1000, flows: [flow(0), flow(4, { groupIn: 9999 })],
      protocol: [traffic(0), traffic(1), traffic(3), traffic(4, { partial: true, inboundMessages: 9999 })] });
    assert.match(out, /协议 3 桶 · 缺测 1分1秒/);
    assert.match(out, /连续零入站 1分0秒 · 尾缺 1秒/);
    assert.equal(out.match(/越界桶已排除/g)?.length, 2);
    assert.doesNotMatch(out, /9999/);
    const tail = run({ to: T + M + 7500, protocol: [traffic(0), traffic(1, { coverageMs: 7500,
      windowEndAt: T + M + 7500, tsWall: T + M + 7500, partial: true, inboundMessages: 6 })] });
    assert.match(tail, /协议 2 桶 · 不完整 1/);
    assert.match(tail, /入站 6 /);
    assert.match(tail, /末桶有入站/);
    const absent = run({ protocol: [traffic(0), traffic(1, { inboundMessages: null, operationResults: undefined })] });
    assert.match(absent, /入站 —/);
    assert.match(absent, /末桶入站缺测/);
    assert.match(absent, /无回执受理 —/);
    assert.doesNotMatch(absent, /连续零入站/);
  });

  await t.test('冲突成簇排除；旧字段缺测、损坏行、异常数字及超长行不污染相邻桶', () => {
    const out = run({ flows: ['{"sk-raw":', 'x'.repeat(40000), flow(0, { groupIn: 9999 }), flow(0),
      flow(1, { modelError: '0', toolError: -3, history: 0.25, historyStart: 1e30, resourceGap: true })],
    protocol: [traffic(0), traffic(0.5), traffic(1), traffic(1, { coverageMs: 100 })] });
    assert.equal(out.match(/重叠冲突已排除/g)?.length, 2);
    assert.match(out, /损坏或不可读/);
    assert.match(out, /协议分钟轨缺测/);
    assert.match(out, /群入 4 · 有效 —/);
    assert.match(out, /工具错误 —/);
    assert.match(out, /补拉 — 次 · 历史 — 条/);
    assert.doesNotMatch(out, /9999|FD 首|连续零入站/);
    assert.match(run({ segment: 'ref-2' }), /边界不明/);
    assert.match(run({ to: T }), /边界不明/);
    assert.equal(run().match(/分钟轨缺测/g)?.length, 2);
  });

  await t.test('协议进程冲突不合并；超预算只读尾部且明示达限', () => {
    const conflict = run({ protocol: [traffic(0), traffic(1, { bootId: 'PRIVATE_OTHER' })] });
    assert.match(conflict, /协议进程冲突/);
    assert.doesNotMatch(conflict, /连续零入站/);
    const tail = run({ protocol: [traffic(0, { inboundMessages: 9999 })], large: true });
    assert.match(tail, /读取达限/);
    assert.match(tail, /入站 5 /);
    assert.doesNotMatch(tail, /9999/);
  });

  await t.test('可选匿名投影：排除晚于离线的两条末桶，按独立复算结果验收', { skip: !existsSync(archive) }, () => {
    const out = run({ replay: true, from: 1797943423577, to: 1797950270329 });
    assert.equal(out.match(/114 桶/g)?.length, 2);
    assert.equal(out.match(/越界桶已排除/g)?.length, 2);
    for (const s of ['入站 1312', '出站尝试 33', '群入 1300 · 有效 1223', '全重复页 11 · 重复 352',
      '历史 353 条', '模型启动 78', '工具错误 —', '连续零入站 11分0秒 · 尾缺 1秒', '峰 229', '峰 48'])
      assert.ok(out.includes(s), s + '\n' + out);
  });
});
