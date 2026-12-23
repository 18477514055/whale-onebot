import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 只用隔离配置和手工图库夹具，不读运行中的账号，也不请求模型或 QQ。
const dir = mkdtempSync(join(tmpdir(), 'qq-expression-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.QQ_AGENT_DATA_DIR = dir;
process.env.QQ_BOT_UIN = '100000001';
process.env.QQ_OWNER_UIN = '100000002';
const { DEFAULT_CONFIG, CONFIG_FILE, loadConfig, setRuntimeConfig, updateConfig } = await import('../input/agent-app/src/core/config.js');
assert.equal(CONFIG_FILE, join(dir, 'config.json'));
const { buildSystemPrompt, resolveContextTier } = await import('../input/agent-app/src/llm/prompt.js');
const { buildStickerContext, buildStickerStrategyHint } = await import('../input/agent-app/src/onebot/stickers.js');
const entries = [{ id: 'test-sticker', source: 'manual', desc: '猫猫摊手' }];
const stickers = ['不鼓励', '约 1/4', '约 1/3 或略多', '约 1/2'];
const kaomoji = ['不鼓励', '约 1/10', '约 1/5', '约 1/3'];

function useSettings(sticker, canView = true) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.api.vision = true;
  cfg.api.model = 'offline-vision';
  cfg.modelVision = { [`${cfg.api.provider || ''}|||offline-vision`]: { verdict: 'vision' } };
  cfg.messageTypes.stickers = canView;
  cfg.sticker = { enabled: true, ...sticker };
  setRuntimeConfig(cfg);
}

function prompt(behaviorProfile) {
  return buildSystemPrompt({
    persona: { botName: '小鲸', behaviorProfile, roleText: '不使用颜文字。' },
    chatKey: 'group:10001', stickerEntries: entries
  });
}

test('旧配置缺项默认 2，保留图库关闭、显式 0；字符串档位保存为数字，单项修改互不覆盖', () => {
  writeFileSync(CONFIG_FILE, JSON.stringify({ asr: { provider: 'openai' }, sticker: { enabled: false, encourage: 0 } }));
  const old = loadConfig();
  assert.equal(old.sticker.kaomojiEncourage, 2);
  assert.equal(old.sticker.encourage, 0);
  assert.equal(old.sticker.enabled, false);
  setRuntimeConfig(old);
  updateConfig({ sticker: { kaomojiEncourage: '3' } });
  updateConfig({ sticker: { encourage: '1' } });
  const { sticker } = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
  assert.deepEqual([sticker.enabled, sticker.encourage, sticker.kaomojiEncourage], [false, 1, 3]);
  assert.equal(loadConfig().sticker.kaomojiEncourage, 3);
});

test('legacy / grounded / card 的 4×4 组合只出现一份软提示，卡片禁忌和单图回应保留', () => {
  for (const [i, sticker] of stickers.entries()) for (const [j, face] of kaomoji.entries()) {
    useSettings({ encourage: i, kaomojiEncourage: j });
    const hint = buildStickerStrategyHint(i, { kaomojiLevel: j });
    assert.ok(hint.match(/^- 表情包：.*$/m)[0].includes(sticker));
    assert.ok(hint.match(/^- 颜文字：.*$/m)[0].includes(face));
    assert.match(hint, /自己发出的闲聊气泡.*不是配额.*硬塞、补发/);
    assert.match(hint, /独立偏好.*不互相抵扣或补足/);
    assert.match(hint, /角色卡明确禁用/);
    assert.match(hint, /单独顶一句，不必先发文字/);
    for (const profile of ['legacy', 'grounded', 'card']) {
      const text = prompt(profile);
      assert.ok(text.includes(hint), `${profile}: sticker=${i}, kaomoji=${j}`);
      assert.equal(text.match(/^- (表情包|颜文字)：/gm)?.length, 2);
      assert.match(text, /不使用颜文字。/);
      assert.doesNotMatch(text, /基本都要回一张|3~5 轮|表情偏好：|频率：按角色设定|频率与场景按角色设定|几乎都会带一张/);
    }
  }
});

test('关闭图库不撤颜文字，不泄漏候选或发送教学；只关闭看图仍可按备注发图', () => {
  for (const vision of [false, true]) {
    useSettings({ enabled: false, encourage: 3, kaomojiEncourage: 1 }, vision);
    assert.equal(buildStickerContext(entries), '');
    const text = prompt('card');
    assert.match(text, /表情包功能已关闭/);
    assert.match(text, /颜文字：偶尔，约 1\/10/);
    assert.doesNotMatch(text, /猫猫摊手|^- 表情包：|send_sticker|list_stickers|按备注名发送表情/m);
  }
  useSettings({ encourage: 0 }, false);
  const text = prompt('grounded');
  assert.match(text, /表情包：不鼓励，特别贴切时偶尔用/);
  assert.match(text, /颜文字：较积极，约 1\/5/);
  assert.match(text, /猫猫摊手/);
  assert.match(text, /按备注名发送表情/);
  assert.doesNotMatch(text, /可以用 get_sticker_image 看一眼/);
});

test('高档不改变未命中时的唤醒判定，坏值不产生空档位', () => {
  const trigger = { cfg: { keywords: [], randomPercent: 0 }, triggerEntries: [{ text: '[表情包]' }], roll: 0 };
  useSettings({ encourage: 0, kaomojiEncourage: 0 });
  const quiet = resolveContextTier(trigger);
  assert.equal(quiet.shouldRespond, false);
  useSettings({ encourage: 3, kaomojiEncourage: 3 });
  assert.deepEqual(resolveContextTier(trigger), quiet);
  for (const invalid of [null, '', 'bad', 1.5, false]) {
    assert.equal(buildStickerStrategyHint(invalid, { kaomojiLevel: invalid }), buildStickerStrategyHint(2, { kaomojiLevel: 2 }));
  }
});

test('共享配置的两项快捷枚举和软比例与核心一致', () => {
  const schema = JSON.parse(readFileSync(new URL('../runtime-core/config-schema.json', import.meta.url), 'utf8'));
  const fields = schema.groups.flatMap(g => g.sections.flatMap(s => s.fields));
  assert.equal(fields.length, schema.totalItems);
  for (const [key, labels] of [['encourage', stickers], ['kaomojiEncourage', kaomoji]]) {
    const field = fields.find(f => f.path === `sticker.${key}`);
    assert.equal(field.tier, 'basic');
    assert.equal(field.type, 'enum');
    assert.deepEqual(field.values, ['0', '1', '2', '3']);
    assert.equal(DEFAULT_CONFIG.sticker[key], 2);
    for (const [i, label] of labels.entries()) assert.ok(field.valueLabels[i].includes(label));
  }
});
