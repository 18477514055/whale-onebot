// 其余 5 个外置扩展的**真实功能调用**验证（不是 manifest/加载/注册那种分级验证）。
//
// 用设备上真实的 PluginHost + 真实的插件文件 + 真实的宿主能力层（cap.http.request 是真实现，
// 网络是真网络），只注入 getSender（避免真往 QQ 发消息）。插件子进程是真 spawn。
//
// ★ 2026-12-05 真机实测结果（android-device）：
//   gacha 1.1.2      draw_card      56ms   真实掷出 R ★★ 卡（tier/rate/lines 齐全）
//   suan-gua 2.0.1   cast           15ms   真摇六爻：第61卦 风泽中孚 → 变卦 风雷益
//   pixiv-illust 2.0.2 search      6.9s   真联网取到 PID 106372977（rating=safe、verified=true）
//   jm-album 2.0.2   search_album  5.2s   真联网取到 2 条结果（total=76）
//   meme-finder 1.0.10 list_memes  0.1s   包内梗鲸快照出 5 条候选
//
// ★ 三个必须记住的坑（都是这次踩出来的）：
//   1. callTool 直接返回插件的 result；`{content}` 包装是 registry 层加的。
//      读 out.content 会拿到空串 —— 看起来"成功"其实是假绿灯（第一次跑就骗了我）。
//   2. jm-album 的搜索参数是 `kw` 不是 `keyword`；传错会回 E_ARGS（这是插件的正确行为）。
//   3. meme-finder 默认 site=both 会去抓 Giphy，手机上到 Giphy 极慢（9s 超时两次）。
//      切 site=aigengtu 后 117ms 出结果（包内快照，零网络）。
//
// 判据：只看 `ok` 字段不算证据 —— 必须看返回里有没有真实数据（tier/hexagram/pid/id/items）。
//
// ★ 这个文件**默认不在全量回归里跑**（scripts/check.mjs 会收走所有 test/*.test.mjs）：
//   pixiv / jm-album 两条是真联网（实测 1.5~7 秒），外网抖动会让回归结果不确定。
//   要跑就显式给开关：  $env:WHALE_REAL_PLUGIN_CALLS='1'; node --test test/other-plugins-real-calls.test.mjs
//   且插件目录默认取 .tmp/phone-plugins-audit/plugins（手机拉回来的那份），
//   可用 WHALE_PLUGINS_ROOT 覆盖。
const ENABLED = process.env.WHALE_REAL_PLUGIN_CALLS === '1';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { PluginHost } from '../input/agent-app/src/plugins/host.js';
import { parsePluginManifest } from '../input/agent-app/src/plugins/manifest.js';

const PLUGINS_ROOT = process.env.WHALE_PLUGINS_ROOT
  || path.resolve(import.meta.dirname, '../.tmp/phone-plugins-audit/plugins');

