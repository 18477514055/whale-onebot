#!/usr/bin/env node
/**
 * [layer: tooling] P14 第 3/4 条的可执行检查：遍历 11 个可发布单元，输出「需发 / 无需发」。
 *
 * 用法：
 *   node scripts/audit-release-units.mjs                      # 用默认基准（各单元最近一次发布 tag）
 *   node scripts/audit-release-units.mjs --since <ISO>        # 用统一时间基准
 *   node scripts/audit-release-units.mjs --json               # 机器可读
 *
 * 判据（P14 §三.3）：比对「该单元当前未发布的源码指纹」与「已发布的最新版本」。
 *   - 有基准 tag：`git log <tag>..HEAD -- <paths>` 非空 ⇒ 需发
 *   - 无基准 tag（从未独立发布过）：只要源码存在 ⇒ 需发（这正是 R3 要解决的情况）
 *
 * ★ 退出码：有任一单元「需发」时返回 1 —— 让 CI / 发版脚本能当闸门用（P14 §三.4）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const value = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const asJson = args.includes('--json');
const since = value('since', '');
const root = path.resolve(import.meta.dirname, '..');

function git(argv, { allowFail = false } = {}) {
  try {
    return execFileSync('git', argv, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (err) {
    if (allowFail) return '';
    throw err;
  }
}

function tagExists(tag) {
  if (!tag) return false;
  // 本地先找
  if (git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], { allowFail: true }) !== '') return true;
  // ★ 发布 tag 打在**公开仓**上，私有仓本地常常没有 ⇒ 再问一次 origin。
  //   否则每次发版后本地遍历都会把所有单元判成「从未独立发布过」。
  const remote = git(['ls-remote', '--tags', 'origin', `refs/tags/${tag}`], { allowFail: true });
  return remote.trim() !== '';
}

function isAncestor(rev) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', rev, 'HEAD'], { cwd: root, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function commitDate(rev) {
  return git(['log', '-1', '--format=%aI', rev], { allowFail: true });
}

/**
 * 已人工核验「源码改动不影响产物」的单元。
 * 用法约束：只有在**逐文件比对过已发布产物内容与当前源码完全一致**之后才许登记，
 * 且必须写明核验方式与日期（P14 §三.3 要求结论可审计，不许「凭感觉跳过」）。
 * 登记后该单元仍会出现在表里，但结论改为「已核验·无需发布」，并显示核验依据。
 */
const VERIFIED_NO_RELEASE = {};

/**
 * 10 个单元（P14 修订：原第 4 单元「平台插件 ×3」已通过 src/platform-bridges/ 零破坏内化进内置核心 bot-core）。
 * `base` 是它最近一次独立发布的 tag；
 *
 * ★ 发版后必须回来更新这里的 base，否则下次遍历会把「刚发过的那批提交」
 *   又算成需发（假阳性），脚本就失去闸门意义。
 */
/**
 * ★ P14 §五「内嵌依赖矩阵」的落地：壳把别人的代码打进自己包里，
 * 所以「那个单元自己的目录没改」≠「不用重打」。
 * 2026-12-05 实测踩过：linux/*、src/**、android/container-*、input/agent-app 都改了，
 * 但审计只盯 desktop/ 目录 ⇒ 报「无需发布」，而 1.3.6 包里装的还是旧代码（假绿）。
 * 下面这份常量就是 §五 那张表的可执行形态 —— 改内嵌关系时**这张表和这里必须一起改**。
 */
const SHELL_EMBEDDED_PATHS = [
  'linux',
  'src',
  'runtime-core',
  'market',
  'scripts/verify-login-run.mjs',
  'input/agent-app',
  'package.json',
  'android/container-bot.mjs',
  'android/container-login.mjs',
  'android/container-watchdog.mjs',
  'android/container-health-writer.mjs',
  'android/binding-host.mjs',
  'android/bili-protocol-host.mjs',
  'android/health',
  'android/app/assets/core-release-pin.json',
];

