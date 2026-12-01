import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_COOLDOWN_SEC,
  clampCooldownSec,
  resolveGroupCooldownSec,
  normalizeGroupCooldownMap,
  createGroupCooldownTracker
} from '../input/agent-app/src/core/group-cooldown.js';

test('默认冷却为 60 秒，0 表示关闭，越界值自动裁剪', () => {
  assert.equal(DEFAULT_COOLDOWN_SEC, 60);
  assert.equal(clampCooldownSec(undefined), 60);
  assert.equal(clampCooldownSec(''), 60);
  assert.equal(clampCooldownSec(0), 0);
  assert.equal(clampCooldownSec(-5), 0);
  assert.equal(clampCooldownSec(99999), 3600);
  assert.equal(clampCooldownSec(45.4), 45);
});

test('私聊永远不受冷却限制，群聊遵循按群覆写优先于全局默认', () => {
  const cfg = {
    conversation: {
      mentionCooldownSec: 90,
      pokeCooldownSec: 45,
      groupMentionCooldownSec: { '1001': 120, '1002': 0 },
      groupPokeCooldownSec: { '1001': 15 }
    }
  };
  assert.equal(resolveGroupCooldownSec('private:999', 'mention', cfg), 0);
  assert.equal(resolveGroupCooldownSec('private:999', 'poke', cfg), 0);

  assert.equal(resolveGroupCooldownSec('group:1001', 'mention', cfg), 120);
  assert.equal(resolveGroupCooldownSec('group:1001', 'poke', cfg), 15);
  assert.equal(resolveGroupCooldownSec('group:1002', 'mention', cfg), 0);
  assert.equal(resolveGroupCooldownSec('group:1002', 'poke', cfg), 45);
  assert.equal(resolveGroupCooldownSec('group:2000', 'mention', cfg), 90);
});

test('群聊 @ 与 戳一戳 双独立计时，同群互不干扰，不同群互不干扰，私聊不限', () => {
  const tracker = createGroupCooldownTracker();
  const cfg = { conversation: { mentionCooldownSec: 60, pokeCooldownSec: 60 } };
  const t0 = 1_700_000_000_000;

  // 第 1 次 @ 放行
  assert.equal(tracker.checkMention('group:111', cfg, t0).throttled, false);
  // 10s 后同群第 2 次 @ 被节流（应用层依然完整入库，仅不重复回复）
  const secondAt = tracker.checkMention('group:111', cfg, t0 + 10_000);
  assert.equal(secondAt.throttled, true);
  assert.equal(secondAt.remainingMs, 50_000);

  // 同群 10s 后的第 1 次戳一戳完全独立，照常放行！
  assert.equal(tracker.checkPoke('group:111', cfg, t0 + 10_000).throttled, false);
  // 同群 20s 后的第 2 次戳一戳被节流
  assert.equal(tracker.checkPoke('group:111', cfg, t0 + 20_000).throttled, true);

  // 另一个群 222 互不干扰
  assert.equal(tracker.checkMention('group:222', cfg, t0 + 15_000).throttled, false);

  // 私聊永远放行
  assert.equal(tracker.checkMention('private:888', cfg, t0).throttled, false);
  assert.equal(tracker.checkMention('private:888', cfg, t0 + 1000).throttled, false);
  assert.equal(tracker.checkPoke('private:888', cfg, t0).throttled, false);
  assert.equal(tracker.checkPoke('private:888', cfg, t0 + 1000).throttled, false);

  // 60s 后群 111 的 @ 恢复放行，但戳一戳还要等 10s
  assert.equal(tracker.checkMention('group:111', cfg, t0 + 60_000).throttled, false);
  assert.equal(tracker.checkPoke('group:111', cfg, t0 + 60_000).throttled, true);
  assert.equal(tracker.checkPoke('group:111', cfg, t0 + 70_000).throttled, false);
});

test('normalizeGroupCooldownMap 过滤空值与非法值', () => {
  const m = normalizeGroupCooldownMap({ '100': '30', '200': 0, '300': '', '400': 'bad', '': 10 });
  assert.deepEqual(m, { '100': 30, '200': 0 });
});
