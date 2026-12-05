// Read-only staged audit of the upstream extensions and the three built-in platform bridges.
// Evidence tiers are reported separately: manifest / host start (real child + init handshake) / tool registration / probe.
// No plugin may reach the network: every host HTTP call is answered by a fixture.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parsePluginManifest } from '../input/agent-app/src/plugins/manifest.js';
import { PluginHost } from '../input/agent-app/src/plugins/host.js';
import { loadPlatformModule } from '../input/agent-app/src/core/platform-modules.js';

const [pluginsRootArg, reportFile, ...extra] = process.argv.slice(2);
assert(pluginsRootArg && reportFile && !extra.length, 'Usage: node scripts/audit-extensions.mjs <plugins-root> <report.json>');
// The manifest validator requires an absolute plugin directory (the real host always passes one).
const pluginsRoot = path.resolve(pluginsRootArg);
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const report = { generatedAt: new Date().toISOString(), pluginsRoot: path.resolve(pluginsRoot), plugins: [], bridges: [] };

for (const id of fs.readdirSync(pluginsRoot).sort()) {
  const dir = path.join(pluginsRoot, id);
  if (!fs.statSync(dir).isDirectory()) continue;
  const row = { id, manifest: null, hostStarted: false, registeredTools: [], probe: 'not-run', errors: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
    const parsed = parsePluginManifest(raw, { dir });
    if (!parsed.ok) throw new Error(parsed.error);
    const m = parsed.manifest;
    row.manifest = { version: m.version, apiVersion: m.apiVersion, entry: path.relative(dir, m.entry), declaredTools: m.tools.map((t) => t.name), capabilities: [...m.capabilities] };
    row.indexSha256 = sha(path.join(dir, row.manifest.entry));
    const logs = [];
    const host = new PluginHost({
      manifest: m, dataDir: path.join(pluginsRoot, '..', 'audit-data'),
      log: (entry) => logs.push(String(entry)),
      timeouts: { maxRestarts: 0, initTimeoutMs: 4000, shutdownGraceMs: 400, callTimeoutMs: 4000 },
      requireIsolation: false, networkIsolation: false,
      httpMock: () => JSON.stringify({ code: 0, data: {} })
    });
    try {
      row.hostStarted = await host.start();
      if (row.hostStarted) {
        const status = host.status();
        row.registeredTools = status.tools;
        row.unconfined = status.unconfined;
        row.toolRegistrationMatchesManifest = status.tools.length === m.tools.length
          && m.tools.every((t) => status.tools.includes(t.name));
        try { row.probe = JSON.stringify(await host.probe()).slice(0, 200); }
        catch (error) { row.probe = 'unavailable: ' + String(error?.code || error?.message || error); }
      }
    } finally {
      row.errors.push(...logs.filter((l) => /ERR_|Error|失败|错误/.test(l)).slice(0, 4));
      await host.stop();
    }
  } catch (error) {
    row.errors.push(String(error?.message ?? error));
  }
  report.plugins.push(row);
}

for (const platform of ['qq', 'bilibili', 'douyin']) {
  const row = { platform };
  try {
    const adapter = loadPlatformModule(platform);
    row.abi = adapter.abi;
    row.platformMatches = adapter.platform === platform;
    row.hasClient = typeof adapter.createClient === 'function';
    row.hasToolDefs = typeof adapter.toolDefs === 'function';
    row.hasStandalone = typeof adapter.standaloneInstance === 'function';
    row.loaded = row.abi === 1 && row.platformMatches && row.hasClient && row.hasToolDefs && row.hasStandalone;
  } catch (error) {
    row.loaded = false;
    row.error = String(error?.code || error?.message || error);
  }
  report.bridges.push(row);
}

fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({
  plugins: report.plugins.map((p) => ({ id: p.id, version: p.manifest?.version ?? null, hostStarted: p.hostStarted, tools: p.registeredTools.length, match: p.toolRegistrationMatchesManifest ?? null, probe: p.probe.slice(0, 40), errors: p.errors.length })),
  bridges: report.bridges.map((b) => ({ platform: b.platform, loaded: b.loaded, error: b.error ?? null }))
}, null, 2));
