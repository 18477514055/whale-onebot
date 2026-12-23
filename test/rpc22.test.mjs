import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { runCore } from './room-core22.test.mjs';

const ui = fileURLToPath(new URL('../android/app/src/com/whaleonebot/ui/', import.meta.url));
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
  (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk'));
const sources = sdk && path.join(sdk, 'sources');
const json = sources && fs.existsSync(sources) && fs.readdirSync(sources).sort().reverse()
  .map(v => path.join(sources, v, 'org', 'json')).find(dir => fs.existsSync(path.join(dir, 'JSONObject.java')));

// Compile the production methods, not a translation of the routing rules. Android UI, service
// lifecycle and P2P transport are replaced; registration, JSON, HTTP and cache are real.
function extract(name, start, end) {
  const source = fs.readFileSync(path.join(ui, name + '.java'), 'utf8');
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `Cannot locate ${name} method boundaries`);
  return source.slice(a, b);
}

const sdkCheck = {skip: json ? false : 'Android SDK org.json sources needed for offline JVM test'};
function compileProbe(t, program, extraId='') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-rpc22-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const host = extract('RemoteHostDispatcher', 'private int resolveBotConsolePort(', 'private String handleKbLoad(');
  const dispatch = extract('RemoteHostDispatcher', 'case "dash.get":', 'case "modelLibrary.get":');
  const port = extract('ModelsScreen', 'static int consolePortOf(', '/** 渠道显示名');
  const fixtures = {
    'UnsupportedAppUsage.java': 'package android.compat.annotation; public @interface UnsupportedAppUsage {}',
    'SystemApi.java': 'package android.annotation; public @interface SystemApi { enum Client {MODULE_LIBRARIES} Client client(); }',
    'NonNull.java': 'package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface NonNull {}',
    'Nullable.java': 'package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface Nullable {}',
    'Context.java': 'package android.content; public class Context {public java.io.File getFilesDir(){return new java.io.File(".");}}',
    'Activity.java': 'package android.app; public class Activity extends android.content.Context {}',
    'ContainerService.java': `package com.whaleonebot; public class ContainerService {
      public static boolean isAgentRunning(){return true;}
      public static boolean isExtraBotAgentRunning(String bot){return !bot.isEmpty() && bot.equals("${extraId}");}
    }`,
    'RemoteControlManager.java': `package com.whaleonebot.remote;
      import org.json.JSONObject;
      public class RemoteControlManager {
        public static RemoteControlManager instance;
        public static RemoteControlManager peek(){return instance;}
        public String peer = "peer-1";
        public String activePeerId(){return peer;}
        public boolean isRemote(){return true;}
        public boolean isCurrentChannelFast(){return true;}
        public JSONObject callActiveRpc(String method, JSONObject p, int timeout) throws Exception {throw new AssertionError();}
      }`,
    'Probe.java': `package com.whaleonebot.ui;
      import android.app.Activity; import com.whaleonebot.remote.RemoteControlManager;
      import com.sun.net.httpserver.HttpServer; import org.json.*;
      import java.util.*; import java.net.*; import java.io.*; import java.nio.file.*;
      import java.nio.charset.StandardCharsets; import java.util.concurrent.atomic.AtomicInteger;
      class Screen { Activity activity; }
      class ModelsScreen { static class U { static String s(Object o){return String.valueOf(o);} ${port} } }
      public class Probe extends RemoteControlManager {
        final Activity ctx = new Activity();
        ${host}
        int calls; String rpc;
        volatile String refreshed;
        final java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(1);
        public JSONObject callActiveRpc(String method, JSONObject p, int timeout) throws Exception {
          calls++; rpc = method;
          JSONObject reply = new JSONObject(handle(method, new JSONObject(p.toString())));
          if (Thread.currentThread().getName().equals("dash-swr")) {
            refreshed = p.getString("botId") + ":" + reply.getString("body"); done.countDown();
          }
          return reply;
        }
        String handle(String method, JSONObject p) throws Exception {
          switch(method) { ${dispatch} default: throw new AssertionError(method); }
        }
        ${program}
      }`
  };
  for (const [name, text] of Object.entries(fixtures)) fs.writeFileSync(path.join(dir, name), text);
  const real = ['DashApi','BotRegistry','BotStore','CoreInventory','RuntimeUiLink','BotConfigJson','McpTemplate'].map(n => path.join(ui,n+'.java'));
  const orgJson = fs.readdirSync(json).filter(n => n.endsWith('.java')).map(n => path.join(json, n));
  const opts = {cwd:dir, stdio:'inherit', timeout:30000};
  execFileSync('javac', ['--release','8','-Xlint:-options','-encoding','UTF-8','-d','.', ...real, ...orgJson, ...Object.keys(fixtures)], opts);
  return opts;
}

