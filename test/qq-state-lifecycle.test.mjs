import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const src = fileURLToPath(new URL('../android/app/src/com/whaleonebot/', import.meta.url));
const service = readFileSync(join(src, 'ContainerService.java'), 'utf8');
const screen = readFileSync(join(src, 'ui/BoundStartScreen.java'), 'utf8');
function section(from, to) {
  const i = service.indexOf(from), j = service.indexOf(to, i + from.length);
  assert.ok(i >= 0 && j > i, from);
  return service.slice(i, j);
}

test('fresh online snapshot is not proof after stop; preserve failure and verification messages', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qq-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, 'Lifecycle.java');
  writeFileSync(fixture, String.raw`import com.whaleonebot.ui.QqAuthState;
class Lifecycle {
  static QqAuthState parse(String phase, long age) {
    return QqAuthState.parseBotJson("{\"phase\":\"" + phase + "\",\"uin\":\"123\"}", age);
  }
  public static void main(String[] args) {
    QqAuthState online = parse("onebot-ready", 10);
    assert online.forDisplay(true).isOnline();
    assert !online.forDisplay(false).isOnline();
    assert online.forDisplay(false).shortBadge(true).equals("QQ 待启动");
    assert !parse("onebot-ready", 120001).forDisplay(true).isOnline();
    assert !parse("qr-ready", 1).forDisplay(false).isOfflineAlert();
    assert parse("token-expired", 150000).forDisplay(false).hasConfirmedSessionEnd();
    assert parse("bot-start-failed", 1).forDisplay(false).isFatalError();
    QqAuthState verify = parse("verify-required", 0);
    assert verify.shortBadge(true).contains("验证") && verify.detailMessage(true).contains("验证");
  }
}`);
  execFileSync('javac', ['-encoding', 'UTF-8', '-d', dir, join(src, 'ui/BotConfigJson.java'), join(src, 'ui/QqAuthState.java'), fixture], { stdio: 'inherit' });
  execFileSync('java', ['-ea', '-cp', dir, 'Lifecycle'], { stdio: 'inherit' });
});

test('QQ actions target QQ only and cancelled generations cannot process exits', () => {
  const hot = section('public static void hotReconnectQq(', 'public static void stopQqOnly(');
  assert.match(hot, /if \(running && botRunning\(\)\)/);
  assert.match(hot, /startQqOnly\(app\)/);
  const spawn = section('if (ACTION_BOT.equals(action))', 'if (rc == MANUAL_QR_HANDOFF_EXIT)');
  assert.doesNotMatch(spawn, /botStopRequested = false/);
  assert.match(spawn, /if \(!agentStopRequested && agentContainerReady && !isAgentRunning\(\)\) startAgentInternal\(\)/);
  assert.match(spawn, /synchronized \(BOT_START_LOCK\) \{\s*if \(botStopRequested\)/);
  assert.match(spawn, /synchronized \(BOT_START_LOCK\) \{\s*ownsGeneration = botProc == np;\s*if \(ownsGeneration\) botProc = null;[^]*if \(!ownsGeneration\) return;/);
  assert.match(service, /boolean onebotAlive = !botStopRequested[^;]*botProcessAlive && freshFile/);
  assert.doesNotMatch(service, /boolean agentAlive = standaloneAgentAlive[^;]*portListening/);
});

test('screen separates remote and local liveness and updates folding even without a new snapshot', () => {
  assert.match(screen, /RemoteBridge.isRemote\(\) \|\| [^;]*ContainerService.botRunning\(\)/);
  assert.match(screen, /qqAuthState\(\).forDisplay\(qqLive\)/);
  assert.match(screen, /\n        \}\s*\/\/[^\n]*\n        syncOnlineCollapse\(auth\);/);
  assert.match(screen, /boolean qrLive = qqLive && !auth.snapshotStale && host\(\).qrLive\(\)/);
  assert.doesNotMatch(screen, /host\(\).loginUin\(\)|obPort : 13800/);
});
