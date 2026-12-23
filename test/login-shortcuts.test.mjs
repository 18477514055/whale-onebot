import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ui = fileURLToPath(new URL('../android/app/src/com/whaleonebot/ui/', import.meta.url));
const source = name => readFileSync(join(ui, name + '.java'), 'utf8');

test('real login policy and click handlers isolate devices, robots, bindings and recovered accounts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'login-shortcuts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ['BotConfigJson', 'QqAuthState', 'BiliPlatformState', 'RuntimeSurfaces', 'LoginShortcutPolicy', 'LoginShortcuts']
    .map(name => join(ui, name + '.java'));
  function stub(name, text) {
    const file = join(dir, name + '.java');
    writeFileSync(file, text);
    files.push(file);
  }
  // No Android runtime or writable service methods. Run the production adapter with clickable test views.
  stub('View', `package android.view; public class View {
    public static final int GONE=8,VISIBLE=0; public int visibility;
    public void setVisibility(int v){visibility=v;}
    public interface Click {void run(View v);} public Click action;
    public void setOnClickListener(Click c){action=c;} public void click(){action.run(this);}
  }`);
  stub('ViewGroup', `package android.view; public class ViewGroup extends View {
    public static class LayoutParams { public static final int MATCH_PARENT=-1,WRAP_CONTENT=-2; public int bottomMargin; }
  }`);
  stub('TextView', 'package android.widget; public class TextView extends android.view.View {public String text;}');
  stub('LinearLayout', `package android.widget; import android.view.*; public class LinearLayout extends ViewGroup {
    public java.util.List<View> rows=new java.util.ArrayList<>(); public void removeAllViews(){rows.clear();}
    public void addView(View v,LayoutParams lp){rows.add(v);}
  }`);
  stub('JSONObject', `package org.json; public class JSONObject extends java.util.HashMap<String,String> {
    public JSONArray entries; public JSONArray optJSONArray(String k){return entries;}
    public String optString(String k){return getOrDefault(k,"");}
  }`);
  stub('JSONArray', `package org.json; public class JSONArray extends java.util.ArrayList<JSONObject> {
    public int length(){return size();} public JSONObject optJSONObject(int i){return get(i);}
  }`);
  stub('ContainerService', `package com.whaleonebot; public class ContainerService {
    public static boolean stopped; public static boolean botRunning(){return true;}
    public static boolean isQqStoppedByUser(){return stopped;}
  }`);
  stub('RemoteControlManager', `package com.whaleonebot.remote; public class RemoteControlManager {
    public enum ConnState {CONNECTED,RECONNECTING}
    public static class PeerStatus {public ConnState state=ConnState.CONNECTED;}
    public static class RemoteSnapshot {public boolean botRunning=true; public long updatedAt; public String activeBotId="A";}
    public RemoteSnapshot snap=new RemoteSnapshot(); public PeerStatus status=new PeerStatus(); public String peer;
    public String activePeerId(){return peer;} public PeerStatus statusOf(String p){return status;}
    public RemoteSnapshot activeSnapshot(){return snap;}
  }`);
  stub('Clicks', String.raw`package com.whaleonebot.ui;
import android.widget.*; import android.view.*; import com.whaleonebot.remote.RemoteControlManager;
import org.json.*; import java.util.*; import static com.whaleonebot.ui.LoginShortcutPolicy.*;
import static com.whaleonebot.ui.LoginShortcutPolicy.State.*; import static com.whaleonebot.ui.BotRegistry.*;
class Ui {
  static LinearLayout column(Object a){return new LinearLayout();} static int dp(Object a,int x){return x;}
  static LinearLayout.LayoutParams llp(int w,int h){return new LinearLayout.LayoutParams();}
  static TextView button(Object a,Theme t,String label,boolean p){TextView v=new TextView();v.text=label;return v;}
}
class Theme {static final int S2=8;}
class AppShell {
  Theme theme=new Theme(); Object activity; AppShell host=this; QqAuthState q; String route="";
  QqAuthState qqAuthState(){return q;} boolean containerRunning(){return true;} void toast(String s){route="changed";}
  void pushBotStart(String id){route="qq:"+id;} void externalAccount(String id,String slot){route="external:"+id+":"+slot;}
  void pushBiliAccounts(String id,String tab){route="b:"+id+":"+tab;} void pushDouyinPlatform(String id,String tab){route="dy:"+id+":"+tab;}
}
class BotRegistry {
  static final String KIND_BUILTIN="builtin", P_QQ="qq", P_BILIBILI="bilibili", P_DOUYIN="douyin";
  static List<Bot> bots=new ArrayList<>(); static boolean remote; static boolean isRemoteMode(){return remote;}
  static Bot primary(){return bots.get(0);} static List<Bot> list(){return bots;}
  static class Bot {String name,id,runtimeKind=KIND_BUILTIN;boolean enabled=true;List<Binding> bindings=new ArrayList<>();
    Bot(String key,Binding...rows){name=id=key;bindings.addAll(Arrays.asList(rows));bots.add(this);}
    boolean serves(String p){return bindings.stream().anyMatch(r->r.platform.equals(p));}}
  static class Binding {String id,platform,accountId,httpUrl="",wsUrl="";
    Binding(String key,String p,String a){id=key;platform=p;accountId=a;}
    boolean hostedBili(){return P_BILIBILI.equals(platform)&&!accountId.isEmpty()&&httpUrl.isEmpty();}}
  static boolean localQqSlot(Bot b,Binding r){return P_QQ.equals(r.platform)&&r.accountId.isEmpty();}
  static boolean platformEnabled(String id,String p){return true;}
}
class DouyinSettings {static class SessionSummary {String uid="444",state="expired";boolean saved=true;long lastCheckAt;}}
class RemoteBridge {
  static RemoteControlManager rm=new RemoteControlManager(); static RemoteControlManager mgr(){return rm;}
  static boolean isRemote(){return rm.peer!=null;} static JSONObject workers=new JSONObject();
  static JSONObject bindingStatus(Object ctx,String id){return workers;}
  static Map<String,JSONObject> slots=new HashMap<>(); static JSONObject biliStatus(String id,String slot){return slots.get(id+slot);}
  static DouyinSettings.SessionSummary dy=new DouyinSettings.SessionSummary();
  static DouyinSettings.SessionSummary douyinSummary(Object ctx,String id){assert id.equals("B");return dy;}
}
class Clicks {
  static QqAuthState auth(String phase,String extra,long age){return QqAuthState.parseBotJson("{\"phase\":\""+phase+"\",\"uin\":\"123\""+extra+"}",age);}
  static JSONObject data(String state,String account){JSONObject o=new JSONObject();o.put("state",state);o.put("selfId",account);return o;}
  public static void main(String[] args){
    assert qq(auth("token-expired","",150000),false)==EXPIRED;
    assert qq(auth("kicked-offline","",150000),false)==ENDED;
    assert qq(auth("kicked-offline",",\"terminalEvidence\":{\"source\":\"native.lifecycle\",\"observedAt\":10}",200000),false)==NATIVE;
    assert qq(auth("token-expired",",\"terminalEvidence\":{\"source\":\"local.ticket_rule\",\"observedAt\":10}",200000),false)==PROTECTED;
    assert qq(auth("recovering",",\"needsManualLogin\":true,\"offlineReason\":\"sso_ticket_revoked_-10004\"",200000),false)==PROTECTED;
    assert qq(auth("onebot-ready","",1),false)==MISSING;
    assert qq(auth("onebot-ready",",\"msfStatus\":\"2\"",1),false)==DISCONNECTED;
    assert qq(auth("token-expired",",\"needsManualLogin\":true,\"quickLoginResultCode\":55",150000),false)==QUICK;
    assert qq(auth("waiting-manual-login",",\"needsManualLogin\":true,\"quickStage\":\"channel_timeout\"",1),false)==QUICK;
    assert qq(auth("onebot-ready",",\"msfStatus\":\"2\"",1),true)==DISCONNECTED;
    assert qq(auth("agent-running",",\"health\":{\"sso\":{\"ticketErrorCount\":4}}",1),true)==TICKET;
    assert qq(auth("agent-running",",\"health\":{\"anomaly\":{\"outboundFailCount\":2}}",1),true)==TRAFFIC;
    assert qq(auth("agent-running","",120001),true)==CHECK;
    assert qq(auth("bot-start-failed","",0),false)==FAILED;
    assert !qq(auth("qr-ready","",3),false).action && !qq(auth("initializing-session","",1),true).action;
    assert bili("session_unconfirmed","11","")==CHECK && bili("expired","11","")==CHALLENGE;
    assert bili("verified","11","22")==MISMATCH && bili("verified","11","")==CHECK;
    assert !bili("stopped","11","").action && !bili("starting","11","").action;
    assert douyin(true,"saved_unconfirmed")==CHECK && douyin(true,"network_error")==NETWORK;
    assert douyin(true,"error")==FAILED && !douyin(false,"expired").action;
    assert !fresh(0,100) && !fresh(102,100) && !fresh(1,120002);
    Bot a=new Bot("A",new Binding("q",P_QQ,""),new Binding("one",P_BILIBILI,"11"));
    Binding two=new Binding("two",P_BILIBILI,"33"), ext=new Binding("ext",P_QQ,"55"); ext.httpUrl=ext.wsUrl="configured";
    Bot b=new Bot("B",new Binding("q",P_QQ,""),new Binding("one",P_BILIBILI,"22"),two,ext,
        new Binding("dy",P_DOUYIN,""),new Binding("dy2",P_DOUYIN,""));
    RemoteBridge.slots.put("Aone",data("verified","11")); RemoteBridge.slots.put("Bone",data("disconnected",""));
    RemoteBridge.slots.put("Btwo",data("reauth_required",""));
    JSONObject proof=data("disconnected",""); proof.put("id","ext");proof.put("platform",P_QQ);proof.put("accountId","wrong");
    RemoteBridge.workers.entries=new JSONArray();RemoteBridge.workers.entries.add(proof);
    LinearLayout parent=new LinearLayout();AppShell shell=new AppShell();shell.q=auth("kicked-offline","",0);
    LoginShortcuts shortcuts=new LoginShortcuts(shell,parent);LinearLayout box=(LinearLayout)parent.rows.get(0);
    shortcuts.refresh(shell.q,false); assert box.visibility==View.VISIBLE && box.rows.size()==4;
    assert shortcuts.badge(a,P_BILIBILI)==ONLINE && shortcuts.badge(b,P_BILIBILI)==DISCONNECTED;
    assert shortcuts.badge(b,P_QQ)!=ENDED && shortcuts.badge(null,P_BILIBILI)!=ONLINE;
    View unchanged=box.rows.get(0);shortcuts.refresh(shell.q,true);assert unchanged==box.rows.get(0);
    String[] routes={"qq:A","b:B:login:one","b:B:login:two","dy:B:start"};
    for(int i=0;i<routes.length;i++){box.rows.get(i).click();assert shell.route.equals(routes[i]):shell.route;}
    proof.put("accountId","55");shortcuts.refresh(shell.q,true);assert box.rows.size()==5;
    box.rows.get(3).click();assert shell.route.equals("external:B:ext");
    two.accountId="34";box.rows.get(2).click();assert shell.route.equals("changed");
    RemoteBridge.slots.put("Bone",data("verified","22"));shell.route="";box.rows.get(1).click();assert shell.route.equals("changed");
    RemoteBridge.dy.state="verified";proof.put("state","stopped");b.bindings.remove(two);shell.q=auth("agent-running","",0);
    shortcuts.refresh(shell.q,true);assert box.visibility==View.GONE && box.rows.isEmpty() && shortcuts.badge(a,P_QQ)==ONLINE;
    com.whaleonebot.ContainerService.stopped=true;shortcuts.refresh(shell.q,true);assert shortcuts.badge(a,P_QQ)==STOPPED && box.rows.isEmpty();
    RemoteControlManager r=RemoteBridge.rm;remote=true;r.peer="p1";shell.q=auth("kicked-offline","",0);
    shortcuts.refresh(shell.q,true);assert box.rows.isEmpty() && shortcuts.remoteSnapshot()==null;
    r.snap.updatedAt=System.currentTimeMillis();shortcuts.refresh(shell.q,true);assert box.rows.size()==1;
    assert shortcuts.badge(a,P_BILIBILI)!=ONLINE;r.peer="p2";shell.route="";box.rows.get(0).click();assert shell.route.equals("changed");
    r.snap.activeBotId="B";shortcuts.refresh(shell.q,true);assert box.rows.isEmpty();
    r.status.state=RemoteControlManager.ConnState.RECONNECTING;shortcuts.refresh(shell.q,true);assert shortcuts.remoteSnapshot()==null;
  }
}`);
  execFileSync('javac', ['-encoding','UTF-8','-d',dir,...files], { stdio: 'inherit' });
  execFileSync('java', ['-ea','-cp',dir,'com.whaleonebot.ui.Clicks'], { stdio: 'inherit' });
});