test('Android dashboard RPC: bot, peer, verb, legacy envelope and local-only room isolation', sdkCheck, t => {
  const opts = compileProbe(t,probe);
  execFileSync('java', ['-cp','.', 'com.whaleonebot.ui.Probe'], opts);
});

test('Android extension selection over real loopback cores: per-bot state, switched target, stale port and numeric limits',sdkCheck,async t=>{
  const extra='second';
  const opts=compileProbe(t,wire,extra);
  const root=opts.cwd;
  const bots=['first',extra].map((id,i)=>({id,coreInstanceId:'core-'+id,createdAt:i+1,enabled:true}));
  const coreInstances=bots.map(b=>({id:b.coreInstanceId,kind:'builtin',version:'1',legacy:false,ownerId:b.id}));
  fs.writeFileSync(path.join(root,'bots.json'),JSON.stringify({schemaVersion:3,bots,coreInstances}));
  // Match the production launcher, not a port override in DashApi.
  const listenPort=41930+Math.abs([...extra].reduce((h,c)=>(Math.imul(31,h)+c.charCodeAt(0))|0,0)%400);
  await runCore(root,1,{botId:extra,extra:true,listenPort},async other=>{
    await runCore(root,1,{botId:'first'},async main=>{
      const run=arg=>execFileSync('java',['-ea','-cp','.','com.whaleonebot.ui.Probe',arg],{...opts,timeout:12000});
      run('apply');
      for(const [core,id] of [[main,'first'],[other,extra]]) {
        const cfg=await core.request('/api/config',null,200,core.consoleAuth);
        assert.equal(cfg.mcp.enabled,false);
        assert.deepEqual(cfg.mcp.servers.map(s=>[s.id,s.enabled,s.timeoutMs,s.maxCallsPerMinute]),[[id+'-docs',false,15100,27]]);
        const skills=await core.request('/api/skills',null,200,core.consoleAuth);
        assert.equal(skills.skills.some(s=>s.id==='wire-note'&&!s.enabled),id===extra);
      }
      const file=path.join(root,'rootfs/agent/data/config.json');
      const original=fs.readFileSync(file);
      const altered=JSON.parse(original);altered.server.port=listenPort;
      try { fs.writeFileSync(file,JSON.stringify(altered));run('wrong-port'); }
      finally {fs.writeFileSync(file,original);}
    });
  });
});

const wire=String.raw`
  static final Activity app=new Activity();
  static Map<String,Object> call(String id,String path,JSONObject body,int status)throws Exception {
    DashApi.Result res=DashApi.extensionLocal(app,id,path,body==null?null:body.toString(),2500);
    if(res.code!=status)throw new AssertionError(path+" expected "+status+" got "+res.code);
    return BotConfigJson.asObject(res.data);
  }
  public static void main(String[] args)throws Exception {
    BotRegistry.init(app.getFilesDir());
    DashApi.setActiveBotId("first");
    if(args[0].equals("wrong-port")){call("first","/api/mcp",null,409);return;}
    String staleScope=null;
    for(String id:Arrays.asList("first","second")) {
      DashApi.setActiveBotId(id);
      Map<String,Object> state=call(id,"/api/mcp",null,200);
      assert id.equals(state.get("botId"));
      JSONObject row=new JSONObject().put("id",id+"-docs").put("payload",McpTemplate.payload("https://docs.example.org/mcp","http",15100,27));
      Map<String,Object> server=McpTemplate.selected(row);
      JSONObject body=new JSONObject().put("botId",id).put("scopeId",state.get("scopeId")).put("confirm",true)
        .put("server",new JSONObject(BotConfigJson.write(server)));
      if(staleScope!=null){
        call("first","/api/mcp/select",body,409);
        call(id,"/api/mcp/select",body.put("scopeId",staleScope),409);
        body.put("scopeId",state.get("scopeId"));
      }
      assert Boolean.FALSE.equals(call(id,"/api/mcp/select",body,200).get("enabled"));
      call(id,"/api/mcp/select",body,409);
      staleScope=(String)state.get("scopeId");
    }
    Map<String,Object> state=call("second","/api/skills?state=1",null,200);
    JSONObject base=new JSONObject().put("scopeId",state.get("scopeId")).put("revision",state.get("revision")).put("id","wire-note");
    JSONObject files=new JSONObject().put("SKILL.md","# Wire note\nSummarize the supplied paragraph in one sentence.");
    Map<String,Object> preview=call("second","/api/skills/import/preview",new JSONObject(base.toString()).put("files",files),200);
    base.put("expectedSha256",preview.get("sha256")).put("confirm",true).put("createOnly",true);
    assert "wire-note".equals(BotConfigJson.get(call("second","/api/skills/import/install",base,200),"skill.id"));
  }`;

