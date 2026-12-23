import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { CODE, KIND, makeEvent } from '../android/health/events.mjs';
import { reportAgentHealthError, resetAgentHealthThrottleForTest } from '../input/agent-app/src/core/health-reporter.js';

test('events.mjs v1.2.26 新增双轨、测试观测与 5 大域事件码并支持 experimental/domain', () => {
  assert.equal(KIND.TRAFFIC, 'traffic');
  assert.equal(KIND.OBSERVATION, 'observation');
  assert.equal(CODE.SSO_ANOMALY_OBSERVED, 'SSO_ANOMALY_OBSERVED');
  assert.equal(CODE.SSO_ANOMALY_FOLLOWUP, 'SSO_ANOMALY_FOLLOWUP');
  assert.equal(CODE.AGENT_LLM_FAIL, 'AGENT_LLM_FAIL');
  assert.equal(CODE.BILI_SESSION_EXPIRED, 'BILI_SESSION_EXPIRED');

  const ev = makeEvent({
    src: 'container',
    kind: KIND.OBSERVATION,
    code: CODE.SSO_ANOMALY_OBSERVED,
    bootId: 'b-test',
    domain: 'qq_auth',
    experimental: true,
    detail: 'test -10004'
  });
  assert.equal(ev.experimental, true);
  assert.equal(ev.domain, 'qq_auth');
  assert.equal(ev.evidence, 'observed');
});

test('container-health-writer.mjs 双轨物理分流：lines -> events-*.jsonl, traffic -> traffic-*.jsonl', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-dual-writer-'));
  try {
    const child = spawn(process.execPath, [
      path.resolve('android/container-health-writer.mjs'),
      '--whale-health-writer',
      dir
    ], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });

    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('writer ready timeout')), 5000);
      child.on('message', (m) => {
        if (m?.t === 'ready') { clearTimeout(t); resolve(); }
      });
      child.on('error', reject);
    });

    const ackEvents = new Promise((resolve) => {
      child.on('message', (m) => { if (m?.t === 'ack') resolve(m); });
    });
    const ackTraffic = new Promise((resolve) => {
      child.on('message', (m) => { if (m?.t === 'ack-traffic') resolve(m); });
    });

    child.send({ t: 'lines', lines: [JSON.stringify({ code: 'KICKED_OFFLINE', tsWall: Date.now() })] });
    child.send({ t: 'traffic', lines: [JSON.stringify({ code: 'TRAFFIC_MINUTE', inboundMessages: 12, outboundOk: 3 })] });

    await Promise.all([ackEvents, ackTraffic]);
    child.kill('SIGTERM');

    const files = fs.readdirSync(dir);
    const evFile = files.find((f) => f.startsWith('events-') && f.endsWith('.jsonl'));
    const trFile = files.find((f) => f.startsWith('traffic-') && f.endsWith('.jsonl'));
    assert.ok(evFile, '高价值轨 events-*.jsonl 应存在');
    assert.ok(trFile, '高频流量轨 traffic-*.jsonl 应存在');

    const evText = fs.readFileSync(path.join(dir, evFile), 'utf8');
    const trText = fs.readFileSync(path.join(dir, trFile), 'utf8');
    assert.ok(evText.includes('KICKED_OFFLINE') && !evText.includes('TRAFFIC_MINUTE'), '高价值轨不得混入高频流量汇总');
    assert.ok(trText.includes('TRAFFIC_MINUTE') && !trText.includes('KICKED_OFFLINE'), '高频轨不得混入高价值下线事件');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Agent 核心 health-reporter.js 脱敏、60s 同指纹节流与异步落盘', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-agent-health-'));
  resetAgentHealthThrottleForTest();
  try {
    const ok1 = reportAgentHealthError({
      code: 'AGENT_LLM_FAIL',
      ruleId: 'llmPrimary',
      snapshot: { model: 'gpt-test' },
      detail: 'HTTP 401 invalid key sk-1234567890abcdef1234567890',
      healthDir: dir
    });
    assert.equal(ok1, true);

    // 60s 内同指纹同模型应节流
    const ok2 = reportAgentHealthError({
      code: 'AGENT_LLM_FAIL',
      ruleId: 'llmPrimary',
      snapshot: { model: 'gpt-test' },
      detail: 'second hit within 60s',
      healthDir: dir
    });
    assert.equal(ok2, false, '60 秒内同指纹重复报错应被节流');

    // 等异步 appendFile 落盘
    await new Promise((r) => setTimeout(r, 120));
    const files = fs.readdirSync(dir).filter((f) => f.startsWith('agent-events-') && f.endsWith('.jsonl'));
    assert.equal(files.length, 1);
    const content = fs.readFileSync(path.join(dir, files[0]), 'utf8');
    const rows = content.trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 2, '通知节流不能吞掉异常原始事件');
    assert.notEqual(rows[0].id, rows[1].id);
    assert.ok(rows.some(row => row.detail === 'second hit within 60s'));
    assert.ok(content.includes('AGENT_LLM_FAIL'));
    assert.ok(!content.includes('sk-1234567890abcdef1234567890'), 'API Key 必须自动脱敏');
    assert.ok(content.includes('***'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
