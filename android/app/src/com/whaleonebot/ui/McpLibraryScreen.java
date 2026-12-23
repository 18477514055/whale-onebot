package com.whaleonebot.ui;

import android.text.InputType;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashSet;
import java.util.List;
import java.util.Set;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/** 只管理本机公共定义。此页不选择机器人、不测试连接、不写运行配置。 */
final class McpLibraryScreen extends Screen {
    private static final String KIND = "mcp";
    private boolean editing;
    private int generation;

    McpLibraryScreen(AppShell shell) { super(shell); }

    @Override boolean hasUnsavedChanges() { return editing; }

    private boolean local() { return !RemoteBridge.isRemote() && !BotRegistry.isRemoteMode(); }

    @Override void build() {
        int ticket = ++generation;
        root.removeAllViews();
        ScrollView scroll = new ScrollView(activity);
        scroll.setFillViewport(true);
        LinearLayout col = Ui.column(activity);
        int pad = dp(Theme.S4);
        col.setPadding(pad, dp(Theme.S3), pad, pad);
        scroll.addView(col, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        root.addView(scroll, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));
        col.addView(header("MCP 服务库"));
        if (!local()) {
            note(col, "这里只管理本机模板。请先切回本机，再打开扩展库。");
            return;
        }
        note(col, "在这里保存公共地址，再到机器人设置中选用。选用后默认停用，凭据和启用状态由各机器人单独管理。");
        TextView loading = Ui.text(activity, "正在读取本机服务库…", Theme.T_CAP, t.textSecondary);
        col.addView(loading, mt(Theme.S2));
        new Thread(() -> {
            List<JSONObject> rows = null;
            JSONArray catalog = null;
            try { rows = ExtensionLibrary.list(activity, KIND); } catch (Exception ignored) {}
            try { catalog = ExtensionLibrary.catalog(activity, KIND).getJSONArray("servers"); } catch (Exception ignored) {}
            List<JSONObject> saved = rows;
            JSONArray presets = catalog;
            activity.runOnUiThread(() -> {
                if (generation != ticket || !shell.isCurrent(this)) return;
                if (!local()) { build(); return; }
                col.removeView(loading);
                render(col, saved, presets);
            });
        }, "mcp-library-load").start();
    }

    private void render(LinearLayout col, List<JSONObject> rows, JSONArray catalog) {
        Set<String> ids = new HashSet<>();
        if (rows == null) {
            note(col, "读取服务库失败，未改动已有模板。");
            button(col, "重新读取", false, this::build);
            return;
        }
        button(col, "添加自定义服务", true, () -> editor(null, "", "", new JSONObject()));
        button(col, "重新读取", false, this::build);
        section(col, "我的模板 · " + rows.size());
        if (rows.isEmpty()) note(col, "还没有模板。可从下方精选目录添加，也可填写自己的 HTTPS 地址。");
        for (JSONObject row : rows) {
            ids.add(row.optString("id"));
            LinearLayout box = Ui.addCard(col, activity, t, Theme.S1);
            try {
                McpTemplate.selected(row);
                String id = row.getString("id"), name = row.getString("name");
                JSONObject p = row.getJSONObject("payload");
                describe(box, name, id, p);
                button(box, "编辑模板", false, () -> editor(row, id, name, p));
            } catch (Exception e) {
                note(box, "模板格式不受支持，已隐藏内容。请移除后重新添加。");
            }
            button(box, "移除模板", false, () -> remove(row));
        }
        section(col, "精选远程服务");
        note(col, "只列可共享的 HTTPS 端点，不导入本地执行命令、请求头或授权信息。");
        if (catalog != null) {
            int shown = 0;
            for (int i = 0; i < catalog.length(); i++) {
                JSONObject item = catalog.optJSONObject(i);
                if (item == null) continue;
                JSONObject p;
                String id, name;
                try {
                    p = McpTemplate.curated(item);
                    id = McpTemplate.id(item.getString("id"));
                    name = McpTemplate.name(item.getString("title"));
                } catch (Exception unsupported) { continue; }
                LinearLayout box = Ui.addCard(col, activity, t, Theme.S1);
                describe(box, name, id, p);
                if (ids.contains(id)) note(box, "库中已有同名标识，不会覆盖。");
                else button(box, "查看并加入", false, () -> editor(null, id, name, p));
                shown++;
            }
            if (shown == 0) note(col, "当前目录没有可共享的远程服务。");
        } else {
            note(col, "精选目录未能载入，仍可使用自定义模板。");
            button(col, "重试", false, this::build);
        }
    }

    private void describe(LinearLayout box, String name, String id, JSONObject p) {
        box.addView(Ui.strong(activity, name, Theme.T_BODY, t.textPrimary));
        note(box, id + " · " + ("sse".equals(p.optString("transport")) ? "SSE" : "HTTP"));
        note(box, p.optString("url"));
        note(box, "超时 " + p.optInt("timeoutMs") + " 毫秒 · 每分钟最多 " + p.optInt("maxCallsPerMinute") + " 次");
    }

    private void remove(JSONObject row) {
        PromptSheet.confirm(activity, t, "从服务库移除？", "已选用此模板的机器人不受影响。", "移除", true, () -> {
            if (!shell.isCurrent(this)) return;
            if (!local()) { build(); return; }
            host().toast("正在移除模板…");
            new Thread(() -> {
                boolean removed;
                try {
                    ExtensionLibrary.remove(activity, KIND, row.getString("id"), row.getString("digest"));
                    removed = true;
                } catch (Exception e) { removed = false; }
                boolean success = removed;
                activity.runOnUiThread(() -> {
                    if (!shell.isCurrent(this)) return;
                    host().toast(success ? "已从服务库移除" : "移除失败，请核对最新模板后重试");
                    build();
                });
            }, "mcp-library-remove").start();
        });
    }

