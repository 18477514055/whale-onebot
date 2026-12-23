import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IncidentPilotManager, normalizeIncidentSemantics } from '../input/agent-app/src/pilots/incident-pilot.js';
import {
  BOOT_ID, agentHealthWriteFailures, flushHealthObservations, reportAgentHealthError,
  setPrimaryIncidentSink, resetAgentHealthThrottleForTest, resolveHealthDir
} from '../input/agent-app/src/core/health-reporter.js';

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-evidence-'));
  const prev = process.env.WHALE_HEALTH_DIR;
  process.env.WHALE_HEALTH_DIR = dir;
  resetAgentHealthThrottleForTest();
  const mgr = new IncidentPilotManager({ dataDir: dir, config: () => ({ incidentPilot: { enabled: true } }) });
  t.after(async () => {
    setPrimaryIncidentSink(null);
    if (prev === undefined) delete process.env.WHALE_HEALTH_DIR;
    else process.env.WHALE_HEALTH_DIR = prev;
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  mgr.start();
  const read = async () => {
    await flushHealthObservations();
    return fs.readdirSync(dir).filter((f) => /^agent-events-\d{8}\.jsonl$/.test(f)).sort()
      .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n').map((line) => {
        assert.ok(Buffer.byteLength(line) <= 1800);
        return JSON.parse(line);
      }));
  };
  return { mgr, dir, read };
}

test('来源、平台和阶段分别判断；文本、数字碰撞、旧合成码不能补出业务原因', () => {
  const collision = 'duration_ms=1403 NOT_KICKED result=1200 retcode=1429 HTTP 403 余额 ffmpeg 超时 抖音 Bilibili ECONNRESET';
  for (const [source, platform, stage] of [
    ['', 'unknown', 'unknown'], ['application', 'unknown', 'unknown'],
    ['llm', 'agent', 'model'], ['plugins', 'agent', 'plugin'], ['plugin:sample', 'agent', 'plugin'],
    ['mcp', 'agent', 'tool'], ['tool:share_bilibili', 'bilibili', 'tool'], ['tool:douyin_search', 'douyin', 'tool'],
    ['http', 'agent', 'api'], ['living-memory', 'agent', 'memory'], ['sender', 'unknown', 'send']
  ]) {
    const a = normalizeIncidentSemantics({ source, code: 'ONEBOT_AUTH_FAILED', message: collision });
    assert.deepEqual(a, normalizeIncidentSemantics({ source, code: 'Error' }));
    assert.equal(a.stage, stage);
    assert.equal(a.platform, platform);
    assert.equal(a.retcode, null);
    assert.equal(a.httpStatus, null);
    assert.doesNotMatch(a.titleZh + a.adviceZh, /限流|禁言|被踢|风控|配额|令牌|不足|缺少|过期|重试|自动恢复/);
  }
  const tool = normalizeIncidentSemantics({ source: 'plugin:s', platform: 'douyin', stage: 'send', retcode: 1429 });
  assert.equal(tool.source, 'plugin:s');
  assert.equal(tool.platform, 'douyin');
  assert.equal(tool.semanticCode, 'SEND_ERROR');
  assert.match(tool.titleZh, /retcode=1429/);
  assert.doesNotMatch(tool.titleZh, /限流|QQ/);
});

