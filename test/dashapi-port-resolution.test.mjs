import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Reproduce the legacy port-selection example without any real phone files.
// The current production DashApi implementation is exercised by rpc22.test.mjs.
// The old code read agent/data/config.json server.port and fell back to 41907; the live worker
// uses an ephemeral port that changes every start, so that fallback could never connect.
const root = fileURLToPath(new URL('../', import.meta.url));
const src = path.join(root, 'android/app/src/com/whaleonebot/ui');
const out = fs.mkdtempSync(path.join(os.tmpdir(),'dashapi-port-verify-'));
test.after(()=>fs.rmSync(out,{recursive:true,force:true}));

const java = `package com.whaleonebot.ui;

import java.nio.file.*;
import java.nio.charset.StandardCharsets;

public class PortVerify {
    // Mirror of DashApi.localPort(): legacy config first, then a live binding worker.
    static int consolePortOf(String json) {
        if (json == null) return 0;
        try {
            Object root = BotConfigJson.parse(json);
            java.util.Map<String, Object> obj = BotConfigJson.asObject(root);
            java.util.Map<String, Object> server = obj == null ? null : BotConfigJson.asObject(obj.get("server"));
            if (server == null) return 0;
            double v = BotConfigJson.numOf(server.get("port"));
            if (Double.isNaN(v)) return 0;
            int port = (int) Math.round(v);
            return (port > 0 && port < 65536) ? port : 0;
        } catch (Throwable ignored) { return 0; }
    }

    static int liveBindingPort(String statusJson, long now) {
        try {
            Object root = BotConfigJson.parse(statusJson);
            java.util.Map<String, Object> doc = BotConfigJson.asObject(root);
            if (doc == null) return 0;
            double atD = BotConfigJson.numOf(doc.get("updatedAt"));
            long at = Double.isNaN(atD) ? 0L : (long) atD;
            java.util.List<Object> rows = BotConfigJson.asArray(doc.get("bindings"));
            if (at <= 0 || at > now || now - at > 30000L || rows == null) return 0;
            int best = 0; long bestAt = 0;
            for (Object r : rows) {
                java.util.Map<String, Object> row = BotConfigJson.asObject(r);
                if (row == null) continue;
                double pD = BotConfigJson.numOf(row.get("consolePort"));
                int port = Double.isNaN(pD) ? 0 : (int) Math.round(pD);
                String state = String.valueOf(row.get("state"));
                boolean serving = "verified".equals(state) || "starting".equals(state) || "disconnected".equals(state);
                if (port > 0 && port < 65536 && serving && at > bestAt) { best = port; bestAt = at; }
            }
            return best;
        } catch (Throwable ignored) { return 0; }
    }

    public static void main(String[] a) throws Exception {
        String legacy = new String(Files.readAllBytes(Paths.get(a[0])), StandardCharsets.UTF_8);
        String status = new String(Files.readAllBytes(Paths.get(a[1])), StandardCharsets.UTF_8);
        long now = Long.parseLong(a[2]);
        int legacyPort = consolePortOf(legacy);
        int livePort = liveBindingPort(status, now);
        int resolved = legacyPort > 0 ? legacyPort : (livePort > 0 ? livePort : 41907);
        System.out.println("legacyPort=" + legacyPort);
        System.out.println("livePort=" + livePort);
        System.out.println("resolved=" + resolved);
    }
}
`;
fs.writeFileSync(path.join(out, 'PortVerify.java'), java);
// BotConfigJson is package-private: the probe must live in the same package to compile against it.
const probeDir = path.join(out, 'com', 'whaleonebot', 'ui');
fs.mkdirSync(probeDir, { recursive: true });
fs.writeFileSync(path.join(probeDir, 'PortVerify.java'), java);
fs.rmSync(path.join(out, 'PortVerify.java'));
execFileSync('javac', ['-encoding', 'UTF-8', '-d', out,
  path.join(src, 'BotConfigJson.java'), path.join(probeDir, 'PortVerify.java')], { stdio: 'pipe' });

const legacyCfg = path.join(out, 'phone-legacy-config.json');
const statusFile = path.join(out, 'binding-status.json');
fs.writeFileSync(legacyCfg,JSON.stringify({server:{port:41907}}));
fs.writeFileSync(statusFile,JSON.stringify({updatedAt:Date.now(),bindings:[{state:'verified',consolePort:43812}]}));
const status = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
const run = (now, cfg = legacyCfg) => execFileSync('java', ['-cp', out, 'com.whaleonebot.ui.PortVerify', cfg, statusFile, String(now)],
  { encoding: 'utf8' }).trim().split('\n').map((l) => l.split('=')[1]);

const runRaw = (now, cfg = legacyCfg) => execFileSync('java',
  ['-cp', out, 'com.whaleonebot.ui.PortVerify', cfg, statusFile, String(now)], { encoding: 'utf8' }).trim();
const field = (text, key) => Number(new RegExp(key + '=(\\d+)').exec(text)[1]);

test('合成旧版状态文件：解析出在服 worker 的临时端口，而非 41907', () => {
  const [legacyPort, livePort, resolved] = run(status.updatedAt + 5000).map(Number);
  assert.equal(legacyPort, 41907, '旧配置里仍是 41907，这正是原先连不上的原因');
  assert.equal(livePort, status.bindings[0].consolePort, '必须解析到状态文件里的真实端口');
  assert.notEqual(livePort, 41907);
  assert.equal(resolved, 41907, '旧配置端口存在时优先用它（真机上该端口无监听，由上层回退）');
});

test('旧配置端口不可用时回退到在服 worker 端口', () => {
  // 模拟 legacy 配置缺失 port：此时必须用 live worker 端口，而不是硬编码 41907
  const broken = path.join(out, 'phone-legacy-broken.json');
  fs.writeFileSync(broken, '{"server":{"host":"127.0.0.1"}}');
  const text = runRaw(status.updatedAt + 5000, broken);
  assert.equal(field(text, 'legacyPort'), 0, '没有 port 字段必须返回 0，不能猜');
  assert.equal(field(text, 'livePort'), status.bindings[0].consolePort);
});

test('过期或未来的状态文件不算证据', () => {
  for (const now of [status.updatedAt + 30001, status.updatedAt - 1]) {
    assert.equal(field(runRaw(now), 'livePort'), 0, `now=${now} 时不应采信`);
  }
});

test('consolePortOf 精确取 server.port，不误取其它 port 字段', () => {
  const tricky = path.join(out, 'phone-legacy-tricky.json');
  // "server" 之前存在别的 port 字段：旧正则会取错
  fs.writeFileSync(tricky, '{"onebot":{"port":13800},"server":{"host":"127.0.0.1","port":3210}}');
  assert.equal(field(runRaw(status.updatedAt + 1000, tricky), 'legacyPort'), 3210, '必须取 server 自己的 port');
});