    private void editor(JSONObject existing, String id, String name, JSONObject payload) {
        if (!local()) { build(); return; }
        ScrollView scroll = new ScrollView(activity);
        LinearLayout box = Ui.column(activity);
        scroll.addView(box, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        note(box, "仅填写公共信息，勿填账号或密钥。保存不会连接服务，也不会更新机器人已选用的副本。");
        EditText title = field(box, "服务名", name, "例如：文档检索", InputType.TYPE_CLASS_TEXT);
        EditText key = field(box, "服务标识（保存后固定）", id, "例如：docs-search", InputType.TYPE_CLASS_TEXT);
        key.setEnabled(existing == null);
        EditText url = field(box, "HTTPS 公共地址", payload.optString("url"), "https://mcp.example.com/mcp",
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        note(box, "地址不含查询参数、账号或私有路径。常用路径：/mcp、/api/v1/mcp、/sse。");
        RadioGroup protocol = new RadioGroup(activity);
        protocol.setOrientation(LinearLayout.HORIZONTAL);
        for (String label : new String[]{"HTTP", "SSE"}) {
            RadioButton choice = new RadioButton(activity);
            choice.setId(android.view.View.generateViewId());
            choice.setText(label);
            choice.setTextColor(t.textPrimary);
            choice.setMinHeight(dp(Theme.TOUCH));
            protocol.addView(choice, new RadioGroup.LayoutParams(0, WRAP_CONTENT, 1f));
        }
        protocol.check(protocol.getChildAt("sse".equals(payload.optString("transport")) ? 1 : 0).getId());
        box.addView(protocol, mt(Theme.S1));
        EditText timeout = field(box, "超时（1000～120000 毫秒）", payload.optString("timeoutMs", "20000"), "", InputType.TYPE_CLASS_NUMBER);
        EditText calls = field(box, "每分钟调用上限（1～120）", payload.optString("maxCallsPerMinute", "30"), "", InputType.TYPE_CLASS_NUMBER);
        editing = true;
        PromptSheet.custom(activity, t, existing == null ? "加入 MCP 服务库" : "编辑 MCP 模板", scroll,
                "保存模板", (dialog, action) -> {
                    if (!local() || !shell.isCurrent(this)) { dialog.dismiss(); return; }
                    String serviceId, serviceName;
                    JSONObject clean;
                    try {
                        serviceId = McpTemplate.id(text(key));
                        serviceName = McpTemplate.name(text(title));
                        String mode = protocol.getCheckedRadioButtonId() == protocol.getChildAt(1).getId() ? "sse" : "http";
                        clean = McpTemplate.payload(text(url), mode, Integer.parseInt(text(timeout)), Integer.parseInt(text(calls)));
                    } catch (NumberFormatException e) { host().toast("超时与调用上限请填写整数"); return; }
                    catch (IllegalArgumentException e) { host().toast(e.getMessage()); return; }
                    catch (Exception e) { host().toast("请检查服务模板格式"); return; }
                    Ui.enabled(action, false);
                    action.setText("正在保存…");
                    new Thread(() -> {
                        boolean saved;
                        try {
                            ExtensionLibrary.put(activity, KIND, serviceId, serviceName, "HTTPS 远程服务，选用后默认停用", clean,
                                    existing == null ? "" : existing.getString("digest"));
                            saved = true;
                        } catch (Exception e) { saved = false; }
                        boolean success = saved;
                        activity.runOnUiThread(() -> {
                            if (!shell.isCurrent(this)) return;
                            Ui.enabled(action, true);
                            action.setText("保存模板");
                            if (success) {
                                dialog.dismiss();
                                host().toast("已保存模板，未启用任何机器人服务");
                                build();
                            } else {
                                host().toast(existing == null ? "未加入，请检查标识是否重复、内容是否包含凭据" : "未保存，模板可能已变化。请重新读取后重试");
                            }
                        });
                    }, "mcp-library-put").start();
                }, null, null, "取消", null, true, true, d -> editing = false, null);
    }

    private EditText field(LinearLayout box, String label, String value, String hint, int type) {
        TextView caption = Ui.strong(activity, label, Theme.T_BODY, t.textPrimary);
        box.addView(caption, mt(Theme.S2));
        EditText input = new EditText(activity);
        input.setId(android.view.View.generateViewId());
        input.setSaveEnabled(false);
        caption.setLabelFor(input.getId());
        input.setSingleLine(true);
        input.setInputType(type);
        input.setText(value);
        input.setHint(hint);
        Ui.styleInput(input, activity, t);
        box.addView(input, mt(Theme.S1));
        return input;
    }

    private String text(EditText input) { return input.getText().toString().trim(); }

    private void section(LinearLayout box, String label) {
        box.addView(Ui.strong(activity, label, Theme.T_CARD, t.textPrimary), mt(Theme.S4));
    }

    private void note(LinearLayout box, String label) {
        box.addView(Ui.text(activity, label, Theme.T_CAP, t.textSecondary), mt(Theme.S1));
    }

    private void button(LinearLayout box, String label, boolean primary, Runnable click) {
        TextView button = Ui.button(activity, t, label, primary);
        button.setOnClickListener(v -> click.run());
        box.addView(button, mt(Theme.S2));
    }

    private LinearLayout.LayoutParams mt(int gap) {
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = dp(gap);
        return lp;
    }
}
