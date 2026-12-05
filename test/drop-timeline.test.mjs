import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = path.join(root, 'scripts', 'build-drop-timeline.mjs');
const ev = (ts, code, detail = '') => JSON.stringify({ tsWall: ts, code, kind: 'x', detail });

function analyse(lines) {
  const tmp = fs.mkdtempSync(path.join(root, '.tmp', 'drop-timeline-selftest-'));
  try {
    fs.writeFileSync(path.join(tmp, 'events-a.jsonl'), lines.join('\n') + '\n');
    const out = path.join(tmp, 'out.json');
    execFileSync(process.execPath, [script, tmp, out], { encoding: 'utf8' });
    return JSON.parse(fs.readFileSync(out, 'utf8'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('平台明确踢线优先于其它分类，并原样保留原文', () => {
  const r = analyse([
    ev(1000, 'ONLINE_SEGMENT_START'),
    ev(2000, 'MSF_STATUS_CHANGE', 'down'),
    ev(3000, 'KICKED_OFFLINE', '账号已被腾讯安全中心或其他终端踢下线'),
    ev(4000, 'LIMITED_GENTLE_WAKE', 'wake')
  ]);
  assert.equal(r.counts.segments, 1);
  const s = r.segments[0];
  assert.equal(s.classification, 'platform-notice-observed');
  assert.equal(s.platformNotices[0].detail, '账号已被腾讯安全中心或其他终端踢下线');
  assert.equal(s.firstSymptom.code, 'MSF_STATUS_CHANGE');
  assert.equal(s.firstLocalAction.code, 'LIMITED_GENTLE_WAKE');
});

test('本地动作先于症状时如实标为本地先动，不倒填成平台原因', () => {
  const r = analyse([
    ev(1000, 'ONLINE_SEGMENT_START'),
    ev(2000, 'LIMITED_GENTLE_WAKE', 'wake'),
    ev(3000, 'MSF_SSO_ERR', '-10003')
  ]);
  const s = r.segments[0];
  assert.equal(s.classification, 'local-action-before-symptom');
  assert.equal(s.platformNotices.length, 0);
  assert.equal(s.firstLocalAction.code, 'LIMITED_GENTLE_WAKE');
  assert.equal(s.firstSymptom.code, 'MSF_SSO_ERR');
});

test('只有症状没有本地动作时归为异常先于本地动作，并如实给出时长', () => {
  // tsWall 是毫秒：1_000_000 → 3_000_000 即 2000 秒 = 33 分钟。
  const r = analyse([
    ev(1_000_000, 'ONLINE_SEGMENT_START'),
    ev(2_000_000, 'OUTBOUND_FAIL', '1504'),
    ev(3_000_000, 'ONLINE_SEGMENT_START')
  ]);
  assert.equal(r.counts.segments, 2, '新的在线段会开启下一段');
  const s = r.segments[0];
  assert.equal(s.classification, 'symptom-before-local-action');
  assert.equal(s.firstLocalAction, null);
  assert.equal(s.durationMin, 33);
  assert.equal(r.segments[1].classification, 'no-symptom-or-action');
});

test('截断行与缺字段行不算证据', () => {
  const r = analyse([
    ev(1000, 'ONLINE_SEGMENT_START'),
    '{"tsWall":2000,"code":"KICKED_OFF',
    '{"code":"KICKED_OFFLINE","detail":"no timestamp"}',
    ev(3000, 'ONLINE_SEGMENT_START')
  ]);
  assert.equal(r.eventCount, 2);
  assert.equal(r.segments[0].platformNotices.length, 0);
  assert.equal(r.segments[0].classification, 'no-symptom-or-action');
});

test('脚本只读输入目录，不改动事件文件', () => {
  const tmp = fs.mkdtempSync(path.join(root, '.tmp', 'drop-timeline-readonly-'));
  try {
    const file = path.join(tmp, 'events-a.jsonl');
    const content = [ev(1000, 'ONLINE_SEGMENT_START'), ev(2000, 'KICKED_OFFLINE', 'x')].join('\n') + '\n';
    fs.writeFileSync(file, content);
    execFileSync(process.execPath, [script, tmp, path.join(tmp, 'out.json')], { encoding: 'utf8' });
    assert.equal(fs.readFileSync(file, 'utf8'), content);
    assert.deepEqual(fs.readdirSync(tmp).sort(), ['events-a.jsonl', 'out.json']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
