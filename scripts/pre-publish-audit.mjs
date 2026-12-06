// [layer: tooling] P14 第 3–4 条的可执行判据：推公开仓库前，逐个遍历「除 App 外壳以外的内置部件」，
// 判断每个部件「需发新版本 / 无需发布」。
//
// 为什么需要它：P14 要求内置部件各有独立版本号、且更新不依赖 App 更新。于是"这次到底要不要发某个部件"
// 不能再靠人记，必须能机械判定：把每个部件「当前未发布源码」的指纹，与「已发布那一版」记下的指纹比。
//
// 用法：
//   node scripts/pre-publish-audit.mjs               # 出报告；有需发/无基线 ⇒ exit 1（推送视为未完成）
//   node scripts/pre-publish-audit.mjs --json        # 机器可读
//   node scripts/pre-publish-audit.mjs --record <id> <version> <artifactSha256>
//                                                    # 发布某个部件后，把它的源码指纹与产物哈希写进基线
//
// 基线文件：`.component-baseline.json`（进仓库，一部件一条）。没有基线 = 从未记录过该部件的源码指纹，
// 报 NO-BASELINE，不会假装"无需发布"。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '..');
const BASE = path.join(ROOT, '.component-baseline.json');

// 每个部件的「源码输入」。改这张表等于改 P14 的部件清单，必须在提交信息里标 [layer: tooling]。
const COMPONENTS = [
  {
    id: 'environment',
    title: '运行环境',
    artifact: 'whale-environment-arm64-<ver>.tar.gz',
    inputs: ['scripts/build-bot-release.py', 'scripts/release-inputs'],
    note: '外部输入（Debian 子集 / Node 官方包 / npm 缓存）不在仓库内，指纹只覆盖构建脚本与锁定清单',
  },
  {
    id: 'core',
    title: '内置核心（含唯一那份 OneBot 11 契约层）',
    artifact: 'bot-core-<ver>.zip',
    inputs: [
      'input/agent-app/src',
      'input/agent-app/roles',
      'input/agent-app/schemas',
      'input/agent-app/skills',
      'input/agent-app/package.json',
      'input/agent-app/prices.json',
    ],
    // LICENSE / THIRD_PARTY_NOTICES.md 不在这棵树里（发行时由 build-bot-release.py 的
    // reviewed_selector 从评审清单注入），所以不列进指纹输入；列了会永远是 INPUT-MISSING。
    exclude: [/^input\/agent-app\/data\//, /\/node_modules\//, /^input\/agent-app\/config\.json$/],
  },
  {
    id: 'plugin:qq',
    title: '平台插件 · QQ',
    artifact: 'bot-qq-<ver>.zip',
    inputs: ['input/agent-app/src/platform-bridges/qq'],
  },
  {
    id: 'plugin:bilibili',
    title: '平台插件 · B站',
    artifact: 'bot-bilibili-<ver>.zip',
    inputs: ['input/agent-app/src/platform-bridges/bilibili'],
  },
  {
    id: 'backend:qq',
    title: '平台后端（接口）· QQ —— 胶水 + QQ 客户端自带 native 库',
    artifact: 'platform-qq-<ver>.zip',
    inputs: [
      'android/app/assets/container-bot.mjs',
      'android/app/assets/container-login.mjs',
      'android/app/assets/binding-host.mjs',
      'android/app/assets/native/loader.node',
      'src/bridge',
    ],
  },
  {
    id: 'backend:bilibili',
    title: '平台后端（接口）· B站 —— 我们自己的独立进程',
    artifact: 'platform-bilibili-<ver>.zip',
    inputs: [
      'android/app/assets/bili-protocol-host.mjs',
      'src/platforms/bilibili',
      'src/segments.mjs',
      'src/transport',
    ],
  },
  {
    id: 'desktop-protocol',
    title: '桌面协议端（src/ 整棵树 → /qq-onebot）',
    artifact: 'whale-desktop-protocol-<ver>.zip',
    inputs: ['src'],
    exclude: [/^src\/platforms\/bilibili\//, /^src\/bridge\//, /^src\/segments\.mjs$/, /^src\/transport\//],
    note: '不含已归到平台后端的那几块，避免同一处改动被算两次',
  },
];

const SKIP_DIR = new Set(['.git', 'node_modules', '__pycache__', 'dist', '.tmp']);

function walk(absBase, relBase, out, exclude) {
  const entries = fs.readdirSync(absBase, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const e of entries) {
    const rel = relBase ? `${relBase}/${e.name}` : e.name;
    const abs = path.join(absBase, e.name);
    if (e.isSymbolicLink()) {
      out.push({ rel, sha256: 'symlink:' + fs.readlinkSync(abs) });
      continue;
    }
    if (e.isDirectory()) {
      if (SKIP_DIR.has(e.name)) continue;
      walk(abs, rel, out, exclude);
      continue;
    }
    if (!e.isFile()) continue;
    if (exclude && exclude.some((re) => re.test(rel))) continue;
    out.push({ rel, sha256: crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex') });
  }
  return out;
}

function fingerprint(component) {
  const files = [];
  const missing = [];
  for (const input of component.inputs) {
    const abs = path.join(ROOT, input);
    if (!fs.existsSync(abs)) {
      missing.push(input);
      continue;
    }
    const st = fs.statSync(abs);
    if (st.isDirectory()) walk(abs, input, files, component.exclude);
    else files.push({ rel: input, sha256: crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex') });
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : 1));
  const h = crypto.createHash('sha256');
  for (const f of files) h.update(`${f.rel}\u0000${f.sha256}\n`);
  return { sha256: h.digest('hex'), files: files.length, missing };
}

function loadBaseline() {
  if (!fs.existsSync(BASE)) return { schemaVersion: 1, components: {} };
  const raw = JSON.parse(fs.readFileSync(BASE, 'utf8'));
  if (raw.schemaVersion !== 1 || typeof raw.components !== 'object') throw new Error('基线文件格式不对');
  return raw;
}

function main() {
  const argv = process.argv.slice(2);

  if (argv[0] === '--record') {
    const [, id, version, artifactSha256] = argv;
    if (!id || !version || !artifactSha256) {
      console.error('用法：--record <id> <version> <artifactSha256>');
      process.exit(2);
    }
    const c = COMPONENTS.find((x) => x.id === id);
    if (!c) {
      console.error(`未知部件：${id}\n可选：${COMPONENTS.map((x) => x.id).join(', ')}`);
      process.exit(2);
    }
    if (!/^[0-9a-f]{64}$/.test(artifactSha256)) {
      console.error('artifactSha256 必须是 64 位小写 hex');
      process.exit(2);
    }
    const base = loadBaseline();
    const fp = fingerprint(c);
    base.components[id] = {
      version,
      sourceSha256: fp.sha256,
      files: fp.files,
      artifactSha256,
      recordedAt: new Date().toISOString(),
    };
    fs.writeFileSync(BASE, JSON.stringify(base, null, 2) + '\n');
    console.log(`已记录基线：${id} @ ${version}  source=${fp.sha256.slice(0, 12)}…  files=${fp.files}`);
    return;
  }

  const base = loadBaseline();
  const rows = [];
  let dirty = 0;

  for (const c of COMPONENTS) {
    const fp = fingerprint(c);
    const rec = base.components[c.id];
    let status;
    let detail;
    if (fp.missing.length) {
      status = 'INPUT-MISSING';
      detail = `声明了的输入不存在：${fp.missing.join(', ')}（先把清单改对，否则判定不可信）`;
      dirty++;
    } else if (!rec) {
      status = 'NO-BASELINE';
      detail = '从未记录该部件的源码指纹（历史上没按部件发布过）';
      dirty++;
    } else if (rec.sourceSha256 === fp.sha256) {
      status = 'up-to-date';
      detail = `与已发布 ${rec.version} 一致`;
    } else {
      status = 'NEEDS-RELEASE';
      detail = `已发布 ${rec.version} 的指纹是 ${rec.sourceSha256.slice(0, 12)}…，本地是 ${fp.sha256.slice(0, 12)}…`;
      dirty++;
    }
    rows.push({ id: c.id, title: c.title, artifact: c.artifact, version: rec ? rec.version : '-', files: fp.files, sourceSha256: fp.sha256, status, detail, note: c.note || '' });
  }

  if (argv.includes('--json')) {
    console.log(JSON.stringify({ generatedAt: new Date().toISOString(), components: rows }, null, 2));
  } else {
    console.log('P14 推送前部件遍历（App 外壳不在其中：它有自己的 versionCode，永远随 APK 发）\n');
    for (const r of rows) {
      console.log(`[${r.status}] ${r.id}`);
      console.log(`    ${r.title}`);
      console.log(`    产物：${r.artifact}   已发布：${r.version}   源码文件数：${r.files}`);
      console.log(`    源码指纹：${r.sourceSha256}`);
      console.log(`    ${r.detail}`);
      if (r.note) console.log(`    注：${r.note}`);
      console.log('');
    }
    console.log(dirty === 0
      ? '结论：全部部件与已发布版本一致，本次推送不涉及内置部件更新。'
      : `结论：有 ${dirty} 个部件需要处理（NEEDS-RELEASE / NO-BASELINE）⇒ 按 P14，推送视为未完成。`);
  }

  process.exit(dirty === 0 ? 0 : 1);
}

main();
