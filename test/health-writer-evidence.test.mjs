import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-writer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A final stats request is an IPC barrier: also catch an erroneous second reply after write-failed.
async function sendBatches(dir, batches, preload = '') {
  const child = fork(new URL('../android/container-health-writer.mjs', import.meta.url),
    ['--whale-health-writer', dir], {
      execArgv: preload ? ['--import', `data:text/javascript,${encodeURIComponent(preload)}`] : []
    });
  const timer = setTimeout(() => child.kill(), 10_000);
  const replies = [];
  child.on('message', (m) => {
    if (m.t === 'ready') {
      for (const batch of batches) child.send(batch);
      child.send({ t: 'stats' });
    } else if (m.t === 'stats') {
      replies.push(m);
      child.disconnect();
    } else replies.push(m);
  });
  try {
    const [code, signal] = await once(child, 'exit');
    assert.equal(code, 0, `writer exited: ${code} ${signal}`);
    const stats = replies.pop();
    assert.equal(stats?.t, 'stats');
    return { replies, stats };
  } finally { clearTimeout(timer); }
}

const events = ['{"id":"一🌊"}', '{"id":"二"}'];
const traffic = ['{"count":12}'];
const batches = [
  { t: 'lines', batchId: 'ev-1', lines: events },
  { t: 'traffic', batchId: 42, lines: traffic }
];

test('writer: open failure sends only redacted failures on both tracks, never ACKs', async t => {
  const blocked = path.join(tempDir(t), 'private-marker');
  fs.writeFileSync(blocked, 'not a directory');
  const { replies, stats } = await sendBatches(blocked, batches);
  assert.deepEqual(replies.map(m => m.t), ['write-failed', 'write-failed']);
  assert.deepEqual(replies, [
    { t: 'write-failed', batchId: 'ev-1', track: 'events', failedWrites: 1 },
    { t: 'write-failed', batchId: 42, track: 'traffic', failedWrites: 2 }
  ]);
  assert.deepEqual([stats.writtenBytes, stats.writtenLines, stats.trafficWrittenLines, stats.failedWrites], [0, 0, 0, 2]);
});

test('writer: short writes spanning UTF-8 characters finish before the per-batch ACK', async t => {
  const dir = tempDir(t);
  const { replies, stats } = await sendBatches(dir, batches, `
    import fs from 'node:fs';
    const write = fs.writeSync;
    fs.writeSync = (fd, data, offset = 0, length) => {
      const b = Buffer.from(data);
      return write(fd, b, offset, Math.min(3, length ?? b.length - offset));
    };
  `);
  const content = track => fs.readdirSync(dir).filter(f => f.startsWith(track + '-')).sort()
    .map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('');
  assert.equal(content('events'), events.join('\n') + '\n');
  assert.equal(content('traffic'), traffic.join('\n') + '\n');
  const eventBytes = Buffer.byteLength(content('events'));
  const total = eventBytes + Buffer.byteLength(content('traffic'));
  assert.deepEqual(replies, [
    { t: 'ack', batchId: 'ev-1', n: 2, writtenLines: 2, writtenBytes: eventBytes },
    { t: 'ack-traffic', batchId: 42, n: 1, trafficWrittenLines: 1, writtenBytes: total }
  ]);
  assert.deepEqual([stats.writtenBytes, stats.failedWrites], [total, 0]);
});

test('writer: zero progress fails once, retry with the same batchId counts once', async t => {
  const dir = tempDir(t);
  const { replies, stats } = await sendBatches(dir, [batches[0], batches[0]], `
    import fs from 'node:fs';
    const write = fs.writeSync;
    fs.writeSync = () => { fs.writeSync = write; return 0; };
  `);
  const bytes = Buffer.byteLength(events.join('\n') + '\n');
  assert.deepEqual(replies, [
    { t: 'write-failed', batchId: 'ev-1', track: 'events', failedWrites: 1 },
    { t: 'ack', batchId: 'ev-1', n: 2, writtenLines: 2, writtenBytes: bytes }
  ]);
  assert.deepEqual([stats.writtenBytes, stats.writtenLines, stats.failedWrites], [bytes, 2, 1]);
});

