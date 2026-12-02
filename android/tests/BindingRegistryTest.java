package com.whaleonebot.ui;

import java.nio.file.*;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

/** javac --release 8 -d .tmp/binding-javac Bot{Registry,Store}.java BindingRegistryTest.java; java ... */
public final class BindingRegistryTest {
    private static int checks;
    static void check(boolean result,String what){if(!result)throw new AssertionError(what);checks++;}
    static BotRegistry.Binding row(String id,String p,String n,String mode){int port="b2".equals(id)?15002:"b3".equals(id)?15004:15000;return new BotRegistry.Binding(id,p,n,mode,"http://127.0.0.1:"+port,"ws://127.0.0.1:"+(port+1));}
    public static void main(String[] args) throws Exception {
        Path tmp=Files.createTempDirectory(Paths.get(".tmp"),"binding-registry-");Path file=tmp.resolve("bots.json");
        String old="{\"schemaVersion\":1,\"bots\":[{\"id\":\"whale-1\",\"name\":\"Local\",\"platforms\":[\"qq\"]}]}";
        Files.write(file,old.getBytes(StandardCharsets.UTF_8));BotRegistry.init(tmp.toFile());
        BotRegistry.Bot a=BotRegistry.primary();check(BotRegistry.legacyQQ(a),"legacy QQ retained");
        BotRegistry.Binding legacy=a.bindings.get(0);check(legacy.accountId.isEmpty() && legacy.label().contains("本机账号") && legacy.detail().contains("本机协议端") && !legacy.detail().contains("已连接"),"implicit QQ is local not unconfigured or automatically connected");
        check(new String(Files.readAllBytes(file),StandardCharsets.UTF_8).equals(old),"read doesn't overwrite legacy");
        BotRegistry.Binding companion=new BotRegistry.Binding("b-companion","bilibili","11000","shared","","","12000");
        check(BotRegistry.changeBinding(a,null,companion)==null && BotRegistry.legacyQQ(a),"add Bili without converting legacy QQ");
        check(a.bindings.get(0)==legacy && a.bindings.get(1).hostedBili(),"same robot, old row untouched");
        BotRegistry.init(tmp.toFile());a=BotRegistry.primary();legacy=a.bindings.get(0);companion=a.bindings.get(1);
        int[] saves={0};BotRegistry.NewSession vault=new BotRegistry.NewSession(){public void save(){saves[0]++;}public void discard(){throw new AssertionError();}};
        check("already_bound".equals(BotRegistry.enrollBili(a.id,"fresh",true,"11000",vault))&&saves[0]==0,"no credential overwrite on duplicate account");
        check("slot_changed".equals(BotRegistry.enrollBili(a.id,companion.id,false,"11001",vault))&&saves[0]==0,"no replacement of existing account");
        check(BotRegistry.enrollBili(a.id,"fresh",true,"11001",vault)==null&&saves[0]==1,"verified second account on same robot");
        check(a.bindings.get(1)==companion&&a.bindings.get(2).peerId.isEmpty(),"existing slot untouched, no DM consent on enrollment");
        check(BotRegistry.changeBinding(a,a.bindings.get(2),null)==null,"remove only test enrollment");
        check(companion.peerId.equals("12000")&&BotRegistry.legacyQQ(a),"consented peer / QQ survive restart");
        check(!BiliPlatformState.verified("approved","11000","11000")&&!BiliPlatformState.verified("verified","11000","12000"),"approval alone / wrong self not online");
        check(BiliPlatformState.verified("verified","11000","11000"),"current verified identity accepted");
        check(BiliPlatformState.useSaved(true,"stopped"),"stop preserves saved fast login");
        check(!BiliPlatformState.useSaved(false,"stopped"),"missing session requires operator authorization");
        check(!BiliPlatformState.useSaved(true,"reauth_required") && !BiliPlatformState.useSaved(true,"identity_mismatch"),"expired or changed identity cannot resume");
        check(BiliPlatformState.useSaved(true,"network_error") && !BiliPlatformState.label("network_error","11000","").equals(BiliPlatformState.label("reauth_required","11000","")),"network failure does not expire credential");
        check(BotRegistry.changeBinding(a,companion,null)==null && BotRegistry.legacyQQ(a),"remove Bili without removing legacy QQ");
        BotRegistry.Binding first=row(legacy.id,"qq","10001","shared"),second=row("b2","bilibili","10002","isolated"),third=row("b3","qq","10003","shared");
        check(BotRegistry.changeBinding(a,legacy,first)==null,"upgrade legacy");
        check(!BotRegistry.legacyQQ(a),"configured identity not legacy");check(BotRegistry.changeBinding(a,null,second)==null,"cross platform");
        check(BotRegistry.changeBinding(a,null,third)==null,"second same-platform account");
        CoreInventoryTest.provision(tmp,"core-second","1.0");
        BotRegistry.Bot b=BotRegistry.createOnCore("core-second","Second","",Arrays.asList("qq"));
        check(b.bindings.get(0).memoryMode.equals("shared"),"default shared");
        check(BotRegistry.changeBinding(b,b.bindings.get(0),first)!=null,"cannot double-route platform identity");
        check(BotRegistry.forPlatform("qq").size()==2 && BotRegistry.forPlatform("bilibili").size()==1,"many-to-many one card per identity");
        check(!BotRegistry.endpoint("ws://user@127.0.0.1:15000","ws") && !BotRegistry.endpoint("ws://127.0.0.1:15000?token=x","ws") && !BotRegistry.endpoint("http://example.org:80","http"),"credentials and external rejected");
        check(!BotRegistry.endpoint("ws://127.0.0.1:15001/path","ws") && !BotRegistry.endpoint("http://127.0.0.1:80","http"),"unsupported URLs rejected before save");
        check(BotRegistry.changeBinding(a,null,row("big","qq","9007199254740992","shared"))!=null,"unsafe JS integer cannot be routed");
        check(BotRegistry.changeBinding(a,null,row("conflict","qq","10199","shared"))!=null,"listener port cannot be reused");
        check(!BindingPresentation.connected(first,"running",first.id,"qq","10001","starting"),"worker not connected");
        check(!BindingPresentation.connected(first,"stale",first.id,"qq","10001","verified"),"stale proof");
        check(!BindingPresentation.connected(first,"running",first.id,"qq","10002","verified"),"different account");
        check(!BindingPresentation.connected(first,"running",first.id,"bilibili","10001","verified"),"different platform");
        check(BindingPresentation.connected(first,"running",first.id,"qq","10001","verified"),"matching live identity");
        check(BindingPresentation.connected(first,"partial",first.id,"qq","10001","verified"),"verified sibling survives partial state");
        check(!BindingPresentation.connected(first,"partial","other","qq","10001","verified"),"partial cannot borrow sibling proof");
        check(!BindingPresentation.connected(first,"partial",first.id,"qq","10002","verified"),"partial cannot borrow account proof");
        check(!BindingPresentation.connected(first,"partial",first.id,"bilibili","10001","verified"),"partial cannot borrow platform proof");
        check(!BindingPresentation.connected(first,"partial",first.id,"qq","10001","starting"),"partial process is not proof");
        check(!BindingPresentation.connected(first,"waiting",first.id,"qq","10001","verified"),"waiting cannot claim verified");
        BotRegistry.report("qq",true,"10001");check(!a.running && !b.running,"legacy status never fanned out");
        BotRegistry.init(tmp.toFile());a=BotRegistry.get("whale-1");check(a.bindings.size()==3 && a.platforms.size()==2,"durable restart");
        second=a.bindings.get(1);check(second.id.equals("b2") && second.accountId.equals("10002") && second.detail().contains("独立"),"stable identity and scope");
        BotRegistry.Binding replacement=row("b2","bilibili","10002","shared");check(BotRegistry.changeBinding(a,second,replacement)==null,"edit sharing");
        check(BotRegistry.changeBinding(a,replacement,null)==null && BotRegistry.forPlatform("bilibili").isEmpty(),"remove last account on platform");
        BotRegistry.init(tmp.toFile());check(BotRegistry.get("whale-1").bindings.size()==2,"removal durable");
        BotRegistry.Bot builtin=BotRegistry.get("whale-1");check(RuntimeSurfaces.builtin(builtin),"builtin native panels");
        check(ModulePlan.needs(builtin).equals(Arrays.asList("core","qq")),"only bound plugin needed");
        check(BotRegistry.changeBinding(builtin,null,companion)==null && ModulePlan.needs(builtin).equals(Arrays.asList("core","qq","bilibili")),"add companion adds module");
        BotRegistry.importDescriptor(CoreInventoryTest.descriptor("custom-two"));
        BotRegistry.Bot custom=BotRegistry.createOnCore("custom-two","Custom","",Arrays.asList("qq","bilibili"));
        check(!RuntimeSurfaces.builtin(custom) && ModulePlan.needs(custom).isEmpty() && custom.runtimeUi.isEmpty(),"custom empty panels no modules");
        check(RuntimeUiLink.parse("qq","Console","javascript:alert(1)")==null && RuntimeUiLink.parse("qq","Console","https://127.0.0.1/abc")==null && RuntimeUiLink.parse("qq","Console","https://example.org/?secret=1")==null,"reject unsafe handoffs");
        RuntimeUiLink good=RuntimeUiLink.parse("qq","外部控制台","https://bot.example.org/panel");check(good!=null && BotRegistry.changeLink(custom,null,good),"operator opts in link");
        String cid=custom.id;BotRegistry.init(tmp.toFile());custom=BotRegistry.get(cid);check(custom.runtimeUi.size()==1 && custom.runtimeUi.get(0).platform.equals("qq"),"handoff persists in its platform only");
        check(BotRegistry.changeLink(custom,custom.runtimeUi.get(0),null),"operator removes handoff");
        check(ModulePlan.describe(tmp.toFile(),builtin).contains("待提供安装包"),"no source no fake download");
        // Force the registry commit (not the vault save) to fail in this private fixture.
        CoreInventoryTest.provision(tmp,"core-login","1.0");
        BotRegistry.Bot pending=BotRegistry.createOnCore("core-login","Login","",Arrays.asList("bilibili"));
        String slot=pending.bindings.get(0).id, robot=pending.id;
        byte[] original=Files.readAllBytes(file);Path held=tmp.resolve("before-login.json");
        Files.move(file,held);Files.createDirectory(file);Files.createFile(file.resolve("keep"));
        int[] vaultOps={0,0}; BotRegistry.NewSession staged=new BotRegistry.NewSession(){
            public void save(){vaultOps[0]++;} public void discard(){vaultOps[1]++;}
        };
        try{
            check("binding_save_failed".equals(BotRegistry.enrollBili(robot,slot,false,"22001",staged)),"registry commit failure surfaced");
            check(vaultOps[0]==1&&vaultOps[1]==1,"only newly staged session discarded");
            check(!BotRegistry.platformEnabled(robot,"bilibili")&&pending.bindings.size()==1&&pending.bindings.get(0).accountId.isEmpty(),"failed first login leaves platform off and original empty slot");
        }finally{Files.delete(file.resolve("keep"));Files.delete(file);Files.move(held,file);}
        BotRegistry.init(tmp.toFile());check(Arrays.equals(original,Files.readAllBytes(file))&&!BotRegistry.platformEnabled(robot,"bilibili"),"restart retains pre-login state");
        check(BotRegistry.enrollBili(robot,slot,false,"22001",staged)==null,"explicit retry commits verified enrollment");
        BotRegistry.init(tmp.toFile());check(BotRegistry.platformEnabled(robot,"bilibili")&&BotRegistry.get(robot).bindings.get(0).id.equals(slot)&&BotRegistry.get(robot).bindings.get(0).accountId.equals("22001")&&vaultOps[0]==2&&vaultOps[1]==1,"successful retry persists enabled with exact original slot");
        CoreInventoryTest.clean(tmp);System.out.println("BindingRegistryTest: "+checks+" checks passed");
    }
}
