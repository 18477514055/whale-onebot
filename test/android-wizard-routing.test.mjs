import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = new URL('../android/app/src/com/whaleonebot/', import.meta.url);
const src = await readFile(new URL('MainActivity.java', root), 'utf8');
const parser = await readFile(new URL('ui/BotConfigJson.java', root), 'utf8');
function method(name) {
  const start = src.search(new RegExp(`^    (?:@Override )?(?:public|private) .*? ${name}\\(`, 'm'));
  assert.notEqual(start, -1, name);
  return src.slice(start, src.indexOf('\n    }', start) + 6);
}

test('wizard uses the same local routes as the panel and standalone startup', async () => {
  assert.match(method('loadConfigJson'), /return loadLocalConfig\(bot\)/);
  assert.match(method('saveConfigJson'), /return saveLocalConfig\(bot, json\)/);
  const detail = await readFile(new URL('ui/BotDetailScreen.java', root), 'utf8');
  assert.ok(detail.includes('41930 + Math.abs(bot.id.hashCode() % 400)'));
});

test('execute Java wizard routes with real files and parser, stubbed runtime and peer', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wizard-route-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const methods = ['liveConfigFile','botConfigFile','safeBotId','isLiveBot','loadLiveWithLegacyRescue',
    'hasConfiguredModelOrKey','wizardTarget','wizardRpc','loadWizardConfig','saveWizardConfig',
    'loadLocalConfig','saveLocalConfig','readUtf8','writeUtf8Quietly','requestAgentConfigReload','agentConsolePort']
    .map(method).join('\n').replace(/com\.whaleonebot\.(?:ui|remote)\.|org\.json\./g, '');
  const fixture = String.raw`
import java.io.*;
import java.util.*;
import java.math.*;
class Routing {
  File getFilesDir(){return new File(".");}
  static class BotRegistry {
    static class Bot { String id,name; Bot(String s){id=name=s;} }
    static Bot primary(){return new Bot("first");}
    static Bot get(String id){return List.of("first","second").contains(id)?new Bot(id):null;}
  }
  static class InstalledRuntimeHost {
    static boolean valid(String b){return b!=null && b.matches("[a-z]+");}
    static String core(File f,String b){return "core-"+b;}
    static File data(File f,String c){return new File(f,"instances/"+c);}
  }
  static class BindingControl {static boolean legacy(File f,boolean a){return false;}}
  static class ContainerService {
    static boolean extra;
    static boolean isExtraBotAgentRunning(String b){return extra && b.equals("second");}
    static boolean botRunning(Routing app){return true;}
  }
  int port;
  void requestConfigReload(int p,String cfg){port=p;}
  boolean ui;
  void runOnUiThread(Runnable r){ui=true;r.run();ui=false;}
  void toast(String s){assert ui;}
  static class JSONObject {
    Map data=new HashMap();
    JSONObject(){}
    JSONObject(String raw){data=(Map)BotConfigJson.parse(raw);}
    JSONObject put(String k,String v){data.put(k,v);return this;}
    Object opt(String k){return data.get(k);}
    String getString(String k){return (String)opt(k);}
    boolean optBoolean(String k,boolean d){return (boolean)data.getOrDefault(k,d);}
    public String toString(){return BotConfigJson.write(data);}
  }
  static class RemoteTransport {
    static class Session {
      String peerDeviceId="peer", reply; int calls;
      String callRpc(String method,String params,int timeout){
        calls++;
        JSONObject req=new JSONObject(params);
        assert req.getString("botId").equals("second");
        assert method.equals(req.opt("json")==null?"config.load":"config.save");
        return reply;
      }
    }
  }
  static class RemoteControlManager {
    RemoteTransport.Session session=new RemoteTransport.Session();
    String activePeerId(){return "peer";}
    RemoteTransport.Session activeSession(){return session;}
  }
  RemoteControlManager remote;
  RemoteControlManager remoteOrNull(){return remote;}
  Map<String,String> remoteConfigCache=new HashMap<>();
  Map<String,Long> remoteConfigAt=new HashMap<>();
  ${methods}
  public static void main(String[] args){new Routing().run();}
  void run(){
    String a="{\"server\":{\"port\":42101},\"onebot\":{\"enabled\":true}}", b="{\"api\":{\"model\":\"second\"}}";
    assert loadWizardConfig("first","").equals("{}");
    assert saveWizardConfig("first","",a);
    assert readUtf8(liveConfigFile()).equals(a) && readUtf8(botConfigFile("first")).equals(a);
    assert port==42101;
    assert agentConsolePort("{\"server\":{},\"other\":{\"port\":5555}}") == 41907;
    port=0;
    assert loadWizardConfig("second","").equals("{}");
    assert saveWizardConfig("second","",b) && port==0;
    assert loadWizardConfig("second","").equals(b) && loadWizardConfig("first","").equals(a);
    ContainerService.extra=true;
    assert saveWizardConfig("second","",b) && port==41930+Math.abs("second".hashCode()%400);
    assert !saveWizardConfig("missing","",b) && !saveWizardConfig("first","", "[]");
    assert !saveWizardConfig("first","peer",b);
    assert readUtf8(liveConfigFile()).equals(a);
    assert writeUtf8Quietly(botConfigFile("first"), b);
    String rescued=loadWizardConfig("first","");
    assert rescued.contains("second") && rescued.contains("onebot") && port==42101;
    assert saveWizardConfig("first","",b) && port==42101;
    remote=new RemoteControlManager();
    RemoteTransport.Session s=remote.session;
    assert !saveWizardConfig("second","",a) && !saveWizardConfig("second","elsewhere",a);
    s.peerDeviceId="switched";
    assert !saveWizardConfig("second","peer",a) && s.calls==0;
    s.peerDeviceId="peer";
    remoteConfigCache.put("peer|second",a);
    s.reply="{}";
    assert loadWizardConfig("second","peer")==null;
    s.reply=new JSONObject().put("json",b).toString();
    assert loadWizardConfig("second","peer").equals(b);
    s.reply="{\"ok\":true}";
    assert saveWizardConfig("second","peer",a) && remoteConfigCache.get("peer|second").equals(a);
    assert readUtf8(botConfigFile("second")).equals(b) && s.calls==3;
    System.out.println("routes OK");
  }
}
${parser.slice(parser.indexOf('public final class BotConfigJson')).replace('public final class','final class')}`;
  await writeFile(join(dir,'Routing.java'),fixture);
  const result = spawnSync('java',['-ea','-Dfile.encoding=UTF-8','Routing.java'],{cwd:dir,encoding:'utf8'});
  if (result.error?.code === 'ENOENT') return t.skip('JDK required');
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.match(result.stdout,/routes OK/);
});
