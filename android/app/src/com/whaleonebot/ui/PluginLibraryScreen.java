package com.whaleonebot.ui;

import android.content.Context;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;
import static com.whaleonebot.ui.BotConfigJson.get;

/** Device definitions only. No default bot, live connection, or package download on entry. */
final class PluginLibraryScreen extends Screen {
    private static final String KIND = "plugins";
    private volatile PluginsScreen.Route source;
    private int epoch;
    private List<Map<String,Object>> saved = new ArrayList<>(), catalog = new ArrayList<>();
    private String error = "";
    private boolean busy;

    PluginLibraryScreen(AppShell shell) { super(shell); }
    @Override void build() { render(); }
    @Override void onAttach() { load(null); }
    @Override void refresh() {
        super.refresh();
        if (remote() && (busy || source != null || !saved.isEmpty() || !catalog.isEmpty())) {
            epoch++; busy = false; source = null; saved.clear(); catalog.clear(); render();
        }
    }
    private static boolean remote() { return RemoteBridge.isRemote() || BotRegistry.isRemoteMode(); }
    private boolean active() { return shell.isCurrent(this) && !remote() && !activity.isFinishing() && !activity.isDestroyed(); }
    boolean selected(PluginsScreen.Route r) { return source == r && active(); }

    static List<Map<String,Object>> stored(Context context) throws Exception {
        List<Map<String,Object>> items = new ArrayList<>();
        for (JSONObject row : ExtensionLibrary.list(context, KIND)) {
            Map<String,Object> item = BotConfigJson.asObject(BotConfigJson.parse(row.toString()));
            if (!PluginPins.validSaved(item)) throw new IllegalArgumentException();
            items.add(item);
        }
        return items;
    }

    private void load(PluginsScreen.Route route) {
        if (!active()) { render(); return; }
        source = route;
        int job = ++epoch;
        busy = true; error = ""; catalog.clear(); render();
        new Thread(() -> {
            List<Map<String,Object>> local = null, incoming = null;
            try {
                local = stored(activity);
                Object index;
                if (route == null) index = BotConfigJson.parse(ExtensionLibrary.catalog(activity, KIND).toString());
                else {
                    Object host = route.request("/api/plugins", null);
                    if (!route.matchesHost(host) || (!route.coreOnly && !route.slot.platform.equals(get(host, "hostPlatform")))) throw new IllegalArgumentException();
                    index = route.request("/api/plugins/index", null);
                    if (!PluginPins.fresh(index)) throw new IllegalArgumentException();
                }
                if (!BotConfigJson.isArray(get(index, "plugins"))) throw new IllegalArgumentException();
                incoming = DashApi.objects(get(index, "plugins"));
            } catch (Exception ignored) { /* no raw host responses in the UI */ }
            List<Map<String,Object>> rows = local, candidates = incoming;
            activity.runOnUiThread(() -> {
                if (!active() || job != epoch) return;
                busy = false;
                saved = rows == null ? new ArrayList<>() : rows;
                if (rows == null) error = "无法校验本机插件库，请检查存储后重试。";
                else if (candidates == null || (route != null && !route.selected())) error = "目录不可用或已过期，请检查运行端版本与连接。";
                else catalog = candidates;
                render();
            });
        }, "plugin-library-read").start();
    }

