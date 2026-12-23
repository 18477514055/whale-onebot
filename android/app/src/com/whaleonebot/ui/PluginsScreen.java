package com.whaleonebot.ui;

import android.app.Dialog;
import android.view.View;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import com.whaleonebot.ContainerService;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;
import static com.whaleonebot.ui.BotConfigJson.get;

/** Plugin management for an explicitly selected runtime. A binding's console owns its plugin data. */
final class PluginsScreen extends Screen {
    private static final int INSTALLED = 0, LIBRARY = 1, CATALOG = 2, PENDING = 3;
    private static final String[] PATHS = {"/api/plugins", null, "/api/plugins/index", "/api/plugins/pending"};
    private static final String[] LABELS = {"已装", "从库选", "归集", "待处理"};
    private final List<BotRegistry.Binding> slots = new ArrayList<>();
    private final Object[] trees = new Object[PATHS.length];
    private final boolean[] loading = new boolean[PATHS.length];
    private final boolean[] failed = new boolean[PATHS.length];
    private BotRegistry.Bot bot;
    private volatile Route target;
    private PluginLoginDialog login;
    private Dialog scopeSheet;
    private ScrollView scroll;
    private int facet;
    private boolean writing;
    private long lastLoad;

    PluginsScreen(AppShell shell) { super(shell); }

