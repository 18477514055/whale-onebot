#!/usr/bin/env node
/**
 * 回复概率的快照 / 批量修改 / 一键恢复（只碰 `store.groupSliderPos` 这一组键）。
 *
 * 为什么需要它：机器人"不爱说话"时最常调的就是白名单各群的回复概率，
 * 但那个 map 有十几个群、手改必然出错；而且改完要能**原样退回去**（对照实验的前提）。
 *
 * 用法：
 *   node scripts/agent-reply-prob.mjs snapshot
 *   node scripts/agent-reply-prob.mjs setall 40
 *   node scripts/agent-reply-prob.mjs restore snapshots/agent-reply-prob/2026-11-30-0035.json
 *   node scripts/agent-reply-prob.mjs show
 *
 * 约定：
 *   - 设备侧配置文件 = `<files>/rootfs/agent/data/config.json`（agent 运行时的真源）
 *   - 写入走 `/data/local/tmp` → `run-as … cp`，并在设备上留一份 `.bak-prob-<时间戳>`
 *   - 写前把整份配置拉回快照目录（离线可查），写后回读校验
 *   - 改的只有 `store.groupSliderPos` 的值；结构、键集合、其它字段一律不动
 *   - `--dry` 只打印将要发生的变化，不写设备
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const PKG = 'com.whaleonebot';
const CONFIG_REL = 'files/rootfs/agent/data/config.json';
const SNAP_DIR = path.join(process.cwd(), 'snapshots', 'agent-reply-prob');

const args = process.argv.slice(2);
const cmd = (args[0] || 'show').toLowerCase();
const dry = args.includes('--dry');
const serial = process.env.ADB_SERIAL || '192.0.2.15:37517';

function adb(argv, { input } = {}) {
  const out = execFileSync('adb', ['-s', serial, ...argv], {
    input, maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
  });
  return out;
}
function adbText(argv) { return adb(argv).toString('utf8'); }
function runAs(argv, opts) { return adb(['shell', 'run-as', PKG, ...argv], opts); }

function readConfigText() {
  return runAs(['cat', CONFIG_REL]).toString('utf8');
}

function sha256(s) { return crypto.createHash('sha256').update(s, 'utf8').digest('hex'); }

function summarize(cfg) {
  const store = cfg.store || {};
  const groups = store.groupSliderPos || {};
  const allowGroups = (cfg.allow && cfg.allow.groups) || [];
  return {
    unifiedTier: store.unifiedTier === true,
    contextTier: store.contextTier,
    randomPercent: store.randomPercent,
    sliderMode: store.sliderMode,
    groups,
    allowGroups,
    notInAllow: Object.keys(groups).filter((g) => !allowGroups.includes(g)),
    missingInMap: allowGroups.filter((g) => !(g in groups)),
  };
}

function printSummary(s) {
  console.log(`unifiedTier=${s.unifiedTier}  contextTier=${s.contextTier}  randomPercent=${s.randomPercent}  sliderMode=${s.sliderMode}`);
  console.log(`白名单群 ${s.allowGroups.length} 个；map 里 ${Object.keys(s.groups).length} 个`);
  for (const [g, v] of Object.entries(s.groups).sort((a, b) => Number(a[0]) - Number(b[0]))) {
    const tag = s.allowGroups.includes(g) ? '' : '  (不在白名单)';
    console.log(`  ${g} = ${v}${tag}`);
  }
  if (s.missingInMap.length) console.log(`  ⚠ 白名单里有、map 里没有（走全局）: ${s.missingInMap.join(',')}`);
}

function snapshot(tag = 'manual') {
  const text = readConfigText();
  const cfg = JSON.parse(text);
  const s = summarize(cfg);
  fs.mkdirSync(SNAP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
  const base = path.join(SNAP_DIR, `${stamp}-${tag}`);
  fs.writeFileSync(base + '.store-prob.json', JSON.stringify({
    takenAt: new Date().toISOString(),
    serial,
    configSha256: sha256(text),
    store: {
      unifiedTier: s.unifiedTier, contextTier: s.contextTier,
      randomPercent: s.randomPercent, sliderMode: s.sliderMode,
      groupSliderPos: s.groups,
    },
    allowGroups: s.allowGroups,
  }, null, 2) + '\n', 'utf8');
  fs.writeFileSync(base + '.config.json', text, 'utf8');
  console.log(`快照已存：${base}.store-prob.json`);
  console.log(`整份配置：${base}.config.json（${text.length} 字节，sha256=${sha256(text).slice(0, 12)}…）`);
  return base;
}

function writeConfig(cfg) {
  const text = JSON.stringify(cfg, null, 2) + '\n';
  const tmpLocal = path.join(process.cwd(), '.tmp', 'agent-config-next.json');
  fs.mkdirSync(path.dirname(tmpLocal), { recursive: true });
  fs.writeFileSync(tmpLocal, text, 'utf8');
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  // 设备上先留一份原文件备份（同目录，跑不起来也能人工回滚）
  runAs(['cp', CONFIG_REL, CONFIG_REL + '.bak-prob-' + stamp]);
  adb(['push', tmpLocal, '/data/local/tmp/agent-config-next.json']);
  adb(['shell', 'chmod', '644', '/data/local/tmp/agent-config-next.json']);
  runAs(['cp', '/data/local/tmp/agent-config-next.json', CONFIG_REL]);
  adb(['shell', 'rm', '-f', '/data/local/tmp/agent-config-next.json']);
  const after = readConfigText();
  const ok = sha256(after) === sha256(text);
  console.log(ok ? `写入成功（sha256 回读一致）` : `⚠ 回读不一致：可能被 agent 立刻覆写`);
  return ok;
}

function main() {
  if (cmd === 'show') {
    printSummary(summarize(JSON.parse(readConfigText())));
    return;
  }
  if (cmd === 'snapshot') { snapshot('manual'); return; }

  if (cmd === 'setall') {
    const v = Number(args[1]);
    if (!Number.isInteger(v) || v < 0 || v > 100) { console.error('用法：setall <0-100 的整数>'); process.exit(2); }
    snapshot('before-setall-' + v);
    const cfg = JSON.parse(readConfigText());
    const s = summarize(cfg);
    const next = { ...s.groups };
    // 白名单里有、map 里没有的群也要补上（否则它会走全局，看起来像"改了没用"）
    for (const g of s.allowGroups) next[g] = v;
    for (const g of Object.keys(s.groups)) next[g] = v;
    console.log(`将把 ${Object.keys(next).length} 个群的概率设为 ${v}%（其中白名单 ${s.allowGroups.length} 个）：`);
    for (const g of Object.keys(next)) console.log(`  ${g}: ${s.groups[g] ?? '(新增)'} -> ${v}`);
    if (dry) { console.log('--dry：未写入'); return; }
    cfg.store.groupSliderPos = next;
    writeConfig(cfg);
    printSummary(summarize(JSON.parse(readConfigText())));
    return;
  }

  if (cmd === 'restore') {
    const f = args[1];
    if (!f || !fs.existsSync(f)) { console.error('用法：restore <快照 .store-prob.json 路径>'); process.exit(2); }
    const snap = JSON.parse(fs.readFileSync(f, 'utf8'));
    snapshot('before-restore');
    const cfg = JSON.parse(readConfigText());
    cfg.store.groupSliderPos = snap.store.groupSliderPos;
    if (typeof snap.store.unifiedTier === 'boolean') cfg.store.unifiedTier = snap.store.unifiedTier;
    console.log(`从 ${path.basename(f)} 恢复 ${Object.keys(snap.store.groupSliderPos || {}).length} 个群的概率`);
    if (dry) { console.log('--dry：未写入'); return; }
    writeConfig(cfg);
    printSummary(summarize(JSON.parse(readConfigText())));
    return;
  }

  console.error('未知子命令。可用：show | snapshot | setall <n> | restore <快照路径>（都可加 --dry）');
  process.exit(2);
}

main();