async function withHost(id, settings, fn) {
  const dir = path.join(PLUGINS_ROOT, id);
  if (!fs.existsSync(path.join(dir, 'plugin.json'))) return { skipped: true, reason: `未找到 ${dir}/plugin.json` };
  const parsed = parsePluginManifest(JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')), { dir });
  assert.ok(parsed.ok, `${id} manifest 不合法：${parsed.error}`);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `realcall-${id}-`));
  const host = new PluginHost({
    manifest: parsed.manifest, dataDir,
    log: () => {}, getSettings: () => settings || {},
    getSender: () => ({ sendText: async () => ({ ok: true }), sendFile: async () => ({ ok: true }) }),
    requireIsolation: false, networkIsolation: false
  });
  try {
    await host.start();
    return { skipped: false, value: await fn(host) };
  } finally {
    try { await host.stop(); } catch { /* 停不掉不影响结论 */ }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// callTool 的返回**就是**插件的 result；不要去读 .content（那是 registry 层才有的包装）
const call = (host, tool, args, timeoutMs = 60000) => host.callTool(tool, args || {}, { timeoutMs });

// 未显式开启时整份跳过：真联网不该进全量回归（外网抖动会让结果不确定）。
const maybe = (name, fn) => test(name, async (t) => {
  if (!ENABLED) return t.skip('需要 WHALE_REAL_PLUGIN_CALLS=1（真联网调用，默认不进全量回归）');
  return fn(t);
});

maybe('gacha draw_card 真掷出一张卡（不是空返回）', async (t) => {
  const r = await withHost('gacha', {}, (h) => call(h, 'draw_card', { count: 1 }));
  if (r.skipped) return t.skip(r.reason);
  const out = r.value;
  assert.equal(out.ok, true);
  assert.ok(['N', 'R', 'SR', 'SSR', 'UR', '???'].includes(out.tier), `tier 异常：${out.tier}`);
  assert.ok(Array.isArray(out.lines) && out.lines.length > 0, '必须有词条素材');
  assert.ok(out.rate > 0 && out.rate <= 1, `概率异常：${out.rate}`);
});

maybe('suan-gua cast 真摇出本卦与变卦', async (t) => {
  const r = await withHost('suan-gua', {}, (h) => call(h, 'cast', {}));
  if (r.skipped) return t.skip(r.reason);
  const out = r.value;
  assert.equal(out.ok, true);
  assert.equal(out.cast.lines.length, 6, '六爻必须齐');
  assert.ok(out.cast.hexagram.number >= 1 && out.cast.hexagram.number <= 64);
  assert.ok(out.cast.hexagram.name, '必须有卦名');
  assert.ok(out.cast.changed, '必须有变卦');
});

maybe('pixiv-illust search 真联网取到作品（pid + rating + imageUrl）', async (t) => {
  const r = await withHost('pixiv-illust', {}, (h) => call(h, 'search', { keyword: '原神', count: 1 }, 90000));
  if (r.skipped) return t.skip(r.reason);
  const out = r.value;
  assert.equal(out.ok, true, `搜索失败：${JSON.stringify(out.error || out.note || '')}`);
  assert.ok(Array.isArray(out.results) && out.results.length > 0, '必须真的取到作品');
  const first = out.results[0];
  assert.ok(Number.isInteger(first.pid) && first.pid > 0, `pid 异常：${first.pid}`);
  assert.ok(first.imageUrl, '必须有图链');
  assert.ok(['safe', 'r18', 'r18g'].includes(first.rating), `rating 异常：${first.rating}`);
});

maybe('jm-album search_album 真联网取到本子（参数名是 kw 不是 keyword）', async (t) => {
  const r = await withHost('jm-album', {}, (h) => call(h, 'search_album', { kw: '测试', count: 2 }, 90000));
  if (r.skipped) return t.skip(r.reason);
  const out = r.value;
  assert.equal(out.ok, true, `搜索失败：${JSON.stringify(out.error || out.note || '')}`);
  assert.ok(Array.isArray(out.results) && out.results.length > 0, '必须真的取到结果');
  assert.ok(/^\d+$/.test(String(out.results[0].id)), `id 异常：${out.results[0].id}`);
  assert.ok(out.results[0].pageUrl, '必须有页面链接');
});

maybe('jm-album 传错参数名必须报 E_ARGS 而不是假装成功', async (t) => {
  const r = await withHost('jm-album', {}, (h) => call(h, 'search_album', { keyword: '测试' }, 30000));
  if (r.skipped) return t.skip(r.reason);
  assert.equal(r.value.ok, false);
  assert.equal(r.value.error?.code, 'E_ARGS', '参数错必须明说，不能静默返回空结果');
});

maybe('meme-finder list_memes 用包内快照出候选（零网络）', async (t) => {
  const r = await withHost('meme-finder', { site: 'aigengtu' }, (h) => call(h, 'list_memes', {}, 60000));
  if (r.skipped) return t.skip(r.reason);
  const out = r.value;
  assert.equal(out.ok, true);
  assert.ok(Array.isArray(out.items) && out.items.length > 0, '必须列出候选');
  assert.equal(out.items[0].site, 'aigengtu');
  assert.ok(out.items[0].pageUrl, '必须有图链');
  assert.equal(out.sent, undefined, '这一步只列候选，不该发文件');
});

test('callTool 的返回就是插件 result —— 读 .content 会拿到空串（假绿灯）', async () => {
  // 这条不是产品断言，是给后来人的防坑说明：曾经因为读 out.content 得到 len=0，
  // 误以为"5 个插件都返回空但 ok=true"，实际是读错了字段。
  const src = fs.readFileSync(new URL('../input/agent-app/src/plugins/host.js', import.meta.url), 'utf8');
  const start = src.indexOf('async callTool(');
  const body = src.slice(start, src.indexOf('\n  }', start));
  assert.match(body, /return await this\.#request\(HOST_METHODS\.callTool/,
    'callTool 必须直接返回 #request 的结果（插件的 result），不额外包 content');
});
