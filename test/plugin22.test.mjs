import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pluginScope, validatePluginScope } from '../input/agent-app/src/plugins/scope.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const ui = 'android/app/src/com/whaleonebot/ui/';
const dialog = read(ui + 'PluginLoginDialog.java');
const screen = read(ui + 'PluginsScreen.java');

test('18 unique upstream entries match the dated source evidence and local catalogue', () => {
  const rows = file => [...read(file).matchAll(/^\| ([a-z0-9-]+)(?: [★†])? \| ([\d.]+) \| (\d \/ [\d.]+) \| ([ABCD]) \| ([^|]+) \|/gm)]
    .map(m => m.slice(1));
  const expected = rows('docs/2026-12-20-上游控制台与插件对照.md');
  const audit = rows('docs/2026-12-20-插件来源核验.md');
  assert.equal(audit.length, 18);
  assert.equal(new Set(audit.map(r => r[0])).size, 18);
  assert.deepEqual(audit.map(r => r.slice(0, 4)), expected.map(r => r.slice(0, 4)));
  assert.deepEqual([...'ABCD'].map(group => audit.filter(r => r[3] === group).length), [8,8,1,1]);
  const local = JSON.parse(read('market/plugins/index.json')).plugins;
  assert.equal(local.length, 5);
  assert.deepEqual(audit.filter(r => r[4] !== '—').map(r => [r[0],r[4]]).sort(), local.map(p => [p.id,p.version]).sort());
  assert.ok(read(ui + 'PluginLibraryScreen.java').includes(local.find(p => p.id === 'bilibili').sha256));
  assert.match(screen, /!incomplete\(row\)/);
});