test('旧记录仅在详情的历史原文中呈现旧推断；打开、列表、分组读取不改行', async (t) => {
  const { mgr } = await fixture(t);
  const id = 'inc_0000000000000001';
  mgr.db.prepare(`INSERT INTO incidents (id, fingerprint, code, category, severity, source,
    first_at, last_at, safe_message, details_json) VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    id, 'fp', 'SEND_RATE_BLOCKED', 'internal', 'error', '', 1, 2,
    '真因: 被踢、令牌缺失、自动恢复 retcode=1429', JSON.stringify({ titleZh: '被踢', token: 'OLD_SECRET' }));
  const row = () => mgr.db.prepare('SELECT * FROM incidents WHERE id=?').get(id);
  const original = row();
  await mgr.stop();
  mgr.openExisting();
  const view = mgr.get(id);
  assert.equal(view.evidence, 'unknown');
  assert.equal(view.evidenceRef, '');
  assert.equal(view.platform, 'unknown');
  assert.equal(view.source, 'unknown');
  assert.match(view.original.label, /历史/);
  assert.match(view.original.message, /真因/);
  assert.equal(view.original.localCode, 'SEND_RATE_BLOCKED');
  const grouped = mgr.listGrouped();
  assert.equal(grouped.summary.byPlatform.unknown, 1);
  assert.doesNotMatch(JSON.stringify([mgr.list(), grouped]), /被踢|真因|OLD_SECRET|自动恢复|SEND_RATE_BLOCKED|1429/);
  assert.deepEqual(row(), original);
});

test('主库接单保留等级、引用、时间与事件 ID；告警去重不吞事件，不把输入内容写进事件轨', async (t) => {
  const { mgr, read } = await fixture(t);
  const captured = [];
  setPrimaryIncidentSink((payload) => {
    const incident = mgr.capture(new Error(payload.detail), {
      source: payload.source, code: payload.code, stage: payload.stage, category: 'llm',
      evidence: payload.evidence, evidenceRef: payload.evidenceRef, ruleId: payload.ruleId,
      healthObservation: payload, details: payload.snapshot, chatKey: payload.snapshot.chatKey
    });
    captured.push({ payload, incident });
    return Boolean(incident);
  });
  for (const line of [17, 18]) {
    assert.equal(reportAgentHealthError({
      code: 'AGENT_LLM_FAIL', ruleId: 'llmPrimary', evidence: 'inferred',
      evidenceRef: `agent-events-20261219.jsonl:${line}`, detail: 'HTTP 429  第2条「DO_NOT_RECORD」 token=BAD_TOKEN',
      snapshot: { model: 'demo', prompt: 'BAD_PROMPT', chatKey: 'group:1357911', nested: { cookie: 'BAD_COOKIE' }, httpStatus: 429 }
    }), true);
  }
  const events = await read();
  assert.equal(events.length, 2);
  assert.equal(captured.length, 2);
  assert.equal(captured[0].incident.id, captured[1].incident.id);
  assert.notEqual(events[0].id, events[1].id);
  events.forEach((event, i) => {
    const { payload, incident } = captured[i];
    assert.equal(event.evidence, 'inferred');
    assert.equal(event.evidenceRef, `agent-events-20261219.jsonl:${17 + i}`);
    assert.equal(event.id, payload.id);
    assert.equal(event.id, incident.eventId);
    assert.equal(event.tsWall, incident.details.tsWall);
    assert.equal(event.tsMono, incident.details.tsMono);
    assert.equal(event.bootId, BOOT_ID);
    assert.equal(incident.bootId, event.bootId);
    assert.equal(incident.evidenceRef, event.evidenceRef);
    assert.equal(incident.evidence, event.evidence);
    assert.equal(incident.ruleId, event.rule.id);
    assert.equal(incident.source, 'llm');
    assert.equal(incident.stage, 'model');
    assert.equal(incident.httpStatus, 429);
    assert.equal(incident.platform, 'agent');
    assert.doesNotMatch(incident.message, /限流|余额|鉴权/);
    assert.doesNotMatch(JSON.stringify({ payload, incident }), /BAD_|DO_NOT_RECORD/);
  });
  assert.doesNotMatch(JSON.stringify(events), /1357911|chatKey|BAD_|DO_NOT_RECORD/);
  assert.equal(mgr.listGrouped().groups[0].samples[0].evidenceRef, events[1].evidenceRef);
});

test('独立兜底也执行字段白名单；无出处推断降级，结构事实与引用不因大快照丢失', async (t) => {
  const { read } = await fixture(t);
  setPrimaryIncidentSink(() => { throw new Error('sink unavailable'); });
  const snapshot = { tool: 'example', content: 'BAD_TEXT', media: 'BAD_MEDIA', token: 'BAD_TOKEN',
    nested: { key: 'BAD_KEY' }, chatKey: 'private:123456', retcode: 0, httpStatus: 403 };
  assert.ok(reportAgentHealthError({ code: 'AGENT_TOOL_FAIL', evidence: 'inferred', evidenceRef: 'token=BAD_REF',
    detail: 'Cookie: sid=BAD_COOKIE', snapshot }));
  assert.equal(reportAgentHealthError({ code: 'AGENT_TOOL_FAIL', stage: 'tool', evidence: 'inferred', evidenceRef: 'trace:27',
    detail: '测'.repeat(2000), snapshot: { ...snapshot, model: 'x'.repeat(80), phase: 'x'.repeat(80),
      scenario: 'x'.repeat(80), purpose: 'x'.repeat(80), action: 'x'.repeat(80), noticeType: 'x'.repeat(80) } }), false);
  const events = await read();
  assert.equal(events.length, 2);
  assert.doesNotMatch(JSON.stringify(events), /123456|BAD_|chatKey/);
  assert.equal(events[0].evidence, 'unknown');
  assert.equal(events[0].evidenceRef, '');
  assert.match(events[0].unknown, /出处/);
  assert.equal(events[1].evidenceRef, 'trace:27');
  assert.notEqual(events[0].detail, events[1].detail);
  assert.notEqual(events[0].id, events[1].id);
  assert.equal(events[1].evidence, 'inferred');
  assert.equal(events[1].snapshot.retcode, 0);
  assert.equal(events[1].snapshot.httpStatus, 403);
  assert.match(events[1].unknown, /截断/);
});

test('直接捕获同时保留 HTTP、retcode、返回结果和异常链，不改变操作结果；上报失败可见', async (t) => {
  const { mgr, read, dir } = await fixture(t);
  const err = Object.assign(new Error('fetch failed', { cause: new Error('ECONNRESET') }), {
    name: 'OneBotActionError', httpStatus: 504, retcode: 1500, outcome: 'unknown'
  });
  const incident = mgr.capture(err, { source: 'sender', platform: 'qq', category: 'external_write',
    outcome: 'unknown', details: { type: 'text', message: 'BAD_TEXT' } });
  assert.equal(incident.severity, 'critical');
  assert.match(incident.titleZh, /HTTP 504.*retcode=1500.*未知/);
  assert.match(incident.original.message, /异常链.*ECONNRESET/);
  assert.doesNotMatch(JSON.stringify(incident), /真因|禁言|撤回|BAD_TEXT/);
  assert.equal(err.outcome, 'unknown');
  const [event] = await read();
  assert.equal(event.snapshot.outcome, 'unknown');
  assert.equal(event.snapshot.httpStatus, 504);
  assert.equal(event.snapshot.retcode, 1500);
  const before = agentHealthWriteFailures();
  const file = path.join(dir, 'not-a-dir');
  fs.writeFileSync(file, 'x');
  assert.equal(reportAgentHealthError({ code: 'AGENT_MEMORY_ERR', healthDir: file }), false);
  assert.equal(mgr.status().eventWriteFailures, before + 1);
});

test('同一告警窗口内不同平台、阶段或操作不覆盖；同名插件错误不冒充平台原生事件', async (t) => {
  const { mgr, read } = await fixture(t);
  const ctx = { source: 'plugin:demo', code: 'KICKED_OFFLINE', platform: 'bilibili', stage: 'send',
    sessionId: 's1', operationId: 'op-a' };
  const rows = [ctx, { ...ctx, platform: 'douyin' }, { ...ctx, stage: 'api' }, { ...ctx, operationId: 'op-b' }]
    .map((context) => mgr.capture(new Error('synthetic'), context));
  assert.equal(new Set(rows.map((r) => r.id)).size, 4);
  assert.equal(mgr.status().pendingNotifications, 1, '同一原始指纹不得多发通知');
  const { summary, groups } = mgr.listGrouped({ limit: 1 });
  assert.equal(groups.length, 1);
  assert.equal(summary.totalGroups, 3);
  assert.equal(summary.totalHits, 4);
  assert.equal(summary.byPlatform.bilibili, 3);
  assert.equal(summary.byPlatform.douyin, 1);
  const events = await read();
  assert.equal(events.length, 4);
  for (const ev of events) {
    assert.equal(ev.code, 'AGENT_INCIDENT');
    assert.equal(ev.localCode, 'KICKED_OFFLINE');
    assert.equal(ev.source, 'plugin:demo');
    assert.doesNotMatch(JSON.stringify(ev), /op-a|op-b|sessionId/);
  }
});

test('旧记录超过 3000 行仍按全部命中统计；先筛选平台再分页', async (t) => {
  const { mgr } = await fixture(t);
  mgr.db.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<3001)
    INSERT INTO incidents (id, fingerprint, code, category, severity, source, first_at, last_at, safe_message)
    SELECT 'inc_'||printf('%016x', n), 'fp', 'Error', 'tool', 'error',
      CASE WHEN n=1 THEN 'tool:share_bilibili' ELSE 'tool:douyin_search' END, n, n, '' FROM seq`);
  assert.equal(mgr.listGrouped({ limit: 1 }).summary.totalHits, 3001);
  assert.equal(mgr.listGrouped({ platform: 'bilibili' }).summary.totalHits, 1);
});

