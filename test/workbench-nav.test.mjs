import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const ui = new URL('../android/app/src/com/whaleonebot/ui/', import.meta.url);
const [shell, detail, home] = await Promise.all(['AppShell', 'BotDetailScreen', 'HomeScreen']
  .map(name => readFile(new URL(`${name}.java`, ui), 'utf8')));

// These methods and nested classes end with a four-space closing brace.
function block(src, signature) {
  const start = src.indexOf('    ' + signature);
  assert.notEqual(start, -1, signature);
  const end = src.indexOf('\n    }', start);
  assert.ok(end > start, signature);
  return src.slice(start, end + 6);
}

test('workbench uses a fixed five-item bar, not a scrolling or overlapping footer', () => {
  const body = block(detail, 'void build()');
  assert.match(detail, /LABELS = \{"概览", "聊天", "设置", "平台", "看板"\}/);
  assert.match(body, /page\.addView\(scroll, new LinearLayout\.LayoutParams\(MATCH_PARENT, 0, 1f\)\)/);
  assert.match(body, /page\.addView\(bottomNavigation\(\), Ui\.llp\(MATCH_PARENT, WRAP_CONTENT\)\)/);
  assert.match(body, /!RuntimeSurfaces\.builtin\(bot\)[^}]*buildExternalLinks\(col\);\s*return;/);
  assert.match(body, /new BindingEditor\(this, bot, match\)\.show\(\)/);
  const nav = block(detail, 'private LinearLayout bottomNavigation()');
  for (const token of ['Theme.TOUCH', 'setSelected(selected)', 'setContentDescription(LABELS[i])', 'selectTab(index)']) {
    assert.ok(nav.includes(token), token);
  }
  assert.match(block(detail, 'private void buildOverviewTab('), /buildCoreControlCard\(col\)[\s\S]*快捷入口/);
  assert.doesNotMatch(home + detail, /无需登录 QQ|不拉起 QQ|三平台配置|未登录 QQ/);
  assert.match(home, /shell\.pushBot\(b\.id\)/);
});

