// Reproduce the Whale market extension repair from three byte-pinned public inputs.
// This only generates a local candidate; it never writes the market index or publishes.
// Usage: node scripts/build-bilibili-extension-repair.mjs <whale-tar> <upstream-tar> <MIT-LICENSE> <new-output-directory>
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseTarGz, extractEntries } from '../input/agent-app/src/plugins/install.js';
import { packPluginDir } from '../input/agent-app/src/plugins/pack.js';

const [whaleFile, upstreamFile, licenseFile, outputDir, ...extra] = process.argv.slice(2);
assert(whaleFile && upstreamFile && licenseFile && outputDir && !extra.length,
  'Provide the Whale 1.1.0 tar, upstream 1.1.0 tar, pinned MIT license and a new output directory');
const input = (file, sha) => {
  const bytes = fs.readFileSync(file);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha, `Unexpected input bytes: ${path.basename(file)}`);
  return bytes;
};
const whale = parseTarGz(input(whaleFile, '0d5c0b3f6a7de6040128eee12c9219f352295e64b1f7783eeca28bd08c3f2f58'));
const upstream = parseTarGz(input(upstreamFile, 'bcf038ad9139bcf896e693990b818876cadded40c67d8af84cbc213b828ba907'));
const license = input(licenseFile, '1d428d5bef9c276253ea40aa2d2b7b75b4b6c0de19d1fa71b0d0452cfc255ffb');
const files = new Map(whale.filter((entry) => entry.type !== '5').map((entry) => [entry.name, entry]));
assert.deepEqual([...files.keys()].sort(), ['index.mjs', 'plugin.json', 'vendor/qrcode.js']);
assert(!files.has('login-tokens.mjs'));
assert.match(files.get('index.mjs').data.toString('utf8'), /from ['"]\.\/login-tokens\.mjs['"]/);
const helper = upstream.find((entry) => entry.name === 'login-tokens.mjs' && entry.type !== '5');
assert(helper, 'Upstream helper missing');
assert.equal(createHash('sha256').update(helper.data).digest('hex'), 'cbe455e5f579834b4483f52df4ad9ad404c906dfb91628eafac9dcc879ac97d8');
const original = JSON.parse(files.get('plugin.json').data.toString('utf8'));
assert.equal(original.id, 'bilibili');
assert.equal(original.version, '1.1.0');
const version = '1.1.1-whale.1';
const assembled = [
  ...whale.filter((entry) => entry.name !== 'plugin.json'), helper,
  { name: 'plugin.json', type: '0', data: Buffer.from(JSON.stringify({ ...original, version }, null, 2) + '\n') },
  { name: 'LICENSE.upstream-MIT', type: '0', data: license },
  { name: 'UPSTREAM.md', type: '0', data: Buffer.from('# Source of restored dependency\n\n'
    + 'Whale OneBot Bilibili extension 1.1.0 marketplace baseline.\n'
    + 'Restores only `login-tokens.mjs` from [QQ Agent Plugins 1.1.0](https://github.com/sakurawwwxh/qq-agent-plugins/tree/360e1b2d2ac06003d44e9f7228dd75ed10a456cb/plugins/packages).\n'
    + 'The upstream MIT license is included. This candidate leaves the original tool definitions, permissions and settings unchanged.\n') }
];
const out = path.resolve(outputDir);
fs.mkdirSync(out); // Never overwrite an earlier candidate or unpack into a preexisting tree.
const source = path.join(out, 'source');
fs.mkdirSync(source);
extractEntries(assembled, source);
const candidate = packPluginDir({ dir: source, outDir: out });
const repacked = new Map(parseTarGz(candidate.buffer).filter((entry) => entry.type !== '5').map((entry) => [entry.name, entry.data]));
assert.deepEqual(repacked.get('index.mjs'), files.get('index.mjs').data);
assert.deepEqual(repacked.get('vendor/qrcode.js'), files.get('vendor/qrcode.js').data);
assert.deepEqual(repacked.get('login-tokens.mjs'), helper.data);
assert.deepEqual(JSON.parse(repacked.get('plugin.json')), { ...original, version });
console.log(JSON.stringify({ file: candidate.file, sha256: candidate.sha256, files: [...repacked.keys()] }, null, 2));
