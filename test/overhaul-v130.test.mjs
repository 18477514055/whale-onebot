import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUILTIN_BEHAVIOR_PRESETS as BEHAVIOR_PRESETS,
  applyBehaviorPreset,
  exportSanitizedPreset,
  sanitizeImportedPreset
} from '../runtime-core/behavior-presets.mjs';
import { resolveGroupCooldownSec } from '../input/agent-app/src/core/group-cooldown.js';
import { recordEvent, listEvents, deleteEvent, closeIntimacyEventDb } from '../input/agent-app/src/features/intimacy-events.js';
import { upsertPersonProfile, getPersonProfile, listSupersededHistory, restoreSupersededHistory, closePersonProfileDb } from '../input/agent-app/src/memory/person-profiles.js';
import { recordExternalPlatformSession } from '../input/agent-app/src/core/sessions.js';

const ROOT = path.resolve(import.meta.dirname, '..');

test('行为预设：5 套内置预设与默认日常群友模板对齐且导出/导入严格脱敏', () => {
  assert.equal(BEHAVIOR_PRESETS.length, 5);
  const def = BEHAVIOR_PRESETS.find((p) => p.id === 'daily-balanced');
  assert.ok(def);
  assert.equal(def.patch.runtime.mode, 'active');
  assert.equal(def.patch.store.randomPercent, 5);
  assert.equal(def.patch.send.maxPerMinute, 6);
  assert.equal(def.patch.send.maxPerHour, 80);
  assert.equal(def.patch.send.globalMaxPerHour, 180);
  assert.equal(def.patch.webSearch.provider, 'free');
  assert.equal(def.patch.admin.sendErrorsToAdmin, false);

  const cfgWithSecrets = {
    api: { apiKey: 'sk-secret-123', model: 'deepseek-chat' },
    allow: { groups: ['999999'], private: ['888888'] },
    persona: { botName: '测试人格' },
    send: { maxPerMinute: 99, token: 'leak-me' },
    store: { randomPercent: 50, groupSliderPos: { '999999': 30 } }
  };

  const applied = applyBehaviorPreset(cfgWithSecrets, 'quiet-assistant');
  assert.equal(applied.api.apiKey, 'sk-secret-123');
  assert.deepEqual(applied.allow.groups, ['999999']);
  assert.equal(applied.persona.botName, '测试人格');
  assert.equal(applied.store.randomPercent, 0);
  assert.equal(applied.behaviorPreset, 'quiet-tool');

  const exported = exportSanitizedPreset(cfgWithSecrets, { name: '我的模板' });
  const rawStr = JSON.stringify(exported);
  assert.ok(!rawStr.includes('sk-secret-123'));
  assert.ok(!rawStr.includes('999999'));
  assert.ok(!rawStr.includes('leak-me'));

  const imported = sanitizeImportedPreset({
    name: '导入测试',
    patch: {
      api: { apiKey: 'sk-evil' },
      allow: { groups: ['123456'] },
      store: { randomPercent: 12 },
      webSearch: { enabled: true, provider: 'free', apiKey: 'secret-key' }
    }
  });
  assert.equal(imported.patch.api, undefined);
  assert.equal(imported.patch.allow, undefined);
  assert.equal(imported.patch.store.randomPercent, 12);
  assert.equal(imported.patch.webSearch.apiKey, undefined);
});

test('群全局默认与私聊冷却解析：按群覆盖 > groupDefaults > conversation，私聊尊重 privateChat.replyCooldownSec', () => {
  const cfg = {
    groupDefaults: { mentionCooldownSec: 45, pokeCooldownSec: 30 },
    conversation: {
      mentionCooldownSec: 60,
      pokeCooldownSec: 60,
      groupMentionCooldownSec: { '10001': 15 }
    },
    privateChat: { enabled: true, replyCooldownSec: 12 }
  };
  assert.equal(resolveGroupCooldownSec('group:10001', 'mention', cfg), 15);
  assert.equal(resolveGroupCooldownSec('group:10002', 'mention', cfg), 45);
  assert.equal(resolveGroupCooldownSec('group:10002', 'poke', cfg), 30);
  assert.equal(resolveGroupCooldownSec('private:50001', 'mention', cfg), 12);
});

