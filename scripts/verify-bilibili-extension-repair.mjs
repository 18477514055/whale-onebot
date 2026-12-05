// Local-only regression for the published packaging failure and the repaired archive.
// Uses a disposable project-local data directory, an actual plugin host child, and mocked upstream responses.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { installPlugin, sha256Of } from '../input/agent-app/src/plugins/install.js';
import { parsePluginManifest } from '../input/agent-app/src/plugins/manifest.js';
import { PluginHost } from '../input/agent-app/src/plugins/host.js';

const [oldFile, candidateFile, outputDir, ...extra] = process.argv.slice(2);
assert(oldFile && candidateFile && outputDir && !extra.length,
  'Usage: node scripts/verify-bilibili-extension-repair.mjs <Whale-1.1.0> <candidate> <new-output-dir>');
const old = fs.readFileSync(oldFile);
assert.equal(sha256Of(old), '0d5c0b3f6a7de6040128eee12c9219f352295e64b1f7783eeca28bd08c3f2f58');
const candidate = fs.readFileSync(candidateFile);
const dataDir = path.resolve(outputDir);
fs.mkdirSync(dataDir);
const id = 'bilibili';
const pluginDir = path.join(dataDir, 'plugins', id);
const readRawManifest = () => JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
const requests = [];
let diagnostics = [];
function makeHost() {
  const parsed = parsePluginManifest(readRawManifest(), { dir: pluginDir });
  assert(parsed.ok, parsed.error);
  return new PluginHost({
    manifest: parsed.manifest, dataDir,
    log: (entry) => diagnostics.push(String(entry)),
    timeouts: { maxRestarts: 0, initTimeoutMs: 3500, shutdownGraceMs: 350 },
    httpMock({ url, method }) {
      const parsedUrl = new URL(url);
      assert.equal(parsedUrl.hostname, 'api.bilibili.com');
      assert.equal(method, 'GET');
      requests.push(parsedUrl.pathname);
      if (parsedUrl.pathname === '/x/web-interface/nav') {
        return JSON.stringify({ code: 0, data: { wbi_img: {
          img_url: `https://fixture.invalid/${'a'.repeat(32)}.png`,
          sub_url: `https://fixture.invalid/${'b'.repeat(32)}.png`
        } } });
      }
      assert.equal(parsedUrl.pathname, '/x/web-interface/wbi/search/type');
      assert.equal(parsedUrl.searchParams.get('keyword'), 'whale-fixture');
      return JSON.stringify({ code: 0, data: { numResults: 1, result: [
        { bvid: 'BV1fixture00', title: '<em>Fixture only</em>', author: 'fixture' }
      ] } });
    }
  });
}

await installPlugin({ id, dataDir, tarball: old });
const oldManifest = readRawManifest();
let host = makeHost();
try {
  assert.equal(await host.start(), false, 'Original archive must fail before plugin init');
  assert.match(diagnostics.join('\n'), /ERR_MODULE_NOT_FOUND/);
  // The host deliberately clips stderr, so verify the exact missing path from the installed tree.
  assert.match(fs.readFileSync(path.join(pluginDir, 'index.mjs'), 'utf8'), /from ['"]\.\/login-tokens\.mjs['"]/);
  assert.equal(fs.existsSync(path.join(pluginDir, 'login-tokens.mjs')), false);
} finally {
  await host.stop();
}
const installed = await installPlugin({ id, dataDir, tarball: candidate, sha256: sha256Of(candidate) });
const next = readRawManifest();
assert.equal(next.version, '1.1.1-whale.1');
assert.equal(installed.upgraded, true, 'Candidate must install as an upgrade of an existing copy');
assert.deepEqual(next, { ...oldManifest, version: next.version });
assert(fs.existsSync(path.join(pluginDir, 'login-tokens.mjs')));
diagnostics = [];
host = makeHost();
try {
  assert.equal(await host.start(), true, () => diagnostics.join('\n'));
  const status = host.status();
  assert.equal(status.running, true);
  assert.equal(status.unconfined, false);
  assert.equal(status.tools.length, 12);
  assert(status.tools.includes('search'));
  const result = await host.callTool('search', { keyword: 'whale-fixture' });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].title, 'Fixture only');
  assert.deepEqual(requests, ['/x/web-interface/nav', '/x/web-interface/wbi/search/type']);
  console.log(JSON.stringify({ old: 'ERR_MODULE_NOT_FOUND reproduced', candidate: next.version,
    upgrade: true, hostStarted: true, registeredTools: status.tools.length, mockSearch: 'passed', actualPlatformRequests: 0 }));
} finally {
  await host.stop();
}