const UNITS = [
  // ★ Android 壳也是「壳」：build.ps1 会把 container-*.mjs ×6、android/health/**、src/bridge/ ×5、
  //   **src/ 整棵协议树**（除 platforms/native/ops）与 bilibili 三件全部打进 APK assets。
  //   ⇒ 改了 src/** 就必须重打 APK，否则真机那份与仓库漂移（2026-12-06 实测：改 src/bridge 而审计报「无需发布」）。
  { id: 1,  key: 'shell-android',      name: 'Android 壳（APK）',        base: 'v1.3.33',                    paths: ['android/app/src', 'android/app/res', 'android/app/AndroidManifest.xml', 'android/build.ps1',
                                                                                                                                 'android/container-bot.mjs', 'android/container-login.mjs', 'android/container-watchdog.mjs',
                                                                                                                                 'android/container-health-writer.mjs', 'android/binding-host.mjs', 'android/bili-protocol-host.mjs',
                                                                                                                                 'android/health', 'input/agent-app', 'src'] },
  { id: 2,  key: 'environment',        name: '手机内置环境包',           base: 'v1.1.8',                     paths: ['android/environment', 'scripts/build-bot-release.py'] },
  { id: 3,  key: 'core',               name: '内置核心 bot-core（含三平台桥接）', base: 'core-v1.3.32',         paths: ['input/agent-app/src', 'input/agent-app/package.json'] },
  { id: 4,  key: 'backend',            name: '平台后端 ×3',              base: 'backend-v1.3.33',             paths: ['src/platforms', 'src/bridge', 'scripts/pack-platform-backend.mjs',
      ...SHELL_EMBEDDED_PATHS.filter(p => p.startsWith('android/') && !p.startsWith('android/app/'))] },
  { id: 5,  key: 'desktop-protocol',   name: '桌面协议端',               base: 'desktop-protocol-v1.1.4',     paths: ['src'] },
  { id: 6,  key: 'protocol-sea',       name: '协议端 SEA ×3',            base: 'protocol-v1.1.4',            paths: ['src', 'protocol'] },
  // ★ 三个壳类单元都把内嵌目录并进判据（§五）
  { id: 7,  key: 'shell-linux',        name: 'Linux 壳 ×2 架构',         base: 'shell-linux-v1.4.4',         paths: [...SHELL_EMBEDDED_PATHS] },
  { id: 8,  key: 'shell-windows',      name: 'Windows 壳',               base: 'shell-windows-v1.4.4',       paths: [...SHELL_EMBEDDED_PATHS, 'windows'] },
  { id: 9,  key: 'shell-desktop',      name: '桌面控制台（Win+Linux）',  base: 'shell-desktop-v1.4.4',       paths: [...SHELL_EMBEDDED_PATHS, 'desktop', 'windows/native'] },
  { id: 10, key: 'docker',             name: 'Docker 镜像',              base: 'shell-linux-v1.4.4',         paths: ['docker', 'Dockerfile', 'docker-compose.yml'] },
];

function commitsSince(rev, paths) {
  const out = git(['log', '--oneline', `${rev}..HEAD`, '--', ...paths], { allowFail: true });
  return out ? out.split('\n').filter(Boolean) : [];
}

function commitsSinceDate(iso, paths) {
  const out = git(['log', '--oneline', `--since=${iso}`, '--', ...paths], { allowFail: true });
  return out ? out.split('\n').filter(Boolean) : [];
}

/**
 * ★ 2026-12-06 补的第二个盲区：只算 `git log` 会**看不见工作区未提交的改动**。
 * 实测踩过：`src/protocol/core.mjs`、`src/bridge/native-bridge.mjs`、`android/container-bot.mjs`、
 * `input/agent-app/src/server.js` 都改了却没提交，审计照样报「需发 0 / 共 10」。
 * ⇒ 未提交改动必须计入「需发」，否则打出来的包和仓库对不上（P9 的 tag 绑定也会失效）。
 * ★ 只统计**未被 .gitignore 忽略**的已跟踪/未跟踪改动（`git status --porcelain` 的默认行为）。
 */
function uncommittedIn(paths) {
  const out = git(['status', '--porcelain', '--', ...paths], { allowFail: true });
  return out ? out.split('\n').filter(Boolean) : [];
}

const rows = UNITS.map((u) => {
  let commits = [];
  let basis = '';

  if (since) {
    commits = commitsSinceDate(since, u.paths);
    basis = `--since ${since}`;
  } else if (tagExists(u.base) && isAncestor(u.base)) {
    // 正常情形：tag 在当前历史里 ⇒ 用 `tag..HEAD` 精确算
    commits = commitsSince(u.base, u.paths);
    basis = u.base;
  } else if (tagExists(u.base)) {
    // ★ 本项目特有：发布 tag 打在**公开仓压缩后的历史**上，不是本地 HEAD 的祖先。
    //   这时 `tag..HEAD` 会把整条无关历史都算进来（实测把 104 个无关提交算到 Android 壳头上）。
    //   退化为「按 tag 的提交时间」判定 —— 精度差一点，但不会误报。
    const d = commitDate(u.base);
    commits = commitsSinceDate(d, u.paths);
    basis = `${u.base} @${d.slice(0, 10)}`;
  } else {
    // 从未独立发布过 ⇒ 只要源码目录存在就是缺口（R3）
    const hasSource = u.paths.some((p) => fs.existsSync(path.join(root, p)));
    commits = hasSource ? ['（从未独立发布过，源码存在）'] : [];
    basis = u.base ? `${u.base}（tag 不存在）` : '（无基准 tag）';
  }

  const override = VERIFIED_NO_RELEASE[u.key];
  if (override) {
    return {
      id: u.id,
      key: u.key,
      name: u.name,
      base: u.base || null,
      basis: `已核验 ${override.date}`,
      needsRelease: false,
      verified: override,
      commitCount: commits.length,
      sample: [`核验方式：${override.how}`],
    };
  }

  // ★ 工作区未提交改动也算「需发」—— 只算 git log 会漏掉它们（见 uncommittedIn 的注释）
  const dirty = uncommittedIn(u.paths);
  if (dirty.length) {
    commits = [...commits, `（工作区未提交 ${dirty.length} 个文件）`];
    if (basis) basis = `${basis} + 工作区未提交`;
    else basis = '工作区未提交';
  }

  return {
    id: u.id,
    key: u.key,
    name: u.name,
    base: u.base || null,
    basis,
    needsRelease: commits.length > 0,
    uncommittedCount: dirty.length,
    commitCount: commits.length,
    sample: commits.slice(0, 3),
  };
});