    @Override void build() {
        bot = BotRegistry.get(shell.currentBotId());
        if (bot != null && bot.enabled && BotRegistry.KIND_BUILTIN.equals(bot.runtimeKind) && !RemoteBridge.isRemote() && !BotRegistry.isRemoteMode()) {
            if (bot.bindings.isEmpty()) slots.add(null); // An explicit standalone core, never a synthetic QQ binding.
            for (BotRegistry.Binding b : bot.bindings) {
                if (BotRegistry.P_QQ.equals(b.platform) || (BotRegistry.P_BILIBILI.equals(b.platform) && !b.accountId.isEmpty())) slots.add(b);
            }
        }
        root.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
            @Override public void onViewAttachedToWindow(View v) {}
            @Override public void onViewDetachedFromWindow(View v) {
                if (login != null) login.close();
                if (scopeSheet != null) scopeSheet.dismiss();
                target = null;
            }
        });
        render(false);
    }

    @Override void onAttach() {
        if (slots.size() == 1) select(slots.get(0));
        else if (target == null) render(false);
    }

    @Override void refresh() {
        super.refresh();
        if (target != null && !current(target)) {
            if (login != null) login.close();
            if (scopeSheet != null) scopeSheet.dismiss();
            target = null;
            slots.clear();
            render(false);
        } else if (facet == INSTALLED && !writing && (scopeSheet == null || !scopeSheet.isShowing())
                && System.currentTimeMillis() - lastLoad > 30000L) load();
    }

    boolean current(Route r) {
        return r != null && r == target && shell.isCurrent(this) && !activity.isFinishing() && !activity.isDestroyed()
                && bot.id.equals(shell.currentBotId()) && r.selected();
    }

    private void select(BotRegistry.Binding slot) {
        if (writing || !slots.contains(slot) || !shell.isCurrent(this)) return;
        if (login != null) login.close();
        target = new Route(this, bot, slot);
        Arrays.fill(trees, null);
        Arrays.fill(loading, false);
        Arrays.fill(failed, false);
        facet = INSTALLED;
        scroll = null;
        if (!current(target)) {
            target = null;
            render(false);
            host().toast("无法核实此账号的本机运行端，请返回机器人详情检查绑定");
            return;
        }
        load();
    }

    private void load() {
        final Route r = target;
        final int page = facet;
        if (!current(r) || loading[page]) return;
        if (page == INSTALLED) lastLoad = System.currentTimeMillis();
        loading[page] = true;
        render(true);
        new Thread(() -> {
            Object result = page == LIBRARY ? library() : r.request(PATHS[page], null);
            activity.runOnUiThread(() -> {
                if (!current(r)) return;
                loading[page] = false;
                boolean valid = BotConfigJson.isArray(get(result, page == PENDING ? "pending" : "plugins"))
                        && (page == INSTALLED ? r.matchesHost(result) : PluginLoginProtocol.ok(result));
                failed[page] = !valid;
                trees[page] = valid ? result : null;
                if (facet == page) render(true);
            });
        }, "plugins-list").start();
    }

    private Object library() {
        try {
            Map<String,Object> result = new LinkedHashMap<>();
            result.put("ok", true);
            result.put("plugins", PluginLibraryScreen.stored(activity));
            return result;
        } catch (Exception unavailable) { return null; }
    }

    private void render(boolean keep) {
        int offset = keep && scroll != null ? scroll.getScrollY() : 0;
        LinearLayout col = Ui.column(activity);
        col.addView(header("插件"));
        if (slots.isEmpty()) {
            note(col, RemoteBridge.isRemote() ? "远端控制台未提供可核对的机器人和账号，请在目标设备上管理插件。"
                    : "没有可核对的运行端。请返回机器人详情，检查平台绑定和启动状态。");
        } else {
            if (slots.size() > 1) {
                TextView choose = Ui.button(activity, t, target == null ? "选择运行账号" : "切换运行账号", false);
                choose.setEnabled(!writing);
                choose.setOnClickListener(v -> {
                    String[] labels = new String[slots.size()];
                    for (int i = 0; i < labels.length; i++) labels[i] = slots.get(i).label();
                    PromptSheet.choose(activity, t, "选择插件所在的运行端", labels, i -> select(slots.get(i)), null, null);
                });
                add(col, choose);
            }
            if (target != null) {
                note(col, target.label + (target.coreOnly ? "\n未绑定平台，仅可选用不限平台的本体插件。" : "\n从本机插件库选用，启用、授权和登录由当前运行端单独管理。"));
                add(col, DashKit.facets(activity, t, target.coreOnly ? Arrays.copyOf(LABELS, PENDING) : LABELS, facet, index -> {
                    if (writing) return;
                    if (index != facet) scroll = null;
                    facet = index;
                    if (loading[index]) render(false); else load();
                }));
                page(col);
            }
        }
        col.setPadding(dp(Theme.S4), dp(Theme.S3 + 4), dp(Theme.S4), dp(Theme.S4));
        root.removeAllViews();
        ScrollView view = DashKit.scroll(activity, col);
        scroll = view;
        root.addView(view, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));
        if (offset > 0) view.post(() -> view.scrollTo(0, offset));
    }

    private void add(LinearLayout col, View v) { col.addView(v, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2))); }
    private void note(LinearLayout col, String text) { add(col, Ui.text(activity, text, Theme.T_BODY, t.textSecondary)); }

    private void page(LinearLayout col) {
        if (facet == INSTALLED || facet == LIBRARY) {
            boolean open = facet == LIBRARY;
            TextView choose = Ui.button(activity, t, open ? "管理本机插件库" : "从库选用插件", !open);
            choose.setEnabled(!writing);
            choose.setOnClickListener(v -> {
                if (!current(target) || writing) return;
                if (open) shell.pushExtensionLibrary("plugins");
                else { facet = LIBRARY; scroll = null; if (loading[LIBRARY]) render(false); else load(); }
            });
            add(col, choose);
        }
        if (writing) note(col, "正在提交，请稍候…");
        if (loading[facet]) note(col, "读取中…");
        else if (failed[facet]) {
            note(col, facet == LIBRARY ? "无法校验本机插件库，请检查存储后重试。" : "读不到所选运行端。请检查账号连接、控制台权限和启动状态。");
            TextView retry = Ui.button(activity, t, "重新连接", false);
            Route previous = target;
            retry.setOnClickListener(v -> { if (current(previous)) { if (facet == LIBRARY) load(); else select(previous.slot); } });
            add(col, retry);
        }
        Object tree = trees[facet];
        if (tree == null) return;
        List<Map<String, Object>> rows = DashApi.objects(get(tree, facet == PENDING ? "pending" : "plugins"));
        if (target.coreOnly) rows.removeIf(item -> "bilibili".equals(get(item,"id")) || (facet == INSTALLED && !PluginPins.unrestricted(item)));
        if (facet == INSTALLED) note(col, "本体插件总开关：" + (yes(tree, "enabled") ? "已开启" : "已关闭") + "。启用不代表进程运行或账号已登录。");
        if (facet == CATALOG) {
            for (Map<String, Object> source : DashApi.objects(get(tree, "sources"))) {
                note(col, text(source, "name") + (yes(source, "ok") ? "：收录 " + text(source, "count") + "，同名跳过 "
                        + text(source, "duplicate") + "，无效 " + text(source, "skipped") : "：获取失败，可能显示缓存"));
            }
            note(col, PluginPins.fresh(tree) ? "将所选运行端的目录条目加入本机库，不会安装或启用。同名条目按来源顺序保留首项。"
                    : "此目录已过期或运行端未支持固定摘要，暂不可收录。");
        }
        DashKit.Card card = DashKit.card(activity, t, LABELS[facet], String.valueOf(rows.size()));
        if (rows.isEmpty()) DashKit.kv(activity, t, card.body, "状态", facet == INSTALLED ? "尚未安装插件" : facet == LIBRARY ? "先到插件库添加条目，或从运行端归集" : "暂无条目");
        Route r = target;
        int page = facet;
        for (int i = 0; i < rows.size(); i++) {
            Map<String, Object> row = rows.get(i);
            if (i > 0) DashKit.divider(activity, t, card.body);
            String sub = page == PENDING ? text(row, "label") + " · " + text(row, "target")
                    : page == LIBRARY ? PluginPins.origin(row) + " · " + text(row,"payload.version") + " · " + DashKit.cut(text(row,"payload.sha256"),12)
                    : scope(row) + " · " + version(row) + (page == CATALOG ? " · " + source(row) : "");
            String badge = page == PENDING ? "待审批" : page == LIBRARY ? "核对" : page == CATALOG ? (PluginPins.fresh(tree) && canInstall(row) ? "收录" : "不可用")
                    : !yes(row, "installed") ? "异常" : revoked(row) ? "已撤回" : !PluginScopeForm.allowed(row) ? "范围外"
                    : yes(row, "enabled") ? "已启用" : "未启用";
            DashKit.row(activity, t, card.body, title(row), sub, badge, true, v -> {
                if (current(r) && !writing && page == facet && trees[page] == tree) detail(r, row);
            });
        }
        add(col, card.view);
    }

    private void detail(Route r, Map<String, Object> row) {
        String id = text(row, "id"), title = title(row);
        if (facet == LIBRARY) { reviewPin(r, row); return; }
        if (facet == PENDING) {
            String plugin = text(row, "pluginId");
            if (id.isEmpty() || plugin.isEmpty()) return;
            String body = "{\"pluginId\":" + BotConfigJson.write(plugin) + ",\"pendingId\":" + BotConfigJson.write(id);
            PromptSheet.confirm(activity, t, "审批 · " + title, r.label + "\n" + text(row, "label") + "：" + text(row, "target")
                    + "\n" + text(row, "preview") + "\n批准后可能立即执行一次。", "批准一次",
                    () -> post(r, "/api/plugins/approval", body + ",\"decision\":\"approve\"}", "已批准", PENDING),
                    "拒绝", () -> post(r, "/api/plugins/approval", body + ",\"decision\":\"reject\"}", "已拒绝", PENDING), "取消");
            return;
        }
        String details = scope(row) + " · " + version(row) + "\n来源：" + source(row);
        String key = "{\"id\":" + BotConfigJson.write(id);
        if (facet == CATALOG) {
            boolean ok = PluginPins.fresh(trees[CATALOG]) && canInstall(row);
            details += "\n" + text(row,"description") + "\nSHA-256：" + text(row,"sha256") + "\n"
                    + (ok ? "只保存条目，已有同名条目请在插件库核对后更新。" : PluginPins.reason(row));
            PromptSheet.confirm(activity, t, title, r.label + "\n" + details, ok ? "加入插件库" : null,
                    () -> collect(r, row), null, null, "返回");
            return;
        }
        boolean enabled = yes(row, "enabled"), master = yes(trees[INSTALLED], "enabled");
        boolean on = enabled && master;
        boolean usable = yes(row, "installed") && !revoked(row) && text(row, "manifest.enginesIncompatible").isEmpty();
        String label = on ? "停用插件" : master ? "启用插件" : "开启总开关并启用插件";
        String process = yes(row, "status.running") ? "运行中" : "idle".equals(text(row, "status.state")) && yes(row, "lazy") ? "按需启动" : "未确认运行";
        details += (yes(row, "install.signatureVerified") ? "（已验签）" : "（无验签记录）")
                + "\n总开关：" + (master ? "开" : "关") + "，插件：" + (enabled ? "已启用" : "未启用")
                + "\n进程：" + process + "\n" + text(row, "manifest.description");
        if (!usable) details += revoked(row) ? "\n此插件已撤回。" : "\n插件清单异常或宿主版本不兼容。";
        if (incomplete(row)) details += "\n已知旧包缺少登录依赖，若启动失败请更新完整版本。";
        boolean bili = "bilibili".equals(id);
        List<Object> tools = BotConfigJson.asArray(get(row, "manifest.tools"));
        boolean loginTool = tools != null && tools.contains("login");
        if (bili && !r.qq()) details += "\n请切换到 QQ 运行账号管理插件登录。";
        else if (bili && !loginTool) details += "\n此版本未声明登录工具。";
        if (r.coreOnly) details += "\n仅管理此本体。不启用任何平台账号，也不继承其他机器人的授权。";
        else if (!r.primary) details += "\n受管账号请在本体配置中调整「启用插件功能」和「允许运行的插件 id」，再重启。插件 id：" + id;
        else if (!master) details += "\n开启总开关会同时恢复其他已启用插件。";
        boolean allowed = PluginScopeForm.allowed(row);
        Runnable toggle = !(r.primary || r.coreOnly && PluginPins.unrestricted(row)) || id.isEmpty() || ((!usable || !allowed) && !on) ? null
                : () -> post(r, "/api/plugins/toggle", key + ",\"enabled\":" + !on + "}", on ? "已停用" : "已启用", INSTALLED);
        boolean canLogin = bili && r.qq() && usable && on && loginTool && allowed;
        Map<String, Object> configured = PluginScopeForm.configured(row);
        String account = r.account(trees[INSTALLED]);
        String summary = PluginScopeForm.summary(row, configured);
        String identity = r.coreOnly ? r.label : r.label + "\n当前平台：" + r.slot.platform + "，运行账号：" + (account.isEmpty() ? "未核验" : account);
        LinearLayout content = Ui.column(activity);
        note(content, identity + "\n" + summary + (r.primary || r.coreOnly ? "" : "\n受管账号仅可查看生效范围。"));
        if (canLogin) {
            String info = details;
            TextView manage = Ui.button(activity, t, "扫码登录与账号状态", true);
            manage.setOnClickListener(v -> {
                if (!current(r)) return;
                scopeSheet.dismiss();
                if (login != null) login.close();
                login = new PluginLoginDialog(this, r, info, null, label);
            });
            add(content, manage);
        }
        if (r.primary && r.slot.platform.equals(get(trees[INSTALLED], "hostPlatform")) && configured != null
                && yes(row, "installed") && id.matches("[a-z0-9][a-z0-9-]{1,31}")) {
            TextView edit = Ui.button(activity, t, "编辑生效范围", !canLogin);
            edit.setOnClickListener(v -> {
                if (!current(r)) return;
                scopeSheet.dismiss();
                editScope(r, id, identity, account, row, configured);
            });
            add(content, edit);
        }
        note(content, details);
        if (toggle != null) {
            TextView change = Ui.button(activity, t, label, false);
            change.setOnClickListener(v -> { scopeSheet.dismiss(); toggle.run(); });
            add(content, change);
        }
        scopeSheet = PromptSheet.custom(activity, t, title, DashKit.scroll(activity, content), null, null, null, null,
                "返回", null, false, true, null, null);
    }

    private void editScope(Route r, String id, String identity, String account, Object row, Map<String, Object> before) {
        if (!r.primary || !current(r)) return;
        LinearLayout content = Ui.column(activity);
        note(content, identity + "\n每项填「继承」、[]（全部拒绝）或允许列表，多个值用逗号或换行分隔。留空不保存。范围与插件声明取交集，不能放宽内置限制。");
        EditText[] fields = new EditText[3];
        String[] hints = {"平台，例如 qq", "机器人账号 ID，不是管理员账号", "会话：group:群号 或 private:用户号"};
        for (int i = 0; i < fields.length; i++) {
            TextView label = Ui.strong(activity, hints[i], Theme.T_BODY, t.textPrimary);
            EditText field = fields[i] = new EditText(activity);
            Ui.styleInput(field, activity, t);
            field.setId(View.generateViewId());
            field.setSaveEnabled(false);
            field.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
            field.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE
                    | android.text.InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
            field.setText(PluginScopeForm.field(before, i));
            label.setLabelFor(field.getId());
            add(content, label);
            add(content, field);
        }
        if (!account.isEmpty()) {
            TextView narrow = Ui.button(activity, t, "填入当前平台和账号，保留会话", false);
            narrow.setOnClickListener(v -> { fields[0].setText(r.slot.platform); fields[1].setText(account); });
            add(content, narrow);
        }
        TextView reset = Ui.button(activity, t, "全部恢复继承", false);
        reset.setOnClickListener(v -> { for (EditText field : fields) field.setText(PluginScopeForm.INHERIT); });
        add(content, reset);
        note(content, "限制会话后，不运行无会话的定时任务。恢复继承可能扩大权限，需确认后才保存。");
        scopeSheet = PromptSheet.custom(activity, t, "生效范围 · " + id, DashKit.scroll(activity, content),
                "核对修改", (sheet, button) -> {
                    if (!current(r) || writing) return;
                    Map<String, Object> next = new LinkedHashMap<>();
                    for (int i = 0; i < fields.length; i++) {
                        try { PluginScopeForm.put(next, i, fields[i].getText().toString()); }
                        catch (IllegalArgumentException bad) {
                            fields[i].requestFocus();
                            fields[i].setError("请输入正确的列表、继承或 []");
                            return;
                        }
                    }
                    if (before.equals(next)) { host().toast("生效范围没有变化"); return; }
                    LinearLayout preview = Ui.column(activity);
                    note(preview, identity + "\n" + PluginScopeForm.values(next));
                    PromptSheet.custom(activity, t, "保存「" + id + "」的范围？", DashKit.scroll(activity, preview),
                            "保存范围", (confirm, save) -> {
                                confirm.dismiss();
                                if (!sheet.isShowing() || !current(r) || writing) return;
                                sheet.dismiss();
                                saveScope(r, id, account, row, next);
                            }, null, null, "继续编辑", null, false, true, null, null);
                }, null, null, "取消", null, false, true, null, null);
    }

    private void saveScope(Route r, String id, String account, Object row, Map<String, Object> next) {
        if (!current(r) || !r.primary || writing) return;
        writing = true;
        render(true);
        new Thread(() -> {
            // The API replaces all three dimensions. Don't overwrite a stale dialog's baseline.
            Object fresh = r.request(PATHS[INSTALLED], null);
            boolean unchanged = r.matchesHost(fresh) && r.slot.platform.equals(get(fresh, "hostPlatform")) && account.equals(r.account(fresh))
                    && PluginScopeForm.unchanged(fresh, id, row);
            Object result = unchanged ? r.request("/api/plugins/scope", PluginScopeForm.body(id, next)) : null;
            activity.runOnUiThread(() -> {
                if (!current(r)) return;
                writing = false;
                String message = !unchanged ? "无法确认原范围或账号未变，未提交。请重新打开详情。"
                        : !PluginScopeForm.accepted(result, id, next) ? "未确认范围已保存，请刷新核对。"
                        : yes(result, "scope.hostAllowed") ? "已保存，当前账号符合范围。" : "已保存，当前账号在范围外。";
                host().toast(message);
                load();
            });
        }, "plugin-scope").start();
    }

    private void collect(Route r, Object row) {
        if (!current(r) || writing) return;
        writing = true; render(true);
        new Thread(() -> {
            boolean done = false;
            try {
                if (r.selected()) { PluginLibraryScreen.collect(activity, row, true, ""); done = true; }
            } catch (Exception ignored) {}
            boolean success = done;
            activity.runOnUiThread(() -> {
                if (!current(r)) return;
                writing = false;
                host().toast(success ? "已加入插件库，尚未安装" : "未收录，请到本机插件库核对同名条目");
                facet = LIBRARY; scroll = null; load(); render(false);
            });
        }, "plugin-collect").start();
    }

    private boolean stillSaved(Object row) {
        try {
            Object latest = PluginPins.unique(PluginLibraryScreen.stored(activity), text(row,"id"));
            return latest != null && get(row,"digest").equals(get(latest,"digest"));
        } catch (Exception ignored) { return false; }
    }

    private void reviewPin(Route r, Object row) {
        if (!current(r) || writing || !PluginPins.validSaved(row)) return;
        String id = text(row, "id");
        writing = true; render(true);
        new Thread(() -> {
            Object host = r.request(PATHS[INSTALLED], null);
            boolean valid = r.matchesHost(host) && (r.coreOnly || r.slot.platform.equals(get(host,"hostPlatform"))) && BotConfigJson.isArray(get(host,"plugins"));
            boolean exists = DashApi.objects(get(host,"plugins")).stream().anyMatch(item -> id.equals(get(item,"id")));
            Object index = valid && !exists && stillSaved(row) ? r.request(PATHS[CATALOG], null) : null;
            Object hit = PluginPins.unique(DashApi.objects(get(index, "plugins")),id);
            activity.runOnUiThread(() -> {
                if (!current(r)) return;
                writing = false; render(true);
                if (exists) { host().toast("已有同名插件，请在已装列表管理"); facet = INSTALLED; load(); return; }
                if (!valid || !PluginPins.fresh(index)) { host().toast("无法核对版本、账号或目录，请刷新并检查运行端版本"); return; }
                if (!canInstall(hit) || !PluginPins.matches(row,hit)) { host().toast("目录与库不符、版本已撤回或不兼容，未安装"); return; }
                String details = r.label + "\n" + id + " · " + version(hit) + "\n当前来源：" + source(hit)
                        + "\nSHA-256：" + text(hit,"sha256") + "\n" + text(hit,"description")
                        + "\n仅安装到此运行端，不自动启用或导入权限。";
                PromptSheet.confirm(activity, t, "安装「" + title(row) + "」？", details, "确认安装", false,
                        () -> post(r, "/api/plugins/install", PluginPins.body(row,hit), "已安装，请单独启用", INSTALLED, row));
            });
        }, "plugin-library-review").start();
    }

    private void post(Route r, String path, String body, String success, int reload) {
        post(r, path, body, success, reload, null);
    }

    private void post(Route r, String path, String body, String success, int reload, Object pin) {
        if (!current(r) || writing) return;
        writing = true;
        render(true);
        new Thread(() -> {
            Object result = pin == null || stillSaved(pin) ? r.request(path, body) : null;
            activity.runOnUiThread(() -> {
                if (!current(r)) return;
                writing = false;
                boolean ok = PluginLoginProtocol.ok(result) && (pin == null || (r.matchesHost(result) && PluginPins.receipt(pin, result)));
                String message = result == null ? "操作结果未知，请刷新核对，不要重复提交。" : "操作未完成，请检查权限和运行端状态。";
                if ("E_LIBRARY_PIN".equals(get(result,"code"))) message = "插件来源、范围或授权状态不符，未安装。请核对目录与已有授权。";
                if (ok) {
                    message = success;
                    if ("已批准".equals(success)) message += yes(result, "retry.ok") ? "，插件报告执行成功"
                            : Boolean.FALSE.equals(get(result, "retry.ok")) ? "，重试失败或未执行" : "，没有执行回执";
                }
                host().toast(message);
                if (ok) facet = reload;
                load();
                render(true);
            });
        }, "plugin-action").start();
    }

    private static boolean yes(Object row, String field) { return Boolean.TRUE.equals(get(row, field)); }
    private static String text(Object row, String field) {
        Object raw = get(row, field);
        if (!(raw instanceof String || raw instanceof BotConfigJson.Num)) return "";
        String value = raw.toString().trim();
        if (value.matches("(?is).*(?:https?://|cookie|sessdata|bili_jct|buvid3|dedeuserid|qrcode_key|token[=:]).*")) return "（内容已隐藏）";
        return value;
    }
    private static String title(Object row) {
        for (String key : new String[]{"manifest.name", "name", "pluginName", "id"}) if (!text(row, key).isEmpty()) return text(row, key);
        return "未命名插件";
    }
    private static String version(Object row) { return text(row, "version").isEmpty() ? text(row, "manifest.version") : text(row, "version"); }
    private static String scope(Object row) {
        if ("bilibili".equals(text(row, "id"))) return "QQ 平台插件";
        Object platforms = get(row, "scope.platforms");
        if (platforms == BotConfigJson.NULL) return "本体插件";
        if (platforms instanceof List) return ((List<?>) platforms).isEmpty() ? "无适用平台" : "限定平台";
        return "范围未声明";
    }
    private static String source(Object row) {
        String value = text(row, "source");
        if (value.isEmpty()) value = text(row, "install.source");
        return value.isEmpty() ? "来源未记录" : value;
    }
    private static boolean revoked(Object row) { return yes(row, "revoked") || !text(row, "revoked").isEmpty(); }
    private static boolean incomplete(Object row) { return PluginPins.BROKEN.equalsIgnoreCase(text(row, "sha256")) || PluginPins.BROKEN.equalsIgnoreCase(text(row, "install.sha256")); }
    private boolean canInstall(Object row) {
        String id = text(row, "id");
        return PluginPins.eligible(row, true) && !revoked(row) && !incomplete(row) && id.matches("[a-z0-9][a-z0-9-]{1,31}")
                && (!"bilibili".equals(id) || target.qq());
    }

    /** Never use DashApi.port()'s cross-bot fallback or the remote default console for account actions. */
    static final class Route {
        final Screen owner;
        final BotRegistry.Bot bot;
        final BotRegistry.Binding slot;
        final boolean primary;
        final boolean coreOnly, mainCore;
        final String label;
        final Object loginLock = new Object();
        private String pinned;

        Route(Screen screen, BotRegistry.Bot bot, BotRegistry.Binding slot) {
            this.owner = screen;
            this.bot = bot;
            this.slot = slot;
            coreOnly = slot == null;
            mainCore = coreOnly && BotRegistry.primary() == bot;
            primary = !coreOnly && BotRegistry.localQqSlot(bot, slot);
            label = bot.name + " · " + (coreOnly ? "本体（未绑定平台）" : slot.label());
        }

        boolean qq() { return !coreOnly && BotRegistry.P_QQ.equals(slot.platform); }
        boolean matchesHost(Object tree) {
            if (coreOnly) return PluginPins.coreIdentity(tree, bot.id, mainCore ? "" : bot.coreInstanceId);
            Object platform = get(tree, "hostPlatform"), account = get(tree, "hostAccountId");
            if (platform == BotConfigJson.MISSING && account == BotConfigJson.MISSING) return true;
            return slot.platform.equals(platform) && account instanceof String && (primary
                    ? ((String) account).matches("[A-Za-z0-9_.-]{0,128}") : slot.accountId.equals(account));
        }
        String account(Object tree) {
            if (coreOnly) return "";
            String value = primary ? text(tree, "hostAccountId") : slot.accountId;
            return value.matches("[A-Za-z0-9_.-]{1,128}") ? value : "";
        }
        boolean selected() {
            boolean chosen = owner instanceof PluginsScreen ? ((PluginsScreen)owner).target == this : ((PluginLibraryScreen)owner).selected(this);
            return chosen && !RemoteBridge.isRemote() && !BotRegistry.isRemoteMode() && BotRegistry.get(bot.id) == bot && bot.enabled
                    && (coreOnly ? bot.bindings.isEmpty() && mainCore == (BotRegistry.primary() == bot)
                    : bot.bindings.contains(slot) && (!primary || BotRegistry.primary() == bot));
        }

        private synchronized boolean pin(String stamp) {
            if (pinned == null) pinned = stamp;
            return pinned.equals(stamp);
        }

        Object request(String path, String body) {
            try {
                if (owner instanceof PluginLibraryScreen && (body != null || !(PATHS[INSTALLED].equals(path) || PATHS[CATALOG].equals(path)))) return null;
                if (!selected() || ("/api/plugins/call".equals(path) && !qq()) || ("/api/plugins/scope".equals(path) && !primary)) return null;
                File base = owner.activity.getFilesDir();
                if (coreOnly) return coreRequest(base, path, body);
                int port;
                String raw;
                if (primary) {
                    ContainerService.LiveRuntimeProbe live = ContainerService.probeLiveRuntime(base);
                    if (!live.agentAlive) return null;
                    raw = DashApi.readText(new File(base, "rootfs/agent/data/config.json"));
                    port = ModelsScreen.U.consolePortOf(raw);
                    if (port < 1024 || !pin(port + ":" + live.agentPid + ":" + live.uin)) return null;
                } else {
                    String core = bot.coreInstanceId;
                    if (!bot.id.matches("[A-Za-z0-9_-]{1,64}") || !slot.id.matches("[A-Za-z0-9_-]{1,64}")
                            || !slot.accountId.matches("[1-9][0-9]{0,19}")) return null;
                    boolean legacy = core == null || core.isEmpty() || core.equals("legacy-" + bot.id);
                    if (!legacy && !core.matches("[A-Za-z0-9_-]{1,64}")) return null;
                    File instance = new File(base, "rootfs/opt/whale/instance-data/" + core);
                    File config = legacy ? new File(base, "rootfs/agent/data/bots/" + bot.id + "/config.json") : new File(instance, "config.json");
                    File dir = legacy ? new File(base, "rootfs/opt/whale/bindings/" + bot.id) : new File(instance, "channels/" + slot.id + "/" + bot.id);
                    File file = new File(dir, "binding-status.json");
                    if (!file.isFile() || file.length() > 65536) return null;
                    Object proof = BotConfigJson.parse(DashApi.readText(file));
                    Object live = BotConfigJson.parse(ContainerService.bindingStatus(owner.activity, bot.id).toString());
                    port = PluginLoginProtocol.bindingPort(proof, live, bot.id, slot.id, slot.platform, slot.accountId, System.currentTimeMillis());
                    if (port <= 0 || !pin(port + ":" + get(proof, "runId"))) return null;
                    raw = DashApi.readText(config);
                }
                Object value = raw == null ? null : get(BotConfigJson.parse(raw), "server.token");
                String token = value instanceof String ? (String) value : "";
                if (!token.matches("[ -~]{0,8192}") || !selected()) return null;
                if (body == null) return read(port, path, token);
                DashApi.Resp res = DashApi.postLocal(port, path, body, 35000, token);
                if (res.code <= 0) return null;
                Object data = BotConfigJson.parse(res.body);
                return res.ok() || Boolean.FALSE.equals(get(data, "ok")) ? data : null;
            } catch (Exception unavailable) { return null; }
        }

        /** Standalone process only: no binding fallback, no login/approval routes, no default port. */
        private Object coreRequest(File base, String path, String body) throws Exception {
            if (body == null ? !(PATHS[INSTALLED].equals(path) || PATHS[CATALOG].equals(path))
                    : !("/api/plugins/install".equals(path) || "/api/plugins/toggle".equals(path))) return null;
            CoreInventory.Instance core = BotRegistry.coreForBot(bot.id);
            if (core == null || !bot.id.equals(core.ownerId) || !core.id.equals(bot.coreInstanceId)
                    || !core.id.matches("[A-Za-z0-9_-]{1,64}") || !BotRegistry.KIND_BUILTIN.equals(core.kind)) return null;
            if (mainCore ? !ContainerService.isAgentRunning() || ContainerService.isExtraBotAgentRunning(bot.id)
                    : !ContainerService.isExtraBotAgentRunning(bot.id)) return null;
            File config = DashApi.botConfig(base.getCanonicalFile(), bot, mainCore);
            if (!config.equals(config.getCanonicalFile()) || !config.isFile() || config.length() > 8 * 1024 * 1024) return null;
            String raw = DashApi.readText(config);
            int port = ModelsScreen.U.consolePortOf(raw);
            if (port < 1024) return null;
            if (!mainCore) {
                int main = ModelsScreen.U.consolePortOf(DashApi.readText(new File(base,"rootfs/agent/data/config.json")));
                if (port == (main > 0 ? main : 41907) || port != 41930 + Math.abs(bot.id.hashCode() % 400)) return null;
            }
            for (BotRegistry.Bot other : BotRegistry.list()) if (other != bot && ContainerService.isExtraBotAgentRunning(other.id)
                    && port == 41930 + Math.abs(other.id.hashCode() % 400)) return null;
            String token = PluginPins.str(BotConfigJson.parse(raw), "server.token");
            if (!selected() || !token.matches("[ -~]{0,8192}")) return null;
            Object live = read(port, PATHS[INSTALLED], token);
            String run = PluginPins.str(live,"pluginTarget.runId");
            if (!matchesHost(live) || !pin(port + ":" + run) || !selected()) return null;
            if (body == null) return PATHS[INSTALLED].equals(path) ? live : read(port,path,token);
            Map<String,Object> data = BotConfigJson.asObject(BotConfigJson.parse(body));
            if (data == null || "bilibili".equals(data.get("id"))) return null;
            data.put("coreRunId",run);
            DashApi.Resp response = DashApi.postLocal(port,path,BotConfigJson.write(data),35000,token);
            if (response.code <= 0) return null;
            Object result = BotConfigJson.parse(response.body);
            return response.ok() || Boolean.FALSE.equals(get(result,"ok")) ? result : null;
        }

        // Keep the credential on this loopback connection only, with a bounded response.
        private static Object read(int port, String path, String token) throws Exception {
            HttpURLConnection c = (HttpURLConnection) new URL("http://127.0.0.1:" + port + path).openConnection(java.net.Proxy.NO_PROXY);
            try {
                c.setInstanceFollowRedirects(false);
                c.setUseCaches(false);
                c.setConnectTimeout(5000);
                c.setReadTimeout(35000);
                if (!token.isEmpty()) c.setRequestProperty("x-console-token", token);
                if (c.getResponseCode() != 200) return null;
                try (InputStream in = c.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                    byte[] buffer = new byte[8192];
                    for (int n; (n = in.read(buffer)) != -1;) {
                        if (out.size() + n > 4 * 1024 * 1024) return null;
                        out.write(buffer, 0, n);
                    }
                    return BotConfigJson.parse(new String(out.toByteArray(), StandardCharsets.UTF_8));
                }
            } finally { c.disconnect(); }
        }
    }
}

