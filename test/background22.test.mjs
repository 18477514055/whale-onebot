import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = fileURLToPath(new URL('../android/app/', import.meta.url));
const src = join(base, 'src/com/whaleonebot');
const source = name => readFileSync(join(src, `${name}.java`), 'utf8');
const service = source('ContainerService');

test('foreground notification is private, opens the workbench, and no alarm re-arms the service', () => {
  const manifest = readFileSync(join(base, 'AndroidManifest.xml'), 'utf8');
  assert.match(manifest, /android:stopWithTask="false"/);
  assert.doesNotMatch(manifest, /WatchdogReceiver|SCHEDULE_EXACT_ALARM/);
  for (const file of ['MainActivity', 'BootReceiver', 'Watchdog', 'WatchdogReceiver', 'ui/SettingsScreen', 'ContainerService']) {
    assert.doesNotMatch(source(file), /Watchdog\.schedule|setExactAndAllowWhileIdle|Watchdog\.setEnabled/);
  }
  const notice = service.slice(service.indexOf('private Notification buildNotification'), service.indexOf('@Override public void onTaskRemoved'));
  for (const marker of ['setOngoing(true)', 'VISIBILITY_PRIVATE', 'setPublicVersion(brief)', 'FLAG_IMMUTABLE', 'open_workbench']) assert.ok(notice.includes(marker), marker);
  assert.doesNotMatch(notice, /account|peerId|uin|botId|qrUrl/i);
  assert.match(source('MainActivity'), /open_workbench[^]*shell\.openWorkbench\(\)/);
  assert.doesNotMatch(source('MainActivity').match(/void onPause\(\) \{[^}]+/)[0], /stop\(|stopService/);
  assert.match(service, /intent == null \|\| boot[^]*BackgroundPolicy\.canRecover\(this, boot\)/);
  assert.doesNotMatch(source('SavedBindingStartup') + source('BootReceiver'), /startLogin|startQqOnly|startBot\(|startQuickLogin|isQqStoppedByUser/);
});

// Exercise the actual policy, boot receiver, saved-account startup and task-removal method on a JVM.
// Stubs only provide Android storage, OS decisions, registry data and process call recording.
test('background policy: migration, independent robots, swipe, user stops, boot and Bili-only recovery', t => {
  const root = fileURLToPath(new URL('../.tmp/b3a6-bg/', import.meta.url));
  mkdirSync(root, {recursive:true});
  const dir = mkdtempSync(join(root, 'policy-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const files = ['BackgroundPolicy','SavedBindingStartup','BootReceiver','ui/KeepAliveProfile','ui/BotConfigJson'].map(n => join(src, n + '.java'));
  const stub = (name, text) => {
    const file = join(dir, name + '.java');
    writeFileSync(file,text);
    files.push(file);
  };
  stub('SharedPreferences', `package android.content;
    public class SharedPreferences {
      final java.util.Map<String,Object> map=new java.util.HashMap<>();
      public boolean contains(String k){return map.containsKey(k);}
      public boolean getBoolean(String k,boolean d){return (Boolean)map.getOrDefault(k,d);}
      public long getLong(String k,long d){return (Long)map.getOrDefault(k,d);}
      public SharedPreferences edit(){return this;}
      public SharedPreferences putBoolean(String k,boolean v){map.put(k,v);return this;}
      public SharedPreferences putLong(String k,long v){map.put(k,v);return this;}
      public SharedPreferences remove(String k){map.remove(k);return this;}
      public void apply(){}
    }`);
  stub('Context', `package android.content;
    public class Context {
      public static final int MODE_PRIVATE=0;
      public final SharedPreferences store=new SharedPreferences();
      public final android.app.ActivityManager am=new android.app.ActivityManager();
      public SharedPreferences getSharedPreferences(String s,int mode){return store;}
      public <T> T getSystemService(Class<T> type){return type.cast(am);}
      public java.io.File getFilesDir(){return null;}
      public String getPackageName(){return "test";}
      public void onTaskRemoved(Intent root){}
    }`);
  stub('Intent', `package android.content;
    public class Intent {
      public static final String ACTION_BOOT_COMPLETED="boot";
      String text; public Intent(String s){text=s;} public String getAction(){return text;}
      public Intent getComponent(){return this;} public String getClassName(){return text;}
    }`);
  stub('BroadcastReceiver', 'package android.content; public abstract class BroadcastReceiver { public abstract void onReceive(Context c,Intent i); }');
  stub('Build', 'package android.os; public class Build { public static class VERSION { public static int SDK_INT=34; } }');
  stub('Log', 'package android.util; public class Log { public static void i(String a,String b){} }');
  stub('ApplicationExitInfo', `package android.app;
    public class ApplicationExitInfo {
      public static final int REASON_USER_REQUESTED=10;
      public long getTimestamp(){return System.currentTimeMillis();}
      public String getProcessName(){return "test";} public int getReason(){return REASON_USER_REQUESTED;}
    }`);
  stub('ActivityManager', `package android.app;
    import java.util.*;
    public class ActivityManager {
      public boolean restricted;
      public static class AppTask {
        public android.content.Intent baseIntent; public boolean hidden;
        public AppTask(String name){baseIntent=new android.content.Intent(name);}
        public AppTask getTaskInfo(){return this;} public void setExcludeFromRecents(boolean v){hidden=v;}
      }
      public List<AppTask> tasks=new ArrayList<>(); public List<AppTask> getAppTasks(){return tasks;}
      public List<ApplicationExitInfo> exits=new ArrayList<>();
      public List<ApplicationExitInfo> getHistoricalProcessExitReasons(String name,int pid,int count){return exits;}
      public boolean isBackgroundRestricted(){return restricted;}
    }`);
  stub('JSONObject', `package org.json;
    public class JSONObject {
      java.util.Map<String,Object> map=new java.util.HashMap<>();
      public JSONObject put(String k,Object o){map.put(k,o);return this;}
      public boolean has(String k){return map.containsKey(k);}
      public String optString(String k){return (String)map.getOrDefault(k,"");}
      public String getString(String k){return (String)map.get(k);}
      public boolean optBoolean(String k,boolean d){return (Boolean)map.getOrDefault(k,d);}
      public long optLong(String k){return (Long)map.getOrDefault(k,0L);}
      public JSONArray optJSONArray(String k){return (JSONArray)map.get(k);}
      public JSONArray getJSONArray(String k){return optJSONArray(k);}
    }`);
  stub('JSONArray', `package org.json;
    public class JSONArray extends java.util.ArrayList<Object> {
      public JSONArray put(Object o){add(o);return this;} public int length(){return size();}
      public JSONObject getJSONObject(int i){return (JSONObject)get(i);} public String optString(int i){return (String)get(i);}
    }`);
  const swipe = service.slice(service.indexOf('@Override public void onTaskRemoved'),service.indexOf('@Override public int onStartCommand'));
  assert.match(swipe, /BackgroundPolicy\.eligible/);
  stub('Fixture', `package com.whaleonebot;
    import android.content.*; import android.app.*; import org.json.*;
    import com.whaleonebot.ui.KeepAliveProfile;
    class MainActivity {}
    class ContainerService extends Context {
      static String raw=""; static int starts; boolean deny;
      static String readHealthConfigRaw(java.io.File f){return raw;}
      static KeepAliveProfile readKeepAliveProfile(java.io.File f){return KeepAliveProfile.fromJson(raw);}
      static boolean saveKeepAliveProfile(Context c,java.io.File f,KeepAliveProfile p,String s){raw=p.toMergedJson(raw);return true;}
      static void start(Context c,String s){assert s.equals("boot"); if(((ContainerService)c).deny)throw new SecurityException(); starts++;}
      boolean running=true,agentStopRequested,pendingUserStartQq,qqStopped,stopped;
      Thread cancelledBoot,worker; Process agentProc; String stoppedBots="";
      void stopSelf(){stopped=true;} void stopExtraBotAgent(String id){} void stopBotWorkers(String id){stoppedBots+=id;}
      void stopBot(boolean user,Context c){qqStopped=true;} void logLine(String s){}
      void restoreExtra(String id,String core){} boolean canResumeWorkers(){return running;}
      ${swipe}
    }
    class BindingControl {
      static JSONArray all=new JSONArray(); static JSONArray bots(java.io.File f){return all;}
      static JSONObject find(JSONArray a,String id){for(Object b:a) if(id.equals(((JSONObject)b).getString("id")))return (JSONObject)b;throw new IllegalStateException();}
      static boolean implicitQQ(JSONObject row){return row.optString("platform").equals("qq");}
      static String queue(String id){throw new AssertionError();} static void launch(Context c,String id,String t){throw new AssertionError();}
    }
    class InstalledRuntimeHost {
      static String core(java.io.File f,String id){return id;}
      static String requestPlatform(java.io.File f,String id,String p){assert p.equals("bilibili");return id;}
      static void stopBinding(String id,String slot){}
      static void reconcile(Context c,String id,String ticket,String platform,String slot){assert platform.equals("bilibili");}
    }
    class BiliProtocolControl {
      static String calls="";
      static boolean owned(JSONObject r){return r.optString("platform").equals("bilibili");}
      static boolean hasSaved(Context c,String id,String k){return !k.equals("missing");}
      static void start(Context c,String id,String k,String peer){calls+=id+":"+k+";";}
    }
    public class Fixture {
      static JSONObject row(String id,String p){return new JSONObject().put("id",id).put("platform",p);}
      static JSONObject bot(String id,long created){return new JSONObject().put("id",id).put("createdAt",created).put("runtimeKind","builtin")
        .put("activePlatforms",new JSONArray().put("bilibili")).put("bindings",new JSONArray().put(row("qq","qq"))
        .put(row("ok","bilibili")).put(row("paused","bilibili")).put(row("missing","bilibili")).put(row("off","bilibili").put("enabled",false)));}
      public static void main(String[] args)throws Exception {
        ContainerService c=new ContainerService(); SharedPreferences s=c.store;
        assert BackgroundPolicy.enabled(c) && BackgroundPolicy.botEnabled(c,"a") && !BackgroundPolicy.hidden(c);
        s.remove("background.device").putBoolean("watchdogEnabled",false);assert !BackgroundPolicy.enabled(c);
        s.remove("background.device").remove("watchdogEnabled"); ContainerService.raw="{\\\"keepaliveMode\\\":\\\"off\\\"}";
        assert !BackgroundPolicy.enabled(c);ContainerService.raw="";assert !BackgroundPolicy.enabled(c);
        BackgroundPolicy.setEnabled(c,true);
        JSONObject a=bot("a",1), b=bot("b",2); BindingControl.all.put(b).put(a);
        assert BackgroundPolicy.primary(BindingControl.all).equals("a");
        assert !BackgroundPolicy.canRecover(c,false); BackgroundPolicy.ready(c);
        assert BackgroundPolicy.canRecover(c,false) && !BackgroundPolicy.canRecover(c,true);
        BootReceiver receiver=new BootReceiver();Intent boot=new Intent(Intent.ACTION_BOOT_COMPLETED);
        receiver.onReceive(c,boot);assert ContainerService.starts==0;
        assert BackgroundPolicy.setBootEnabled(c,true);receiver.onReceive(c,boot);assert ContainerService.starts==1;
        assert BackgroundPolicy.setBootEnabled(c,false) && ContainerService.raw.isEmpty();receiver.onReceive(c,boot);
        assert ContainerService.starts==1 && BackgroundPolicy.setBootEnabled(c,true);
        c.deny=true;receiver.onReceive(c,boot);c.deny=false;
        android.os.Build.VERSION.SDK_INT=35;receiver.onReceive(c,boot);android.os.Build.VERSION.SDK_INT=34;
        c.am.restricted=true;receiver.onReceive(c,boot);c.am.restricted=false;
        c.am.exits.add(new ApplicationExitInfo());receiver.onReceive(c,boot);c.am.exits.clear();assert ContainerService.starts==1;
        BackgroundPolicy.stop(c);receiver.onReceive(c,boot);assert !BackgroundPolicy.canRecover(c,false) && ContainerService.starts==1;
        BackgroundPolicy.userStart(c);assert !BackgroundPolicy.canRecover(c,false);BackgroundPolicy.ready(c);
        ActivityManager.AppTask main=new ActivityManager.AppTask(MainActivity.class.getName()),other=new ActivityManager.AppTask("share");
        c.am.tasks.add(main);c.am.tasks.add(other);assert BackgroundPolicy.setHidden(c,true)&&main.hidden&&!other.hidden;
        assert BackgroundPolicy.setHidden(c,false)&&!main.hidden;
        Intent task=new Intent(MainActivity.class.getName());c.onTaskRemoved(task);assert !c.stopped&&!c.qqStopped&&c.stoppedBots.isEmpty();
        BackgroundPolicy.setBotEnabled(c,"b",false);c.onTaskRemoved(task);
        assert !c.stopped&&!c.qqStopped&&c.stoppedBots.equals("b");
        c.stoppedBots="";BackgroundPolicy.setBotEnabled(c,"b",true);
        BackgroundPolicy.setBotEnabled(c,"a",false);assert !c.qqStopped;c.onTaskRemoved(task);
        assert !c.stopped&&c.qqStopped&&c.agentStopRequested&&c.stoppedBots.equals("a");
        assert BackgroundPolicy.canRecover(c,true) && !BackgroundPolicy.primaryAllowed(c);
        BackgroundPolicy.setStopped("bili.b.paused",true);SavedBindingStartup.onReady(c);assert BiliProtocolControl.calls.equals("b:ok;");
        BiliProtocolControl.calls="";b.put("activePlatforms",new JSONArray().put("qq"));SavedBindingStartup.onReady(c);assert BiliProtocolControl.calls.isEmpty();
        b.put("activePlatforms",new JSONArray().put("bilibili")); BackgroundPolicy.setStopped("bound.b",true);
        SavedBindingStartup.onReady(c);assert BiliProtocolControl.calls.isEmpty();
        BackgroundPolicy.allowBinding(c,"b","ok");SavedBindingStartup.onReady(c);assert BiliProtocolControl.calls.equals("b:ok;");
        BackgroundPolicy.setBotEnabled(c,"b",false);assert !BackgroundPolicy.canRecover(c,false);
        BackgroundPolicy.setBotEnabled(c,"b",true);BackgroundPolicy.setEnabled(c,false);assert !c.stopped;
        c.onTaskRemoved(other.baseIntent);assert !c.stopped;c.onTaskRemoved(task);assert c.stopped;
        BackgroundPolicy.setEnabled(c,true);assert !BackgroundPolicy.botEnabled(c,"a") && !BackgroundPolicy.canRecover(c,false);
      }
    }`);
  execFileSync('javac', ['-encoding','UTF-8','-d',dir,...files], {stdio:'inherit', timeout:30000});
  execFileSync('java', ['-ea','-cp',dir,'com.whaleonebot.Fixture'], {stdio:'inherit',timeout:30000});
});
