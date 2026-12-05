// 插件凭据密钥丢失时的行为门禁。
//
// 真机实测（2026-12-05，测试机 192.0.2.7:42317）：
//   plugin-secrets/.key 不存在，而 bilibili.json 是 2026-10-27 写的密文。
//   ensureKey() 静默新建一把钥匙 → 老密文永久解不开；
//   而 ensureKey 是**读路径**（decryptEnvelope）调的，所以一次只读的 probe 就把钥匙造出来了。
//   插件每个工具（含匿名搜索）都调 cookies() → cap.secrets.get，
//   于是 12 个工具全部报「凭据解密失败」，错误信息还误导成"请重新配置凭据"。
//
// 这里锁三条：
//   1. 读路径**不得**创建密钥（钥匙只能由写路径创建）。
//   2. 密钥缺失且已有密文时，必须报"密钥丢失"，不得说成"请重新配置"。
//   3. 密文存在而密钥不存在 ⇒ 插件应能继续跑只读功能（凭据读失败退化为未配置）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const secretsUrl = new URL('../input/agent-app/src/plugins/secrets.js', import.meta.url);
const source = fs.readFileSync(secretsUrl, 'utf8');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-secrets-'));
}

// 把 secrets.js 的读/写两个入口在隔离目录里真跑一遍。
async function load() {
  return import(secretsUrl.href);
}

test('读路径不得创建密钥：decryptEnvelope 不调 ensureKey', () => {
  const fn = source.slice(source.indexOf('function decryptEnvelope('));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 2);
  assert.ok(!/ensureKey\s*\(/.test(body),
    'decryptEnvelope 调了 ensureKey —— 一次只读操作就会新建钥匙，把已有密文永久作废');
});

test('写路径才允许创建密钥：writeEnvelope 调 ensureKey', () => {
  const fn = source.slice(source.indexOf('function writeEnvelope('));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 2);
  assert.match(body, /ensureKey\s*\(/, 'writeEnvelope 应当负责创建密钥');
});

test('密钥缺失但已有密文时，不得静默新建钥匙', async () => {
  const mod = await load();
  const dir = tmpDir();
  const secretFile = path.join(dir, 'plugin-secrets', 'bilibili.json');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  // 一份格式合法、但没有对应钥匙的密文
  fs.writeFileSync(secretFile, JSON.stringify({
    v: 1, iv: Buffer.alloc(12).toString('base64'), tag: Buffer.alloc(16).toString('base64'),
    data: Buffer.from('{}').toString('base64'), updatedAt: Date.now()
  }));
  const keyFile = path.join(dir, 'plugin-secrets', '.key');
  assert.ok(!fs.existsSync(keyFile), '夹具前提：钥匙不存在');

  let thrown = null;
  try { mod.readPluginSecrets(dir, 'bilibili'); } catch (error) { thrown = error; }
  assert.ok(thrown, '已有密文而钥匙丢失，必须报错而不是返回空对象');
  assert.equal(thrown.code, 'E_SECRET_KEY_LOST',
    `错误码应为 E_SECRET_KEY_LOST（钥匙丢了），实际是 ${thrown.code}；`
    + '现在的 E_SECRET_DECRYPT 会让人以为是凭据本身坏了');
  assert.ok(!fs.existsSync(keyFile),
    '读失败之后钥匙文件被创建了 —— 下一次写会覆盖掉还能恢复的密文');
});

test('完全没有密文时，读路径返回空且不创建密钥', async () => {
  const mod = await load();
  const dir = tmpDir();
  const values = mod.readPluginSecrets(dir, 'bilibili');
  assert.deepEqual(values, {});
  assert.ok(!fs.existsSync(path.join(dir, 'plugin-secrets', '.key')),
    '只读一个从没配过凭据的插件，不该顺手造一把钥匙');
});

test('写路径创建密钥后，同一次写入可读回', async () => {
  const mod = await load();
  const dir = tmpDir();
  mod.writePluginSecrets(dir, 'bilibili', { sessdata: 'abc' }, ['sessdata']);
  assert.equal(mod.readPluginSecrets(dir, 'bilibili').sessdata, 'abc');
  assert.ok(fs.existsSync(path.join(dir, 'plugin-secrets', '.key')));
});