test('writer: exception after a partial write does not acknowledge or count the failed batch', async t => {
  const dir = tempDir(t);
  const { replies, stats } = await sendBatches(dir, batches, `
    import fs from 'node:fs';
    const write = fs.writeSync;
    fs.writeSync = (fd, data) => {
      fs.writeSync = () => { fs.writeSync = write; throw new Error('private-marker'); };
      return write(fd, Buffer.from(data), 0, 3);
    };
  `);
  const bytes = Buffer.byteLength(traffic.join('\n') + '\n');
  assert.deepEqual(replies, [
    { t: 'write-failed', batchId: 'ev-1', track: 'events', failedWrites: 1 },
    { t: 'ack-traffic', batchId: 42, n: 1, trafficWrittenLines: 1, writtenBytes: bytes }
  ]);
  assert.deepEqual([stats.writtenLines, stats.failedWrites], [0, 1]);
});

// Use real Android org.json sources, not android.jar's throwing method stubs.
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
  (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk'));
const sources = sdk && path.join(sdk, 'sources');
const jsonDir = sources && fs.existsSync(sources) && fs.readdirSync(sources).sort().reverse()
  .map(version => path.join(sources, version, 'org', 'json'))
  .find(dir => fs.existsSync(path.join(dir, 'JSONObject.java')));

test('Android writer: long JSONL, evidence grades, event identity and explicit associations', {
  skip: jsonDir ? false : 'Android SDK sources needed for JVM test'
}, t => {
  const dir = tempDir(t);
  const fixtures = {
    'Process.java': 'package android.os; public class Process { public static int myPid(){return 7;} }',
    'SystemClock.java': 'package android.os; public class SystemClock { public static long elapsedRealtime(){return 500;} }',
    'UnsupportedAppUsage.java': 'package android.compat.annotation; public @interface UnsupportedAppUsage {}',
    'SystemApi.java': 'package android.annotation; public @interface SystemApi { enum Client {MODULE_LIBRARIES} Client client(); }',
    'NonNull.java': 'package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface NonNull {}',
    'Nullable.java': 'package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface Nullable {}',
    'Check.java': `import java.io.File;
      import org.json.JSONObject;
      import com.whaleonebot.HealthEventWriter;
      public class Check {
        static void emit(JSONObject snap, String evidence, String ref, String detail) {
          if (HealthEventWriter.write(new File("."), "action", "TEST", null, snap,
                  evidence, ref, "", "", detail) == null) throw new AssertionError();
        }
        public static void main(String[] args) throws Exception {
          for (String e : new String[]{null, "", " ", "invalid", "inferred", "unknown", "observed"})
            emit(null, e, "", "");
          emit(null, "inferred", "log:42", "");
          String text = String.join("", java.util.Collections.nCopies(2200, "观测🌊\\n"));
          JSONObject snap = new JSONObject().put("context", text).put("incidentId", "i-1")
              .put("loginSegmentId", "s-2").put("relatedBootId", "b-3");
          emit(snap, "observed", "log:43", text);
        }
      }`
  };
  for (const [name, text] of Object.entries(fixtures)) fs.writeFileSync(path.join(dir, name), text);
  const source = path.resolve('android/app/src/com/whaleonebot/HealthEventWriter.java');
  const json = fs.readdirSync(jsonDir).filter(f => f.endsWith('.java')).map(f => path.join(jsonDir, f));
  execFileSync('javac', ['--release', '8', '-Xlint:-options', '-encoding', 'UTF-8', '-d', '.', ...json, ...Object.keys(fixtures), source], { cwd: dir });
  execFileSync('java', ['-cp', '.', 'Check'], { cwd: dir });
  const health = path.join(dir, 'rootfs/opt/whale/qq-state/health');
  const lines = fs.readdirSync(health).sort().flatMap(f => fs.readFileSync(path.join(health, f), 'utf8').trimEnd().split('\n'));
  assert.equal(lines.length, 9);
  const rows = lines.map(line => { try { return JSON.parse(line); } catch { return null; } });
  assert.deepEqual(rows.map(r => r?.evidence ?? 'invalid JSON'), [...Array(6).fill('unknown'), 'observed', 'inferred', 'observed']);
  assert.ok(rows.slice(0, 6).every(r => r.unknown.trim() && r.detail.includes('EVIDENCE_VALIDATION')));
  assert.equal(rows[7].evidenceRef, 'log:42');
  assert.ok(rows.every(r => r.id && r.bootId === rows[0].bootId));
  assert.equal(new Set(rows.map(r => r.id)).size, rows.length);
  const last = rows.at(-1);
  assert.equal(last.detail, '观测🌊\n'.repeat(2200));
  assert.equal(last.snapshot.context, last.detail);
  for (const field of ['incidentId', 'loginSegmentId', 'relatedBootId']) {
    assert.equal(last[field], last.snapshot[field]);
    assert.ok(last[field] && !(field in rows[0]));
  }
});