const probe = String.raw`
  static final AtomicInteger hits = new AtomicInteger();
  static final AtomicInteger authorized = new AtomicInteger();
  static final String generation = UUID.randomUUID().toString();
  static HttpServer listen(String name) throws Exception {
    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/", x -> {
      hits.incrementAndGet();
      String path = x.getRequestURI().getPath();
      ByteArrayOutputStream payload = new ByteArrayOutputStream();
      for(int c; (c = x.getRequestBody().read()) != -1;) payload.write(c);
      String reply = name + ":" + x.getRequestMethod() + ":" + payload.toString("UTF-8");
      int code = 200;
      String token = x.getRequestHeaders().getFirst("x-console-token");
      if (token != null) authorized.incrementAndGet();
      if (path.equals("/healthz")) {
        if (token != null) code = 400;
        reply = "{\"consoleRunId\":\""+(name.equals("a") ? generation : UUID.randomUUID())+"\"}";
      }
      if (path.equals("/api/skills") || path.equals("/api/mcp/select")) {
        if (!"synthetic".equals(token) || x.getRequestHeaders().containsKey("x-whale-room-owner")) code=403;
        reply="{\"ok\":true}";
      }
      if (path.equals("/api/mcp")) { x.getResponseHeaders().set("Location", "/api/skills"); code=302; }
      if (path.equals("/api/redirect")) { x.getResponseHeaders().set("Location", "/api/rooms"); code = 302; }
      if (path.equals("/api/fail")) { reply = "{\"error\":\"conflict\"}"; code = 409; }
      byte[] bytes = reply.getBytes(StandardCharsets.UTF_8);
      x.sendResponseHeaders(code, bytes.length);
      try (OutputStream out = x.getResponseBody()) { out.write(bytes); }
    });
    server.start(); return server;
  }
  static void save(String file, String text) throws IOException {
    Path target = Paths.get(file);
    if (target.getParent() != null) Files.createDirectories(target.getParent());
    Files.write(target, text.getBytes(StandardCharsets.UTF_8));
  }
  static void config(String dir, HttpServer server) throws IOException {
    save("rootfs/" + dir + "/config.json", "{\"server\":{\"port\":" + server.getAddress().getPort() + "}}");
  }
  static void eq(Object expected, Object actual) {
    if (!Objects.equals(expected, actual)) throw new AssertionError("Expected " + expected + ", got " + actual);
  }
  void rejected(String rpcName, JSONObject p) throws Exception {
    int before = hits.get();
    JSONObject response = new JSONObject(handle(rpcName,p));
    int code = response.getInt(rpcName.equals("dash.post") ? "code" : "status");
    if (code < 400 || code >= 500 || response.optBoolean("ok")) throw new AssertionError(response.toString());
    eq(before, hits.get());
  }
  void check(HttpServer a, HttpServer b, HttpServer c) throws Exception {
    config("agent/data", a);
    config("opt/whale/instance-data/core-b", b);
    config("agent/data/bots/b", a); // obsolete copy must not win
    config("agent/data/bots/c", c);
    JSONArray bots = new JSONArray(), cores = new JSONArray();
    for (String id : Arrays.asList("b","a","c")) {
      boolean legacy = id.equals("c");
      String core = (legacy ? "legacy-" : "core-") + id;
      bots.put(new JSONObject().put("id",id).put("coreInstanceId",core).put("createdAt",id.charAt(0)-'a'+1));
      cores.put(new JSONObject().put("id",core).put("kind","builtin").put("version","1").put("legacy",legacy));
    }
    JSONObject slot = new JSONObject().put("id","slot").put("platform","qq").put("accountId","123");
    bots.getJSONObject(0).put("bindings",new JSONArray().put(slot));
    String registry = new JSONObject().put("schemaVersion",3).put("bots",bots).put("coreInstances",cores).toString();
    save("bots.json", registry);
    BotRegistry.init(ctx.getFilesDir());
    instance=null;
    DashApi.setActiveBotId("a");
    String lock = "rootfs/agent/data/.server.lock";
    save(lock,new JSONObject().put("runId",generation).put("botId","a").put("coreId","").put("managed",false).toString());
    for (HttpServer target : Arrays.asList(b,a)) {
      save("rootfs/agent/data/config.json",new JSONObject().put("server",new JSONObject().put("port",target.getAddress().getPort()).put("token","synthetic")).toString());
      eq(target==a,DashApi.extensionLocal(ctx,"a","/api/skills?state=1",null,3000).ok);
      eq(target==a,DashApi.extensionLocal(ctx,"a","/api/mcp/select","{}",3000).ok);
      eq(target==a?2:0,authorized.get());
    }
    eq(false,DashApi.extensionLocal(ctx,"a","/api/mcp",null,3000).ok);
    eq(false,DashApi.extensionLocal(ctx,"a","/api/mcp","{}",3000).ok);
    eq(4,authorized.get());
    eq(false,DashApi.extensionLocal(ctx,"a","/api/rooms",null,3000).ok);
    DashApi.setActiveBotId("b");
    eq(false,DashApi.extensionLocal(ctx,"a","/api/skills",null,3000).ok);
    instance=this;
    DashApi.setActiveBotId("a");
    eq(false,DashApi.extensionLocal(ctx,"a","/api/skills",null,3000).ok);
    eq(4,authorized.get());
    config("agent/data",a);
    DashApi.setActiveBotId("b"); eq(b.getAddress().getPort(), DashApi.localPort(ctx));
    DashApi.setActiveBotId("missing"); eq(0, DashApi.localPort(ctx));
    BotRegistry.enterRemoteMode("unrelated"); // a host may itself be controlling another peer
    DashApi.setActiveBotId("a");
    String path = "api/status";
    eq("a:GET:", DashApi.text(ctx,path,3000));
    DashApi.setActiveBotId("b"); eq("b:GET:", DashApi.text(ctx,path,3000));
    DashApi.setActiveBotId("a"); eq("a:GET:", DashApi.text(ctx,path,3000)); eq(2,calls);
    peer = "peer-2"; eq("a:GET:", DashApi.text(ctx,path,3000)); eq(3,calls);
    // Force the stale branch without a timing-dependent wait for TTL expiry.
    java.lang.reflect.Field field = DashApi.class.getDeclaredField("REMOTE_CACHE"); field.setAccessible(true);
    Object entry = ((Map<?,?>)field.get(null)).get(peer+"|a|"+path);
    java.lang.reflect.Field at = entry.getClass().getDeclaredField("fetchedAt"); at.setAccessible(true);
    at.setLong(entry, System.currentTimeMillis()-20000L);
    eq("a:GET:", DashApi.text(ctx,path,3000));
    DashApi.setActiveBotId("b");
    eq(true,done.await(5,java.util.concurrent.TimeUnit.SECONDS)); eq("a:a:GET:",refreshed);
    eq("b:POST:{}", DashApi.post(0,path,null,3000).body); eq("dash.post",rpc);
    eq("b:PUT:123", DashApi.request(ctx,"PUT",path,"123",3000).body); eq("console_http",rpc);
    eq("b:DELETE:456", DashApi.request(ctx,"DELETE",path,"456",3000).body);
    DashApi.Result fail = DashApi.delete(ctx,"/api/fail","{}",3000);
    eq("console_http",rpc); eq(409,fail.code); eq("conflict",fail.error);
    eq("b:GET:", DashApi.request(ctx,"GET",path,"discard",3000).body);
    eq("a:GET:", new JSONObject(handleDashGet(new JSONObject())).getString("body"));
    eq("a:POST:{}", new JSONObject(handleDashPost(new JSONObject())).getString("body"));
    eq("c:GET:", new JSONObject(handleConsoleHttp(new JSONObject().put("path",path+"?x=1&%62otId=c"))).getString("body"));
    for (String verb : Arrays.asList("GET","PUT","DELETE")) {
      JSONObject r = new JSONObject(handleDashPost(new JSONObject().put("method", verb).put("path",path+"?botId=b")
        .put("body","abc").put("botId","b")));
      eq(200,r.getInt("code")); eq("b:"+verb+":"+(verb.equals("GET") ? "" : "abc"),r.getString("body"));
    }
    int before = calls;
    eq(null, DashApi.text(ctx,"api/rooms",3000));
    eq(403, DashApi.post(0,"/api/rooms/1",null,3000).code);
    eq(400, DashApi.request(ctx,"PUT",path+"?botId=a","{}",3000).code); eq(before,calls);
    for (String name : Arrays.asList("dash.get","dash.post","console_http")) {
      for (String invalid : Arrays.asList("/api/rooms", "api/rooms/1?x=2", "/api/%72ooms", "/api%2Frooms", "/api/%2572ooms", "/api/desktop-chat",
          "/api/mcp/select", "api/mcp/%73elect?botId=b", "/api/extension-library", "/api/extension-library/plugins",
          "/api/x/%2e%2e/rooms", "//api/rooms", "/api//rooms", "/api%5crooms", "/api/rooms#hidden",
          path+"?botId=",path+"?botId=a",path+"?botId=b&bot%49d=b",path+"?botId=%zz"))
        rejected(name,new JSONObject().put("path",invalid).put("botId","b"));
      rejected(name,new JSONObject().put("botId","unknown"));
      rejected(name,new JSONObject().put("botId","../b"));
      rejected(name,new JSONObject().put("botId","b").put("coreId","core-a"));
      rejected(name,new JSONObject().put("method","TRACE"));
      int prev = hits.get();
      JSONObject redir = new JSONObject(handle(name,new JSONObject().put("path","/api/redirect")));
      eq(302,redir.getInt(name.equals("dash.post")?"code":"status")); eq(prev+1,hits.get());
    }
    rejected("dash.get", new JSONObject().put("method","DELETE"));
    config("opt/whale/instance-data/core-b", a);
    rejected("dash.post",new JSONObject().put("botId","b"));
    Files.delete(Paths.get("rootfs/opt/whale/instance-data/core-b/config.json"));
    rejected("console_http",new JSONObject().put("botId","b"));
    String proofFile = "rootfs/opt/whale/instance-data/core-b/channels/slot/b/binding-status.json";
    JSONObject proof = new JSONObject().put("botId","b").put("updatedAt",System.currentTimeMillis())
      .put("bindings",new JSONArray().put(slot.put("selfId","123").put("state","verified").put("consolePort",b.getAddress().getPort())));
    save(proofFile,proof.toString());
    eq("b:GET:", new JSONObject(handleDashGet(new JSONObject().put("botId","b"))).getString("body"));
    save(proofFile,proof.put("botId","a").toString()); rejected("dash.get",new JSONObject().put("botId","b"));
    save(proofFile,proof.put("botId","b").put("updatedAt",1).toString()); rejected("dash.get",new JSONObject().put("botId","b"));
    save("bots.json",registry.replace("\"coreInstanceId\":\"core-b\"","\"coreInstanceId\":\"core-a\""));
    rejected("dash.get",new JSONObject().put("botId","b"));
    save("bots.json","{\"bots\":[{\"id\":\"a\"},{\"id\":\"c\"}]}");
    eq("c:GET:", new JSONObject(handleDashGet(new JSONObject().put("botId","c"))).getString("body"));
  }
  public static void main(String[] args) throws Exception {
    HttpServer a = listen("a"), b = listen("b"), c = listen("c");
    try { Probe probe = new Probe(); instance = probe; probe.check(a,b,c); }
    finally { a.stop(0); b.stop(0); c.stop(0); }
  }`;
