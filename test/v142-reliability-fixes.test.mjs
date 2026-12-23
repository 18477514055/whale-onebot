import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import {
  resolveExplicitStandaloneAccountId,
  withLocalAccountGuard
} from '../input/agent-app/src/onebot/local-account-guard.js';
import { OneBotActionError } from '../input/agent-app/src/onebot/onebot.js';
import {
  IncidentPilotManager,
  normalizeIncidentSemantics
} from '../input/agent-app/src/pilots/incident-pilot.js';
import { BotSupervisor } from '../linux/daemon/bot-registry.mjs';
import { HealthArchiveEngine } from '../linux/daemon/health-archive.mjs';
import { ModelLibraryStore } from '../linux/daemon/model-library.mjs';
import { CredentialVault } from '../linux/daemon/vault.mjs';

test('local-account-guard: standalone mode without WHALE_STANDALONE_SELF_ID dynamically latches real QQ and preserves HTTP 401 as ONEBOT_AUTH_FAILED', async () => {
  assert.equal(resolveExplicitStandaloneAccountId({}), '');
  assert.equal(resolveExplicitStandaloneAccountId({ WHALE_STANDALONE_SELF_ID: '100000003' }), '100000003');

  const prev = process.env.WHALE_STANDALONE_SELF_ID;
  delete process.env.WHALE_STANDALONE_SELF_ID;
  try {
    let mode = 'ok';
    class FakeUpstream {
      constructor() {
        this.connected = true;
        this.httpUrl = 'http://127.0.0.1:13800';
        this.wsUrl = 'ws://127.0.0.1:13801';
        this.httpToken = 'tok';
        this.accessToken = 'tok';
        this.wsEchoSeq = 0;
      }
      async call(action) {
        if (mode === '401') {
          const e = new OneBotActionError('OneBot get_login_info HTTP 401 (retcode=1401 Authentication required)', {
            action, outcome: 'failed', httpStatus: 401, retcode: 1401
          });
          e.code = 'ONEBOT_AUTH_FAILED';
          throw e;
        }
        if (action === 'get_login_info') {
          if (mode === 'switched') return { user_id: '2999999999', nickname: 'other' };
          return { user_id: '100000003', nickname: 'realbot' };
        }
        return { message_id: 42 };
      }
      async callViaWs(action) {
        return FakeUpstream.prototype.call.call(this, action);
      }
    }

    const Guarded = withLocalAccountGuard(FakeUpstream, OneBotActionError);
    const client = new Guarded();
    const sock = new EventEmitter();
    sock.readyState = 1;
    client.socket = sock;

    // 1. Real QQ UIN (not 100000001) succeeds and latches
    const info = await client.call('get_login_info');
    assert.equal(info.user_id, '100000003');
    assert.equal(client.selfInfo?.user_id, '100000003');

    // 2. Subsequent send succeeds under latched identity
    const sent = await client.call('send_group_msg', { group_id: 123456, message: 'hi' });
    assert.equal(sent.message_id, 42);

    // 3. Mid-session unexpected account switch is rejected with account mismatch detail
    mode = 'switched';
    await assert.rejects(
      client.call('send_group_msg', { group_id: 123456, message: 'hi' }),
      (err) => err.code === 'LOCAL_ACCOUNT_GUARD' && /account mismatch/i.test(err.message)
    );

    // 4. HTTP 401 / retcode 1401 is preserved as ONEBOT_AUTH_FAILED (not swallowed as LOCAL_ACCOUNT_GUARD)
    mode = '401';
    await assert.rejects(
      client.call('get_login_info'),
      (err) => err.code === 'ONEBOT_AUTH_FAILED' && err.httpStatus === 401 && err.retcode === 1401
    );
  } finally {
    if (prev !== undefined) process.env.WHALE_STANDALONE_SELF_ID = prev;
  }
});