test('QQ-only scope, pinned instance, login tool and lifecycle guards are wired to the native screen', () => {
  assert.match(screen, /bili && r\.qq\(\) && usable && on && loginTool/);
  assert.match(screen, /tools\.contains\("login"\)/);
  assert.match(screen, /!RemoteBridge\.isRemote\(\)/);
  assert.match(screen, /BotRegistry\.primary\(\) == bot/);
  assert.match(screen, /pin\(port \+ ":" \+ get\(proof, "runId"\)\)/);
  assert.match(screen, /DashApi\.postLocal\(port,/);
  assert.match(screen, /onViewDetachedFromWindow[\s\S]*?login\.close\(\)/);
  assert.match(dialog, /if \(generation != request\) return;/);
  assert.match(dialog, /removeCallbacksAndMessages\(null\)/);
  assert.match(dialog, /if \(!active\(\)\) \{ close\(\); return; \}/);
  assert.match(dialog, /"done"\.equals\(BotConfigJson\.get\(result, "state"\)\)\) call\("status"\)/);
  assert.doesNotMatch(dialog + screen, /BiliSessionStore|BiliProtocolControl|BiliWebLogin|BiliAuthorizationDialog|BiliRuntime|\.openForSession\(|\/api\/plugins\/secrets|android\.webkit|android\.util\.Log/);
  assert.doesNotMatch(dialog, /\.setText\((?:result|data|raw)|get\(result, "(?:note|account|uname)"\)/);
});

test('scope UI: managed scopes are read-only, host identity is not submitted and stale edits are checked', () => {
  assert.match(screen, /r\.primary && r\.slot\.platform\.equals\(get\(trees\[INSTALLED\], "hostPlatform"\)\)/);
  assert.match(screen, /"\/api\/plugins\/scope"\.equals\(path\) && !primary/);
  assert.match(screen, /account\.equals\(r\.account\(fresh\)\)[\s\S]*?PluginScopeForm\.unchanged\(fresh, id, row\)/);
  assert.match(screen, /unchanged \? r\.request\("\/api\/plugins\/scope", PluginScopeForm\.body\(id, next\)\) : null/);
  assert.match(screen, /if \(before\.equals\(next\)\)/);
  assert.match(screen, /fields\[0\]\.setText\(r\.slot\.platform\); fields\[1\]\.setText\(account\); \}/);
  assert.match(screen, /loginTool && allowed/);
});

test('JVM: round trip actual plugin scope through host validators and preserve omission vs deny all', t => {
  const helper = screen.slice(screen.indexOf('final class PluginScopeForm {'));
  assert.ok(helper.startsWith('final class PluginScopeForm'));
  const variants = [{}, {platforms:[]}, {accountIds:[]}, {chatKeys:[]},
    {platforms:['qq','bilibili'], accountIds:['42','43'], chatKeys:['private:1','group:2']},
    {accountIds:['42'], chatKeys:[]}, {platforms:['qq'], chatKeys:['group:2']}];
  const row = conf => ({id:'bilibili',installed:true,manifest:{version:'1.1.1'},scope:pluginScope({id:'bilibili'}, {bilibili:conf}, 'qq','42')});
  const q = obj => JSON.stringify(JSON.stringify(obj));
  const source = `package com.whaleonebot.ui;
import java.util.*;
import static com.whaleonebot.ui.BotConfigJson.get;
${helper}
class Fixtures {
    static Object json(String s) { return BotConfigJson.parse(s); }
    static void check(boolean ok) { if (!ok) throw new AssertionError(); }
    public static void main(String[] args) {
        for (String raw : new String[]{${variants.map(c=>q(row(c))).join(',')}}) {
            Object row = json(raw);
            Map<String,Object> original = PluginScopeForm.configured(row);
            Map<String,Object> next = new LinkedHashMap<>();
            for (int i=0;i<3;i++) PluginScopeForm.put(next,i,PluginScopeForm.field(original,i));
            check(original.equals(next));
            check(PluginScopeForm.allowed(row)==Boolean.TRUE.equals(get(row,"scope.hostAllowed")));
            if (original.containsValue(Collections.emptyList())) check(PluginScopeForm.values(next).contains("全部拒绝"));
            Map<String,Object> current = new LinkedHashMap<>(); current.put("plugins",Arrays.asList(json(raw)));
            check(PluginScopeForm.unchanged(current,"bilibili",row));
            check(!PluginScopeForm.unchanged(current,"bilibili",json(raw.replace("1.1.1","2.0.0"))));
            check(!PluginScopeForm.unchanged(current,"bilibili",json(${q(row({accountIds:['999']}))})));
            Map<String,Object> receipt = BotConfigJson.asObject(json(raw)); receipt.put("ok",true);
            check(PluginScopeForm.accepted(receipt,"bilibili",next));
            check(!PluginScopeForm.accepted(receipt,"other",next));
            System.out.println(PluginScopeForm.body("bilibili",next).replace("\\n",""));
            for(int i=0;i<3;i++) PluginScopeForm.put(next,i,PluginScopeForm.INHERIT);
            check(next.isEmpty());
        }
        for (String bad : new String[]{"", "group:1,", "*", "private:", "qq:1", "group:1,,private:2"}) {
            try { PluginScopeForm.put(new LinkedHashMap<>(),2,bad); throw new AssertionError(); } catch(IllegalArgumentException expected){}
        }
        Map<String,Object> edit = new LinkedHashMap<>();
        PluginScopeForm.put(edit,2,"private:2，group:1\\nprivate:2");
        check(edit.get("chatKeys").equals(Arrays.asList("private:2","group:1")));
        ${[null,{unknown:[]},{chatKeys:['*']},{platforms:[1]}].map(configured=>`check(PluginScopeForm.configured(json(${q({scope:{configured,hostAllowed:false}})}))==null);`).join('\n')}
    }
}`;
  const output = runJava(t, source).trim().split(/\r?\n/).map(line=>JSON.parse(line));
  assert.deepEqual(output, variants.map(scope => ({id:'bilibili',scope})));
  for (const item of output) assert.deepEqual(validatePluginScope(item.scope), item.scope);
});

function runJava(t, source) {
  const tmp = path.join(root, '.tmp/b3a6-plugins');
  fs.mkdirSync(tmp, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tmp, 'jvm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'Fixtures.java');
  fs.writeFileSync(file, source);
  for (const [cmd,args] of [
    ['javac',['--release','8','-Xlint:-options','-encoding','UTF-8','-d',dir,ui+'BotConfigJson.java',file]],
    ['java',['-cp',dir,'com.whaleonebot.ui.Fixtures']]
  ]) {
    const r = spawnSync(cmd,args,{cwd:root,encoding:'utf8'});
    assert.equal(r.status,0,r.stderr || String(r.error));
    if (cmd === 'java') return r.stdout;
  }
}

test('JVM: parse actual Java protocol helpers with isolated account proofs, scans, expiry and hostile SVG', t => {
  // Only the SDK-independent class from the production translation unit, not a JS reimplementation.
  const protocol = dialog.slice(dialog.indexOf('final class PluginLoginProtocol {'));
  assert.ok(protocol.startsWith('final class PluginLoginProtocol'));
  const source = `package com.whaleonebot.ui;
import java.util.*;
import java.util.regex.*;
import java.nio.charset.StandardCharsets;
${protocol}
class Fixtures {
    static Object json(String s) { return BotConfigJson.parse(s); }
    static void check(boolean ok) { if (!ok) throw new AssertionError(); }
    static void message(String action, String fixture, String expected) {
        String text = PluginLoginProtocol.message(action, json(fixture));
        check(text.contains(expected) && !text.contains("SENTINEL"));
    }
    static boolean[][] qr(String svg) {
        Map<String,Object> r = new HashMap<>(); r.put("ok", true); r.put("channel", "console");
        r.put("qrcodeDataUrl", "data:image/svg+xml;base64," + Base64.getEncoder().encodeToString(svg.getBytes(StandardCharsets.US_ASCII)));
        return PluginLoginProtocol.modules(r);
    }
    static int port(String proof, String live, long now) {
        return PluginLoginProtocol.bindingPort(json(proof), json(live), "bot-a", "slot-a", "qq", "42", now);
    }
    public static void main(String[] args) {
        for (String action : new String[]{"status","start","poll","logout"}) {
            Object req = json(PluginLoginProtocol.body(action));
            check(BotConfigJson.get(req,"id").equals("bilibili") && BotConfigJson.get(req,"tool").equals("login"));
            check(BotConfigJson.get(req,"args.channel").equals("console") && BotConfigJson.get(req,"args.action").equals(action));
            check(BotConfigJson.asObject(BotConfigJson.get(req,"args")).size()==2);
        }
        try { PluginLoginProtocol.body("write"); throw new AssertionError(); } catch (IllegalArgumentException expected) {}
        String live = ${JSON.stringify(JSON.stringify({bindings:[{id:'slot-a',platform:'qq',accountId:'42',state:'verified'}]}))};
        String proof = ${JSON.stringify(JSON.stringify({botId:'bot-a',runId:'a'.repeat(32),updatedAt:1000,bindings:[{id:'slot-b',platform:'bilibili',selfId:'42',state:'verified',consolePort:2002},{id:'slot-a',platform:'qq',selfId:'42',state:'verified',consolePort:2001}]}))};
        check(port(proof,live,1001)==2001);
        for (String wrong : new String[]{proof.replace("bot-a","bot-b"),proof.replace("slot-a","slot-b"),proof.replace("qq","bilibili"),proof.replace("42","43"),proof.replace("2001","0"),proof.replace("2001","65536"),proof.replace("verified","starting"),proof.replace("runId","missing")}) check(port(wrong,live,1001)==0);
        check(port(proof,live,31000)==0 && port(proof,live,999)==0 && port(proof,live.replace("42","43"),1001)==0);
        ${['waiting','scanned','unverified','done','unknown','expired'].map(state => `check(PluginLoginProtocol.pending("poll",json(${JSON.stringify(JSON.stringify({ok:true,state}))}))==${['waiting','scanned'].includes(state)});`).join('\n')}
        ${[
          ['poll',{ok:true,state:'unverified',note:'SENTINEL'},'尚未核验'],
          ['poll',{ok:true,state:'done'},'复核'],
          ['poll',{ok:true},'未知'],
          ['poll',{ok:false,error:'过期 SENTINEL'},'过期'],
          ['status',{ok:true,apiOk:true,login:true,mid:'42',uname:'SENTINEL'},'UID 42'],
          ['status',{ok:true,apiOk:true,login:true,mid:'42',owner:{matches:false}},'不符'],
          ['status',{ok:true,apiOk:true,login:true,mid:'SENTINEL'},'未能核实'],
          ['status',{ok:true,apiOk:false,login:true,mid:'42'},'无法在线核验'],
          ['status',{ok:true,apiOk:true,login:false,configured:{sessdata:true}},'失效'],
          ['status',{ok:true,apiOk:true,login:false},'未登录'],
          ['status',{ok:false,code:'E_DOWN'},'启动失败'],
          ['logout',{ok:false,error:'SENTINEL'},'未能确认'],
          ['logout',{ok:true},'已注销'],
        ].map(([action,r,expected]) => `message("${action}",${JSON.stringify(JSON.stringify(r))},"${expected}");`).join('\n')}
        String svg = ${JSON.stringify('<svg xmlns="http://www.w3.org/2000/svg" width="150" height="150" viewBox="0 0 150 150" shape-rendering="crispEdges"><rect width="150" height="150" fill="#fff"/><g fill="#111">')};
        for (int y=2;y<23;y++) for(int x=2;x<23;x++) if ((x+y)%2==0) svg += "<rect x='"+x*6+"' y='"+y*6+"' width='6' height='6'/>";
        svg = (svg + "</g></svg>").replace((char)39,(char)34);
        boolean[][] dots=qr(svg);
        check(dots.length==25 && dots[2][2] && !dots[2][3] && !dots[0][0]);
        check(qr(svg.replace("</g>","<script/></g>"))==null && qr(svg.replace("150","9999"))==null && qr(svg.replace("12","13"))==null);
        check(PluginLoginProtocol.modules(json(${JSON.stringify(JSON.stringify({ok:true,channel:'console',qrcodeDataUrl:'https://invalid.test/'}))}))==null);
    }
}`;
  runJava(t, source);
});