test('workbench aligns text inside each full-width tab, not just the parent column', async () => {
  const nav = block(detail, 'private LinearLayout bottomNavigation()');
  assert.match(nav, /label\.setGravity\(Gravity\.CENTER\)/);
  assert.match(nav, /caption = Ui\.llp\(MATCH_PARENT, WRAP_CONTENT\)/);
  assert.match(nav, /item\.addView\(label, caption\)/);
  const common = await readFile(new URL('Ui.java', ui), 'utf8');
  assert.match(block(common,'static TextView pill('), /setGravity\(Gravity\.CENTER\)/);
  assert.match(home, /head\.addView\(fab, flp\)/);
  assert.doesNotMatch(home, /root\.addView\(fab,|▾/);
  assert.match(home, /Ui\.actionPair\(activity, modelLibBtn, extensionBtn\)/);
  const cfg = await readFile(new URL('BotConfigScreen.java', ui), 'utf8');
  assert.match(cfg, /pageStack\.addView\(body,[\s\S]+pageStack\.addView\(saveBar,/);
  assert.match(cfg,/IconView\.CLOSE/);assert.match(cfg,/IconView\.HELP/);
});

test('settings exposes all settings and independent extensions before other sections', () => {
  const settings = block(detail, 'private void buildSettingsTab(');
  assert.match(settings, /全部设置[\s\S]*shell\.pushBotConfig\(bot\.id\)[\s\S]*扩展选用/);
  assert.match(settings, /扩展选用[\s\S]*pushPlugins\(\)[\s\S]*pushNativeManage\("mcp"\)[\s\S]*pushNativeManage\("skills"\)[\s\S]*工具权限/);
  assert.match(settings, /全局模型库[\s\S]*全局扩展库[\s\S]*pushExtensionLibrary\(null\)/);
  const first = settings.slice(0, settings.indexOf('核心能力'));
  for (const route of ['pushNativeManage("skills")', 'pushPlugins()', 'pushNativeManage("mcp")', 'pushToolsManage()']) {
    assert.ok(first.includes('shell.' + route), route);
  }
  assert.match(first, /QQ 专属插件/);
  assert.doesNotMatch(settings, /buildCoreControlCard/);
  assert.match(shell, /case P_ROBOT_CHAT:\s*s = new RobotChatScreen\(this, arg\)/);
  assert.match(shell, /kind != P_ROBOT_CHAT/);
  assert.doesNotMatch(shell, /kind != P_PRIVATE_CHAT/);
});

test('platform routes retain account, settings and per-platform observation scopes', () => {
  const platforms = block(detail, 'private void buildPlatformsTab(');
  const dashboard = block(detail, 'private void buildDashboardTab(');
  assert.ok(platforms.includes('shell.pushBotStart(bot.id)'));
  for (const route of ['pushBiliAccounts', 'pushDouyinPlatform']) {
    for (const tab of ['start', 'config']) assert.ok(platforms.includes(`shell.${route}(bot.id, "${tab}")`));
    assert.ok(dashboard.includes(`shell.${route}(bot.id, "dashboard")`));
  }
  for (const platform of ['qq', 'bilibili', 'douyin']) {
    for (const route of ['pushCallLog', 'pushPersonDossier', 'pushPlatformMonitor']) {
      assert.ok(dashboard.includes(`shell.${route}("${platform}"`), `${route}: ${platform}`);
    }
  }
  assert.doesNotMatch(detail, /bot\.platforms\.add\(|BotRegistry\.syncPlatforms/);
  assert.match(detail, /!coreOverviewLoading && !coreOverviewFailed/);
  assert.match(detail, /coreOverviewFailed = fin == null/);
});

test('execute production navigation and stack logic on the JVM: reject stale IDs, preserve return state', async t => {
  const root = fileURLToPath(new URL('../.tmp/b3a6-nav/', import.meta.url));
  await mkdir(root, {recursive:true});
  const cwd = await mkdtemp(join(root, 'route-'));
  t.after(() => rm(cwd, {recursive:true, force:true}));
  const methods = ['private static final class Entry', 'private static boolean isBotRoute(',
    'public String currentBotId()', 'private String stackBotId()', 'void pushBot(', 'void pushBotPlatforms(',
    'void pushRobotChat(', 'void pushBotStart(', 'void pushBotConfig(', 'void pushBotConfigGroup(',
    'private void push(int kind, String arg)', 'private void push(int kind, String arg, String arg2)',
    'private static boolean same(', 'public boolean handleBack()', 'private void resetWorkbench()']
    .map(sig => block(shell, sig)).join('\n');
  const pageConstants = shell.match(/^    static final int P_.*;/gm).join('\n');
  const tabConstants = detail.match(/^    private static final int TAB_.*;/gm).join('\n');
  const preflight = block(shell, 'private Screen create(').split('// 仅拦截')[0];
  const fixture = `import java.util.*;
class RouteTest {
    ${pageConstants}
    ${methods}
    static class BotRegistry {
        static class Bot { final String id; Bot(String id){this.id=id;} }
        static Set<String> ids=new HashSet<>(Arrays.asList("first", "second", "custom"));
        static Bot get(String id){return ids.contains(id)?new Bot(id):null;}
        static Bot primary(){return get("first");}
    }
    static class RuntimeSurfaces { static boolean builtin(BotRegistry.Bot b){return !b.id.equals("custom");} }
    static class DashApi { static String active; static void setActiveBotId(String id){active=id;} }
    static class Screen { boolean handleBack(){return false;} void build(){} }
    static class BotDetailScreen {
        ${tabConstants}
        ${block(detail, 'static final class Navigation')}
        ${block(detail, 'private void selectTab(')}
        RouteTest shell; Navigation nav; BotRegistry.Bot bot; boolean renaming;
        void build(){}
    }
    static final int MOTION_PUSH=1,MOTION_POP=2,MOTION_FADE=3;
    final RouteTest host=this;
    final List<Entry> stack=new ArrayList<>();
    final Map<Entry,Screen> screenCache=new HashMap<>();
    final Screen missingScreen=new Screen();
    Screen current; String botId; int errors;
    void toast(String text){errors++;}
    Screen placeholder(String title,String note){return missingScreen;}
    void showScreen(Screen s,int motion){current=s;}
    ${preflight}return new Screen(); }
    Entry top(){return stack.get(stack.size()-1);}
    void check(boolean yes){if(!yes) throw new AssertionError();}
    void exercise(){
        resetWorkbench(); pushBot("second");
        BotDetailScreen d=new BotDetailScreen(); d.shell=this; d.bot=BotRegistry.get("second"); d.nav=top().workbench;
        check(d.nav.tab==0 && "second".equals(DashApi.active));
        d.selectTab(2); d.nav.scrollY=332; d.selectTab(1); d.selectTab(1);
        check(stack.size()==3 && top().kind==P_ROBOT_CHAT && "second".equals(currentBotId()));
        check(handleBack() && top().workbench==d.nav && d.nav.tab==2 && d.nav.scrollY==332);
        d.selectTab(4); d.nav.dashboard=3; pushRobotChat("first");
        check("first".equals(currentBotId()) && handleBack() && "second".equals(DashApi.active));
        check(top().workbench.dashboard==3 && d.nav.scrollY==0);
        pushBotPlatforms("first"); check(top().workbench.tab==3 && top().workbench!=d.nav);
        check(handleBack() && top().workbench==d.nav);
        pushRobotChat(null); pushRobotChat(""); pushRobotChat("unknown"); pushRobotChat("custom");
        pushBot("unknown"); pushBotStart("unknown"); pushBotConfig("unknown"); pushBotConfigGroup("unknown", "x");
        check(errors==8 && stack.size()==2 && "second".equals(currentBotId()));
        pushRobotChat("second"); BotRegistry.ids.remove("second");
        check(create(top())==missingScreen && handleBack() && current==missingScreen);
        resetWorkbench(); check(stack.size()==1 && top().kind==P_HOME && !handleBack());
    }
    public static void main(String[] args){new RouteTest().exercise();}
}`;
  await writeFile(join(cwd, 'RouteTest.java'), fixture);
  execFileSync('javac', ['-encoding','UTF-8','RouteTest.java'], {cwd});
  execFileSync('java', ['-cp','.', 'RouteTest'], {cwd});
});