/** Mirror the host's typed scope, never the effective platform intersection, into editable fields. */
final class PluginScopeForm {
    static final String INHERIT = "继承";
    private static final String[] KEYS = {"platforms", "accountIds", "chatKeys"};
    private static final String[] VALID = {"[a-z][a-z0-9_-]{0,31}", "[A-Za-z0-9_.-]{1,128}", "(?:group|private):[A-Za-z0-9_.-]{1,128}"};

    static boolean allowed(Object row) {
        // Older hosts have no scope API. A present but malformed scope must not be treated as unrestricted.
        return get(row, "scope") == BotConfigJson.MISSING || (Boolean.TRUE.equals(get(row, "scope.hostAllowed")) && configured(row) != null);
    }

    static Map<String, Object> configured(Object row) {
        Map<String, Object> source = BotConfigJson.asObject(get(row, "scope.configured"));
        if (source == null || !(get(row, "scope.hostAllowed") instanceof Boolean)) return null;
        for (String key : source.keySet()) {
            int i = Arrays.asList(KEYS).indexOf(key);
            List<Object> values = BotConfigJson.asArray(source.get(key));
            if (i < 0 || values == null) return null;
            for (Object v : values) if (!(v instanceof String) || !((String)v).matches(VALID[i])) return null;
        }
        return source;
    }

