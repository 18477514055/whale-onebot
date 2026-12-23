import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const ui = path.join(root, 'android/app/src/com/whaleonebot/ui');
const src = name => fs.readFileSync(path.join(ui, name + '.java'), 'utf8');
const screen = src('SkillLibraryScreen');
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android/Sdk'));
const sources = sdk && path.join(sdk, 'sources');
const jsonDir = sources && fs.existsSync(sources) && fs.readdirSync(sources).sort().reverse().map(s => path.join(sources, s, 'org/json')).find(d => fs.existsSync(path.join(d, 'JSONObject.java')));

test('本机技能库独立于默认机器人，挑选逐项重验，MCP 不回退或重写整份配置', () => {
  assert.doesNotMatch(screen, /currentBotId|DashApi\.|loadConfigJson|saveConfigJson|\/api\//);
  for (const s of ['ExtensionLibrary.put(', 'ExtensionLibrary.remove(', 'ExtensionLibrary.catalog(', 'ExtensionLibrary.list(', 'NativeManageScreen.pickSkillDocument(this', 'SHA-256', '确认替换']) assert.ok(screen.includes(s), s);
  const robot = src('NativeManageScreen');
  const selection = robot.slice(robot.indexOf('private boolean sameLocalBot()'), robot.indexOf('private void renderSkills()'));
  for (const s of ['SkillLibraryScreen.local()', 'shell.pushExtensionLibrary(mode)', 'SkillLibraryEntry.selected(', 'McpTemplate.selected(', 'currentRow(row)', '"digest"', '"/api/mcp/select"', '"/api/skills/import/preview"', '"/api/skills/import/install"', '"scopeId"', '"botId"', '"confirm", true', 'Boolean.FALSE.equals(saved.get("enabled"))', 'preview.get("updated")']) assert.ok(selection.includes(s), s);
  assert.doesNotMatch(selection, /updateMcpConfig|saveConfigJson|\/api\/config|\/api\/mcp\/test|DashApi\.post\(/);
  assert.equal((robot.match(/libraryButtons\(top\)/g) || []).length, 2);
  assert.ok(robot.includes('((SkillLibraryScreen)source).previewFiles(files)'));
});

test('离线 JVM：真实三项内置包核验、设备库新增/更新/选择/删除及跨实例凭据隔离', {skip: !jsonDir}, t => {
  const tmp = path.join(root, '.tmp/b3a6-sk'); fs.mkdirSync(tmp, {recursive:true});
  const dir = fs.mkdtempSync(path.join(tmp, 'lib-test-')); t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const files = {
    'UnsupportedAppUsage.java': 'package android.compat.annotation; public @interface UnsupportedAppUsage {}',
    'SystemApi.java': 'package android.annotation; public @interface SystemApi { enum Client {MODULE_LIBRARIES} Client client(); }',
    'NonNull.java': 'package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface NonNull {}',
    'Nullable.java': 'package libcore.util; @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) public @interface Nullable {}',
    'Context.java': 'package android.content; import java.io.*; public class Context {public File getFilesDir(){return new File("device");} public Context getAssets(){return this;} public InputStream open(String name)throws IOException{throw new IOException();}}',
    'RemoteBridge.java': 'package com.whaleonebot.ui; class RemoteBridge {static boolean remote; static boolean isRemote(){return remote;}} class BotRegistry {static boolean isRemoteMode(){return false;}}',
    'SkillLibraryEntry.java': 'package com.whaleonebot.ui; import org.json.*;import java.util.*;import java.util.regex.*;import java.nio.charset.StandardCharsets;import java.io.*;\n'+screen.slice(screen.indexOf('final class SkillLibraryEntry {')),
    'LibraryProbe.java':String.raw`package com.whaleonebot.ui;
import java.io.*;
import java.nio.file.*;
import java.util.*;
import org.json.*;
public class LibraryProbe {
  interface Check { void run() throws Exception; }
  static void rejects(Check c) throws Exception { try { c.run(); throw new AssertionError("must reject"); } catch (Exception expected) {} }
  public static void main(String[] args) throws Exception {
    Path root=Paths.get(args[0]);
    JSONArray index=new JSONObject(new String(Files.readAllBytes(root.resolve("index.json")),"UTF-8")).getJSONArray("skills");
    android.content.Context c=new android.content.Context();
    String kind="skills";
    assert ExtensionLibrary.list(c,kind).isEmpty();
    for(int i=0;i<index.length();i++) {
      JSONObject item=index.getJSONObject(i);
      SkillLibraryEntry e=SkillLibraryEntry.catalog(item,name->Files.newInputStream(root.resolve("packs").resolve(name)));
      assert e.id.equals(item.getString("id"));
      rejects(()->SkillLibraryEntry.catalog(item,name->new ByteArrayInputStream(new byte[]{1})));
      ExtensionLibrary.put(c,kind,e.id,e.name,e.description,e.payload(),"");
      JSONObject row=ExtensionLibrary.list(c,kind).get(i);
      assert SkillLibraryEntry.selected(row).files.equals(e.files);
      assert SkillLibraryEntry.fromText(e.payload().toString()).fingerprint.equals(e.fingerprint);
      rejects(()->ExtensionLibrary.put(c,kind,e.id,e.name,e.description,e.payload(),""));
      rejects(()->SkillLibraryEntry.selected(new JSONObject(row.toString()).put("id","wrong-id")));
    }
    assert ExtensionLibrary.list(c,kind).size()==index.length();
    SkillLibraryEntry md=SkillLibraryEntry.fromText("---\nname: news-check\n---\n# 来源核验");
    assert md.id.equals("news-check") && md.files.size()==1;
    SkillLibraryEntry plain=SkillLibraryEntry.fromText("# 来源核验");
    assert plain.id.startsWith("md-");
    ExtensionLibrary.put(c,kind,md.id,md.name,md.description,md.payload(),"");
    JSONObject old=ExtensionLibrary.list(c,kind).get(index.length());
    SkillLibraryEntry newer=SkillLibraryEntry.fromText("---\nname: news-check\n---\n# 新内容");
    ExtensionLibrary.put(c,kind,md.id,md.name,md.description,newer.payload(),old.getString("digest"));
    rejects(()->ExtensionLibrary.remove(c,kind,md.id,old.getString("digest")));
    JSONObject fresh=ExtensionLibrary.list(c,kind).get(index.length());
    assert SkillLibraryEntry.selected(fresh).fingerprint.equals(newer.fingerprint);
    ExtensionLibrary.remove(c,kind,md.id,fresh.getString("digest"));
    assert ExtensionLibrary.list(c,kind).size()==index.length();
    rejects(()->SkillLibraryEntry.fromText("token: redacted-example"));
    rejects(()->SkillLibraryEntry.fromText("---\nscripts: foo\n---\ntext"));
    rejects(()->SkillLibraryEntry.fromText("{\"files\":{\"SKILL.md\":\"x\",\"cmd.js\":\"no\"}}"));
    rejects(()->SkillLibraryEntry.fromText("{\"files\":{\"SKILL.md\":\"ok\"},\"perChat\":{}}"));
    rejects(()->SkillLibraryEntry.fromText("{\"files\":{\"SKILL.md\":\"ok\",\"SKILL.md\":\"duplicate\"}}"));
    rejects(()->SkillLibraryEntry.fromText("{\"files\":{\"SKILL.md\":\"ok\",\"skill.json\":\"{\\\"id\\\":\\\"hi\\\",\\\"name\\\":\\\"ok\\\",\\\"quarantined\\\":true}\"}}"));
    RemoteBridge.remote=true;
    rejects(()->ExtensionLibrary.list(c,kind));
    rejects(()->ExtensionLibrary.put(c,kind,md.id,md.name,md.description,md.payload(),""));
    System.out.print("library OK "+index.length());
  }
}`
  };
  for (const [name, value] of Object.entries(files)) fs.writeFileSync(path.join(dir,name),value);
  const json = fs.readdirSync(jsonDir).filter(s=>s.endsWith('.java')).map(s=>path.join(jsonDir,s));
  const opts = {cwd:dir, encoding:'utf8',timeout:30000};
  execFileSync('javac', ['--release','8','-Xlint:-options','-encoding','UTF-8','-d','.',...json,...Object.keys(files),...['ExtensionLibrary','SkillArchive','BotConfigJson','McpTemplate'].map(s=>path.join(ui,s+'.java'))],opts);
  const report=execFileSync('java',['-ea','-cp','.','com.whaleonebot.ui.LibraryProbe',path.join(root,'market/skills')],opts);
  assert.match(report,/library OK [3-9]\d*/); console.log(report);
});
