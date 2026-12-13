import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const source = readFileSync(new URL('../android/app/src/com/whaleonebot/ContainerService.java', import.meta.url), 'utf8');
function section(from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, `${from} ... ${to}`);
  return source.slice(start, end);
}

test('first deploy runs once; preserves unknown existing directories, reports failure and honors stop', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-boot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prepare = section('private boolean prepareBootRootfs(', 'private void boot()')
    .replaceAll('com.whaleonebot.ui.BundledEnvironment', 'BundledEnvironment');
  const fixture = join(dir, 'Boot.java');
  writeFileSync(fixture, `import java.io.*;
class Boot {
  Thread cancelledBoot;
  boolean failed, cancel, fail;
  int calls;
  File root;
  void writeRootfsState(boolean ok, String reason) { failed = !ok && !reason.isEmpty(); }
  static class BundledEnvironment {
    static boolean ensure(Boot b) {
      b.calls++;
      if (b.cancel) b.cancelledBoot = Thread.currentThread();
      return !b.fail && b.root.mkdir();
    }
  }
  ${prepare}
  public static void main(String[] args) {
    Boot b = new Boot();
    b.root = new File(args[0], "rootfs");
    b.fail = true;
    assert !b.prepareBootRootfs(b.root) && b.failed && !b.root.exists();
    b.fail = false;
    assert b.prepareBootRootfs(b.root) && b.calls == 2;
    assert b.prepareBootRootfs(b.root) && b.calls == 2;
    b.root = new File(args[0], "existing");
    assert b.root.mkdir();
    assert b.prepareBootRootfs(b.root) && b.calls == 2;
    b.root = new File(args[0], "stop");
    b.cancel = true;
    assert !b.prepareBootRootfs(b.root) && b.calls == 3;
    assert !b.prepareBootRootfs(b.root) && b.calls == 3;
  }
}`);
  execFileSync('java', ['-ea', '-Dfile.encoding=UTF-8', fixture, dir], { stdio: 'inherit', timeout: 30000 });
  assert.match(source, /if \(!prepareBootRootfs\(rootfs\)\) return;\s*File envReceipt=/);
});

test('repeated start waits for readiness and binding callbacks do not gate standalone startup', () => {
  const start = section('if (ACTION_START_AGENT.equals(action))', 'if (ACTION_STOP_GATEWAY.equals(action))');
  assert.match(start, /else if \(agentContainerReady\) \{\s*startAgentInternal\(\);/);
  const ready = section('if(!savedBindingsChecked && line.contains("--- container ready ---"))', 'final boolean userRequestedQq');
  assert.match(ready, /agentContainerReady = true;[^]*if \(!agentStopRequested\) startAgentInternal\(\);[^]*InstalledRuntimeHost.containerReady\(this\);[^]*catch[^]*SavedBindingStartup.onReady\(this\);[^]*catch/);
  const spawn = section('private void startAgentInternal()', '"whale-standalone-agent").start();');
  assert.match(spawn, /if \(agentStopRequested \|\| !agentContainerReady \|\| !running\) return;[^]*mkdirs\(dataDir\)/);
  assert.match(spawn, /agentProc = np;[^]*if \(agentStopRequested \|\| !agentContainerReady \|\| !running\)[^]*np.destroy\(\)/);
  assert.match(source, /private void stopContainer\(\) \{\s*cancelledBoot = worker;\s*agentContainerReady = false;/);
});