test('主库写入失败不改变返回契约；直采与 reporter 各兜底一次，缺口计数可查', async (t) => {
  const { mgr, read } = await fixture(t);
  mgr.db.exec('PRAGMA query_only=ON');
  assert.equal(mgr.capture(new Error('direct'), { source: 'http' }), null);
  setPrimaryIncidentSink((payload) => mgr.capture(new Error(payload.detail), {
    source: payload.source, code: payload.code, healthObservation: payload
  }));
  assert.equal(reportAgentHealthError({ code: 'AGENT_MEMORY_ERR', detail: 'fallback' }), true);
  assert.equal(mgr.status().captureWriteFailures, 2);
  assert.deepEqual((await read()).map((ev) => ev.detail), ['direct', 'fallback']);
});

test('独立核心只有 WHALE_STATE_DIR 时仍写本实例 health，显式目录优先', async (t) => {
  const { mgr, dir } = await fixture(t);
  const prior = process.env.WHALE_STATE_DIR;
  try {
    process.env.WHALE_STATE_DIR = dir;
    assert.equal(resolveHealthDir(), dir);
    delete process.env.WHALE_HEALTH_DIR;
    assert.equal(resolveHealthDir(), path.join(dir, 'health'));
    const incident = mgr.capture(new Error('local'), { source: 'plugins' });
    await flushHealthObservations();
    const [filename] = fs.readdirSync(resolveHealthDir());
    assert.equal(JSON.parse(fs.readFileSync(path.join(resolveHealthDir(), filename), 'utf8')).id, incident.eventId);
  } finally {
    if (prior === undefined) delete process.env.WHALE_STATE_DIR;
    else process.env.WHALE_STATE_DIR = prior;
  }
});
