// [layer: protocol] 重编 ARM64 原生桥加载器 loader.node（零编译机绝对路径硬编码，运行期按 dladdr 同目录加载 libonebot-node-host.so）。
// 用法（在 WSL Linux x64 下运行）：node scripts/build-loader-arm64.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

assert.equal(process.platform, 'linux', 'Run under Linux / WSL');
assert.equal(process.arch, 'x64', 'Expected Linux x64 cross-compile host');

const root = fs.realpathSync(path.resolve(import.meta.dirname, '..'));
const fromRoot = (...p) => path.join(root, ...p);
const sha256 = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');

const tools = fromRoot('.tools', 'gcc-linux-arm64', 'extracted', 'usr');
const nodeRoot = fromRoot('.tools', 'node-v24.20.0-linux-arm64');
const headers = fromRoot('.tools', 'node-internals-v24.20.0');
const sysroot = fromRoot('.tools', 'arm64-linux-sysroot', 'usr', 'aarch64-linux-gnu');
const gccLib = path.join(tools, 'lib', 'gcc-cross', 'aarch64-linux-gnu', '14');
const compiler = path.join(tools, 'bin', 'aarch64-linux-gnu-g++-14');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-loader-arm64-'));
try {
  const outLoader = path.join(work, 'loader.node');
  const args = [
    '-B', path.join(tools, 'aarch64-linux-gnu', 'bin') + '/',
    '-std=gnu++20', '-O2', '-fPIC',
    '-fno-rtti', '-fno-exceptions', '-fno-strict-aliasing', '-fno-use-linker-plugin',
    '-shared', '-nostdlib', '-Wl,-z,noexecstack',
    '-DNODE_WANT_INTERNALS=1', '-DBUILDING_NODE_EXTENSION=1', '-DHAVE_INSPECTOR=1',
    '-DHAVE_OPENSSL=1', '-DHAVE_SQLITE=1', '-DHAVE_AMARO=1', '-DNODE_USE_V8_PLATFORM=1',
    '-D_GLIBCXX_USE_CXX11_ABI=1', '-D_FILE_OFFSET_BITS=64', '-D__STDC_FORMAT_MACROS',
    '-DNDEBUG', '-DV8_INTL_SUPPORT',
    '-isystem', path.join(nodeRoot, 'include', 'node'),
    '-isystem', path.join(headers, 'src'),
    '-isystem', path.join(headers, 'deps', 'v8', 'include'),
    '-isystem', path.join(headers, 'deps', 'simdjson'),
    path.join(gccLib, 'crtbeginS.o'),
    fromRoot('src', 'native', 'loader-bootstrap.cc'),
    path.join(gccLib, 'crtendS.o'),
    '-o', outLoader,
  ];
  const env = {
    PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', TMPDIR: work,
    LD_LIBRARY_PATH: [
      path.join(tools, 'lib', 'x86_64-linux-gnu'),
      fromRoot('.tools', 'gcc-linux', 'extracted', 'usr', 'lib', 'x86_64-linux-gnu'),
    ].join(':'),
  };
  const build = spawnSync(compiler, args, { cwd: work, encoding: 'utf8', env });
  assert.equal(build.status, 0, build.stderr || build.stdout);

  const elf = spawnSync('/usr/bin/readelf', ['-h', outLoader], { encoding: 'utf8' });
  assert.match(elf.stdout, /Machine:\s+AArch64/);

  const rawText = fs.readFileSync(outLoader).toString('latin1');
  assert.equal(rawText.includes('/mnt/'), false, 'loader.node must not embed /mnt/ host path');
  assert.equal(rawText.includes('native-host-arm64-'), false, 'loader.node must not embed temp dir path');

  // 在随机临时目录验证同目录加载 libonebot-node-host.so + consumer.node
  for (const name of ['libonebot-node-host.so', 'consumer.node', 'probe.node']) {
    fs.copyFileSync(fromRoot('android', 'app', 'assets', 'native', name), path.join(work, name));
  }
  const runQemu = (code) => spawnSync('/usr/bin/qemu-aarch64', [
    '-L', sysroot, path.join(nodeRoot, 'bin', 'node'), '-e', code,
  ], { cwd: work, encoding: 'utf8', timeout: 60000 });

  const res = runQemu(`
    const l = require(${JSON.stringify(outLoader)});
    const c = require(${JSON.stringify(path.join(work, 'consumer.node'))}).baseline();
    console.log(JSON.stringify({ loader: l, consumer: c }));
  `);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
  const parsed = JSON.parse(lines[lines.length - 1]);
  const baseline = JSON.parse(lines[0]);
  assert.deepEqual(parsed.loader, { providerLoaded: true });
  assert.equal(baseline.constructorCalls, 1);

  const dest = fromRoot('android', 'app', 'assets', 'native', 'loader.node');
  fs.copyFileSync(outLoader, dest);
  console.log(JSON.stringify({
    ok: true,
    dest: path.relative(root, dest),
    bytes: fs.statSync(dest).size,
    sha256: sha256(dest),
    qemuVerified: parsed,
  }, null, 2));
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