test('incident-pilot: missing source is unknown, structured returns are facts; recovery still auto-resolves', async () => {
  const authSem = normalizeIncidentSemantics({
    code: 'LOCAL_ACCOUNT_GUARD',
    message: 'Local account guard: http identity probe failed: OneBot get_login_info HTTP 401 (retcode=1401 Authentication required)'
  });
  assert.equal(authSem.semanticCode, 'UNKNOWN_ERROR');
  assert.equal(authSem.platform, 'unknown');

  const mismatchSem = normalizeIncidentSemantics({
    code: 'LOCAL_ACCOUNT_GUARD',
    message: 'Local account guard: ws identity account mismatch (got=100000003 expected=100000001)'
  });
  assert.equal(mismatchSem.semanticCode, 'UNKNOWN_ERROR');
  assert.equal(mismatchSem.source, 'unknown');

  const rateSem = normalizeIncidentSemantics({
    code: 'OneBotActionError',
    message: 'OneBot send_group_msg failed (retcode=1429)'
  });
  assert.equal(rateSem.semanticCode, 'UNKNOWN_ERROR');
  const returned = normalizeIncidentSemantics({ source: 'sender', platform: 'qq', retcode: 1429 });
  assert.equal(returned.semanticCode, 'ONEBOT_RET_1429');
  assert.match(returned.titleZh, /retcode=1429/);
  assert.doesNotMatch(returned.titleZh + returned.adviceZh, /防刷|限流|限频/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-inc-auto-'));
  try {
    const mgr = new IncidentPilotManager({
      dataDir: dir,
      config: () => ({ incidentPilot: { enabled: true } }),
      log: () => {}
    });
    mgr.start();
    mgr.capture(Object.assign(new Error('OneBot authentication failed (http): HTTP 401 retcode=1401'), { code: 'ONEBOT_AUTH_FAILED' }), {
      category: 'onebot',
      source: 'sender',
      severity: 'error'
    });
    mgr.capture(Object.assign(new Error('Local account guard: connection or configuration is not current'), { code: 'LOCAL_ACCOUNT_GUARD' }), {
      category: 'onebot',
      source: 'sender',
      severity: 'error'
    });
    assert.equal(mgr.list({ state: 'open' }).length, 2);
    const resolved = mgr.autoResolveByCodes(['ONEBOT_AUTH_FAILED', 'LOCAL_ACCOUNT_GUARD'], 'OneBot 已恢复');
    assert.equal(resolved, 2);
    assert.equal(mgr.list({ state: 'open' }).length, 0);
    await mgr.stop();
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('bot-registry + health-archive: generates shared onebotToken, avoids 3002 port clash, reads state bot.log, and redacts tokens in diagnostic bundle', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-reg-v142-'));
  try {
    const sup = new BotSupervisor({ whaleHome: dir, repoRoot: path.resolve('.') });
    const reg = sup.loadRegistry();
    const defBot = reg.bots[0];
    assert.equal(defBot.botPort, 3001);
    assert.equal(defBot.botWsPort, 3002);
    assert.equal(defBot.biliPort, 3003);
    assert.ok(defBot.onebotToken && defBot.onebotToken.length >= 32);

    const created = sup.createBot({ name: '测试机', platforms: ['qq'] });
    assert.ok(created.onebotToken && created.onebotToken.length >= 32);
    assert.equal(sup.ensureOnebotToken(created.id), created.onebotToken);

    const bp = sup.botPaths(created);
    fs.mkdirSync(bp.stateDir, { recursive: true });
    fs.writeFileSync(path.join(bp.stateDir, 'bot.log'), 'LINE_FROM_STATE_BOT_LOG\n', 'utf8');
    fs.writeFileSync(path.join(bp.stateDir, 'bot.json'), JSON.stringify({
      phase: 'agent-running',
      onebot: { port: created.botPort, token: 'super-secret-onebot-tok-1234567890' }
    }), 'utf8');
    const qqLogs = sup.getLogs(created.id, 'qq', 50);
    assert.ok(qqLogs.some((l) => l.includes('LINE_FROM_STATE_BOT_LOG')));

    const archive = new HealthArchiveEngine(path.join(dir, 'health.json'));
    const bundleText = archive.exportDesensitizedBundle({
      doctor: { ok: true },
      bots: sup.listBots(),
      logs: { qq: qqLogs }
    });
    assert.ok(!bundleText.includes(created.onebotToken), 'bundle must not leak bot.onebotToken');
    assert.ok(!bundleText.includes('super-secret-onebot-tok-1234567890'), 'bundle must not leak bot.json onebot.token');
    assert.ok(bundleText.includes('[REDACTED]'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model-library: resolveSelectionPatch sets both baseURL and baseUrl and displayName', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-mlib-v142-'));
  try {
    const vault = new CredentialVault(path.join(dir, 'secrets'), { seed: 'test-seed-1234567890' });
    const store = new ModelLibraryStore({ whaleHome: dir, vault });
    const ch = store.upsertChannel({
      name: 'OpenCode Go',
      protocol: 'openai',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test-1234567890abcdef',
      models: [{ id: 'deepseek-v4.1-flash', category: 'llm' }]
    });
    const patch = store.resolveSelectionPatch('chat', { channelId: ch.id, modelId: 'deepseek-v4.1-flash' });
    assert.equal(patch.providers[0].baseURL, 'https://api.example.com/v1');
    assert.equal(patch.providers[0].baseUrl, 'https://api.example.com/v1');
    assert.equal(patch.providers[0].displayName, 'OpenCode Go');
    assert.equal(patch.providerKeys[ch.id], 'sk-test-1234567890abcdef');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('privacy hygiene: no personal QQ/group examples in actor-id, mood-engine, qq-resolver', () => {
  const files = [
    'input/agent-app/src/core/actor-id.js',
    'input/agent-app/src/features/mood-engine.js',
    'input/agent-app/src/identity/qq-resolver.js'
  ];
  for (const rel of files) {
    const text = fs.readFileSync(path.resolve(rel), 'utf8');
    assert.ok(!text.includes('100000002'), `leaked personal id in ${rel}`);
    assert.ok(!text.includes('100000005'), `leaked personal id in ${rel}`);
    assert.ok(!text.includes('200000003'), `leaked group id in ${rel}`);
    assert.ok(!text.includes('200000004'), `leaked group id in ${rel}`);
  }
});