    private void add(LinearLayout col, View view) { col.addView(view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2))); }
    private void note(LinearLayout col, String text) { add(col, Ui.text(activity, text, Theme.T_BODY, t.textSecondary)); }
    private void button(LinearLayout col, String text, Runnable click) {
        TextView v = Ui.button(activity, t, text, false);
        v.setEnabled(!busy);
        v.setOnClickListener(ignored -> { if (active() && !busy) click.run(); });
        add(col, v);
    }
    private void render() {
        LinearLayout col = Ui.column(activity);
        col.setPadding(dp(Theme.S4), dp(Theme.S3), dp(Theme.S4), dp(Theme.S4));
        col.addView(header("插件库"));
        if (remote()) note(col, "插件库只在本机管理，请切回本机后再打开。");
        else {
            note(col, "保存插件版本和摘要，不下载程序。到机器人「插件 → 从库选」安装。账号、权限和登录状态不随库共享。");
            if (busy) note(col, "正在处理插件库…");
            if (!error.isEmpty()) { note(col, error); button(col, "重试", () -> load(source)); }
            group(col, "本机已收录", saved, true);
            button(col, source == null ? "从指定运行端读取目录" : "返回内置目录", () -> { if (source == null) pickSource(); else load(null); });
            group(col, source == null ? "内置目录" : source.label, catalog, false);
        }
        root.removeAllViews();
        root.addView(DashKit.scroll(activity, col), new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));
    }

    private void pickSource() {
        List<PluginsScreen.Route> options = new ArrayList<>();
        for (BotRegistry.Bot bot : BotRegistry.list()) if (bot.enabled && RuntimeSurfaces.builtin(bot)) {
            if (bot.bindings.isEmpty()) options.add(new PluginsScreen.Route(this, bot, null));
            for (BotRegistry.Binding slot : bot.bindings) if (BotRegistry.P_QQ.equals(slot.platform)
                    || (BotRegistry.P_BILIBILI.equals(slot.platform) && !slot.accountId.isEmpty())) {
                options.add(new PluginsScreen.Route(this, bot, slot));
            }
        }
        if (options.isEmpty()) { host().toast("没有可选择的本机运行账号，仍可使用内置目录"); return; }
        String[] names = new String[options.size()];
        for (int i=0; i<names.length; i++) names[i] = options.get(i).label;
        PromptSheet.choose(activity, t, "选择运行端，只读取其插件目录", names, i -> load(options.get(i)), null, null);
    }

    private void group(LinearLayout col, String label, List<Map<String,Object>> rows, boolean local) {
        DashKit.Card card = DashKit.card(activity, t, label, String.valueOf(rows.size()));
        if (rows.isEmpty()) DashKit.kv(activity, t, card.body, "状态", busy ? "读取中…" : local ? "尚未收录插件" : "无可用条目");
        for (Map<String,Object> row : rows) {
            String id = PluginPins.str(row, "id");
            String version = PluginPins.str(row, local ? "payload.version" : "version");
            boolean ok = local || PluginPins.eligible(row, source != null);
            String sub = id + " · " + version + (local ? " · " + PluginPins.origin(row) : "");
            if (card.body.getChildCount() > 0) DashKit.divider(activity, t, card.body);
            DashKit.row(activity, t, card.body, PluginPins.name(row), sub, local ? "管理" : ok ? "收录" : "不可用", true, v -> {
                if (!active() || busy) return;
                if (!ok) { host().toast(PluginPins.reason(row)); return; }
                Map<String,Object> previous = PluginPins.unique(saved, id);
                String digest = previous == null ? "" : PluginPins.str(previous, "digest");
                String hash = PluginPins.str(row, local ? "payload.sha256" : "sha256");
                String what = local ? "移出插件库" : previous == null ? "加入插件库" : "更新库条目";
                String summary = sub + "\nSHA-256：" + hash + "\n" + (local ? "不会卸载已选用的插件。" : "只记录此版本，不更改任何机器人。")
                        + (!local && previous != null ? "\n原版本：" + PluginPins.str(previous, "payload.version") + "\n原摘要：" + PluginPins.str(previous, "payload.sha256") : "");
                PromptSheet.confirm(activity, t, what, summary, what, local, () -> change(row, digest, local));
            });
        }
        add(col, card.view);
    }

    static void collect(Context context, Object row, boolean runtime, String expectedDigest) throws Exception {
        Map<String,Object> pin = PluginPins.payload(row, runtime);
        ExtensionLibrary.put(context, KIND, PluginPins.str(row, "id"), PluginPins.name(row),
                runtime ? "由用户选定运行端目录收录" : "内置目录收录", new JSONObject(BotConfigJson.write(pin)), expectedDigest);
    }

    private void change(Object row, String digest, boolean remove) {
        if (!active() || busy) return;
        final PluginsScreen.Route route = source;
        busy = true; render();
        new Thread(() -> {
            boolean done = false;
            try {
                if (remove) ExtensionLibrary.remove(activity, KIND, PluginPins.str(row, "id"), digest);
                else if (route == null || route.selected()) collect(activity, row, route != null, digest);
                else throw new IllegalStateException();
                done = true;
            } catch (Exception ignored) {}
            boolean success = done;
            activity.runOnUiThread(() -> {
                if (!active()) return;
                host().toast(success ? (remove ? "已移出插件库" : "已收录到插件库") : "未保存，条目可能已变更。请刷新核对。");
                load(route);
            });
        }, "plugin-library-change").start();
    }
}

