import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('M3 standalone protocol manifest & Node source CLI (--version + OneBot 11 HTTP/WS/ReverseWS)', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'protocol', 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'whale-onebot-protocol');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.license, 'AGPL-3.0-only');

  const cliPath = path.join(REPO_ROOT, 'src', 'protocol-standalone.mjs');
  const verOut = execFileSync(process.execPath, [cliPath, '--version'], { encoding: 'utf8' }).trim();
  assert.ok(verOut.includes(`whale-onebot-protocol v${pkg.version}`));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-m3-test-'));
  const token = 'whale_m3_unit_test_token_12345';
  const rwsServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => rwsServer.once('listening', r));
  const rwsPort = rwsServer.address().port;

  let rwsTimer = null;
  const rwsOk = new Promise((resolve, reject) => {
    rwsTimer = setTimeout(() => reject(new Error('RWS timeout')), 8000);
    rwsTimer.unref();
    rwsServer.on('connection', (ws, req) => {
      assert.equal(req.headers.authorization, `Bearer ${token}`);
      ws.on('message', (b) => {
        const msg = JSON.parse(b.toString('utf8'));
        if (msg.echo === 'm3-rws-test') {
          clearTimeout(rwsTimer);
          resolve(msg);
        }
      });
      ws.send(JSON.stringify({ action: 'get_version_info', params: {}, echo: 'm3-rws-test' }));
    });
  });

  const proc = spawn(process.execPath, [
    cliPath, 'serve', '--offline',
    '--port', '0',
    '--token', token,
    '--reverse-ws', `ws://127.0.0.1:${rwsPort}`,
    '--data-dir', tmpDir
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let httpPort = 0;
  let wsPort = 0;
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('CLI startup timeout')), 8000);
    t.unref();
    let buf = '';
    proc.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const mHttp = /HTTP\s*:\s*http:\/\/127\.0\.0\.1:(\d+)/.exec(buf);
      const mWs = /WS\s*:\s*ws:\/\/127\.0\.0\.1:(\d+)/.exec(buf);
      if (mHttp && mWs) {
        httpPort = Number(mHttp[1]);
        wsPort = Number(mWs[1]);
        clearTimeout(t);
        resolve();
      }
    });
  });

  try {
    await ready;
    const rwsRes = await rwsOk;
    assert.equal(rwsRes.status, 'ok');
    assert.equal(rwsRes.data.protocol_version, 'v11');

    const httpRes = await (await fetch(`http://127.0.0.1:${httpPort}/`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'get_status', params: {}, echo: 'm3-http-test' })
    })).json();
    assert.equal(httpRes.status, 'ok');
    assert.equal(httpRes.echo, 'm3-http-test');

    const fwsRes = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/?access_token=${token}`);
      ws.on('open', () => ws.send(JSON.stringify({ action: 'can_send_image', params: {}, echo: 'm3-fws-test' })));
      ws.on('message', (b) => {
        const j = JSON.parse(b.toString('utf8'));
        if (j.echo === 'm3-fws-test') { ws.close(); resolve(j); }
      });
      ws.on('error', reject);
    });
    assert.equal(fwsRes.status, 'ok');
  } finally {
    try { proc.kill('SIGKILL'); } catch {}
    for (const c of rwsServer.clients) { try { c.terminate(); } catch {} }
    await new Promise((r) => rwsServer.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
