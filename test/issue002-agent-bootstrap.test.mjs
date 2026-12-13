import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const BOT_SRC = fs.readFileSync(new URL('../android/container-bot.mjs', import.meta.url), 'utf8');
const SVC_SRC = fs.readFileSync(new URL('../android/app/src/com/whaleonebot/ContainerService.java', import.meta.url), 'utf8');
const BUNDLED_SRC = fs.readFileSync(new URL('../android/app/src/com/whaleonebot/ui/BundledEnvironment.java', import.meta.url), 'utf8');
const PROV_SRC = fs.readFileSync(new URL('../android/app/src/com/whaleonebot/ui/ProviderEditScreen.java', import.meta.url), 'utf8');

function extractEnsureAgentNodeModules() {
  const start = BOT_SRC.indexOf('const AGENT_NM_CANDIDATES');
  const end = BOT_SRC.indexOf('function readTail(');
  assert.ok(start > 0 && end > start, 'ensureAgentNodeModules block must exist');
  const logs = [];
  const snippet = BOT_SRC.slice(start, end) + '\nmodule.exports = { ensureAgentNodeModules, AGENT_NM_REQUIRED };';
  const mod = { exports: {} };
  vm.runInNewContext(snippet, {
    fs,
    path,
    AGENT_APP_DIR: '',
    log: (m) => logs.push(String(m)),
    module: mod,
  });
  return { ...mod.exports, logs };
}

test('Issue002-1: 容器就绪启动独立本体，不依赖 QQ 子进程，且以相对路径补依赖', () => {
  assert.doesNotMatch(SVC_SRC, /isManagedEnv\s*\?\s*""\s*:\s*" --with-agent"/);
  assert.match(SVC_SRC, /if \(!agentStopRequested\) startAgentInternal\(\)/);
  assert.match(SVC_SRC, /exec node \/input\/agent-app\/src\/server\.js --whale-standalone-agent/);
  assert.match(SVC_SRC, /WHALE_WITH_AGENT=0/);
  assert.match(SVC_SRC, /Os\.symlink\("\.\.\/\.\.\/opt\/whale\/node_modules"/);
  assert.match(BUNDLED_SRC, /Os\.symlink\("\.\.\/\.\.\/opt\/whale\/node_modules"/);
});

test('Issue002-2: ProviderEditScreen 具备已存 Key 解析与本机原生直连拉模型兜底（脱离 41907 强耦合）', () => {
  assert.match(PROV_SRC, /private String resolveEffectiveApiKey\(String base\)/);
  assert.match(PROV_SRC, /private static String fetchModelsDirect\(/);
  assert.match(PROV_SRC, /r == null \|\| r\.unreachable\(\)/);
  assert.match(PROV_SRC, /opencode\.ai\/inference\/go\/v1\/models/);
});

test('Issue002-3: ensureAgentNodeModules 使用相对软链、保留真实目录不覆盖、坏链自动修复', (t) => {
  const { ensureAgentNodeModules, AGENT_NM_REQUIRED } = extractEnsureAgentNodeModules();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-issue002-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const optNm = path.join(root, 'opt', 'whale', 'node_modules');
  const appDir = path.join(root, 'input', 'agent-app');
  fs.mkdirSync(optNm, { recursive: true });
  fs.mkdirSync(appDir, { recursive: true });
  for (const dep of AGENT_NM_REQUIRED) {
    fs.mkdirSync(path.join(optNm, dep), { recursive: true });
  }

  // 1) 首次建相对路径软链 + 兜底 package.json
  try {
    const r1 = ensureAgentNodeModules(appDir, [optNm]);
    assert.equal(r1.ok, true);
    assert.equal(r1.linked, true);
    assert.equal(path.isAbsolute(r1.target), false, 'symlink target must be relative');
    assert.equal(fs.existsSync(path.join(appDir, 'package.json')), true);

    // 2) 幂等重入不重复建链
    const r2 = ensureAgentNodeModules(appDir, [optNm]);
    assert.equal(r2.ok, true);
    assert.equal(r2.linked, false);

    // 3) 真实目录即使不完整也不覆盖
    fs.unlinkSync(path.join(appDir, 'node_modules'));
    fs.mkdirSync(path.join(appDir, 'node_modules', 'ws'), { recursive: true });
    const r3 = ensureAgentNodeModules(appDir, [optNm]);
    assert.equal(r3.ok, false);
    assert.equal(fs.lstatSync(path.join(appDir, 'node_modules')).isSymbolicLink(), false);
  } catch (err) {
    // Windows 非管理员环境下 fs.symlinkSync 可能 EPERM：此时退化为源码相对路径守卫校验
    if (process.platform === 'win32' && err?.code === 'EPERM') {
      assert.match(BOT_SRC, /const relTarget = path\.relative\(appDir, src\)/);
      assert.match(BOT_SRC, /fs\.symlinkSync\(relTarget, nmPath\)/);
    } else {
      throw err;
    }
  }
});

test('Issue002-4: AGENT_EXIT 异常退出自动摘录 agent-stderr.log 尾部进 bot.log', () => {
  assert.match(BOT_SRC, /AGENT_EXIT_STDERR /);
  assert.match(BOT_SRC, /AGENT_DEPS_CHECK /);
});