function auditHygieneAndVersions() {
  const issues = [];
  try {
    const rootVer = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
    const desktopVer = JSON.parse(fs.readFileSync(path.join(root, 'desktop/package.json'), 'utf8')).version;
    if (rootVer !== desktopVer) {
      issues.push(`壳版本失步：package.json(${rootVer}) !== desktop/package.json(${desktopVer})`);
    }
    const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
    const dfVers = [...dockerfile.matchAll(/ARG\s+WHALE_VERSION=([^\s]+)/g)].map((m) => m[1]);
    for (const v of dfVers) {
      if (v !== rootVer) issues.push(`Dockerfile WHALE_VERSION(${v}) !== package.json(${rootVer})`);
    }
    const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');
    const compImg = /whale-onebot:([0-9]+\.[0-9]+\.[0-9]+[^\s]*)/.exec(compose)?.[1];
    if (compImg && compImg !== rootVer) {
      issues.push(`docker-compose.yml image(${compImg}) !== package.json(${rootVer})`);
    }
    const androidUnit = UNITS.find((u) => u.key === 'shell-android');
    const appReleasesFile = path.join(root, 'runtime-index/app-releases.json');
    if (androidUnit?.base && fs.existsSync(appReleasesFile)) {
      const appRel = JSON.parse(fs.readFileSync(appReleasesFile, 'utf8'));
      const topTag = Array.isArray(appRel) && appRel[0]?.tag_name ? String(appRel[0].tag_name) : '';
      if (topTag !== androidUnit.base) {
        issues.push(`runtime-index/app-releases.json 滞后：顶部为 ${topTag || '空'}，应为 ${androidUnit.base}（请运行 node scripts/gen-app-releases.mjs）`);
      }
    }
  } catch (e) {
    issues.push(`版本一致性读取异常：${e.message}`);
  }
  const scanDirty = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (['node_modules', '.git', 'data', 'sessions', 'logs'].includes(ent.name)) continue;
        scanDirty(full);
      } else if (/_probe\.js$|\.new$/i.test(ent.name)) {
        issues.push(`源码目录残留调试/临时文件：${path.relative(root, full).replace(/\\/g, '/')}`);
      }
    }
  };
  scanDirty(path.join(root, 'input/agent-app/src'));
  return issues;
}

const hygieneIssues = auditHygieneAndVersions();

if (asJson) {
  console.log(JSON.stringify({ generatedAt: new Date().toISOString(), rows, hygieneIssues }, null, 2));
} else {
  console.log('P14 · 10 个可发布单元遍历（判据：该单元源码在基准之后是否有改动）\n');
  const pad = (s, n) => String(s).padEnd(n);
  console.log(`${pad('#', 3)}${pad('单元', 30)}${pad('基准', 24)}${pad('结论', 10)}提交`);
  console.log('-'.repeat(84));
  for (const r of rows) {
    const verdict = r.needsRelease ? '★ 需发' : '无需发布';
    console.log(`${pad(r.id, 3)}${pad(r.name, 30)}${pad(r.basis, 24)}${pad(verdict, 10)}${r.commitCount}`);
    for (const s of r.sample) console.log(`${' '.repeat(3)}  · ${s}`);
  }
  const need = rows.filter((r) => r.needsRelease);
  console.log('-'.repeat(84));
  console.log(`需发 ${need.length} 个 / 共 ${rows.length} 个`);
  if (hygieneIssues.length) {
    console.log(`\n★ 版本一致性 / 工程卫生检查失败（${hygieneIssues.length} 项）：`);
    for (const h of hygieneIssues) console.log(`   · ${h}`);
  }
  if (need.length) {
    // ★ 2026-12-13 按 P16 改口径：源码同步与发 Release 已彻底分开，
    //   「有需发」不再阻断推公开仓。这份输出现在的角色是**积压清单** ——
    //   平时看攒了多少，发版时当核对表用（发之前应当清零或逐条说明不发的原因）。
    console.log(`\n★ 积压 ${need.length} 个单元自上次发布后有改动（P16：源码已同步，Release 等指令）。`);
    console.log(`   待发单元：${need.map((r) => r.name).join('、')}`);
    console.log(`   发版前应清零；若某项本次刻意不发，需在 Release notes 里写明原因。`);
  }
}

// ★ 只有「版本一致性 / 工程卫生」问题才让退出码非零（那是真缺陷）。
//   「有单元需发」是正常状态（P16：可以攒几个版本才发一次），不再算失败。
process.exit(hygieneIssues.length > 0 ? 1 : 0);
