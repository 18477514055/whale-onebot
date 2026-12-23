import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  IncidentPilotManager,
  normalizeIncidentSemantics
} from '../input/agent-app/src/pilots/incident-pilot.js';

import {
  reportAgentHealthError,
  setPrimaryIncidentSink,
  resetAgentHealthThrottleForTest
} from '../input/agent-app/src/core/health-reporter.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('normalizeIncidentSemantics 仅呈现来源及结构事实，不把旧通知策略当诊断', () => {
  const s1 = normalizeIncidentSemantics({
    code: 'OneBotActionError',
    source: 'sender',
    platform: 'qq', httpStatus: 504,
    message: 'OneBot send_group_msg HTTP 504'
  });
  assert.equal(s1.semanticCode, 'ONEBOT_HTTP_504');
  assert.equal(s1.platform, 'qq');
  assert.equal(s1.severityOverride, null);
  assert.match(s1.titleZh, /HTTP 504/);

  const s2 = normalizeIncidentSemantics({
    code: 'Error',
    source: 'tool:get_message_images',
    message: '错误：图片获取失败：视频抽帧失败（服务器上需要可用的 ffmpeg/ffprobe）'
  });
  assert.equal(s2.semanticCode, 'TOOL_ERROR');
  assert.doesNotMatch(s2.titleZh + s2.adviceZh, /缺少|过期|ffmpeg/);
  assert.equal(s2.platform, 'qq');

  const s3 = normalizeIncidentSemantics({
    code: '23',
    source: 'tool:web_search',
    message: '错误：搜索失败：The operation was aborted due to timeout'
  });
  assert.equal(s3.semanticCode, 'TOOL_ERROR');
  assert.equal(s3.platform, 'agent');

  const s4 = normalizeIncidentSemantics({
    code: 'Error',
    source: 'tool:life_feed_next',
    message: '错误：今天已经分享 2 次了，明天再继续'
  });
  assert.equal(s4.semanticCode, 'TOOL_ERROR');
  assert.equal(s4.severityOverride, null);

  const s5 = normalizeIncidentSemantics({
    code: 'Error',
    source: 'tool:share_bilibili',
    message: '错误：【B站】分享失败'
  });
  assert.equal(s5.semanticCode, 'TOOL_ERROR');
  assert.equal(s5.platform, 'bilibili');
});

test('IncidentPilotManager v1.2.27 剥离动态正文防指纹膨胀、离线守卫全局折叠与分组处置闭环', async () => {
  const dir = makeTempDir('whale-inc-1227-');
  let clock = 1_796_120_000_000;
  const mgr = new IncidentPilotManager({
    dataDir: dir,
    config: () => ({ incidentPilot: { enabled: true, retentionDays: 90, duplicateWindowMinutes: 10 } }),
    now: () => clock,
    log: () => {}
  });
  try {
    mgr.start();

    // 1. 同语义码 + 不同聊天正文：在 60m 内必须合并成同一行，绝不因正文不同新建散行
    const i1 = mgr.capture(new Error('错误：第1条「你好」：OneBot send_group_msg 失败: retcode=1500'), {
      source: 'tool:send_message',
      platform: 'qq', retcode: 1500,
      category: 'tool',
      severity: 'warning',
      chatKey: 'group:10001'
    });
    clock += 120_000;
    const i2 = mgr.capture(new Error('错误：第2条「换了一句完全不同的正文」：OneBot send_group_msg 失败: retcode=1500'), {
      source: 'tool:send_message',
      platform: 'qq', retcode: 1500,
      category: 'tool',
      severity: 'warning',
      chatKey: 'group:10001'
    });
    assert.equal(i1.id, i2.id, '剥离动态正文后同群同类报错应合并为 1 行');
    assert.equal(i2.count, 2);
    assert.equal(i2.semanticCode, 'ONEBOT_RET_1500');
    assert.notEqual(i1.eventId, i2.eventId, '告警去重不等于两次事件为同一操作');
    assert.doesNotMatch(i2.titleZh + i2.adviceZh, /禁言|撤回|权限/);

    // 2. LOCAL_ACCOUNT_GUARD 即使跨不同群也全局折叠成 1 条
    const g1 = mgr.capture(new Error('Local account guard: connection or configuration is not current'), {
      code: 'LOCAL_ACCOUNT_GUARD',
      source: 'sender',
      platform: 'qq',
      category: 'external_write',
      chatKey: 'group:10001'
    });
    const g2 = mgr.capture(new Error('Local account guard: connection or configuration is not current'), {
      code: 'LOCAL_ACCOUNT_GUARD',
      source: 'sender',
      platform: 'qq',
      category: 'external_write',
      chatKey: 'group:20002'
    });
    assert.equal(g1.id, g2.id, 'LOCAL_ACCOUNT_GUARD 应跨群全局合并，避免 QQ 掉线刷屏');

    // 3. 正常业务限额降级为 info，默认 listGrouped 不混入告警视图
    const lim = mgr.capture(new Error('错误：今天已经分享 2 次了，明天再继续'), {
      source: 'tool:life_feed_next',
      category: 'tool',
      severity: 'warning',
      chatKey: 'group:10001'
    });
    assert.equal(lim.severity, 'info');

    // 4. 分组查询 + 批量处置 + 单群闸门
    const grouped = mgr.listGrouped({ state: 'open' });
    assert.equal(grouped.groups.length, 2, '默认应折叠为 ONEBOT_RET_1500 与 LOCAL_ACCOUNT_GUARD 两组');
    assert.equal(grouped.summary.openHits, 4);

    mgr.setChatControl('group:10001', { mode: 'blocked', reason: '暂停测试' });
    assert.equal(mgr.listChatControls().length, 1);

    const bulk = mgr.bulkTransition({ action: 'resolve', semanticCode: 'LOCAL_ACCOUNT_GUARD', fromState: 'open' });
    assert.equal(bulk.updated, 1);
    const afterGrouped = mgr.listGrouped({ state: 'open' });
    assert.equal(afterGrouped.groups.length, 1);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('health-reporter 消除两套账：注入主库 Sink 后不再双写 agent-events 文件', () => {
  const dir = makeTempDir('whale-sink-');
  resetAgentHealthThrottleForTest();
  const captured = [];
  try {
    setPrimaryIncidentSink((payload) => {
      captured.push(payload);
      return true;
    });
    const ok = reportAgentHealthError({
      code: 'AGENT_LLM_FAIL',
      ruleId: 'llmPrimary',
      detail: '429 rate limit exceeded',
      snapshot: { model: 'gpt-x' },
      healthDir: dir
    });
    assert.equal(ok, true);
    assert.equal(captured.length, 1);
    assert.equal(fs.readdirSync(dir).length, 0, '主库激活时绝不额外落盘 agent-events 文件');
  } finally {
    setPrimaryIncidentSink(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
