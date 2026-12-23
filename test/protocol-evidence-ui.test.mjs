import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeEvent, serializeEvent } from '../android/health/events.mjs';

const source = path => readFileSync(new URL('../android/' + path, import.meta.url), 'utf8');
const service = source('app/src/com/whaleonebot/ContainerService.java');
const screen = source('app/src/com/whaleonebot/ui/LoginHealthScreen.java');
const bot = source('container-bot.mjs');
const render = screen.match(/    private void renderProtocolReads\([^]*?\n    }/)[0];
const tail = service.match(/    private static final class HealthTail \{[^]*?\n    }/)[0];
const limits = service.match(/    private static final (?:long|int) HEALTH_(?:READ_CHUNK|READ_ROUNDS|EVENTS_KEEP) = \d+L?;/g).join('\n');
const mirror = service.slice(service.indexOf('public static final class HealthEvent {'),
  service.indexOf('public static final class HealthMirror {'));

test('local mirror UI covers the producer stage vocabulary without displaying raw details', () => {
  const cases = bot.slice(bot.indexOf("case 'FORWARD_READ_RESULT':"), bot.indexOf("case 'ACTION_OBSERVED':"));
  const stages = [...cases.matchAll(/\[([^\]]+)\]\.includes\(stage\)/g)]
    .flatMap(m => Array.from(m[1].matchAll(/'([a-zA-Z]+)'/g), match => match[1]));
  assert.ok(stages.length >= 24 && stages.includes('mediaIndexChanged'));
  assert.deepEqual(new Set(Array.from(mirror.matchAll(/case "(\w+)": return "[\u4e00-\u9fff]+";/g), m => m[1])),
    new Set(stages));
  assert.match(screen, /if \(!remote\) renderProtocolReads\(health\.events\);/);
  assert.doesNotMatch(render, /\.detail|\.unknown|\.bootId|\.evidenceRef|readHealthMirror/);
});