test('人物档案底层能力：亲密度事件补记/撤销、6 维画像清空与历史恢复', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-dossier-'));
  try {
    const rec = recordEvent(tmpDir, { uin: '12345678', chatKey: 'group:10001', kind: 'help', note: '帮排查问题', noDedupe: true });
    assert.equal(rec.ok, true);
    assert.ok(rec.id > 0);
    assert.equal(listEvents(tmpDir, '12345678').length, 1);

    const del = deleteEvent(tmpDir, rec.id);
    assert.equal(del.ok, true);
    assert.equal(listEvents(tmpDir, '12345678').length, 0);

    const p1 = upsertPersonProfile(tmpDir, {
      actorId: '12345678',
      displayName: '测试群友',
      dimensions: { identity: '程序员', style: '幽默' },
      reason: 'init'
    });
    assert.equal(p1.ok, true);
    assert.equal(getPersonProfile(tmpDir, '12345678').dimensions.identity, '程序员');

    // 手动清空维度应自动归档旧值到 history 并支持一键恢复
    const p2 = upsertPersonProfile(tmpDir, {
      actorId: '12345678',
      dimensions: { identity: '' },
      reason: 'manual-edit',
      allowClear: true
    });
    assert.equal(p2.ok, true);
    assert.equal(getPersonProfile(tmpDir, '12345678').dimensions.identity, '');
    const hist = listSupersededHistory(tmpDir, { actorId: '12345678' });
    assert.equal(hist.length, 1);
    assert.equal(hist[0].oldValue, '程序员');

    const restored = restoreSupersededHistory(tmpDir, hist[0].id);
    assert.equal(restored.ok, true);
    assert.equal(getPersonProfile(tmpDir, '12345678').dimensions.identity, '程序员');
  } finally {
    closeIntimacyEventDb(tmpDir);
    closePersonProfileDb(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('跨平台 B 站调用落盘：完整写入 platform/reasoning_content/callUsage/durationMs 并追加索引', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-bili-sess-'));
  try {
    const start = Date.now() - 1250;
    const sess = recordExternalPlatformSession({
      dataDir: tmpDir,
      platform: 'bilibili',
      chatKey: 'bilibili:video:BV1xx411c7mD',
      triggerKind: 'bili-comment',
      triggerSummary: 'B站评论：测试视频',
      systemPrompt: '你是普通观众',
      userPrompt: '【视频】测试视频',
      response: {
        model: 'deepseek-chat',
        finishReason: 'stop',
        usage: { promptTokens: 200, completionTokens: 80, totalTokens: 280, cachedTokens: 50 },
        message: { content: '讲得挺清楚的！', reasoning_content: '先看视频主题，再简洁夸一句。' }
      },
      sent: [{ text: '讲得挺清楚的！' }],
      startedAt: start,
      endedAt: start + 1250
    });
    assert.ok(sess?.id);
    assert.equal(sess.platform, 'bilibili');
    assert.equal(sess.durationMs, 1250);
    assert.equal(sess.callUsage[0].durationMs, 1250);
    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'sessions', `${sess.id}.json`), 'utf8'));
    assert.equal(saved.messages.at(-1).reasoning_content, '先看视频主题，再简洁夸一句。');
    const idxText = fs.readFileSync(path.join(tmpDir, 'sessions', '.sessions-index.jsonl'), 'utf8');
    assert.ok(idxText.includes('"platform":"bilibili"'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('全仓安全与清理护栏：无硬编码私人 QQ 号、无小黑盒残留、Schema 含 tier 标记', () => {
  const guardSrc = fs.readFileSync(path.join(ROOT, 'input/agent-app/src/onebot/local-account-guard.js'), 'utf8');
  assert.ok(!/2712598356/.test(guardSrc), 'local-account-guard.js 不得含硬编码私人 QQ 号');
  assert.ok(guardSrc.includes('WHALE_STANDALONE_SELF_ID'));

  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'runtime-core/config-schema.json'), 'utf8'));
  let basicCount = 0;
  let advCount = 0;
  for (const g of schema.groups) {
    for (const s of g.sections) {
      for (const f of s.fields) {
        if (f.tier === 'basic') basicCount++;
        else if (f.tier === 'advanced') advCount++;
      }
    }
  }
  assert.ok(basicCount >= 15, `basic 字段过少: ${basicCount}`);
  assert.ok(advCount >= 100, `advanced 字段过少: ${advCount}`);

  const checkNoXiaoheihe = [
    'android/app/src/com/whaleonebot/ui/BotRegistry.java',
    'android/app/src/com/whaleonebot/ui/HomeScreen.java',
    'android/app/src/com/whaleonebot/ui/PlatformBotsScreen.java',
    'android/app/src/com/whaleonebot/ui/IconView.java',
    'linux/web-ui/src/components/BotDetailPage.jsx',
    'linux/web-ui/src/components/PlatformDetailPage.jsx',
    'linux/web-ui/src/utils/tabSync.js',
    'README.md'
  ];
  for (const rel of checkNoXiaoheihe) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!/小黑盒|xiaoheihe/i.test(content), `${rel} 仍残留小黑盒引用`);
  }
});