test('钥匙被换掉后，老密文必须报"钥匙不匹配"而不是"请重新配置"', async () => {
  const mod = await load();
  const dir = tmpDir();
  mod.writePluginSecrets(dir, 'bilibili', { sessdata: 'abc' }, ['sessdata']);
  const keyFile = path.join(dir, 'plugin-secrets', '.key');
  const other = Buffer.alloc(32, 7);
  fs.writeFileSync(keyFile, other);

  let thrown = null;
  try { mod.readPluginSecrets(dir, 'bilibili'); } catch (error) { thrown = error; }
  assert.ok(thrown, '钥匙被换掉后必须报错');
  assert.equal(thrown.code, 'E_SECRET_KEY_LOST',
    `实际错误码 ${thrown.code}；密钥存在但解不开与密钥根本不存在是两种故障，不能混为一谈`);
});

// ── 宿主能力层：读凭据失败必须退化为"未配置"，不能把整个插件打瘫 ────────────────
// 真机实测（2026-12-05）：.key 丢失后，B 站插件连匿名搜索都报「凭据解密失败」——
// 因为它每个工具（含匿名请求）都会先读一次 Cookie。
test('secretsGet 在钥匙丢失时退化为未配置，且不抛错', async () => {
  const { createCapabilities } = await import(
    new URL('../input/agent-app/src/plugins/capabilities.js', import.meta.url).href);
  const dir = tmpDir();
  const secretFile = path.join(dir, 'plugin-secrets', 'bilibili.json');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  fs.writeFileSync(secretFile, JSON.stringify({
    v: 1, iv: Buffer.alloc(12).toString('base64'), tag: Buffer.alloc(16).toString('base64'),
    data: Buffer.from('{}').toString('base64'), updatedAt: Date.now()
  }));

  const logs = [];
  const caps = createCapabilities({
    pluginId: 'bilibili', dataDir: dir,
    manifest: { settings: { groups: [{ fields: [{ key: 'sessdata', type: 'secret' }] }] } },
    log: (line) => logs.push(line)
  });
  const get = caps.methods['cap.secrets.get'];
  assert.equal(typeof get, 'function', '应当拿得到 secretsGet 能力');

  const result = get();
  assert.deepEqual(result.values, {}, '读失败时按未配置返回，插件的只读功能才不会被卡死');
  assert.deepEqual(result.configured, []);
  assert.equal(result.degraded, 'E_SECRET_KEY_LOST', '必须把降级原因带回给插件');
  assert.ok(logs.some((line) => /读凭据失败/.test(line)), '降级必须留日志，不能静默');
  assert.ok(!fs.existsSync(path.join(dir, 'plugin-secrets', '.key')), '降级路径同样不许造钥匙');
});

test('secretsSet 在钥匙丢失时必须抛错（写覆盖密文是真丢数据）', async () => {
  const { createCapabilities } = await import(
    new URL('../input/agent-app/src/plugins/capabilities.js', import.meta.url).href);
  const dir = tmpDir();
  const secretFile = path.join(dir, 'plugin-secrets', 'bilibili.json');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  fs.writeFileSync(secretFile, JSON.stringify({
    v: 1, iv: Buffer.alloc(12).toString('base64'), tag: Buffer.alloc(16).toString('base64'),
    data: Buffer.from('{}').toString('base64'), updatedAt: Date.now()
  }));
  const caps = createCapabilities({
    pluginId: 'bilibili', dataDir: dir,
    manifest: { settings: { groups: [{ fields: [{ key: 'sessdata', type: 'secret' }] }] } }
  });
  const set = caps.methods['cap.secrets.set'];
  assert.throws(() => set({ values: { sessdata: 'new' } }), /密钥|解密/,
    '写路径不能吞掉钥匙丢失：它会覆盖还能恢复的密文');
  const after = JSON.parse(fs.readFileSync(secretFile, 'utf8'));
  assert.equal(after.data, Buffer.from('{}').toString('base64'), '原密文必须原样保留');
});