    static String field(Map<String, Object> scope, int index) {
        List<Object> list = BotConfigJson.asArray(scope.get(KEYS[index]));
        if (list == null) return INHERIT;
        if (list.isEmpty()) return "[]";
        StringBuilder out = new StringBuilder();
        for (Object id : list) { if (out.length() > 0) out.append(", "); out.append(id); }
        return out.toString();
    }

    static void put(Map<String, Object> scope, int index, String raw) {
        String value = raw.trim();
        if (INHERIT.equals(value)) { scope.remove(KEYS[index]); return; }
        LinkedHashSet<String> values = new LinkedHashSet<>();
        if (!"[]".equals(value)) {
            for (String item : value.split("\\r\\n|[,，\\r\\n]", -1)) {
                if (!item.trim().matches(VALID[index])) throw new IllegalArgumentException();
                values.add(item.trim());
            }
        }
        scope.put(KEYS[index], new ArrayList<>(values));
    }

    private static String display(Map<String, Object> scope, int i) {
        String value = field(scope, i);
        return "[]".equals(value) ? "全部拒绝 []" : value;
    }

    static String values(Map<String, Object> scope) {
        return "平台：" + display(scope, 0) + "\n账号：" + display(scope, 1) + "\n会话：" + display(scope, 2);
    }