/** Only immutable references, never raw catalog entries, URLs, tool grants, or identities. */
final class PluginPins {
    static final String BROKEN = "0d5c0b3f6a7de6040128eee12c9219f352295e64b1f7783eeca28bd08c3f2f58";
    static String str(Object row, String key) { Object v = get(row,key); return v instanceof String ? (String)v : ""; }
    static boolean coreIdentity(Object live, String bot, String core) {
        return bot.equals(get(live,"pluginTarget.botId")) && core.equals(get(live,"pluginTarget.coreId"))
                && Boolean.FALSE.equals(get(live,"pluginTarget.managed")) && "".equals(get(live,"hostAccountId"))
                && str(live,"pluginTarget.runId").matches("[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}");
    }
    static boolean unrestricted(Object row) {
        Map<String,Object> scope = BotConfigJson.asObject(get(row,"scope.configured"));
        return !"bilibili".equals(get(row,"id")) && get(row,"scope.platforms") == BotConfigJson.NULL
                && Boolean.TRUE.equals(get(row,"scope.hostAllowed")) && scope != null && scope.isEmpty();
    }
    static String name(Object row) {
        String name = str(row, "name");
        return name.matches("[\\p{L}\\p{N} _·.-]{1,80}") && !name.trim().isEmpty() ? name : str(row, "id");
    }
    static String origin(Object row) { return "bundled".equals(str(row,"payload.source")) ? "内置目录" : "运行端目录"; }
    static boolean fresh(Object index) {
        return Boolean.TRUE.equals(get(index,"ok")) && Boolean.TRUE.equals(get(index,"pinnedInstall")) && Boolean.FALSE.equals(get(index,"stale"));
    }
    private static boolean valid(String id, String version, String sha) {
        return id.matches("[a-z0-9][a-z0-9-]{1,31}") && !"pending".equals(id) && version.matches("[0-9]+(?:\\.[0-9]+){0,2}(?:[-+][A-Za-z0-9.-]+)?")
                && version.length() <= 80 && sha.matches("[0-9A-Fa-f]{64}") && !BROKEN.equalsIgnoreCase(sha);
    }
    static boolean eligible(Object row, boolean runtime) {
        Object revoked = get(row,"revoked"), compatible = get(row,"compatible");
        if (!(revoked == BotConfigJson.MISSING || Boolean.FALSE.equals(revoked) || "".equals(revoked))) return false;
        if (!(Boolean.TRUE.equals(compatible) || (!runtime && compatible == BotConfigJson.MISSING))) return false;
        List<Object> denied = BotConfigJson.asArray(get(row,"revokedVersions"));
        return (denied == null || !denied.contains(get(row,"version"))) && valid(str(row,"id"), str(row,"version"), str(row,"sha256"));
    }
    static String reason(Object row) {
        return BROKEN.equalsIgnoreCase(str(row,"sha256")) ? "此归档缺少登录依赖，等待完整版本。" : "条目不兼容、已撤回或缺少有效版本和摘要。";
    }
    static Map<String,Object> payload(Object row, boolean runtime) {
        if (!eligible(row, runtime)) throw new IllegalArgumentException();
        Map<String,Object> out = new LinkedHashMap<>();
        out.put("version", str(row,"version"));
        out.put("sha256", str(row,"sha256").toLowerCase(Locale.ROOT));
        out.put("source", runtime ? "runtime" : "bundled");
        return out;
    }
    static boolean validSaved(Object row) {
        Map<String,Object> payload = BotConfigJson.asObject(get(row,"payload"));
        return payload != null && payload.size() == 3 && str(row,"payload.source").matches("runtime|bundled")
                && str(row,"digest").matches("[a-f0-9]{64}") && valid(str(row,"id"), str(row,"payload.version"), str(row,"payload.sha256"));
    }
    static Map<String,Object> unique(List<Map<String,Object>> rows, String id) {
        Map<String,Object> match = null;
        for (Map<String,Object> row : rows) if (id.equals(get(row,"id"))) {
            if (match != null) return null;
            match = row;
        }
        return match;
    }
    static boolean matches(Object saved, Object hit) {
        return validSaved(saved) && eligible(hit,true) && str(saved,"id").equals(str(hit,"id"))
                && str(saved,"payload.version").equals(str(hit,"version")) && str(saved,"payload.sha256").equalsIgnoreCase(str(hit,"sha256"));
    }
    static boolean receipt(Object saved, Object result) {
        if (!validSaved(saved) || !Boolean.TRUE.equals(get(result,"ok")) || !str(saved,"id").equals(get(result,"id"))
                || !str(saved,"payload.version").equals(get(result,"version"))) return false;
        List<Object> installed = BotConfigJson.asArray(get(result,"plugins"));
        if (installed != null) for (Object item : installed) {
            if (get(saved,"id").equals(get(item,"id"))) return Boolean.TRUE.equals(get(item,"installed"))
                    && Boolean.FALSE.equals(get(item,"enabled")) && "".equals(get(item,"revoked"))
                    && str(saved,"payload.version").equals(get(item,"manifest.version"))
                    && str(saved,"payload.sha256").equalsIgnoreCase(str(item,"install.sha256"));
        }
        return false;
    }
    static String body(Object saved, Object hit) {
        if (!matches(saved,hit)) throw new IllegalArgumentException();
        Map<String,Object> data = new LinkedHashMap<>();
        data.put("id", get(saved,"id"));
        data.put("expectedSha256", get(saved,"payload.sha256"));
        data.put("expectedVersion", get(saved,"payload.version"));
        data.put("expectedSource", str(hit,"source"));
        data.put("confirm", true);
        return BotConfigJson.write(data);
    }
}
