import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';

const root = fileURLToPath(new URL('../',import.meta.url));
const ui = path.join(root,'android/app/src/com/whaleonebot/ui');
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(process.env.LOCALAPPDATA || '', 'Android','Sdk');
const sources = path.join(sdk,'sources');
const json = fs.existsSync(sources) && fs.readdirSync(sources).sort().reverse().map(v=>path.resolve(sources,v,'org','json'))
  .find(d=>fs.existsSync(path.join(d,'JSONObject.java')));
function part(file, start, end) {
  const text = fs.readFileSync(path.join(ui,file+'.java'),'utf8');
  const a = text.indexOf(start), b = end ? text.indexOf(end,a) : text.length;
  assert.ok(a>=0 && b>a, file+': '+start);
  return text.slice(a,b);
}

test('Android peer: explicit QQ slot and real intent receipts; full-only, revision-bound offline catalog mutations',
  {skip:json ? false : 'Android SDK org.json sources required'}, t=>{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'peer33-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const src = {
    'UnsupportedAppUsage.java':'package android.compat.annotation; public @interface UnsupportedAppUsage {}',
    'SystemApi.java':'package android.annotation; public @interface SystemApi {enum Client {MODULE_LIBRARIES} Client client();}',
    'NonNull.java':'package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface NonNull {}',
    'Nullable.java':'package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface Nullable {}',
    'SystemClock.java':'package android.os; public class SystemClock {public static long elapsedRealtime(){return 5000;}}',
    'Log.java':'package android.util; public class Log {public static int w(String tag,String message){return 0;}}',
    'Context.java':`package android.content; import java.io.*; public class Context {
      public File getFilesDir(){return new File("device");} public Context getAssets(){return this;}
      public InputStream open(String name)throws IOException {
        String file=name.substring("extension-catalog/".length());
        return new FileInputStream(new File(System.getProperty("market"),file.startsWith("packs/") ? "skills/"+file : file.replace(".json","/index.json")));
      }
    }`,
    'Probe.java':`package com.whaleonebot.ui;
      import android.content.Context; import java.io.*; import java.util.*; import org.json.*;
      import java.nio.charset.StandardCharsets; import java.nio.file.*; import java.util.regex.*;
      import static com.whaleonebot.ui.BotConfigJson.get;
      class RemoteBridge {static boolean remote; static boolean isRemote(){return remote;}}
      class RemoteTransport {static class Session {String permission="full";}}
      class BotRegistry {
        static boolean isRemoteMode(){return false;}
        static final String P_QQ="qq", KIND_BUILTIN="builtin";
        static class Bot {String id="first",runtimeKind=KIND_BUILTIN; boolean enabled=true; List<Binding> bindings=new ArrayList<>();boolean serves(String p){return true;}}
        static class Binding {String id="slot",platform=P_QQ,accountId="",httpUrl="",wsUrl="";}
        static Bot current=new Bot(); static Bot primary(){return current;}
        ${part('BotRegistry','static boolean localQqSlot(', 'public static boolean legacyQQ(')}
      }
      class ContainerService extends Context {
        static final String MANUAL_QR_FILE="manual-qr.json"; static final long MANUAL_QR_WINDOW_MS=115000;
        static boolean running=true,botStopRequested=false,live=true,fail; static long lastQuickClick; static String launched;
        final java.util.concurrent.atomic.AtomicReference<String> pendingQuickBoot=new java.util.concurrent.atomic.AtomicReference<>();
        static boolean botRunning(){return live;} static boolean canResumeWorkers(){return true;}
        static File svcFilesDir(){return new File("device");} static void mkdirs(File f){f.mkdirs();}
        static long botStateAgeMs(File f){return 0;} static String readBotStateJson(File f){return "{\\\"phase\\\":\\\"qr-ready\\\"}";}
        static void setBotStopRequested(Context c,boolean stop){} static void start(Context c){throw new AssertionError();}
        static void startBot(Context c,boolean qr,String id){if(fail)throw new IllegalStateException(); launched=id;}
        ${part('../ContainerService','private static String publishManualLogin(','public static Runnable enrollBiliAccount(')}
      }
      class PluginLibraryScreen {static final String KIND="plugins";
        ${part('PluginLibraryScreen','static void collect(','private void change(')}
      }
      ${part('PluginLibraryScreen','final class PluginPins {')}
      ${part('SkillLibraryScreen','final class SkillLibraryEntry {')}
      public class Probe {
        Context ctx=new Context(); RemoteTransport.Session session=new RemoteTransport.Session();
        ${part('RemoteHostDispatcher','private String handleQuickLogin(','private static String nz(')}
        JSONObject call(String method,JSONObject p)throws Exception {
          String raw=rpc(method,p); return new JSONObject(raw);
        }
        String rpc(String method,JSONObject p)throws Exception {
          switch(method) {
            ${part('RemoteHostDispatcher','case "login.quickLogin":','case "login.password":')}
            ${part('RemoteHostDispatcher','case "extensionLibrary.get":','default:')}
            default:throw new AssertionError();
          }
        }
        JSONObject quick(JSONObject p)throws Exception{return call("login.quickLogin",p);}
        JSONObject read()throws Exception{return call("extensionLibrary.get",new JSONObject());}
        JSONObject change(JSONObject p)throws Exception{return call("extensionLibrary.change",p);}
        JSONObject request(JSONObject lib,JSONObject row,String op)throws Exception {
          JSONObject p=new JSONObject().put("kind",row.get("kind")).put("id",row.get("id")).put("op",op).put("confirm",true).put("revision",lib.get("revision"));
          if("mcp".equals(row.get("kind"))&&!"remove".equals(op))p.put("timeoutMs",20000).put("maxCallsPerMinute",11);
          return p;
        }
        void login()throws Exception {
          BotRegistry.Binding slot=new BotRegistry.Binding(); BotRegistry.current.bindings.add(slot);
          JSONObject target=new JSONObject().put("botId","first");
          assert !quick(new JSONObject()).getBoolean("ok"); assert !quick(new JSONObject().put("botId","other")).getBoolean("ok");
          assert !quick(target.put("bindingId","other")).getBoolean("ok"); target.remove("bindingId");
          slot.httpUrl="external"; assert !quick(target).getBoolean("ok"); slot.httpUrl="";
          BotRegistry.current.enabled=false;assert !quick(target).getBoolean("ok");BotRegistry.current.enabled=true;
          BotRegistry.current.bindings.add(new BotRegistry.Binding());assert !quick(target).getBoolean("ok");BotRegistry.current.bindings.remove(1);
          RemoteBridge.remote=true;assert !quick(target).getBoolean("ok");RemoteBridge.remote=false;
          session.permission="readonly"; assert !quick(target).getBoolean("ok"); session.permission="full";
          JSONObject busy=quick(target);assert busy.getBoolean("busy")&&!busy.getBoolean("ok")&&!busy.has("intentId");
          File state=new File(ctx.getFilesDir(),"rootfs/opt/whale/qq-state"); assert !state.exists();
          ContainerService.live=false; assert state.getParentFile().mkdirs()&&state.createNewFile();
          assert "save_failed".equals(quick(target).get("status")); assert state.delete();
          ContainerService.fail=true; JSONObject failed=quick(target);
          assert !failed.getBoolean("ok")&&failed.getBoolean("persisted")&&"start_unconfirmed".equals(failed.get("status"));
          ContainerService.lastQuickClick=0;ContainerService.fail=false; JSONObject ok=quick(target.put("bindingId","slot"));
          String id=ok.getString("intentId"); assert ok.getBoolean("ok")&&id.equals(ContainerService.launched)&&UUID.fromString(id).toString().equals(id);
          assert id.equals(new JSONObject(new String(Files.readAllBytes(new File(state,"manual-quick.json").toPath()),"UTF-8")).get("id"));
          assert quick(target).getBoolean("busy");
        }
        void library()throws Exception {
          JSONObject lib=read();assert lib.getBoolean("ok")&&!lib.getBoolean("supportsApply")&&lib.getString("revision").matches("[a-f0-9]{64}");
          JSONArray catalog=lib.getJSONArray("catalog");Set<String> tested=new HashSet<>();int blocked=0;
          for(int i=0;i<catalog.length();i++) {
            JSONObject row=catalog.getJSONObject(i); String k=row.getString("kind");JSONObject p=request(lib,row,"add");
            if(row.has("blocked")){assert !change(p).getBoolean("ok");blocked++;continue;}
            tested.add(k);
            for(String permission:new String[]{"readonly","operate","unknown",null}) {
              session.permission=permission;assert !change(p).getBoolean("ok");assert !read().getBoolean("ok");
            }
            session.permission="full";assert !change(p.put("confirm","true")).getBoolean("ok");p.put("confirm",true);
            assert !change(p.put("url","ignored")).getBoolean("ok");p.remove("url");
            if("mcp".equals(k)){assert !change(p.put("timeoutMs","1000")).getBoolean("ok");p.put("timeoutMs",20000);}
            JSONObject before=lib;lib=change(p);assert lib.getBoolean("ok"):lib;
            assert !change(request(lib,row,"add")).getBoolean("ok");
            assert !change(request(before,row,"remove")).getBoolean("ok");
            JSONObject saved=lib.getJSONArray("items").getJSONObject(0);assert row.get("sha256").equals(saved.get("sha256")):k;
            if(!"mcp".equals(k)) assert row.get("version").equals(saved.get("version"));
            assert !saved.has("payload")&&!saved.has("url")&&!saved.has("files");
            assert !change(request(lib,row,"apply").put("botId","first").put("coreId","core")).getBoolean("ok");
            if("mcp".equals(k)) {lib=change(request(lib,row,"configure").put("timeoutMs",4500));assert lib.getJSONArray("items").getJSONObject(0).getInt("timeoutMs")==4500;}
            lib=change(request(lib,row,"remove"));assert lib.getJSONArray("items").length()==0;
          }
          assert tested.size()==3&&blocked>0;RemoteBridge.remote=true;assert !read().getBoolean("ok");RemoteBridge.remote=false;
          Files.write(Paths.get("device/extension-library/plugins.json"),new byte[]{1});assert !read().getBoolean("ok");
        }
        public static void main(String[] args)throws Exception {Probe p=new Probe();p.login();p.library();}
      }`
  };
  for(const [file,body] of Object.entries(src))fs.writeFileSync(path.join(dir,file),body);
  const files=['RemoteExtensionLibrary','ExtensionLibrary','McpTemplate','SkillArchive','BotConfigJson','QqAuthState'].map(f=>path.join(ui,f+'.java'));
  const options={cwd:dir,stdio:'inherit',timeout:45000};
  execFileSync('javac',['--release','8','-Xlint:-options','-encoding','UTF-8','-d','.',...Object.keys(src),...files,
    ...fs.readdirSync(json).filter(f=>f.endsWith('.java')).map(f=>path.join(json,f))],options);
  execFileSync('java',['-ea','-Dmarket='+path.join(root,'market'),'-cp','.','com.whaleonebot.ui.Probe'],options);
});