    static String summary(Object row, Map<String, Object> scope) {
        if (scope == null) return "未获得有效的范围配置，暂不可编辑。";
        Object platforms = get(row, "scope.platforms");
        String effective = platforms == BotConfigJson.NULL ? "本体，不限平台" : "未知";
        if (platforms instanceof List) {
            List<?> list = (List<?>)platforms;
            if (list.stream().allMatch(v -> v instanceof String && ((String)v).matches(VALID[0])))
                effective = list.isEmpty() ? "无适用平台" : list.toString();
        }
        String status = allowed(row) ? "当前运行端符合范围" : "当前运行端在范围外";
        Object reason = get(row, "scope.reason");
        if (Arrays.asList("当前宿主平台不在插件范围内", "当前宿主账号不在插件范围内", "未允许任何会话").contains(reason)) status = (String)reason;
        return "有效平台：" + effective + "\n" + status + "\n" + values(scope);
    }

    static boolean unchanged(Object fresh, String id, Object original) {
        List<Object> rows = BotConfigJson.asArray(get(fresh, "plugins"));
        if (rows == null || configured(original) == null) return false;
        Object hit = null;
        for (Object row : rows) if (id.equals(get(row, "id"))) {
            if (hit != null) return false;
            hit = row;
        }
        return hit != null && Boolean.TRUE.equals(get(hit, "installed")) && id.equals(get(original, "id"))
                && Objects.equals(get(original, "manifest.version"), get(hit, "manifest.version"))
                && Objects.equals(get(original, "install.sha256"), get(hit, "install.sha256"))
                && Objects.equals(get(original, "scope"), get(hit, "scope"));
    }

    static String body(String id, Map<String, Object> next) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("id", id);
        payload.put("scope", next);
        return BotConfigJson.write(payload);
    }

    static boolean accepted(Object result, String id, Map<String, Object> next) {
        return Boolean.TRUE.equals(get(result, "ok")) && id.equals(get(result, "id")) && next.equals(configured(result));
    }
}