test('both entrances share navigation only; a Bilibili login link selects exactly one hosted account', () => {
  const home = source('HomeScreen'), health = source('LoginHealthScreen'), buttons = source('LoginShortcuts');
  for (const page of [home, health]) assert.match(page, /new LoginShortcuts\(shell,\s*col\)/);
  assert.match(home, /"监测中心"/);
  assert.match(home, /snap == null \|\| snap\.keepAliveBadge\.isEmpty\(\) \? -1/);
  assert.doesNotMatch(home + buttons, /\.(requestQr|startBili|restartBili|reauthBili|manualQuickLogin|probeDouyin|startContainer|startQqOnly|rpcAsync)\(/);
  const shell = source('AppShell'), bili = source('BiliPlatformScreen');
  assert.match(shell, /pushLoginArchive\(\)\s*\{\s*push\(P_HEALTH_ARCHIVE,\s*"segments"\)/);
  assert.match(shell, /new HealthArchiveScreen\(this,\s*"segments"\.equals\(arg\)\)/);
  assert.match(shell, /new BiliPlatformScreen\(this,BotRegistry\.get\(arg\),arg2\)/);
  assert.match(bili, /tab\.startsWith\("login:"\) \? tab\.substring\(6\)/);
  assert.match(bili, /if \(loginId != null && \(!row\.hostedBili\(\) \|\| !loginId\.equals\(row\.id\)\)\) continue;\s*count\+\+;/);
  assert.match(bili, /\(\) -> start\(row\)/);
});
