import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const ui = path.join(root, 'android/app/src/com/whaleonebot/ui');
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
  (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android/Sdk'));
const sources = sdk && path.join(sdk, 'sources');
const json = sources && fs.existsSync(sources) && fs.readdirSync(sources).sort().reverse()
  .map(v => path.join(sources, v, 'org/json')).find(d => fs.existsSync(path.join(d, 'JSONObject.java')));

test('MCP 库入口独立于机器人、凭据和连接测试；保存和删除核对版本', () => {
  const page = fs.readFileSync(path.join(ui, 'McpLibraryScreen.java'), 'utf8');
  assert.match(page, /McpLibraryScreen\(AppShell shell\)/);
  assert.match(page, /RemoteBridge.isRemote\(\).*BotRegistry.isRemoteMode\(\)/);
  assert.doesNotMatch(page, /currentBotId|BotRegistry.primary|BotConfigHost|DashApi|loadConfigJson|saveConfigJson|\/api\/mcp|ProcessBuilder/);
  assert.match(page, /ExtensionLibrary\.remove\(activity, KIND, row\.getString\("id"\), row\.getString\("digest"\)\)/);
  assert.match(page, /existing == null \? "" : existing.getString\("digest"\)/);
  assert.match(page, /McpTemplate\.curated\(item\)/);
  assert.match(fs.readFileSync(path.join(ui, 'AppShell.java'), 'utf8'), /"mcp"\.equals\(arg\).*new McpLibraryScreen\(this\)/);
});

test('真实 Android org.json 与扩展库存读、禁用副本、拒绝私密/可执行字段及并发冲突',
  {skip: json ? false : 'requires Android SDK sources/org/json'}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-mcp23-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const stubs = {
    'UnsupportedAppUsage.java':'package android.compat.annotation; public @interface UnsupportedAppUsage {}',
    'SystemApi.java':'package android.annotation; public @interface SystemApi { enum Client {MODULE_LIBRARIES} Client client(); }',
    'NonNull.java':'package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface NonNull {}',
    'Nullable.java':'package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface Nullable {}',
    'Context.java':`package android.content;
      import java.io.*;
      public class Context {
        public File getFilesDir(){return new File("files");}
        public Context getAssets(){return this;}
        public InputStream open(String name)throws IOException{return new FileInputStream(name);}
      }`,
    'Check.java':`package com.whaleonebot.ui;
      import android.content.Context;
      import org.json.*;
      import java.util.*;
      import java.nio.file.*;
      class RemoteBridge {static boolean remote; static boolean isRemote(){return remote;}}
      class BotRegistry {static boolean remote; static boolean isRemoteMode(){return remote;}}
      public class Check {
        interface Action { void run() throws Exception; }
        static void reject(Action action)throws Exception {
          try {action.run();throw new AssertionError("expected rejection");}catch(Exception expected){}
        }
        static void check(boolean b){if(!b) throw new AssertionError();}
        static JSONObject row(JSONObject p)throws Exception{return new JSONObject().put("id","service-a").put("payload",p);}
        public static void main(String[] args)throws Exception {
          Context c=new Context(); String k="mcp";
          JSONArray servers=ExtensionLibrary.catalog(c,k).getJSONArray("servers");
          Set<String> accepted=new TreeSet<>();
          for(int i=0;i<servers.length();i++) {
            JSONObject item=servers.getJSONObject(i); JSONObject data;
            try{data=McpTemplate.curated(item);}catch(Exception e){continue;}
            check(data.length()==4 && !data.has("headers") && !data.has("enabled") && !data.has("command"));
            check(!data.getString("url").contains("?")); String id=item.getString("id");
            ExtensionLibrary.put(c,k,id,McpTemplate.name(item.getString("title")),"",data,"");
            accepted.add(id);
          }
          check(accepted.equals(new TreeSet<>(Arrays.asList("context7-remote","deepwiki-remote","tavily-remote","exa-remote"))));
          for(JSONObject entry:ExtensionLibrary.list(c,k)){
            Map<String,Object> config=McpTemplate.selected(entry);
            check(config.size()==7 && config.get("id").equals(entry.getString("id")) && Boolean.FALSE.equals(config.get("enabled")));
            check("meta".equals(config.get("toolMounting")) && !config.containsKey("headers"));
          }
          JSONObject custom=McpTemplate.payload("https://docs.example.org:8443/api/v1/sse","sse",1000,1);
          String id="service-a"; ExtensionLibrary.put(c,k,id,"测试服务","",custom,"");
          JSONObject original=ExtensionLibrary.list(c,k).get(4);
          String digest=original.getString("digest");
          Map<String,Object> chosen=McpTemplate.selected(original);
          JSONObject edit=McpTemplate.payload("https://docs.example.org/mcp","http",120000,120);
          reject(()->ExtensionLibrary.put(c,k,id,"重复","",edit,""));
          ExtensionLibrary.put(c,k,id,"新版","",edit,digest);
          reject(()->ExtensionLibrary.put(c,k,id,"覆盖","",custom,digest));
          reject(()->ExtensionLibrary.remove(c,k,id,digest));
          check(chosen.get("transport").equals("sse") && !((Boolean)chosen.get("enabled")));
          JSONObject current=ExtensionLibrary.list(c,k).get(4);
          check(McpTemplate.selected(current).get("transport").equals("http"));
          for(String key:new String[]{"command","cwd","env","args","headers","authorization","enabled","toolMounting","scopeId","chatKeys","toolGrants","accountIds","token","secret","perChat","id"}){
            JSONObject extra=new JSONObject(custom.toString()).put(key,"test");
            reject(()->McpTemplate.selected(row(extra)));
            reject(()->ExtensionLibrary.put(c,k,"bad-entry","Bad", "",extra,""));
          }
          for(String bad:new String[]{"http://docs.example.org/mcp","file:///tmp","https://user:pass@docs.example.org/mcp",
              "https://docs.example.org/mcp?key=example","https://docs.example.org/mcp#fragment","https://docs.example.org/%2fsecret",
              "https://localhost/mcp","https://192.168.1.1/mcp","https://[::1]/mcp","https://api.internal/mcp",
              "https://docs.example.org/token/abc","https://docs.example.org/mcp/123456789","https://docs.example.org:0/mcp"})
            reject(()->McpTemplate.payload(bad,"http",20000,30));
          reject(()->McpTemplate.payload("https://docs.example.org/mcp","stdio",20000,30));
          for(Object bad:new Object[]{"3000",true,999,120001,3000.5})reject(()->McpTemplate.payload("https://docs.example.org/mcp","http",bad,1));
          for(int bad:new int[]{0,121})reject(()->McpTemplate.payload("https://docs.example.org/mcp","http",2000,bad));
          reject(()->McpTemplate.selected(row(custom).put("id","../bad")));
          reject(()->McpTemplate.name("Bearer example"));
          RemoteBridge.remote=true;reject(()->ExtensionLibrary.list(c,k));RemoteBridge.remote=false;
          BotRegistry.remote=true;reject(()->ExtensionLibrary.remove(c,k,id,current.getString("digest")));BotRegistry.remote=false;
          ExtensionLibrary.remove(c,k,id,current.getString("digest"));
          check(ExtensionLibrary.list(c,k).size()==4);
          String raw=new String(Files.readAllBytes(Paths.get("files/extension-library/mcp.json")),"UTF-8");
          for(String banned:new String[]{"headers","command","tavilyApiKey","x-api-key","toolMounting","enabled","test"})check(!raw.contains(banned));
          System.out.println("curated="+accepted.size()+" disabled copies; revision conflicts blocked");
        }
      }`
  };
  for (const [name, body] of Object.entries(stubs)) fs.writeFileSync(path.join(dir, name), body);
  fs.mkdirSync(path.join(dir, 'extension-catalog'));
  fs.copyFileSync(path.join(root,'market/mcp/index.json'), path.join(dir,'extension-catalog/mcp.json'));
  const files = fs.readdirSync(json).filter(x=>x.endsWith('.java')).map(x=>path.join(json,x));
  execFileSync('javac', ['--release','8','-Xlint:-options','-encoding','UTF-8','-d','.',...files,...Object.keys(stubs),
    path.join(ui,'McpTemplate.java'),path.join(ui,'ExtensionLibrary.java')], {cwd:dir,stdio:'inherit',timeout:30000});
  const line=execFileSync('java',['-cp','.', 'com.whaleonebot.ui.Check'],{cwd:dir,encoding:'utf8',timeout:10000});
  assert.match(line,/curated=4 disabled copies/);
});
