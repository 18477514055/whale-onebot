import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ui = fileURLToPath(new URL('../android/app/src/com/whaleonebot/ui/', import.meta.url));
const source = name => readFileSync(join(ui, name + '.java'), 'utf8');
const panel = source('BotConfigScreen'), group = source('PerGroupScreen'), priv = source('PrivateChatScreen');
function between(text, start, end) {
  const a = text.indexOf(start), b = text.indexOf(end, a + 1);
  assert.ok(a >= 0 && b > a, `missing Java fixture boundary: ${start} .. ${end}`);
  return text.slice(a, b);
}

test('Android 搜索、专页和平台路由均接线，返回保留私聊草稿', () => {
  const routes = between(source('BotConfigSchema'), 'enum Destination', 'final int icon;');
  const names = [...routes.matchAll(/\b([A-Z]+)\(IconView\./g)].map(m => m[1]);
  assert.ok(names.length >= 20);
  for (const name of names) assert.match(panel, new RegExp(`case ${name}: [^;]+; break;`));
  for (const call of ['pushBotPlatforms(bot)', 'pushBotStart(bot)', 'pushBiliAccounts(bot, "config")',
    'pushDouyinPlatform(bot, "config")', 'pushNativeManage("skills")', 'pushPlugins()', 'pushNativeManage("mcp")'])
    assert.ok(panel.includes(`shell.${call}`), call);
  assert.doesNotMatch(panel, /expertExpanded|hits\s*<=\s*25/);
  assert.match(panel, /resultPage \+ step/);
  assert.match(panel, /findViewWithTag\(hit.field.path\)/);
  assert.match(panel, /prepare\(base, draft, previous, host.loadConfigJson\(\)/);
  assert.match(panel, /prepare\(base, draft, previous, main.loadWizardConfig\(bot, peer\)/);
  assert.match(panel, /targetMatches\(\) && host.saveConfigJson/);
  assert.match(panel, /history.get\(screen.shell\) != previous/);
  assert.match(panel, /保存这些改动？/);
  assert.match(panel, /撤销上次保存？/);
  assert.match(panel, /conflictingAliases\(base, draft\)/);
  assert.match(priv, /if \(hasUnsavedChanges\(\)\) whitelistLabel/);
  assert.doesNotMatch(source('AppShell'), /kind != P_PRIVATE_CHAT/);
});

test('JVM 执行实际字段检索、通用页与两专页保存逻辑：跨页保值、冲突阻断及无关字段不迁移', t => {
  const tmp = fileURLToPath(new URL('../.tmp/b3a6-ed/', import.meta.url));
  mkdirSync(tmp, { recursive: true });
  const dir = mkdtempSync(join(tmp, 'fields-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'Fields.java');
  const config = {
    privateChat: {enabled: false, replyMode: 'keyword', directWakeDelayMs: 300, cooldownSec: 5, maxBubbles: 3,
      proactiveEnabled: false, autoReadReceipt: true, other: { untouched: 17 }},
    groupDefaults: {replySliderPos: 8, randomPercent: 9, proactiveEnabled: false},
    store: {unifiedTier: true, randomPercent: 43, groupSliderPos: {'1': 5.5, '2': 16}},
    conversation: {mode: 'legacy', unifiedMode: false, groupPokeCooldownSec: {'1': 0}},
    memoryPerChat: {'group:1': {extra: true}}, personaPerChat: {'group:1': {templateId: 'custom', extra: 7}},
    allow: {groups: ['1','2'], private: []}, allowAllWhenEmpty: false, deny: {groups: ['2']},
  };
  // Compile actual UI-independent method bodies. Only widgets, modal confirmation and storage are fakes.
  writeFileSync(file, `package com.whaleonebot.ui;
import java.util.*;
import static com.whaleonebot.ui.BotConfigJson.*;
class IconView {static final int CHECK=1,CHAT=2,DOT=3,BOX=4,IMAGE=5,TUNE=6,MUSIC=7,PLAY=8,TV=9,WIZARD=10,GLOBE=11,SHIELD=12,PALETTE=13,CPU=14,POWER=15;}
class ModelsScreen {static class U {${between(source('ModelsScreen'), 'static String s(Object v)', 'static String roleLabel')}}}
class BotConfigMap {${between(source('BotConfigMap'), 'public static String jsonNumberOrNull', 'private void fire()')}}
class Fields {
    static String latest = ${JSON.stringify(JSON.stringify(config))};
    static int writes;
    static String message;
    static class Box { String text; Box(int n){text=""+n;} String getText(){return text;} }
    static class Session {
        String bot="one", peer="local";
        Host host=new Host(); Receipt last;
        ${between(panel,'private static final class Receipt', 'private boolean targetMatches()')}
        ${between(panel,'static String preview(BotConfigJson.Change change)', 'SaveSession(Screen screen, BotConfigHost host)')}
        ${between(panel,'private Runnable prepare(Object base', 'private void commit(Object base')}
        void completed(Object result, Receipt receipt, java.util.function.Consumer<Object> done){last=receipt;done.accept(result);}
    }
    static class Host {
        Host saves=this, cfg=this;
        Host host(){return this;}
        void render(){} void renderPage(){}
        void toast(String m){message=m;}
        boolean botRunning(){return false;}
        void save(Object base,Object draft,java.util.function.Consumer<Object> done){
            Object result=mergeEdits(base,draft,latest); latest=write(result); writes++; done.accept(result);
        }
    }
    static class Generic extends Host {
        Object data=parse(latest); boolean loaded=true;
        Map<String,Pending> pending=new LinkedHashMap<>();
        ${between(panel,'private static final class Pending','private void afterEdit')}
        ${between(panel,'private String displayOf(', '/** 三个编辑页共用')}
        void edit(String path,String value){Pending p=new Pending(); p.text=value; pending.put(path,p);}
    }
    static class Private extends Host {
        ${between(priv,'private Map<String, Object> initial;', 'private LinearLayout body;')}
        Box cooldownInput, maxMsgsInput;
        ${between(priv, 'private void loadForm', 'private void render()')}
        ${between(priv, 'private Map<String, Object> form()', '@Override boolean hasUnsavedChanges()')}
        ${priv.slice(priv.indexOf('private void save()'),priv.lastIndexOf('}'))}
    }
    static class Group extends Host {
        ${between(group,'private Map<String, Object> initial;', 'private ScrollView pageScroll;')}
        ${between(group,'private void loadForm','private void render()')}
        ${between(group,'private Map<String, Object> form()', 'private boolean changed(')}
        ${between(group,'private void save()', 'private String findPersonaText(')}
        String findPersonaText(String value){return value;}
        ${between(group,'private static void setObjectKey(', 'private LinearLayout.LayoutParams marginTop(')}
    }
    static void check(boolean ok,String msg){if(!ok)throw new AssertionError(msg);}
    static void eq(String path,String expected){check(String.valueOf(get(parse(latest),path)).equals(expected),path);}
    static void fails(Runnable r){try{r.run();throw new AssertionError("should reject");}catch(IllegalArgumentException ok){}}
    static List<BotConfigSchema.Hit> search(String text){return BotConfigSchema.search(text,false,BotConfigJson::isSecret);}
    public static void main(String[] args){
        Set<String> fields=new HashSet<>();
        for(BotConfigSchema.Hit h:search("")) if(h.field!=null){
            check(fields.add(h.field.path),"duplicate");
            check(search(h.field.path).stream().anyMatch(x->x.field==h.field),"not searchable: "+h.field.path);
        }
        check(fields.size()==422 && BotConfigSchema.totalFieldCount()==422,"count");
        check(BotConfigSchema.search("",true,BotConfigJson::isSecret).size()==68,"quick actions");
        check(search("回复与发送").stream().filter(h->h.field!=null).count()==109,"full long group");
        check(search("会话放行").stream().anyMatch(h->h.field!=null),"section");
        check(search("groupDefaults.replySliderPos").stream().anyMatch(h->h.field!=null && h.field.path.equals("groupDefaults.randomPercent")),"old path");
        for(String term:new String[]{"WEB 搜索","api.temperature","私聊设置","B站 私信","B站配置","抖音权限","QQ 平台","技能","MCP","插件市场"})
            check(search(term).stream().anyMatch(h->h.destination!=null),term);
        for(String term:new String[]{"workingMemory.secret","workingMemory.groupMaxTokens.child","workingMemory.apiKey","workingMemory.NOTTokens","onebot.token","x.password"})check(isSecret(term),term);
        Generic general=new Generic();
        for(String path:new String[]{"sticker.encourage","sticker.kaomojiEncourage"}){
            BotConfigSchema.Field field=general.fieldByPath(path);
            check("2".equals(general.displayOf(field)) && !has(general.data,path),"old config display only: "+path);
            Generic.Pending zero=new Generic.Pending(); zero.text="0";
            Object saved=general.jsonOf(field,zero);
            check(saved instanceof Num && numOf(saved)==0,"numeric zero: "+path);
        }
        general.edit("workingMemory.groupMaxTokens","900"); general.edit("workingMemory.privateMaxTokens","1100");
        Private p=new Private(); p.loadForm(parse(latest));
        check(!p.enabled && p.replyCooldownSec==5 && p.maxMessagesPerRun==3,"private load");
        p.cooldownInput=new Box(5); p.maxMsgsInput=new Box(3); p.save(); check(writes==0,"no-op");
        Object byPicker=parse(latest); set(byPicker,"allow.private",Arrays.asList("7")); latest=write(byPicker);
        p.allowVoice=false; p.save();
        check(writes==1 && !has(parse(latest),"privateChat.replyCooldownSec") && !has(parse(latest),"privateChat.personaId"),"no hidden defaults");
        p.cooldownInput=new Box(8); p.maxMsgsInput=new Box(4); p.save();
        general.doSave(); check(writes==3,"cross save");
        eq("workingMemory.groupMaxTokens","900"); eq("workingMemory.privateMaxTokens","1100");
        eq("allow.private","[7]"); eq("privateChat.allowVoice","false"); eq("privateChat.enabled","false"); eq("privateChat.replyMode","keyword");
        eq("privateChat.cooldownSec","8"); eq("privateChat.replyCooldownSec","8"); eq("privateChat.maxMessagesPerRun","4"); eq("privateChat.maxBubbles","4");
        eq("privateChat.directWakeDelayMs","300"); eq("privateChat.other.untouched","17"); eq("privateChat.autoReadReceipt","true");
        Group g=new Group(); g.loadForm(parse(latest)); check(g.globalRandomPercent==9,"canonical wins");
        check(!aliasNotice(g.data,"groupDefaults.randomPercent").isEmpty(),"alias warning");
        g.isolatedMemDraft.put("1",true); g.save(); eq("memoryPerChat.group:1.extra","true"); eq("memoryPerChat.group:1.isolated","true");
        eq("groupDefaults.replySliderPos","8"); eq("groupDefaults.randomPercent","9"); eq("store.groupSliderPos.1","5.5");
        Object updated=parse(latest); set(updated,"store.groupSliderPos.2",23); latest=write(updated);
        g.globalRandomPercent=0; g.overrideDraft.put("1",false); g.save();
        eq("groupDefaults.randomPercent","0"); eq("groupDefaults.replySliderPos","0"); eq("store.groupSliderPos.2","23");
        check(!has(parse(latest),"store.groupSliderPos.1")&&!has(parse(latest),"conversation.groupPokeCooldownSec.1"),"reset");
        eq("store.unifiedTier","true"); eq("store.randomPercent","43"); eq("conversation.mode","legacy"); eq("conversation.unifiedMode","false");
        eq("allowAllWhenEmpty","false"); eq("deny.groups","[2]"); eq("personaPerChat.group:1.extra","7");
        Generic a=new Generic(); a.edit("groupDefaults.randomPercent","27"); a.doSave();
        eq("groupDefaults.randomPercent","27"); eq("groupDefaults.replySliderPos","27");
        int n=writes; g.globalRandomPercent=55; g.save(); check(writes==n && message.contains("冲突"),"same field conflict");
        eq("groupDefaults.randomPercent","27"); check(g.globalRandomPercent==55,"draft kept");
        Object base=parse("{}"), draft=deepCopy(base); setEdited(draft,"privateChat.enabled",true);
        check(has(mergeEdits(base,draft,"{\\\"privateChat\\\":{\\\"other\\\":1}}"),"privateChat.other"),"independent new keys");
        for(String raw:new String[]{null,"","{","null","[]","{\\\"privateChat\\\":null}","{\\\"a\\\":1,\\\"a\\\":2}","{\\\"a\\\":2e}"}) fails(()->mergeEdits(base,draft,raw));
        Generic mapPage=new Generic();
        set(mapPage.data,"store.groupSliderPos.opaque",parse("{}"));
        set(mapPage.data,"store.groupSliderPos.legacy","7");
        Generic.Pending dataMap=new Generic.Pending(); dataMap.map=new LinkedHashMap<>();
        dataMap.map.put("legacy","7"); dataMap.map.put("2","30");
        Object mapOut=mapPage.jsonOf(mapPage.fieldByPath("store.groupSliderPos"),dataMap);
        check(isObject(get(mapOut,"opaque")) && "7".equals(get(mapOut,"legacy")) && numOf(get(mapOut,"2"))==30,"unknown map values retained");
        Object old=parse(latest), edit=deepCopy(old); setEdited(edit,"allow.private",Arrays.asList("9"));
        Object concurrent=deepCopy(old); set(concurrent,"allow.private",Arrays.asList("8"));
        fails(()->mergeEdits(old,edit,write(concurrent)));
        check(write(mergeEdits(old,edit,write(edit))).equals(write(edit)),"same list accepted");
        Object legacy=parse("{}" ); set(legacy,"groupDefaults.replySliderPos",6);
        check(numOf(displayValue(legacy,"groupDefaults.randomPercent"))==6,"legacy fallback");
        Object prior=deepCopy(legacy); set(prior,"groupDefaults.randomPercent",7);
        Object next=deepCopy(prior); setEdited(next,"groupDefaults.randomPercent",6);
        check(!conflictingAliases(prior,next).isEmpty(),"must confirm");
        set(legacy,"groupDefaults.replySliderPos",8); set(legacy,"groupDefaults.randomPercent",7);
        fails(()->mergeEdits(prior,next,write(legacy))); fails(()->syncPresetAliases(next,legacy));
        undoChecks();
        System.out.println("fields="+fields.size()+" replies="+search("回复与发送").size()+" writes="+writes);
    }
    static void undoChecks(){
        Session session=new Session();
        Object base=parse("{}"), draft=deepCopy(base);
        setEdited(draft,"workingMemory.groupMaxTokens",900);
        setEdited(draft,"workingMemory.privateMaxTokens",1100);
        setEdited(draft,"persona.roleText","HIDDEN_PERSONA");
        setEdited(draft,"store.groupSliderPos.123456789",10);
        setEdited(draft,"allow.groups",Arrays.asList("123456789"));
        setEdited(draft,"privateChat.enabled",true);
        Object external=deepCopy(base);
        set(external,"workingMemory.groupMaxTokens",900); // somebody else had already written this
        set(external,"unrelated.value",new Num("1.20"));
        Object[] result={null}; int[] saves={0};
        java.util.function.Predicate<String> writer=json->{saves[0]++;return true;};
        String summary=Session.preview(new Change(base,draft));
        check(summary.contains("群聊工作记忆") && !summary.contains("HIDDEN_PERSONA") && !summary.contains("123456789"),"redacted preview");
        session.prepare(base,draft,null,write(external),writer,x->result[0]=x).run();
        Session.Receipt first=session.last;
        check(first.matches("one","local")&&!first.matches("two","local")&&!first.matches("one","remote"),"target scope");
        check(!first.undo.changes.touches("workingMemory.groupMaxTokens")&&!first.undo.changes.touches("unrelated"),"actual writes only");
        Object later=deepCopy(result[0]);
        set(later,"privateChat.newOption",true); set(later,"store.groupSliderPos.987",20); set(later,"workingMemory.groupMaxTokens",1200);
        Object conflict=deepCopy(later); set(conflict,"store.groupSliderPos.123456789",99);
        try{session.prepare(null,null,first,write(conflict),writer,x->{});throw new AssertionError("expected conflict");}
        catch(IllegalArgumentException ok){check(!ok.getMessage().contains("123456789"),"private conflict");}
        check(saves[0]==1 && session.last==first,"conflict does not write or consume undo");
        session.prepare(null,null,first,write(later),json->false,x->{}).run();
        check(session.last==first,"failed undo may retry");
        session.prepare(null,null,first,write(later),writer,x->result[0]=x).run();
        check(session.last==null && saves[0]==2,"single undo consumed");
        Object reverted=result[0];
        check(!has(reverted,"privateChat.enabled") && !has(reverted,"allow") && !has(reverted,"persona") && !has(reverted,"workingMemory.privateMaxTokens"),"absent parents and leaves");
        check(has(reverted,"privateChat.newOption") && numOf(get(reverted,"store.groupSliderPos.987"))==20 && numOf(get(reverted,"workingMemory.groupMaxTokens"))==1200,"later siblings survive");
        check("1.20".equals(get(reverted,"unrelated.value").toString()),"untouched numeric literal");
        Object old=parse("{}"); set(old,"groupDefaults.replySliderPos",3); set(old,"privateChat.enabled",NULL);
        Object edit=deepCopy(old); setEdited(edit,"groupDefaults.randomPercent",3); setEdited(edit,"privateChat.enabled",true);
        Prepared pending=new Prepared(old,edit,write(old));
        Object changed=deepCopy(pending.result);set(changed,"groupDefaults.replySliderPos",4);
        fails(()->pending.undo.apply(write(changed)));
        check(write(old).equals(write(pending.undo.apply(write(pending.result)))),"restore null, alias absence and unchanged alias");
        Object deleted=parse("{}"); set(deleted,"memoryPerChat.slot.isolated",true);
        Prepared removal=new Prepared(deleted,parse("{}"),write(deleted));
        Object unrelated=parse("{}"); set(unrelated,"memoryPerChat.slot.notes","new");
        Object restored=removal.undo.apply(write(unrelated));
        check(has(restored,"memoryPerChat.slot.isolated") && "new".equals(get(restored,"memoryPerChat.slot.notes")),"recreated sibling");
        set(unrelated,"memoryPerChat.slot.isolated",false); fails(()->removal.undo.apply(write(unrelated)));
        session.prepare(old,edit,null,write(edit),writer,x->{}).run();
        check(saves[0]==2 && session.last==null,"already applied does not claim history");
    }
}`);
  execFileSync('javac', ['-encoding', 'UTF-8', '-d', dir, join(ui, 'BotConfigJson.java'), join(ui, 'BotConfigSchema.java'), file], {stdio:'inherit'});
  const result = execFileSync('java', ['-cp', dir, 'com.whaleonebot.ui.Fields'], {encoding:'utf8'});
  assert.match(result, /fields=422 replies=109 writes=6/);
});