// Exercise the real JSONL parser and rendering method on the JVM; substitute only the view sink.
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
  (process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Android', 'Sdk'));
const sources = sdk && join(sdk, 'sources');
const json = sources && existsSync(sources) && readdirSync(sources).sort().reverse()
  .map(v => join(sources, v, 'org', 'json')).find(d => existsSync(join(d, 'JSONObject.java')));

test('Android protocol results: latest per action, strict codes, no payload, no attribution', {
  skip: json ? false : 'requires offline Android SDK sources'
}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'protocol-ui-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = {
    'UnsupportedAppUsage.java': 'package android.compat.annotation; public @interface UnsupportedAppUsage {}',
    'SystemApi.java': 'package android.annotation; public @interface SystemApi { enum Client {MODULE_LIBRARIES} Client client(); }',
    ...Object.fromEntries(['NonNull','Nullable'].map(name => [name+'.java', `package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface ${name} {}`])),
    'Check.java': `import java.util.*; import java.text.*; import java.nio.file.*; import java.io.File;
      class ContainerService { static String nz(String s){return s==null?"":s;} ${mirror} ${limits} ${tail}
        static List<HealthEvent> cold(File file) {
          HealthTail t = new HealthTail(); t.readNew(file);
          int n = t.events.size(); t.readNew(file);
          if(t.events.size()!=n || n>HEALTH_EVENTS_KEEP) throw new AssertionError();
          List<HealthEvent> result=new ArrayList<>(t.events); Collections.reverse(result); return result;
        }
      }
      class Check {
        static class Theme { static int T_BODY,T_CAP,S1,S2; int textPrimary,textSecondary; }
        static class Ui {
          static String divider(Object a, Theme t){return "";}
          static String strong(Object a,String text,int size,int color){return text;}
          static String text(Object a,String text,int size,int color){return text;}
        }
        static class Sink { void addView(String text,int... layout){ System.out.println(text); } }
        Sink platformMonitorBox=new Sink(); Theme t=new Theme(); Object activity;
        int dp(int n){return n;} int topMargin(int n){return n;}
        ${render}
        public static void main(String[] args) throws Exception {
          System.setOut(new java.io.PrintStream(System.out,true,"UTF-8"));
          if(args.length>1){new Check().renderProtocolReads(ContainerService.cold(new File(args[0])));return;}
          List<ContainerService.HealthEvent> events=new ArrayList<>();
          for(String line: Files.readAllLines(Paths.get(args[0]))) {
            ContainerService.HealthEvent e=ContainerService.HealthEvent.fromJson(line);
            if(e==null) throw new AssertionError(); events.add(e);
          }
          new Check().renderProtocolReads(events);
        }
      }`
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  execFileSync('javac', ['--release','8','-Xlint:-options','-encoding','UTF-8','-d','.',
    ...readdirSync(json).filter(f => f.endsWith('.java')).map(f => join(json,f)), ...Object.keys(files)],
    { cwd: dir, stdio: 'inherit' });
  function run(rows) {
    writeFileSync(join(dir, 'events'), rows.map(serializeEvent).join('\n'));
    return execFileSync('java', ['-Duser.timezone=UTC','-Dfile.encoding=UTF-8','-cp','.','Check','events'],
      { cwd: dir, encoding: 'utf8' }).replaceAll('\r','');
  }
  function row(action, stage, retcode, nativeResult) {
    return makeEvent({ src:'container', bootId:'SECRET', evidence:'observed', source:'local.protocol', kind:'result',
      domain:'qq_chat', tsWall:Date.parse('2026-12-20T12:34:56Z'), detail:'SECRET',
      code:action==='get_forward_msg' ? 'FORWARD_READ_RESULT' : 'MEDIA_READ_RESULT',
      snapshot:{action, stage, retcode, nativeResult, url:'SECRET'} });
  }
  const image = row('get_message_images','mediaLink',0);
  const noise = JSON.stringify({code:'OTHER',detail:'x'.repeat(762)})+'\n';
  writeFileSync(join(dir,'cold'),noise.repeat(160)+JSON.stringify(row('get_message_images','mediaCancelled',1503))+'\n'+noise.repeat(101)+JSON.stringify(image));
  const cold=execFileSync('java',['-Duser.timezone=UTC','-cp','.','Check','cold','tail'],{cwd:dir,encoding:'utf8'});
  assert.match(cold,/协议返回 1503/);
  assert.doesNotMatch(cold,/已返回链接|SECRET/);
  const result = run([image, row('get_forward_msg','forwardInnerRejected',1504,5),
    row('get_message_videos','mediaIndexChanged',1404,'SECRET'), row('get_message_images','mediaPath',0)]);
  assert.match(result, /图片 · 已返回链接\n12-20 12:34:56 · 协议返回 0\n/);
  assert.match(result, /视频 · 读取中索引切换\n12-20 12:34:56 · 协议返回 1404\n/);
  assert.match(result, /合并转发 · 内层读取被拒绝\n12-20 12:34:56 · 协议返回 1504 · 原生码 5（原因未知）/);
  assert.doesNotMatch(result, /SECRET|文件路径|过期|权限|风控/);
  assert.match(result, /链接.*落盘.*看懂.*节点.*全文/);
  assert.match(result, /旧版群拍返回 0 不证明对方可见/);
  const second = run([row('get_forward_msg','forwardNodes',0,0),row('get_message_images','mediaPath',0,1000000000)]);
  assert.match(second, /已返回节点\n.*协议返回 0 · 原生码 0/);
  assert.match(second, /已返回文件路径\n.*协议返回 0\n/);
  const empty = run([{...image,evidence:'unknown'}, {...image,code:'FORWARD_READ_RESULT'},
    ...[null,'0',-1,1.5,10000].map(n => row('get_message_images','mediaLink',n)),
    row('get_message_images','forwardNodes',0), row('SECRET','mediaLink',0),row('get_forward_msg','SECRET',0)]);
  assert.match(empty, /当前镜像未见/);
  assert.doesNotMatch(empty, /协议返回|原生码|SECRET/);
});
