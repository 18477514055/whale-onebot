package com.whaleonebot.ui;

import android.text.InputType;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.net.Uri;
import android.content.ContentResolver;
import java.io.IOException;
import org.json.JSONObject;
import android.view.Gravity;
import android.view.View;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * 原生高级运营与自有生态管理工作台（彻底移除上游 Web 控制台后的 4 合 1 原生闭环）：
 * <ul>
 *   <li>{@code skills}：机器人技能中心（来源预览、安装、会话覆盖与逐项授权）</li>
 *   <li>{@code mcp}：手机适配 MCP 管理器（自有精选目录导入 / 远程 HTTP/SSE 与本机 Node 添加 / 一键测通 / 重载）</li>
 *   <li>{@code content-ops}：群梗库增删 / 表情包 AI 批量分析与清理 / 每日动态与日报草稿试跑</li>
 *   <li>{@code living-memory}：长期语义记忆（LivingMemory）固化启停 / 语义召回测试 / 手动录入与归档恢复</li>
 * </ul>
 * 全部接口走 {@link DashApi}，天然同时支持本机容器与远程 P2P 操控，全套遵循主题面板规范。
 */
final class NativeManageScreen extends Screen {

    private final String mode;
    private final String skillBot;
    private final boolean localExtensions;
    private boolean skillPending;
    private LinearLayout content;
    private int contentTab = 0; // content-ops 子页签：0 群梗 / 1 表情包 / 2 动态与日报
    private boolean showHistoricalMemories = false; // P1：是否显示双时间轴中已过时（superseded）的历史记忆
    private boolean busy = false;
    private String lastRecallSummary = "";

    private Object primaryData;
    private Object secondaryData;
    private Object tertiaryData;
    private String loadError;

    NativeManageScreen(AppShell shell, String mode) {
        super(shell);
        this.mode = mode == null ? "skills" : mode;
        this.skillBot = ("skills".equals(this.mode) || "mcp".equals(this.mode)) ? shell.currentBotId() : "";
        this.localExtensions = SkillLibraryScreen.local();
    }

    @Override
    void build() {
        root.removeAllViews();
        ScrollView scroll = new ScrollView(activity);
        scroll.setFillViewport(true);
        scroll.setClipChildren(false);
        scroll.setVerticalScrollBarEnabled(false);
        root.addView(scroll, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));

        content = Ui.column(activity);
        int p = dp(Theme.S4);
        content.setPadding(p, dp(Theme.S3 + 4), p, p);
        scroll.addView(content, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        render();
        reload();
    }

    private String titleOf() {
        if ("mcp".equals(mode)) return "机器人 MCP";
        if ("content-ops".equals(mode)) return "群梗 · 表情包 · 动态草稿";
        if ("living-memory".equals(mode)) return "长期语义记忆";
        return "机器人技能";
    }

    private DashApi.Result extensionRequest(String path, String body, int timeout) {
        if (skillBot.isEmpty() || !skillBot.equals(DashApi.activeBotId()) || localExtensions != SkillLibraryScreen.local())
            return new DashApi.Result(false, null, "设备或机器人已切换，请重新进入", 409);
        if (localExtensions) return DashApi.extensionLocal(activity, skillBot, path, body, timeout);
        return body == null ? DashApi.get(activity,path,timeout) : DashApi.post(activity,path,body,timeout);
    }

    private void reload() {
        if (busy) return;
        busy = true;
        loadError = null;
        render();
        new Thread(() -> {
            Object p1 = null, p2 = null, p3 = null;
            String err = null;
            try {
                if ("skills".equals(mode)) {
                    // 不依赖在线市场加载；每次重新取状态，避免远控 SWR 缓存误用旧授权范围。
                    DashApi.Result r1 = extensionRequest("/api/skills?state=" + System.nanoTime(), null, 10000);
                    p1 = r1.data;
                    if (!r1.ok) err = r1.error;
                    else if (!matchesSkillBot(BotConfigJson.asObject(p1))) err = "目标实例不匹配，请检查当前机器人和运行端版本";
                } else if ("mcp".equals(mode)) {
                    DashApi.Result r1 = extensionRequest("/api/mcp", null, 10000);
                    p1 = r1.data;
                    if (!r1.ok) err = r1.error;
                    else if (!matchesSkillBot(BotConfigJson.asObject(p1))) err = "目标实例不匹配，请检查当前机器人和运行端版本";
                } else if ("content-ops".equals(mode)) {
                    if (contentTab == 0) {
                        DashApi.Result r1 = DashApi.get(activity, "/api/memes", 10000);
                        p1 = r1.data;
                        if (!r1.ok) err = r1.error;
                    } else if (contentTab == 1) {
                        DashApi.Result r1 = DashApi.get(activity, "/api/assets/stickers?limit=30", 10000);
                        p1 = r1.data;
                        if (!r1.ok) err = r1.error;
                    } else {
                        p1 = DashApi.get(activity, "/api/daily-moments/status", 10000).data;
                        p2 = DashApi.get(activity, "/api/group-digest/status", 10000).data;
                        p3 = DashApi.get(activity, "/api/admin-briefing/status", 10000).data;
                        if (p1 == null && p2 == null && p3 == null) err = "连不上运行端接口";
                    }
                } else if ("living-memory".equals(mode)) {
                    DashApi.Result r1 = DashApi.get(activity, "/api/living-memory/status", 10000);
                    String memPath = "/api/living-memory/memories?limit=25"
                            + (showHistoricalMemories ? "&includeHistorical=1" : "");
                    DashApi.Result r2 = DashApi.get(activity, memPath, 10000);
                    p1 = r1.data;
                    p2 = r2.data;
                    if (!r1.ok) err = r1.error;
                }
            } catch (Throwable ex) {
                err = ex.getMessage();
            }
            final Object f1 = p1, f2 = p2, f3 = p3;
            final String fErr = err;
            activity.runOnUiThread(() -> {
                busy = false;
                primaryData = f1;
                secondaryData = f2;
                tertiaryData = f3;
                loadError = fErr;
                render();
            });
        }, "native-manage-" + mode).start();
    }

    private void render() {
        if (content == null) return;
        content.removeAllViews();
        content.addView(header(titleOf()), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        if (loadError != null && !loadError.isEmpty()) {
            LinearLayout errCard = Ui.addCard(content, activity, t, Theme.S3);
            errCard.addView(Ui.strong(activity, "暂未连上运行端", Theme.T_BODY, t.textPrimary));
            errCard.addView(Ui.text(activity, loadError + "（请先启动机器人容器）", Theme.T_CAP, t.textSecondary), mt(dp(Theme.S1)));
            TextView retry = Ui.button(activity, t, "重新读取", true);
            retry.setOnClickListener(v -> reload());
            errCard.addView(retry, mt(dp(Theme.S2)));
            if (("skills".equals(mode) || "mcp".equals(mode)) && SkillLibraryScreen.local())
                skillButton(errCard, "管理本机扩展库", false, () -> shell.pushExtensionLibrary(mode));
            return;
        }

        if ("skills".equals(mode)) renderSkills();
        else if ("mcp".equals(mode)) renderMcp();
        else if ("content-ops".equals(mode)) renderContentOps();
        else renderLivingMemory();
    }

    // ================================================================ 1. 技能中心

    private boolean matchesSkillBot(Map<String, Object> state) {
        String actual = DashApi.str(state, "botId", "");
        if (skillBot.isEmpty() || DashApi.str(state, "scopeId", "").isEmpty()) return false;
        BotRegistry.Bot primary = BotRegistry.primary();
        if (!"default".equals(actual)) return skillBot.equals(actual);
        return "whale-1".equals(skillBot) && primary != null && skillBot.equals(primary.id) && Boolean.FALSE.equals(state.get("managed"));
    }

    private static Map<String, Object> fields(Object... pairs) {
        Map<String, Object> result = new LinkedHashMap<>();
        for (int i = 0; i < pairs.length; i += 2) result.put((String)pairs[i], pairs[i+1]);
        return result;
    }

    private interface SkillResult { void accept(Map<String, Object> data); }

    private void skillRequest(String path, Map<String, Object> body, String message, SkillResult callback) {
        Map<String, Object> state = BotConfigJson.asObject(primaryData);
        if (busy || skillPending) { host().toast("正在处理，请稍候"); return; }
        if (!matchesSkillBot(state) || !skillBot.equals(shell.currentBotId())) { host().toast("机器人已切换，请重新进入技能中心"); return; }
        String scope = DashApi.str(state, "scopeId", "");
        if (body != null) {
            body.put("scopeId", scope);
            body.put("revision", state.get("revision"));
        }
        skillPending = true;
        host().toast(callback == null ? "正在保存…" : "正在读取…");
        new Thread(() -> {
            DashApi.Result r = extensionRequest(path, body == null ? null : BotConfigJson.write(body), 60000);
            Map<String, Object> data = BotConfigJson.asObject(r.data);
            activity.runOnUiThread(() -> {
                skillPending = false;
                if (!root.isAttachedToWindow() || !skillBot.equals(shell.currentBotId())) return;
                if (!r.ok || data == null || !Boolean.TRUE.equals(data.get("ok"))) {
                    host().toast("操作失败：" + (r.error == null ? "请刷新重试" : r.error));
                    reload();
                } else if (callback == null) {
                    host().toast(message); reload();
                } else if (!scope.equals(DashApi.str(data, "scopeId", ""))) {
                    host().toast("实例已变化，请重新读取"); reload();
                } else callback.accept(data);
            });
        }, "skills-request").start();
    }

    private void skillButton(LinearLayout parent, String label, boolean primary, Runnable action) {
        TextView b = Ui.button(activity, t, label, primary);
        b.setOnClickListener(v -> action.run());
        parent.addView(b, mt(dp(Theme.S2)));
    }

    private boolean sameLocalBot() {
        return SkillLibraryScreen.local() && !skillBot.isEmpty() && skillBot.equals(shell.currentBotId())
                && skillBot.equals(DashApi.activeBotId()) && root.isAttachedToWindow();
    }

    private void libraryButtons(LinearLayout top) {
        if (!SkillLibraryScreen.local()) return;
        boolean skills = "skills".equals(mode);
        skillButton(top, skills ? "从技能库选用" : "从 MCP 库选用", true, this::chooseFromLibrary);
        skillButton(top, skills ? "管理本机技能库" : "管理本机 MCP 库", false, () -> shell.pushExtensionLibrary(mode));
    }

    private interface LibraryOperation { Runnable run() throws Exception; }

    private void libraryAction(LibraryOperation operation) {
        if (busy || skillPending) { host().toast("正在处理，请稍候"); return; }
        if (!sameLocalBot()) { host().toast("请在本机重新进入目标机器人"); return; }
        skillPending = true;
        host().toast("正在核对本机扩展库…");
        new Thread(() -> {
            Runnable result;
            try { result = operation.run(); }
            catch (Exception e) { result = () -> host().toast("条目或实例已变化，请刷新并检查运行端版本"); }
            Runnable done = result;
            activity.runOnUiThread(() -> { skillPending = false; if (sameLocalBot()) done.run(); });
        }, "robot-extension-library").start();
    }

    private void chooseFromLibrary() {
        libraryAction(() -> {
            List<JSONObject> rows = ExtensionLibrary.list(activity, mode);
            if (rows.isEmpty()) return () -> PromptSheet.confirm(activity, t, "本机库还没有条目", "可在设置的扩展库中配置，再回到当前机器人选用。",
                    "前往配置", false, () -> shell.pushExtensionLibrary(mode));
            String[] labels = new String[rows.size()];
            for (int i = 0; i < labels.length; i++) labels[i] = rows.get(i).getString("name") + " · " + rows.get(i).getString("id");
            return () -> PromptSheet.choose(activity, t, "为 " + skillBot + " 选用", labels, i -> selectLibraryRow(rows.get(i)), null, null);
        });
    }

    private JSONObject currentRow(JSONObject selected) throws Exception {
        for (JSONObject row : ExtensionLibrary.list(activity, mode)) {
            if (row.getString("id").equals(selected.getString("id")) && row.getString("digest").equals(selected.getString("digest"))) return row;
        }
        throw new IOException();
    }

    private void selectLibraryRow(JSONObject row) {
        Map<String, Object> state = BotConfigJson.asObject(primaryData);
        if (state == null || !matchesSkillBot(state)) { host().toast("请刷新当前机器人"); return; }
        boolean skills = "skills".equals(mode);
        List<Object> installed = BotConfigJson.asArray(state.get(skills ? "skills" : "status"));
        String id = row.optString("id");
        if (installed != null) for (Object item : installed) {
            if (id.equalsIgnoreCase(DashApi.str(BotConfigJson.asObject(item), "id", ""))) {
                host().toast("当前机器人已有同名条目，未覆盖配置或授权"); return;
            }
        }
        libraryAction(() -> {
            JSONObject checked = currentRow(row);
            if (skills) {
                SkillLibraryEntry entry = SkillLibraryEntry.selected(checked);
                Map<String, Object> preview = postSelection(state, "/api/skills/import/preview", fields("files", entry.files, "id", entry.id));
                if (!state.get("scopeId").equals(preview.get("scopeId")) || !entry.id.equals(DashApi.str(BotConfigJson.asObject(preview.get("manifest")), "id", ""))) throw new IOException();
                if (Boolean.TRUE.equals(preview.get("updated"))) return () -> host().toast("已有同名技能，请刷新后管理，未覆盖");
                String hash = DashApi.str(preview, "sha256", "");
                if (!hash.matches("[0-9a-f]{64}")) throw new IOException();
                return () -> skillSheet("选用技能 · " + id, "机器人：" + skillBot + "\n安装后默认关闭，需单独启用及授权。\nSHA-256：" + hash
                        + "\n\n" + entry.files.getOrDefault("skill.json", "单文件技能") + "\n\n" + preview.get("instructions"), "确认安装", () -> libraryAction(() -> {
                    currentRow(row);
                    Map<String,Object> installedResult = postSelection(state, "/api/skills/import/install", fields("id", id, "expectedSha256", hash, "confirm", true, "createOnly", true));
                    if (!id.equals(BotConfigJson.get(installedResult,"skill.id")) || Boolean.TRUE.equals(installedResult.get("updated"))) throw new IOException();
                    return () -> { host().toast("已安装到当前机器人，默认关闭"); reload(); };
                }));
            }
            Map<String, Object> template = McpTemplate.selected(checked);
            if (!id.equals(template.get("id")) || !Boolean.FALSE.equals(template.get("enabled"))) throw new IOException();
            return () -> PromptSheet.confirm(activity, t, "选用 MCP · " + id, "机器人：" + skillBot + "\n" + template.get("transport") + " · " + template.get("url")
                    + "\n仅添加停用的无凭据副本，不改变总开关。请在机器人内单独配置和启用。", "确认添加", false, () -> libraryAction(() -> {
                Map<String, Object> server = McpTemplate.selected(currentRow(row));
                Map<String, Object> saved = postSelection(state, "/api/mcp/select", fields("botId", state.get("botId"), "server", server, "confirm", true));
                if (!state.get("scopeId").equals(saved.get("scopeId")) || !state.get("botId").equals(saved.get("botId"))
                        || !id.equals(saved.get("id")) || !Boolean.FALSE.equals(saved.get("enabled"))) throw new IOException();
                return () -> { host().toast("已添加到当前机器人，服务未启用"); reload(); };
            }));
        });
    }

    // 库内容不通过远程代理；端口与运行实例都要匹配。失败不回退整份配置，避免旧副本覆盖或清空密钥。
    private Map<String, Object> postSelection(Map<String, Object> state, String path, Map<String, Object> body) throws Exception {
        if (!SkillLibraryScreen.local() || !skillBot.equals(DashApi.activeBotId()) || !matchesSkillBot(state)) throw new IOException();
        if (!localExtensions || !Boolean.FALSE.equals(state.get("managed"))) throw new IOException();
        body.put("scopeId", state.get("scopeId"));
        if (state.containsKey("revision")) body.put("revision", state.get("revision"));
        DashApi.Result response = DashApi.extensionLocal(activity, skillBot, path, BotConfigJson.write(body), 20000);
        if (!response.ok) throw new IOException();
        Map<String, Object> result = BotConfigJson.asObject(response.data);
        if (result == null || !Boolean.TRUE.equals(result.get("ok"))) throw new IOException();
        return result;
    }

    private void renderSkills() {
        Map<String, Object> st = BotConfigJson.asObject(primaryData);
        LinearLayout top = Ui.addCard(content, activity, t, Theme.S3);
        if (busy || st == null) {
            top.addView(Ui.text(activity, "正在读取机器人技能…", Theme.T_BODY, t.textPrimary)); return;
        }
        boolean enabled = Boolean.TRUE.equals(st.get("enabled"));
        List<Object> installed = BotConfigJson.asArray(st.get("skills"));
        List<Object> ids = BotConfigJson.asArray(st.get("enabledIds"));
        Map<String, Object> perChat = BotConfigJson.asObject(st.get("perChat"));
        if (installed == null || ids == null || perChat == null) { host().toast("技能状态不完整，请升级运行端"); return; }
        top.addView(Ui.strong(activity, "当前机器人：" + skillBot, Theme.T_BODY, t.textPrimary));
        top.addView(ModelsScreen.W.switchRow(activity, t, "启用技能包", "关闭只暂停使用，保留默认名单和会话覆盖。", enabled,
                on -> skillRequest("/api/skills/state", fields("enabled", on), on ? "已启用技能包" : "已暂停技能包", null)));
        libraryButtons(top);
        skillButton(top, "会话覆盖（" + perChat.size() + "）", false, () -> chooseChat(st, perChat));
        skillButton(top, "其他来源 · 仅导入当前机器人", false, this::chooseSkillSource);
        skillButton(top, "重新扫描本地", false, () -> skillRequest("/api/skills/reload", fields(), "已扫描技能目录", null));
        LinearLayout list = Ui.addCard(content, activity, t, Theme.S2);
        list.addView(Ui.strong(activity, "默认名单  " + ids.size() + " / " + installed.size(), Theme.T_CARD, t.textPrimary));
        if (installed.isEmpty()) list.addView(Ui.text(activity, "暂无技能，请从库中选用或为当前机器人单独导入。", Theme.T_BODY, t.textSecondary));
        for (Object item : installed) {
            Map<String, Object> sk = BotConfigJson.asObject(item);
            if (sk == null) continue;
            String id = DashApi.str(sk, "id", "");
            boolean builtin = "builtin".equals(sk.get("source"));
            boolean locked = Boolean.TRUE.equals(sk.get("quarantined"));
            String name = DashApi.str(sk, "name", id) + (builtin ? "（内置）" : "");
            list.addView(Ui.divider(activity, t), mt(dp(Theme.S2)));
            if (locked) list.addView(Ui.strong(activity, name + "：待隔离授权，已阻止启用", Theme.T_BODY, t.textPrimary));
            else list.addView(ModelsScreen.W.switchRow(activity, t, name, DashApi.str(sk, "description", id), ids.contains(id), on -> {
                List<Object> next = new ArrayList<>(ids);
                next.remove(id);
                if (on) next.add(id);
                skillRequest("/api/skills/state", fields("enabledIds", next), enabled ? "已更新默认名单" : "已保存名单，总开关仍关闭", null);
            }));
            skillButton(list, id + " · 管理", false, () -> manageSkill(sk, id, builtin, locked));
        }
        List<Object> errors = BotConfigJson.asArray(st.get("errors"));
        if (errors != null && !errors.isEmpty()) list.addView(Ui.text(activity, "有 " + errors.size() + " 项未加载，请检查技能目录和格式。", Theme.T_BODY, t.textSecondary));
    }

    private void chooseChat(Map<String, Object> state, Map<String, Object> overrides) {
        List<String> keys = new ArrayList<>(overrides.keySet());
        keys.add("新增会话覆盖");
        PromptSheet.choose(activity, t, "会话名单优先于默认名单", keys.toArray(new String[0]), index -> {
            if (index == keys.size() - 1) {
                ModelsScreen.W.textDialog(activity, t, "指定会话", "例如 group:123456 或 private:123456", "", InputType.TYPE_CLASS_TEXT, false,
                        s -> s.matches("(group|private):\\d+") ? null : "请输入完整的会话编号", key -> editChat(state, overrides, key));
            } else {
                String key = keys.get(index);
                PromptSheet.choose(activity, t, key, new String[]{"修改名单", "恢复跟随默认名单"}, choice -> {
                    if (choice == 0) editChat(state, overrides, key);
                    else {
                        Map<String, Object> next = new LinkedHashMap<>(overrides);
                        next.remove(key);
                        skillRequest("/api/skills/state", fields("perChat", next), "已恢复默认名单", null);
                    }
                }, null, null);
            }
        }, null, null);
    }

    private void editChat(Map<String, Object> state, Map<String, Object> overrides, String key) {
        List<Object> ids = new ArrayList<>();
        for (Object item : BotConfigJson.asArray(state.get("skills"))) {
            Map<String, Object> sk = BotConfigJson.asObject(item);
            if (sk != null && !Boolean.TRUE.equals(sk.get("quarantined"))) ids.add(sk.get("id"));
        }
        List<Object> selected = BotConfigJson.asArray(overrides.containsKey(key) ? overrides.get(key) : state.get("enabledIds"));
        selectSkills(key + "（不选即全部停用）", ids, selected, result -> {
            Map<String, Object> next = new LinkedHashMap<>(overrides);
            next.put(key, result);
            skillRequest("/api/skills/state", fields("perChat", next), "已保存会话名单", null);
        });
    }

    private interface Selection { void save(List<Object> values); }

    private void selectSkills(String title, List<Object> ids, List<Object> selected, Selection onSave) {
        boolean[] checked = new boolean[ids.size()];
        for (int i = 0; i < ids.size(); i++) checked[i] = selected != null && selected.contains(ids.get(i));
        PromptSheet.multiChoice(activity, t, title, ids.toArray(new String[0]), checked, values -> {
            List<Object> next = new ArrayList<>();
            for (int i = 0; i < values.length; i++) if (values[i]) next.add(ids.get(i));
            onSave.save(next);
        });
    }

    private void manageSkill(Map<String, Object> sk, String id, boolean builtin, boolean locked) {
        List<String> options = new ArrayList<>();
        if (!locked) {
            options.add("查看并导出");
            options.add("导出 ZIP");
            if (!builtin) options.add("工具授权");
            options.add("发布到设备资源池");
        }
        if (!builtin) options.add("卸载");
        PromptSheet.choose(activity, t, id, options.toArray(new String[0]), i -> {
            String action = options.get(i);
            String hash = DashApi.str(sk, "sha256", "");
            if ("卸载".equals(action)) PromptSheet.confirm(activity, t, "卸载「" + id + "」？", "将同时清除当前机器人的名单和授权。", "卸载", true,
                    () -> skillRequest("/api/skills/market/uninstall", fields("id", id, "confirm", true), "已卸载 " + id, null));
            else if ("工具授权".equals(action)) {
                List<Object> tools = new ArrayList<>(BotConfigJson.asArray(sk.get("requestedTools")));
                tools.remove("plugin_call");
                if (tools.isEmpty()) { host().toast("没有可单独授权的工具"); return; }
                selectSkills("仅限 " + skillBot + " · 不选即撤销", tools, BotConfigJson.asArray(sk.get("allowedTools")), result ->
                        skillRequest("/api/skills/grants", fields("id", id, "tools", result, "expectedSha256", hash, "confirm", true), "已保存工具范围，仍受宿主限制", null));
            } else skillRequest("/api/skills/export?id=" + android.net.Uri.encode(id), null, "", data -> {
                String text = BotConfigJson.write(fields("files", data.get("files")));
                boolean publish = "发布到设备资源池".equals(action);
                boolean zip = "导出 ZIP".equals(action);
                skillSheet(publish ? "同设备机器人可读取以下正文，确认无隐私后共享" : "导出技能包", text, publish ? "确认共享" : (zip ? "保存 ZIP 文件" : "保存 JSON 文件"), () -> {
                    if (publish) skillRequest("/api/skills/pool/publish", fields("id", id, "expectedSha256", hash, "confirm", true), "已共享文本，未共享授权", null);
                    else if (zip) {
                        try { pickSkillDocument(this, id + ".zip", SkillArchive.zip(BotConfigJson.asObject(data.get("files"))), false); }
                        catch (IOException e) { host().toast("技能不符合纯文本包规范，未导出"); }
                    } else pickSkillDocument(this, id + ".json", text.getBytes(java.nio.charset.StandardCharsets.UTF_8), false);
                });
            });
        }, null, null);
    }

    private void chooseSkillSource() {
        PromptSheet.choose(activity, t, "添加技能 · 安装后默认关闭", new String[]{"技能市场", "设备资源池", "粘贴 Markdown 或 JSON", "GitHub SKILL.md", "自定义 HTTPS 索引", "本地文件或 ZIP", "本地技能目录"}, i -> {
            if (i >= 5) { pickSkillDocument(this, null, null, i == 6); return; }
            if (i <= 1) {
                boolean market = i == 0;
                skillRequest(market ? "/api/skills/market?refresh=1" : "/api/skills/pool", null, "", data -> {
                    List<Map<String, Object>> rows = new ArrayList<>();
                    List<String> labels = new ArrayList<>();
                    for (Object item : BotConfigJson.asArray(data.get("skills"))) {
                        Map<String, Object> sk = BotConfigJson.asObject(item);
                        if (sk == null || Boolean.TRUE.equals(sk.get("builtin")) || Boolean.TRUE.equals(sk.get("localOnly"))) continue;
                        rows.add(sk);
                        labels.add(DashApi.str(sk, "name", "") + " · " + sk.get("id") + " · " + sk.get("version"));
                    }
                    if (rows.isEmpty()) { host().toast(market ? "暂无可安装项" : "资源池为空，请先从已安装技能发布"); return; }
                    PromptSheet.choose(activity, t, "选择技能预览", labels.toArray(new String[0]), j -> {
                        Map<String, Object> row = rows.get(j);
                        if (market) skillRequest("/api/skills/market/preview?full=1&id=" + android.net.Uri.encode((String)row.get("id")), null, "", p -> previewSkill(p, true));
                        else previewImport(fields("poolId", row.get("poolId")));
                    }, null, null);
                });
            } else if (i == 2) {
                PromptSheet.showInput(activity, "本地导入", "粘贴 SKILL.md 或导出的 JSON。不要包含凭据。", "技能正文或 JSON 包", "", true, "预览", this::importSkillText);
            } else ModelsScreen.W.textDialog(activity, t, i == 3 ? "GitHub 文件或目录地址" : "自定义索引地址", "只接受公开 HTTPS 地址，不带参数或凭据。", "https://",
                    InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI, false, null, url -> {
                        if (i == 3) previewImport(fields("url", url));
                        else ModelsScreen.W.textDialog(activity, t, "索引中的技能 id", "输入要预览的技能标识", "", InputType.TYPE_CLASS_TEXT, false, null,
                                id -> previewImport(fields("indexUrl", url, "id", id)));
                    });
        }, null, null);
    }

    private void importSkillText(String raw) {
        String text = raw.replaceFirst("^\uFEFF", "").trim();
        if (!text.startsWith("{")) { previewImport(fields("markdown", text)); return; }
        try {
            Map<String, Object> parsed = BotConfigJson.asObject(BotConfigJson.parse(text));
            if (parsed == null) throw new IllegalArgumentException();
            previewImport(fields("files", parsed.containsKey("files") ? parsed.get("files") : parsed));
        } catch (Exception e) { host().toast("请检查技能包 JSON 格式"); }
    }

    // 通过系统文件选择器授予一次性读写权限，不申请存储权限，不走会忽略脚本附件的归档导入器。
    @SuppressWarnings("deprecation")
    static void pickSkillDocument(Screen source, String filename, byte[] output, boolean tree) {
        android.app.Activity activity = source.activity;
        if (source instanceof SkillLibraryScreen && !SkillLibraryScreen.local()) return;
        SkillDocument fragment = new SkillDocument();
        fragment.owner = source;
        fragment.output = output;
        fragment.tree = tree;
        android.content.Intent intent = new android.content.Intent(tree ? android.content.Intent.ACTION_OPEN_DOCUMENT_TREE
                : (output == null ? android.content.Intent.ACTION_OPEN_DOCUMENT : android.content.Intent.ACTION_CREATE_DOCUMENT));
        intent.putExtra(android.content.Intent.EXTRA_LOCAL_ONLY, true);
        if (!tree) intent.addCategory(android.content.Intent.CATEGORY_OPENABLE).setType(output == null ? "*/*" : filename.endsWith(".zip") ? "application/zip" : "application/json");
        if (tree) source.host().toast("请选本机技能目录，只含 SKILL.md 和可选的 skill.json");
        else if (output == null) {
            intent.putExtra(android.content.Intent.EXTRA_MIME_TYPES, new String[]{"text/*", "application/json", "application/octet-stream", "application/zip", "application/x-zip-compressed"});
            intent.putExtra(android.content.Intent.EXTRA_ALLOW_MULTIPLE, true);
            source.host().toast("选择 SKILL.md 与可选清单，或一个 ZIP、JSON 包");
        } else intent.putExtra(android.content.Intent.EXTRA_TITLE, filename);
        try {
            activity.getFragmentManager().beginTransaction().add(fragment, "skill-document").commitNow();
            fragment.startActivityForResult(intent, 1);
        } catch (RuntimeException e) {
            fragment.detachOwner();
            source.host().toast("系统文件选择器不可用");
        }
    }

    @SuppressWarnings("deprecation")
    public static final class SkillDocument extends android.app.Fragment {
        private Screen owner;
        private byte[] output;
        private boolean tree;

        // SAF 通用提供者不能证明底层是否为链接。目录只接受本机外部存储，核对实际打开的 FD 与所选路径。
        private static Map<String, Object> readTree(ContentResolver resolver, Uri uri) throws Exception {
            if (uri == null || !"content".equals(uri.getScheme()) || !"com.android.externalstorage.documents".equals(uri.getAuthority())
                    || !DocumentsContract.isTreeUri(uri)) throw new IOException();
            String parent = DocumentsContract.getTreeDocumentId(uri);
            String[] parts = parent.split(":", 2);
            if (parts.length != 2 || parts[1].isEmpty() || parts[1].contains("\\")) throw new IOException();
            for (String segment : parts[1].split("/", -1)) if (segment.isEmpty() || segment.equals(".") || segment.equals("..")) throw new IOException();
            String root;
            if ("primary".equals(parts[0])) root = android.os.Environment.getExternalStorageDirectory().getAbsolutePath();
            else if (parts[0].matches("[0-9a-fA-F]{4}-[0-9a-fA-F]{4}")) root = "/storage/" + parts[0];
            else throw new IOException();
            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(uri, parent);
            String[] columns = {Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_FLAGS, Document.COLUMN_SIZE};
            SkillArchive archive = new SkillArchive();
            try (android.database.Cursor c = resolver.query(children, columns, null, null, null)) {
                if (c == null || c.getExtras().getBoolean(DocumentsContract.EXTRA_LOADING) || c.getExtras().containsKey(DocumentsContract.EXTRA_ERROR)) throw new IOException();
                int count = 0;
                while (c.moveToNext()) {
                    String id = c.getString(0), name = c.getString(1);
                    if (++count > 2 || !(parent + "/" + name).equals(id) || c.isNull(2) || Document.MIME_TYPE_DIR.equals(c.getString(2))
                            || c.isNull(3) || (c.getInt(3) & (Document.FLAG_VIRTUAL_DOCUMENT | Document.FLAG_PARTIAL)) != 0
                            || c.isNull(4) || c.getLong(4) <= 0 || c.getLong(4) > SkillArchive.limit(name)) throw new IOException();
                    Uri child = DocumentsContract.buildDocumentUriUsingTree(uri, id);
                    try (android.os.ParcelFileDescriptor fd = resolver.openFileDescriptor(child, "r")) {
                        if (fd == null) throw new IOException();
                        android.system.StructStat stat = android.system.Os.fstat(fd.getFileDescriptor());
                        String actual = android.system.Os.readlink("/proc/self/fd/" + fd.getFd());
                        if (!android.system.OsConstants.S_ISREG(stat.st_mode) || stat.st_nlink != 1 || stat.st_size != c.getLong(4)
                                || !actual.equals(root + "/" + parts[1] + "/" + name)) throw new IOException();
                        try (java.io.InputStream in = new android.os.ParcelFileDescriptor.AutoCloseInputStream(fd)) {
                            byte[] bytes = SkillArchive.bounded(in, SkillArchive.limit(name));
                            if (bytes.length != stat.st_size) throw new IOException();
                            archive.add(name, bytes);
                        }
                    }
                }
            }
            return archive.finish();
        }

        private void detachOwner() {
            owner = null;
            output = null;
            if (isAdded()) getFragmentManager().beginTransaction().remove(this).commitAllowingStateLoss();
        }

        @Override public void onActivityResult(int request, int result, android.content.Intent data) {
            Screen screen = owner;
            byte[] bytes = output;
            detachOwner();
            if (screen == null || result != android.app.Activity.RESULT_OK || data == null || !screen.root.isAttachedToWindow()) return;
            if (!stillCurrent(screen)) { screen.host().toast("操作目标已切换，请重新选择"); return; }
            android.content.ContentResolver resolver = screen.activity.getContentResolver();
            new Thread(() -> {
                try {
                    android.content.ClipData clip = data.getClipData();
                    int count = clip == null ? 1 : clip.getItemCount();
                    if (count < 1 || count > 2 || (bytes != null && count != 1)) throw new IOException();
                    if (tree) {
                        if (clip != null) throw new IOException();
                        preview(screen, readTree(resolver, data.getData()));
                        return;
                    }
                    SkillArchive archive = new SkillArchive();
                    for (int i = 0; i < count; i++) {
                        android.net.Uri uri = clip == null ? data.getData() : clip.getItemAt(i).getUri();
                        if (uri == null || !"content".equals(uri.getScheme())) throw new java.io.IOException();
                        if (bytes != null) {
                            try (java.io.OutputStream out = resolver.openOutputStream(uri, "wt")) { out.write(bytes); }
                            screen.activity.runOnUiThread(() -> screen.host().toast("技能包已导出"));
                            return;
                        }
                        String name = "";
                        try (android.database.Cursor c = resolver.query(uri, new String[]{android.provider.OpenableColumns.DISPLAY_NAME}, null, null, null)) {
                            if (c != null && c.moveToFirst()) { name = c.getString(0); if (c.moveToNext()) throw new IOException(); }
                        }
                        if (name == null || !name.matches("(?i)[^/\\\\]+\\.(md|json|zip)")) throw new IOException();
                        try (java.io.InputStream in = resolver.openInputStream(uri)) {
                            if (count == 1 && name.toLowerCase(java.util.Locale.ROOT).endsWith(".zip")) {
                                preview(screen, SkillArchive.unzip(in)); return;
                            }
                            if (count == 1 && name.toLowerCase(java.util.Locale.ROOT).endsWith(".json")) {
                                String json = SkillArchive.text(SkillArchive.bounded(in, 512 * 1024));
                                if (!json.trim().startsWith("{")) throw new IOException();
                                screen.activity.runOnUiThread(() -> {
                                    if (!stillCurrent(screen)) return;
                                    if (screen instanceof SkillLibraryScreen) ((SkillLibraryScreen)screen).importSkillText(json);
                                    else ((NativeManageScreen)screen).importSkillText(json);
                                });
                                return;
                            }
                            archive.add(name, SkillArchive.bounded(in, SkillArchive.limit(name)));
                        }
                    }
                    preview(screen, archive.finish());
                } catch (Exception e) {
                    screen.activity.runOnUiThread(() -> screen.host().toast(bytes == null ? "请选择本机平铺目录或 ZIP：仅 SKILL.md（64 KB）和可选 skill.json（32 KB），UTF-8，无链接" : "导出失败，请检查文件权限"));
                }
            }, "skill-document").start();
        }

        private boolean stillCurrent(Screen source) {
            if (!source.root.isAttachedToWindow()) return false;
            if (source instanceof SkillLibraryScreen) return SkillLibraryScreen.local();
            return source instanceof NativeManageScreen && ((NativeManageScreen)source).skillBot.equals(source.shell.currentBotId());
        }

        private void preview(Screen source, Map<String, Object> files) {
            source.activity.runOnUiThread(() -> {
                if (!stillCurrent(source)) return;
                if (source instanceof SkillLibraryScreen) ((SkillLibraryScreen)source).previewFiles(files);
                else {
                    NativeManageScreen screen = (NativeManageScreen)source;
                    screen.previewImport(fields("files", files));
                }
            });
        }
    }

    private void previewImport(Map<String, Object> body) {
        skillRequest("/api/skills/import/preview", body, "", data -> previewSkill(data, false));
    }

    private void previewSkill(Map<String, Object> data, boolean market) {
        Map<String, Object> manifest = BotConfigJson.asObject(data.get("manifest"));
        String hash = DashApi.str(data, "sha256", "");
        if (manifest == null || hash.isEmpty()) { host().toast("缺少预览或摘要"); return; }
        String id = DashApi.str(manifest, "id", "");
        boolean locked = Boolean.TRUE.equals(data.get("quarantined"));
        String text = (locked ? "含脚本声明或附件，仅保留说明并标为待隔离授权，不可启用。" : "只保存说明与清单，安装后需单独启用和授权。")
                + "同名更新会重置原授权和名单。\n来源：" + data.get("source") + "\nSHA-256：" + hash + "\n文件：" + data.get("fileNames")
                + "\n技能：" + manifest.get("name") + " · " + manifest.get("version") + "\n声明工具：" + manifest.get("allowedTools") + "\n\n" + data.get("instructions");
        skillSheet("预览 · " + id, text, locked ? "确认隔离保存" : "确认安装", () -> skillRequest(
                market ? "/api/skills/market/install" : "/api/skills/import/install",
                fields("id", id, "expectedSha256", hash, "confirm", true), locked ? "已隔离，未执行脚本" : "已安装，默认关闭", null));
    }

    private void skillSheet(String title, String text, String action, Runnable confirm) {
        ScrollView scroll = new ScrollView(activity);
        TextView value = Ui.text(activity, text, Theme.T_BODY, t.textPrimary);
        value.setTextIsSelectable(true);
        scroll.addView(value);
        PromptSheet.custom(activity, t, title, scroll, action, (dialog, button) -> { dialog.dismiss(); confirm.run(); },
                null, null, "取消", null, true, true, null, null);
    }

    // ================================================================ 2. MCP 管理器（手机适配）

    private void renderMcp() {
        Map<String, Object> st = BotConfigJson.asObject(primaryData);
        List<Object> statusRows = st == null ? null : BotConfigJson.asArray(st.get("status"));
        boolean globalEnabled = false;
        if (st != null && st.get("enabled") instanceof Boolean) {
            globalEnabled = Boolean.TRUE.equals(st.get("enabled"));
        } else if (statusRows != null && !statusRows.isEmpty()) {
            Map<String, Object> first = BotConfigJson.asObject(statusRows.get(0));
            globalEnabled = first != null && Boolean.TRUE.equals(first.get("globalEnabled"));
        }

        LinearLayout top = Ui.addCard(content, activity, t, Theme.S3);
        if (busy || st == null) { top.addView(Ui.text(activity, "正在读取机器人 MCP…", Theme.T_BODY, t.textPrimary)); return; }
        top.addView(Ui.strong(activity, "当前机器人：" + skillBot, Theme.T_CARD, t.textPrimary));
        top.addView(Ui.text(activity, "从本机库选用时只添加停用副本。认证信息和启用状态仅在当前机器人配置。",
                Theme.T_CAP, t.textSecondary), mt(dp(4)));
        top.addView(ModelsScreen.W.switchRow(activity, t, "启用 MCP 外部工具", globalEnabled ? "已开启" : "已关闭", globalEnabled,
                on -> updateMcpConfig(cfg -> cfg.put("enabled", on), on ? "已启用 MCP" : "已关闭 MCP")),
                mt(dp(Theme.S2)));

        libraryButtons(top);
        LinearLayout btns = Ui.row(activity);
        TextView addHttp = Ui.button(activity, t, "单独添加 HTTP", false);
        addHttp.setOnClickListener(v -> showAddRemoteMcpDialog());
        TextView reloadBtn = Ui.button(activity, t, "热重载", false);
        reloadBtn.setOnClickListener(v -> postJsonAndReload("/api/mcp/reload", "{}", "MCP 已热重载"));
        btns.addView(addHttp, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1.5f));
        LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
        rlp.leftMargin = dp(Theme.S1);
        btns.addView(reloadBtn, rlp);
        top.addView(btns, mt(dp(Theme.S2)));

        TextView regBtn = Ui.button(activity, t, "搜索官方 MCP Registry", false);
        regBtn.setOnClickListener(v -> showSearchMcpRegistryDialog());
        top.addView(regBtn, mt(dp(Theme.S1)));

        // 已配置的 MCP 服务
        LinearLayout curCard = Ui.addCard(content, activity, t, Theme.S2);
        curCard.addView(Ui.strong(activity, "已配置 MCP 服务（" + (statusRows == null ? 0 : statusRows.size()) + "）", Theme.T_BODY, t.textPrimary));
        if (statusRows == null || statusRows.isEmpty()) {
            curCard.addView(Ui.text(activity, "暂无服务，请从库中选用或为当前机器人单独添加。",
                    Theme.T_CAP, t.textTertiary), mt(dp(Theme.S1)));
        } else {
            for (int i = 0; i < statusRows.size(); i++) {
                Map<String, Object> item = BotConfigJson.asObject(statusRows.get(i));
                if (item == null) continue;
                curCard.addView(Ui.divider(activity, t));
                final String id = DashApi.str(item, "id", "");
                final String transport = DashApi.str(item, "transport", "stdio");
                final boolean isRemote = "http".equals(transport) || "sse".equals(transport);
                final boolean srvEnabled = item.get("serverEnabled") instanceof Boolean
                        ? Boolean.TRUE.equals(item.get("serverEnabled"))
                        : !Boolean.FALSE.equals(item.get("enabled"));
                boolean ready = Boolean.TRUE.equals(item.get("ready"));
                String err = DashApi.str(item, "error", "");
                List<Object> tools = BotConfigJson.asArray(item.get("tools"));
                int toolCount = tools == null ? 0 : tools.size();
                String endpoint = isRemote ? DashApi.str(item, "url", "") : DashApi.str(item, "command", "");

                LinearLayout head = Ui.row(activity);
                String trLabel = "sse".equals(transport) ? "远程 SSE" : ("http".equals(transport) ? "远程 HTTP" : "本机 stdio");
                head.addView(Ui.strong(activity, id + " (" + trLabel + ")", Theme.T_BODY, t.textPrimary),
                        new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
                String pillText = ready ? ("就绪 · " + toolCount + " 工具") : (srvEnabled ? "未就绪" : "已停用");
                head.addView(Ui.pill(activity, t, pillText,
                        ready ? Ui.TONE_OK : Ui.TONE_NEUTRAL));
                curCard.addView(head, mt(dp(Theme.S1)));
                if (!endpoint.isEmpty()) curCard.addView(Ui.text(activity, endpoint, Theme.T_CAP, t.textSecondary), mt(dp(2)));
                if (!err.isEmpty()) curCard.addView(Ui.text(activity, "状态：" + err, Theme.T_CAP, t.toneStrong), mt(dp(2)));

                LinearLayout ops = Ui.row(activity);
                TextView togBtn = Ui.button(activity, t, srvEnabled ? "停用" : "启用", !srvEnabled);
                togBtn.setOnClickListener(v -> toggleMcpServer(id, !srvEnabled));
                ops.addView(togBtn, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));

                TextView editBtn = Ui.button(activity, t, "编辑", false);
                editBtn.setOnClickListener(v -> showEditMcpServerDialog(id, isRemote));
                LinearLayout.LayoutParams elp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
                elp.leftMargin = dp(Theme.S1);
                ops.addView(editBtn, elp);

                TextView testBtn = Ui.button(activity, t, "测通", false);
                testBtn.setOnClickListener(v -> testExistingMcpServer(id));
                LinearLayout.LayoutParams tlp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
                tlp.leftMargin = dp(Theme.S1);
                ops.addView(testBtn, tlp);

                TextView delBtn = Ui.button(activity, t, "移除", false);
                delBtn.setOnClickListener(v -> PromptSheet.confirm(activity, t, "移除 MCP「" + id + "」？",
                        "将从配置中移除并重载 MCP。", "移除", true,
                        () -> removeMcpServer(id)));
                LinearLayout.LayoutParams dlp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
                dlp.leftMargin = dp(Theme.S1);
                ops.addView(delBtn, dlp);
                curCard.addView(ops, mt(dp(Theme.S1)));
            }
        }

        // 自有精选 MCP 目录
        Map<String, Object> mkt = BotConfigJson.asObject(secondaryData);
        List<Object> mktList = mkt == null ? null : BotConfigJson.asArray(mkt.get("results"));
        LinearLayout mktCard = Ui.addCard(content, activity, t, Theme.S2);
        mktCard.addView(Ui.strong(activity, "Whale OneBot 精选 MCP 目录", Theme.T_BODY, t.textPrimary));
        if (mktList == null || mktList.isEmpty()) {
            skillButton(mktCard, "读取在线精选目录", false, () -> {
                host().toast("正在读取精选目录…");
                new Thread(() -> {
                    DashApi.Result result = extensionRequest("/api/mcp/market", null, 15000);
                    activity.runOnUiThread(() -> {
                        if (!root.isAttachedToWindow() || !skillBot.equals(shell.currentBotId())) return;
                        if (!result.ok) { host().toast("目录读取失败，请检查网络"); return; }
                        secondaryData = result.data; render();
                    });
                }, "mcp-market").start();
            });
        } else {
            for (int i = 0; i < mktList.size(); i++) {
                Map<String, Object> s = BotConfigJson.asObject(mktList.get(i));
                if (s == null) continue;
                mktCard.addView(Ui.divider(activity, t));
                final String title = DashApi.str(s, "title", DashApi.str(s, "id", ""));
                String desc = DashApi.str(s, "description", "");
                final Map<String, Object> srvCfg = BotConfigJson.asObject(s.get("config"));
                LinearLayout r = Ui.row(activity);
                LinearLayout col = Ui.column(activity);
                col.addView(Ui.strong(activity, title, Theme.T_BODY, t.textPrimary));
                if (!desc.isEmpty()) col.addView(Ui.text(activity, desc, Theme.T_CAP, t.textSecondary), mt(dp(2)));
                r.addView(col, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
                if (srvCfg != null) {
                    TextView imp = Ui.button(activity, t, "导入", true);
                    imp.setOnClickListener(v -> importMcpServer(srvCfg, title));
                    r.addView(imp, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
                }
                mktCard.addView(r, mt(dp(Theme.S1)));
            }
        }
    }

    private void showSearchMcpRegistryDialog() {
        ModelsScreen.W.textDialog(activity, t, "搜索官方 MCP Registry",
                "输入关键词（如 search / github / wiki / fetch），将优先展示支持手机直连的远程 HTTP/SSE MCP",
                "", InputType.TYPE_CLASS_TEXT, false, null, query -> {
                    final String q = query == null ? "" : query.trim();
                    host().toast("正在查询官方 MCP Registry…");
                    new Thread(() -> {
                        String path = "/api/mcp/registry?q=" + android.net.Uri.encode(q) + "&limit=15";
                        DashApi.Result r = extensionRequest(path, null, 15000);
                        Map<String, Object> obj = BotConfigJson.asObject(r.data);
                        List<Object> list = obj == null ? null : BotConfigJson.asArray(obj.get("results"));
                        activity.runOnUiThread(() -> {
                            if (!r.ok || list == null || list.isEmpty()) {
                                host().toast(r.ok ? "官方 Registry 未检索到匹配项" : ("查询失败：" + r.error));
                                return;
                            }
                            final List<Map<String, Object>> usable = new ArrayList<Map<String, Object>>();
                            final List<String> labels = new ArrayList<String>();
                            for (Object o : list) {
                                Map<String, Object> m = BotConfigJson.asObject(o);
                                if (m == null || Boolean.TRUE.equals(m.get("unsupported"))) continue;
                                Map<String, Object> cfg = BotConfigJson.asObject(m.get("config"));
                                if (cfg == null) continue;
                                usable.add(m);
                                String tr = "http".equals(DashApi.str(m, "transport", "")) ? "HTTP·手机友好" : "stdio·桌面";
                                labels.add(DashApi.str(m, "title", DashApi.str(m, "id", "mcp")) + " [" + tr + "]");
                            }
                            if (usable.isEmpty()) {
                                host().toast("返回结果中没有可直接导入的服务");
                                return;
                            }
                            PromptSheet.choose(activity, t, "选择要导入的官方 MCP（共 " + usable.size() + " 项）",
                                    labels.toArray(new String[0]), idx -> {
                                        if (idx < 0 || idx >= usable.size()) return;
                                        Map<String, Object> pick = usable.get(idx);
                                        Map<String, Object> cfg = BotConfigJson.asObject(pick.get("config"));
                                        if (cfg != null) importMcpServer(cfg, DashApi.str(pick, "title", "官方 MCP"));
                                    }, null, null);
                        });
                    }, "mcp-registry").start();
                });
    }

    private void showAddRemoteMcpDialog() {
        ModelsScreen.W.textDialog(activity, t, "接入远程 HTTP/SSE MCP",
                "请输入远程 MCP 的完整 https:// 地址（如 https://mcp.context7.com/mcp）",
                "https://", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI, false,
                text -> (text == null || !text.trim().startsWith("http")) ? "必须以 http:// 或 https:// 开头" : null,
                url -> {
                    final String cleanUrl = url.trim();
                    ModelsScreen.W.textDialog(activity, t, "可选：认证令牌（Bearer Token）",
                            "如果该远程 MCP 需要 Authorization 令牌请填入；公开服务直接留空点确定",
                            "", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD, false,
                            null, token -> {
                                Map<String, Object> srv = new LinkedHashMap<String, Object>();
                                String id = "mcp-" + Math.abs(cleanUrl.hashCode() % 10000);
                                srv.put("id", id);
                                srv.put("enabled", Boolean.TRUE);
                                srv.put("transport", "http");
                                srv.put("url", cleanUrl);
                                Map<String, Object> hdrs = new LinkedHashMap<String, Object>();
                                if (token != null && !token.trim().isEmpty()) {
                                    String tk = token.trim();
                                    hdrs.put("Authorization", tk.startsWith("Bearer ") ? tk : ("Bearer " + tk));
                                }
                                srv.put("headers", hdrs);
                                srv.put("timeoutMs", new BotConfigJson.Num("20000"));
                                srv.put("maxCallsPerMinute", new BotConfigJson.Num("30"));
                                srv.put("toolMounting", "direct");
                                testAndAddMcp(srv);
                            });
                });
    }

    private void testAndAddMcp(final Map<String, Object> srv) {
        host().toast("正在测试远程 MCP 连通性…");
        new Thread(() -> {
            String body = "{\"server\":" + BotConfigJson.write(srv) + "}";
            DashApi.Result r = extensionRequest("/api/mcp/test", body, 15000);
            Map<String, Object> resObj = BotConfigJson.asObject(r.data);
            final boolean ok = r.ok && resObj != null && Boolean.TRUE.equals(resObj.get("ok"));
            List<Object> tools = resObj == null ? null : BotConfigJson.asArray(resObj.get("tools"));
            final int count = tools == null ? 0 : tools.size();
            final String err = resObj != null ? DashApi.str(resObj, "error", r.error == null ? "" : r.error) : (r.error == null ? "" : r.error);
            activity.runOnUiThread(() -> {
                if (ok) {
                    importMcpServer(srv, "远程 MCP（测通 " + count + " 个工具）");
                } else {
                    PromptSheet.confirm(activity, t, "连通测试未通过",
                            "测试返回：" + (err.isEmpty() ? "连接超时或格式不符" : err) + "\n是否仍然保存该配置？",
                            "仍然保存", false, () -> importMcpServer(srv, "远程 MCP"));
                }
            });
        }, "mcp-test").start();
    }

    @SuppressWarnings("unchecked")
    private void importMcpServer(final Map<String, Object> srv, final String label) {
        updateMcpConfig(mcpObj -> {
            List<Object> list = BotConfigJson.asArray(mcpObj.get("servers"));
            if (list == null) {
                list = new ArrayList<Object>();
                mcpObj.put("servers", list);
            }
            Map<String, Object> copy = new LinkedHashMap<String, Object>(srv);
            copy.put("enabled", Boolean.FALSE);
            String id = String.valueOf(copy.get("id"));
            for (int i = list.size() - 1; i >= 0; i--) {
                Map<String, Object> old = BotConfigJson.asObject(list.get(i));
                if (old != null && id.equalsIgnoreCase(String.valueOf(old.get("id")))) throw new IllegalArgumentException("已有同名 MCP 服务，未覆盖配置");
            }
            list.add(copy);
        }, "已添加停用的服务：" + label);
    }

    private void toggleMcpServer(final String id, final boolean enable) {
        updateMcpConfig(mcpObj -> {
            if (enable) mcpObj.put("enabled", Boolean.TRUE);
            List<Object> list = BotConfigJson.asArray(mcpObj.get("servers"));
            if (list == null) return;
            for (int i = 0; i < list.size(); i++) {
                Map<String, Object> old = BotConfigJson.asObject(list.get(i));
                if (old != null && id.equals(String.valueOf(old.get("id")))) {
                    old.put("enabled", enable);
                }
            }
        }, (enable ? "已启用 MCP " : "已停用 MCP ") + id);
    }

    private void showEditMcpServerDialog(final String id, final boolean isRemote) {
        new Thread(() -> {
            DashApi.Result cfgRes = extensionRequest("/api/config", null, 10000);
            Map<String, Object> cfg = BotConfigJson.asObject(cfgRes.data);
            Map<String, Object> mcpObj = cfg == null ? null : BotConfigJson.asObject(cfg.get("mcp"));
            List<Object> servers = mcpObj == null ? null : BotConfigJson.asArray(mcpObj.get("servers"));
            Map<String, Object> found = null;
            if (servers != null) {
                for (Object o : servers) {
                    Map<String, Object> m = BotConfigJson.asObject(o);
                    if (m != null && id.equals(String.valueOf(m.get("id")))) { found = m; break; }
                }
            }
            final Map<String, Object> cur = found;
            activity.runOnUiThread(() -> {
                if (cur == null) { host().toast("未找到该 MCP 配置"); return; }
                if (isRemote) {
                    String curUrl = DashApi.str(cur, "url", "");
                    ModelsScreen.W.textDialog(activity, t, "编辑远程 MCP 地址（" + id + "）",
                            "支持 Streamable HTTP 或 SSE 地址（以 http:// 或 https:// 开头）",
                            curUrl, InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI, false,
                            text -> (text == null || !text.trim().startsWith("http")) ? "必须以 http:// 或 https:// 开头" : null,
                            newUrl -> {
                                ModelsScreen.W.textDialog(activity, t, "编辑认证令牌 / API Key（留空保持原值）",
                                        "将写入 Authorization 头（未填 Bearer 前缀时自动补全）；填 CLEAR 可清空原令牌",
                                        "", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD, false,
                                        null, token -> updateMcpConfig(m -> {
                                            List<Object> list = BotConfigJson.asArray(m.get("servers"));
                                            if (list == null) return;
                                            for (Object o : list) {
                                                Map<String, Object> s = BotConfigJson.asObject(o);
                                                if (s == null || !id.equals(String.valueOf(s.get("id")))) continue;
                                                s.put("url", newUrl.trim());
                                                String tk = token == null ? "" : token.trim();
                                                if ("CLEAR".equalsIgnoreCase(tk)) {
                                                    s.put("headers", new LinkedHashMap<String, Object>());
                                                } else if (!tk.isEmpty()) {
                                                    Map<String, Object> hdrs = BotConfigJson.asObject(s.get("headers"));
                                                    if (hdrs == null) { hdrs = new LinkedHashMap<String, Object>(); s.put("headers", hdrs); }
                                                    hdrs.put("Authorization", tk.startsWith("Bearer ") ? tk : ("Bearer " + tk));
                                                }
                                            }
                                        }, "已更新远程 MCP " + id));
                            });
                } else {
                    String curCmd = DashApi.str(cur, "command", "");
                    ModelsScreen.W.textDialog(activity, t, "编辑 stdio 命令（" + id + "）",
                            "可执行程序名（如 npx / uvx / node / python3）",
                            curCmd, InputType.TYPE_CLASS_TEXT, false,
                            text -> (text == null || text.trim().isEmpty()) ? "命令不能为空" : null,
                            newCmd -> {
                                ModelsScreen.W.textDialog(activity, t, "可选：新增/覆盖环境变量（KEY=VALUE）",
                                        "例如 GITHUB_PERSONAL_ACCESS_TOKEN=ghp_xxx；留空则保持原有环境变量不变",
                                        "", InputType.TYPE_CLASS_TEXT, false, null, kv -> updateMcpConfig(m -> {
                                            List<Object> list = BotConfigJson.asArray(m.get("servers"));
                                            if (list == null) return;
                                            for (Object o : list) {
                                                Map<String, Object> s = BotConfigJson.asObject(o);
                                                if (s == null || !id.equals(String.valueOf(s.get("id")))) continue;
                                                s.put("command", newCmd.trim());
                                                String line = kv == null ? "" : kv.trim();
                                                int eq = line.indexOf('=');
                                                if (eq > 0) {
                                                    String ek = line.substring(0, eq).trim();
                                                    String ev = line.substring(eq + 1).trim();
                                                    Map<String, Object> env = BotConfigJson.asObject(s.get("env"));
                                                    if (env == null) { env = new LinkedHashMap<String, Object>(); s.put("env", env); }
                                                    env.put(ek, ev);
                                                }
                                            }
                                        }, "已更新本机 MCP " + id));
                            });
                }
            });
        }, "mcp-edit-load").start();
    }

    private void testExistingMcpServer(final String id) {
        host().toast("正在测试 MCP「" + id + "」连通性…");
        new Thread(() -> {
            DashApi.Result cfgRes = extensionRequest("/api/config", null, 10000);
            Map<String, Object> cfg = BotConfigJson.asObject(cfgRes.data);
            Map<String, Object> mcpObj = cfg == null ? null : BotConfigJson.asObject(cfg.get("mcp"));
            List<Object> servers = mcpObj == null ? null : BotConfigJson.asArray(mcpObj.get("servers"));
            Map<String, Object> found = null;
            if (servers != null) {
                for (Object o : servers) {
                    Map<String, Object> m = BotConfigJson.asObject(o);
                    if (m != null && id.equals(String.valueOf(m.get("id")))) { found = m; break; }
                }
            }
            if (found == null) {
                activity.runOnUiThread(() -> host().toast("未找到该 MCP 配置"));
                return;
            }
            DashApi.Result r = extensionRequest("/api/mcp/test", "{\"server\":" + BotConfigJson.write(found) + "}", 20000);
            Map<String, Object> resObj = BotConfigJson.asObject(r.data);
            boolean ok = r.ok && resObj != null && Boolean.TRUE.equals(resObj.get("ok"));
            List<Object> tools = resObj == null ? null : BotConfigJson.asArray(resObj.get("tools"));
            int count = tools == null ? 0 : tools.size();
            String err = resObj != null ? DashApi.str(resObj, "error", r.error == null ? "" : r.error) : (r.error == null ? "" : r.error);
            activity.runOnUiThread(() -> host().toast(ok
                    ? ("MCP「" + id + "」连通正常（" + count + " 个工具）")
                    : ("MCP「" + id + "」测试失败：" + (err.isEmpty() ? "连接超时" : err))));
        }, "mcp-test-one").start();
    }

    private void removeMcpServer(final String id) {
        updateMcpConfig(mcpObj -> {
            List<Object> list = BotConfigJson.asArray(mcpObj.get("servers"));
            if (list == null) return;
            for (int i = list.size() - 1; i >= 0; i--) {
                Map<String, Object> old = BotConfigJson.asObject(list.get(i));
                if (old != null && id.equals(String.valueOf(old.get("id")))) list.remove(i);
            }
        }, "已移除 MCP " + id);
    }

    private interface MapMutator { void apply(Map<String, Object> m); }

    @SuppressWarnings("unchecked")
    private void updateMcpConfig(final MapMutator mutator, final String okMsg) {
        if (!skillBot.equals(shell.currentBotId()) || !skillBot.equals(DashApi.activeBotId())) { host().toast("机器人已切换，请重新进入"); return; }
        // 只由运行端恢复掩码并写入。超时、冲突或鉴权失败都不再重放到本地配置文件。
        new Thread(() -> {
            try {
                DashApi.Result getRes = extensionRequest("/api/config", null, 10000);
                if (getRes.ok && getRes.data != null) {
                    Map<String, Object> cfg = BotConfigJson.asObject(getRes.data);
                    Map<String, Object> mcpObj = cfg == null ? null : BotConfigJson.asObject(cfg.get("mcp"));
                    if (mcpObj == null) throw new IllegalArgumentException();
                    String before = BotConfigJson.write(mcpObj);
                    mutator.apply(mcpObj);
                    Map<String, Object> patch = new LinkedHashMap<String, Object>();
                    patch.put("mcp", mcpObj);
                    if (localExtensions) patch.put("__expectedMcp", BotConfigJson.parse(before));
                    DashApi.Result postRes = extensionRequest("/api/config", BotConfigJson.write(patch), 25000);
                    if (postRes.ok) {
                        activity.runOnUiThread(() -> {
                            host().toast(okMsg);
                            reload();
                        });
                        return;
                    }
                }
            } catch (IllegalArgumentException conflict) {
                activity.runOnUiThread(() -> host().toast("MCP 配置无效或已有同名服务，未覆盖")); return;
            } catch (Throwable ignore) {}
            activity.runOnUiThread(() -> {
                if (!root.isAttachedToWindow() || !skillBot.equals(shell.currentBotId())) return;
                host().toast("未确认保存，正在刷新 MCP 配置，请核对后再操作");
                reload();
            });
        }, "mcp-update").start();
    }

    // ================================================================ 3. 群梗 / 表情包 / 动态草稿

    private void renderContentOps() {
        // 顶部 3 段切换
        LinearLayout tabs = Ui.row(activity);
        final String[] labels = new String[] { "群梗库", "表情包分析", "动态与日报" };
        for (int i = 0; i < 3; i++) {
            final int idx = i;
            boolean sel = contentTab == idx;
            TextView ch = Ui.text(activity, labels[i], Theme.T_CAP, sel ? t.onAccent : t.textPrimary);
            ch.setGravity(Gravity.CENTER);
            ch.setPadding(dp(8), dp(10), dp(8), dp(10));
            ch.setBackground(Drawables.round(sel ? t.accent : t.ghostFill, sel ? t.accent : t.ghostStroke, dp(1), dp(Theme.R_PILL)));
            ch.setClickable(true);
            ch.setOnClickListener(v -> {
                if (contentTab == idx) return;
                contentTab = idx;
                primaryData = null; secondaryData = null; tertiaryData = null;
                reload();
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
            if (i > 0) lp.leftMargin = dp(Theme.S1);
            tabs.addView(ch, lp);
        }
        content.addView(tabs, mt(dp(Theme.S3)));

        if (contentTab == 0) renderMemesTab();
        else if (contentTab == 1) renderStickersTab();
        else renderMomentsTab();
    }

    private void renderMemesTab() {
        Map<String, Object> m = BotConfigJson.asObject(primaryData);
        List<Object> list = m == null ? null : BotConfigJson.asArray(m.get("entries"));
        LinearLayout card = Ui.addCard(content, activity, t, Theme.S2);
        card.addView(Ui.strong(activity, "群梗库（" + (list == null ? 0 : list.size()) + " 条）", Theme.T_BODY, t.textPrimary));
        TextView addBtn = Ui.button(activity, t, "＋ 新增一条群梗", true);
        addBtn.setOnClickListener(v -> addMemeDialog());
        card.addView(addBtn, mt(dp(Theme.S2)));

        if (list == null || list.isEmpty()) {
            card.addView(Ui.text(activity, "暂无群梗记录。", Theme.T_CAP, t.textTertiary), mt(dp(Theme.S2)));
            return;
        }
        for (int i = 0; i < Math.min(list.size(), 40); i++) {
            Map<String, Object> it = BotConfigJson.asObject(list.get(i));
            if (it == null) continue;
            card.addView(Ui.divider(activity, t));
            final String id = DashApi.str(it, "id", "");
            final String term = DashApi.str(it, "term", "");
            String meaning = DashApi.str(it, "meaning", "");
            String chatKey = DashApi.str(it, "chatKey", "");
            LinearLayout r = Ui.row(activity);
            LinearLayout col = Ui.column(activity);
            col.addView(Ui.strong(activity, term + (chatKey.isEmpty() ? "" : " · " + chatKey), Theme.T_BODY, t.textPrimary));
            if (!meaning.isEmpty()) col.addView(Ui.text(activity, meaning, Theme.T_CAP, t.textSecondary), mt(dp(2)));
            r.addView(col, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
            TextView del = Ui.button(activity, t, "删", false);
            del.setOnClickListener(v -> deleteAndReload("/api/memes", "{\"id\":" + jsonStr(id) + "}", "已删除群梗 " + term));
            r.addView(del, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
            card.addView(r, mt(dp(Theme.S1)));
        }
    }

    private void addMemeDialog() {
        ModelsScreen.W.textDialog(activity, t, "群梗名称", "例如：草 / 典 / 某群专属黑话", "",
                InputType.TYPE_CLASS_TEXT, false,
                s -> (s == null || s.trim().isEmpty()) ? "梗名不能为空" : null,
                term -> ModelsScreen.W.textDialog(activity, t, "含义说明", "告诉机器人这个梗是什么意思", "",
                        InputType.TYPE_CLASS_TEXT, false,
                        s -> (s == null || s.trim().isEmpty()) ? "含义不能为空" : null,
                        meaning -> ModelsScreen.W.textDialog(activity, t, "适用群号（留空=全局）", "例如 group:123456789 或直接填群号", "",
                                InputType.TYPE_CLASS_TEXT, false, null, rawChat -> {
                                    String ck = rawChat == null ? "" : rawChat.trim();
                                    if (ck.matches("\\d{5,15}")) ck = "group:" + ck;
                                    String body = "{\"chatKey\":" + jsonStr(ck) + ",\"term\":" + jsonStr(term.trim())
                                            + ",\"meaning\":" + jsonStr(meaning.trim()) + "}";
                                    postJsonAndReload("/api/memes", body, "已添加群梗「" + term.trim() + "」");
                                })));
    }

    private void renderStickersTab() {
        Map<String, Object> m = BotConfigJson.asObject(primaryData);
        List<Object> list = m == null ? null : BotConfigJson.asArray(m.get("entries"));
        if (list == null && m != null) list = BotConfigJson.asArray(m.get("items"));
        if (list == null && m != null) list = BotConfigJson.asArray(m.get("stickers"));
        Map<String, Object> tagger = m == null ? null : BotConfigJson.asObject(m.get("padTagger"));

        LinearLayout card = Ui.addCard(content, activity, t, Theme.S2);
        card.addView(Ui.strong(activity, "表情包管理与 PAD 情绪向量精标", Theme.T_BODY, t.textPrimary));
        if (tagger != null) {
            long tagged = (long) DashApi.num(tagger, "tagged");
            long total = (long) DashApi.num(tagger, "total");
            boolean running = Boolean.TRUE.equals(tagger.get("running"));
            boolean paused = Boolean.TRUE.equals(tagger.get("paused"));
            String stLabel = running ? "后台精标中…" : (paused ? "已暂停" : (total > 0 && tagged >= total ? "已全部完成" : "待启动"));
            int pct = total > 0 ? (int) Math.round(tagged * 100.0 / total) : 0;
            card.addView(Ui.text(activity,
                    "PAD 精标进度：" + tagged + " / " + total + "（" + pct + "% · " + stLabel + "）",
                    Theme.T_CAP, t.textSecondary), mt(dp(6)));

            LinearLayout padRow = Ui.row(activity);
            TextView startBtn = Ui.button(activity, t, paused ? "继续 PAD 精标" : "启动/继续 PAD 精标", !running);
            startBtn.setOnClickListener(v -> postJsonAndReload("/api/assets/stickers/pad-tagger",
                    "{\"action\":\"resume\"}", "已触发后台 PAD 表情精标"));
            TextView pauseBtn = Ui.button(activity, t, "暂停精标", false);
            pauseBtn.setOnClickListener(v -> postJsonAndReload("/api/assets/stickers/pad-tagger",
                    "{\"action\":\"pause\"}", "已暂停后台 PAD 精标"));
            padRow.addView(startBtn, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1.3f));
            LinearLayout.LayoutParams pLp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 0.9f);
            pLp.leftMargin = dp(Theme.S1);
            padRow.addView(pauseBtn, pLp);
            card.addView(padRow, mt(dp(Theme.S2)));
        }

        TextView analyzeBtn = Ui.button(activity, t, "触发 AI 分析未标注表情包", tagger == null);
        analyzeBtn.setOnClickListener(v -> postJsonAndReload("/api/assets/stickers/analyze", "{\"limit\":10}", "已触发表情包 AI 分析"));
        card.addView(analyzeBtn, mt(dp(Theme.S1)));

        if (list == null || list.isEmpty()) {
            card.addView(Ui.text(activity, "暂无已收藏的表情包。", Theme.T_CAP, t.textTertiary), mt(dp(Theme.S2)));
            return;
        }
        for (int i = 0; i < Math.min(list.size(), 30); i++) {
            Map<String, Object> it = BotConfigJson.asObject(list.get(i));
            if (it == null) continue;
            card.addView(Ui.divider(activity, t));
            final String id = DashApi.str(it, "id", "");
            String desc = DashApi.str(it, "desc",
                    DashApi.str(it, "localNote",
                            DashApi.str(it, "description",
                                    DashApi.str(it, "label", "未标注表情"))));
            if (desc.isEmpty()) desc = "未标注表情";
            StringBuilder meta = new StringBuilder();
            Map<String, Object> pv = BotConfigJson.asObject(it.get("padVector"));
            if (pv != null) {
                double pp = BotConfigJson.numOf(pv.get("p"));
                double pa = BotConfigJson.numOf(pv.get("a"));
                double pd = BotConfigJson.numOf(pv.get("d"));
                if (!Double.isNaN(pp) && !Double.isNaN(pa) && !Double.isNaN(pd)) {
                    meta.append(String.format(java.util.Locale.US, "PAD(%+.1f, %+.1f, %+.1f)", pp, pa, pd));
                }
            }
            List<Object> scenes = BotConfigJson.asArray(it.get("sceneTags"));
            if (scenes != null && !scenes.isEmpty()) {
                if (meta.length() > 0) meta.append(" · ");
                int sMax = Math.min(scenes.size(), 3);
                for (int j = 0; j < sMax; j++) {
                    if (j > 0) meta.append('/');
                    meta.append(String.valueOf(scenes.get(j)));
                }
            }
            long useCount = (long) DashApi.num(it, "useCount");
            long lastUsed = (long) DashApi.num(it, "lastUsedAt");
            if (useCount > 0) {
                if (meta.length() > 0) meta.append(" · ");
                meta.append("用过 ").append(useCount).append(" 次");
                if (lastUsed > 0) meta.append("（").append(DashApi.when(lastUsed)).append("）");
            }

            LinearLayout r = Ui.row(activity);
            LinearLayout left = Ui.column(activity);
            left.addView(Ui.text(activity, desc, Theme.T_CAP, t.textPrimary), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
            if (meta.length() > 0) {
                left.addView(Ui.text(activity, meta.toString(), Theme.T_CAP, t.textTertiary), mt(dp(2)));
            }
            r.addView(left, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
            if (!id.isEmpty()) {
                TextView del = Ui.button(activity, t, "删", false);
                del.setOnClickListener(v -> deleteAndReload("/api/assets/stickers/" + id, "", "已删除表情包"));
                r.addView(del, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
            }
            card.addView(r, mt(dp(Theme.S1)));
        }
    }

    private void renderMomentsTab() {
        Map<String, Object> dm = BotConfigJson.asObject(primaryData);
        Map<String, Object> gd = BotConfigJson.asObject(secondaryData);
        Map<String, Object> ab = BotConfigJson.asObject(tertiaryData);

        LinearLayout c1 = Ui.addCard(content, activity, t, Theme.S2);
        c1.addView(Ui.strong(activity, "每日 QQ 空间动态", Theme.T_BODY, t.textPrimary));
        c1.addView(Ui.text(activity, "启用状态：" + (dm != null && Boolean.TRUE.equals(dm.get("enabled")) ? "已启用" : "未启用")
                + " · 自动发布：" + (dm != null && Boolean.TRUE.equals(dm.get("autoPublish")) ? "开启" : "仅草稿"),
                Theme.T_CAP, t.textSecondary), mt(dp(4)));
        TextView draftBtn = Ui.button(activity, t, "立即生成一条动态草稿（不自动发布）", true);
        draftBtn.setOnClickListener(v -> postJsonAndReload("/api/daily-moments/run", "{\"dryRun\":true}", "已触发生成今日动态草稿"));
        c1.addView(draftBtn, mt(dp(Theme.S2)));

        List<Object> recs = dm == null ? null : BotConfigJson.asArray(dm.get("records"));
        if (recs != null && !recs.isEmpty()) {
            for (int i = 0; i < Math.min(recs.size(), 5); i++) {
                Map<String, Object> r = BotConfigJson.asObject(recs.get(i));
                if (r == null) continue;
                c1.addView(Ui.divider(activity, t));
                final String rid = DashApi.str(r, "id", "");
                String txt = DashApi.str(r, "text", DashApi.str(r, "content", ""));
                String status = DashApi.str(r, "status", "");
                c1.addView(Ui.text(activity, "[" + status + "] " + txt, Theme.T_CAP, t.textPrimary), mt(dp(Theme.S1)));
                if ("draft".equalsIgnoreCase(status) && !rid.isEmpty()) {
                    TextView pub = Ui.button(activity, t, "发布这条草稿", false);
                    pub.setOnClickListener(v -> PromptSheet.confirm(activity, t, "发布动态到 QQ 空间？",
                            txt, "确认发布", false,
                            () -> postJsonAndReload("/api/daily-moments/records/" + rid + "/publish", "{}", "已提交发布")));
                    c1.addView(pub, mt(dp(Theme.S1)));
                }
            }
        }

        LinearLayout c2 = Ui.addCard(content, activity, t, Theme.S2);
        c2.addView(Ui.strong(activity, "群日报与管理员早报", Theme.T_BODY, t.textPrimary));
        c2.addView(Ui.text(activity,
                "群日报：" + (gd != null && Boolean.TRUE.equals(gd.get("enabled")) ? "已启用" : "未启用")
                        + "\n管理员早报：" + (ab != null && Boolean.TRUE.equals(ab.get("enabled")) ? "已启用" : "未启用"),
                Theme.T_CAP, t.textSecondary), mt(dp(4)));
    }

    // ================================================================ 4. 长期语义记忆（LivingMemory）

    private void renderLivingMemory() {
        Map<String, Object> rootObj = BotConfigJson.asObject(primaryData);
        Map<String, Object> cfgObj = rootObj == null ? null : BotConfigJson.asObject(rootObj.get("config"));
        Map<String, Object> stObj = rootObj == null ? null : BotConfigJson.asObject(rootObj.get("status"));
        Map<String, Object> statsObj = stObj == null ? null : BotConfigJson.asObject(stObj.get("stats"));
        boolean enabled = cfgObj != null && Boolean.TRUE.equals(cfgObj.get("enabled"));
        String lmMode = cfgObj == null ? "shadow" : DashApi.str(cfgObj, "mode", "shadow");
        long activeCount = statsObj == null ? 0 : (long) DashApi.num(statsObj, "active");
        long totalCount = statsObj == null ? 0 : (long) DashApi.num(statsObj, "total");

        LinearLayout top = Ui.addCard(content, activity, t, Theme.S3);
        top.addView(Ui.strong(activity, "长期语义记忆", Theme.T_CARD, t.textPrimary));
        top.addView(Ui.text(activity, (enabled ? ("已启用 · " + lmMode) : "已关闭")
                + (totalCount > 0 ? (" · 活跃 " + activeCount + " / 共 " + totalCount + " 条") : ""),
                Theme.T_CAP, t.textSecondary), mt(dp(4)));

        LinearLayout modeRow = Ui.row(activity);
        TextView btnActive = Ui.button(activity, t, "固化上线", enabled && "active".equals(lmMode));
        btnActive.setOnClickListener(v -> saveLivingMemoryMode(true, "active"));
        TextView btnShadow = Ui.button(activity, t, "影子观察", enabled && !"active".equals(lmMode));
        btnShadow.setOnClickListener(v -> saveLivingMemoryMode(true, "shadow"));
        TextView btnOff = Ui.button(activity, t, "关闭", !enabled);
        btnOff.setOnClickListener(v -> saveLivingMemoryMode(false, "shadow"));
        modeRow.addView(btnActive, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1.2f));
        LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
        sLp.leftMargin = dp(Theme.S1);
        modeRow.addView(btnShadow, sLp);
        LinearLayout.LayoutParams oLp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 0.8f);
        oLp.leftMargin = dp(Theme.S1);
        modeRow.addView(btnOff, oLp);
        top.addView(modeRow, mt(dp(Theme.S2)));

        // 召回测试卡（支持跨所有活跃会话自动聚合召回）
        LinearLayout recallCard = Ui.addCard(content, activity, t, Theme.S2);
        recallCard.addView(Ui.strong(activity, "语义召回测试", Theme.T_BODY, t.textPrimary));
        final EditText qBox = new EditText(activity);
        qBox.setSingleLine(true);
        qBox.setHint("输入关键词或问题测试召回");
        Ui.styleInput(qBox, activity, t);
        recallCard.addView(qBox, mt(dp(Theme.S1)));
        TextView testBtn = Ui.button(activity, t, "测试语义召回", true);
        testBtn.setOnClickListener(v -> {
            final String q = qBox.getText().toString().trim();
            if (q.isEmpty()) { host().toast("先输入测试关键词"); return; }
            new Thread(() -> {
                DashApi.Result r = DashApi.post(activity, "/api/living-memory/recall-test",
                        "{\"query\":" + jsonStr(q) + ",\"limit\":6}", 15000);
                String summary;
                if (r != null && r.ok && r.data != null) {
                    Map<String, Object> m = BotConfigJson.asObject(r.data);
                    List<Object> hits = m == null ? null : BotConfigJson.asArray(m.get("results"));
                    if (hits == null && m != null) hits = BotConfigJson.asArray(m.get("items"));
                    if (hits == null && m != null) hits = BotConfigJson.asArray(m.get("memories"));
                    if (hits == null || hits.isEmpty()) summary = "未命中相关长期记忆。";
                    else {
                        StringBuilder sb = new StringBuilder("命中 " + hits.size() + " 条：\n");
                        for (int i = 0; i < hits.size(); i++) {
                            Map<String, Object> h = BotConfigJson.asObject(hits.get(i));
                            if (h == null) continue;
                            String sc = DashApi.str(h, "scopeKey", "");
                            String body = DashApi.str(h, "summary", DashApi.str(h, "content", ""));
                            sb.append(i + 1).append(". ");
                            if (!sc.isEmpty()) sb.append("[").append(DashKit.chatLabel(sc)).append("] ");
                            sb.append(body).append('\n');
                        }
                        summary = sb.toString().trim();
                    }
                } else {
                    summary = "召回失败：" + (r == null || r.error == null ? "请检查运行端状态" : r.error);
                }
                final String out = summary;
                activity.runOnUiThread(() -> { lastRecallSummary = out; render(); });
            }, "lm-recall").start();
        });
        recallCard.addView(testBtn, mt(dp(Theme.S1)));
        if (!lastRecallSummary.isEmpty()) {
            recallCard.addView(Ui.text(activity, lastRecallSummary, Theme.T_CAP, t.textPrimary), mt(dp(Theme.S2)));
        }

        // 记忆条目列表 + 手动录入 + 双时间轴历史开关
        Map<String, Object> memObj = BotConfigJson.asObject(secondaryData);
        List<Object> items = memObj == null ? null : BotConfigJson.asArray(memObj.get("entries"));
        if (items == null && memObj != null) items = BotConfigJson.asArray(memObj.get("items"));
        if (items == null && memObj != null) items = BotConfigJson.asArray(memObj.get("memories"));
        LinearLayout listCard = Ui.addCard(content, activity, t, Theme.S2);
        listCard.addView(Ui.strong(activity, "最近长期记忆（" + (items == null ? 0 : items.size()) + "）", Theme.T_BODY, t.textPrimary));

        LinearLayout actionRow = Ui.row(activity);
        TextView addMem = Ui.button(activity, t, "＋ 手动录入", false);
        addMem.setOnClickListener(v -> ModelsScreen.W.textDialog(activity, t, "录入长期记忆",
                "填写需要长期记住的事实或约定", "", InputType.TYPE_CLASS_TEXT, true,
                s -> (s == null || s.trim().isEmpty()) ? "内容不能为空" : null,
                txt -> postJsonAndReload("/api/living-memory/memories",
                        "{\"scopeKey\":\"owner-global\",\"type\":\"fact\",\"summary\":" + jsonStr(DashKit.cut(txt.trim(), 80))
                                + ",\"content\":" + jsonStr(txt.trim()) + "}", "已录入长期记忆")));
        TextView histToggle = Ui.button(activity, t,
                showHistoricalMemories ? "含历史已过时 ✓" : "含历史已过时", showHistoricalMemories);
        histToggle.setOnClickListener(v -> {
            showHistoricalMemories = !showHistoricalMemories;
            reload();
        });
        actionRow.addView(addMem, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        LinearLayout.LayoutParams hLp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1.15f);
        hLp.leftMargin = dp(Theme.S1);
        actionRow.addView(histToggle, hLp);
        listCard.addView(actionRow, mt(dp(Theme.S2)));

        if (items != null) {
            for (int i = 0; i < Math.min(items.size(), 25); i++) {
                Map<String, Object> it = BotConfigJson.asObject(items.get(i));
                if (it == null) continue;
                listCard.addView(Ui.divider(activity, t));
                final String id = DashApi.str(it, "id", "");
                String txt = DashApi.str(it, "summary", DashApi.str(it, "content", ""));
                String statusStr = DashApi.str(it, "status", "active");
                boolean archived = "archived".equalsIgnoreCase(statusStr);
                boolean superseded = "superseded".equalsIgnoreCase(statusStr);
                boolean inactive = archived || superseded;

                // ACT-R 清晰度与双时间轴标注
                String clarityPrefix = "";
                StringBuilder meta = new StringBuilder();
                Map<String, Object> actr = BotConfigJson.asObject(it.get("actr"));
                if (actr != null && !inactive) {
                    String clarity = DashApi.str(actr, "clarity", "");
                    String clarityLabel = DashApi.str(actr, "clarityLabel", "");
                    if (!clarityLabel.isEmpty()) clarityPrefix = "[" + clarityLabel + "] ";
                    else if ("clear".equalsIgnoreCase(clarity) || "vivid".equalsIgnoreCase(clarity)) clarityPrefix = "[清晰记得] ";
                    else if ("fuzzy".equalsIgnoreCase(clarity) || "vague".equalsIgnoreCase(clarity)) clarityPrefix = "[隐约记得] ";
                    double actScore = BotConfigJson.numOf(actr.get("activation"));
                    if (!Double.isNaN(actScore)) {
                        meta.append(String.format(java.util.Locale.US, "ACT-R %.2f", actScore));
                    }
                }
                long vFrom = (long) DashApi.num(it, "validFrom");
                long vTo = (long) DashApi.num(it, "validTo");
                if (vFrom > 0 || vTo > 0) {
                    if (meta.length() > 0) meta.append(" · ");
                    meta.append("生效 ");
                    meta.append(vFrom > 0 ? formatYearMonth(vFrom) : "早期");
                    meta.append(" ~ ");
                    meta.append(vTo > 0 ? formatYearMonth(vTo) : "至今");
                }
                if (superseded) {
                    if (meta.length() > 0) meta.append(" · ");
                    meta.append("已被新事实替代（留痕可恢复）");
                }

                String statusPrefix = archived ? "[已归档] " : (superseded ? "[已过时] " : clarityPrefix);
                LinearLayout r = Ui.row(activity);
                LinearLayout left = Ui.column(activity);
                left.addView(Ui.text(activity, statusPrefix + txt, Theme.T_CAP,
                        inactive ? t.textTertiary : t.textPrimary), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
                if (meta.length() > 0) {
                    left.addView(Ui.text(activity, meta.toString(), Theme.T_CAP, t.textTertiary), mt(dp(2)));
                }
                r.addView(left, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
                if (!id.isEmpty()) {
                    TextView act = Ui.button(activity, t, inactive ? "恢复" : "归档", false);
                    act.setOnClickListener(v -> postJsonAndReload(
                            "/api/living-memory/memories/" + id + (inactive ? "/restore" : "/archive"),
                            "{\"confirm\":true}", inactive ? "已恢复记忆" : "已归档记忆"));
                    r.addView(act, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
                }
                listCard.addView(r, mt(dp(Theme.S1)));
            }
        }
    }

    private static String formatYearMonth(long ms) {
        if (ms <= 0) return "";
        java.util.Calendar cal = java.util.Calendar.getInstance();
        cal.setTimeInMillis(ms);
        return String.format(java.util.Locale.US, "%04d-%02d",
                cal.get(java.util.Calendar.YEAR), cal.get(java.util.Calendar.MONTH) + 1);
    }

    private void saveLivingMemoryMode(boolean enabled, String lmMode) {
        String body = "{\"livingMemory\":{\"enabled\":" + enabled + ",\"mode\":" + jsonStr(lmMode) + "}}";
        postJsonAndReload("/api/config", body, "长期语义记忆已更新为 " + (enabled ? lmMode : "关闭"));
    }

    // ================================================================ 公共工具

    private void postJsonAndReload(final String path, final String jsonBody, final String okMsg) {
        new Thread(() -> {
            DashApi.Result r = "mcp".equals(mode) ? extensionRequest(path, jsonBody, 15000) : DashApi.post(activity, path, jsonBody, 15000);
            activity.runOnUiThread(() -> {
                host().toast(r.ok ? okMsg : ("操作失败：" + (r.error == null ? "未知错误" : r.error)));
                reload();
            });
        }, "native-post").start();
    }

    private void deleteAndReload(final String path, final String jsonBody, final String okMsg) {
        new Thread(() -> {
            DashApi.Result r = DashApi.delete(activity, path, jsonBody, 15000);
            activity.runOnUiThread(() -> {
                host().toast(r.ok ? okMsg : ("删除失败：" + (r.error == null ? "未知错误" : r.error)));
                reload();
            });
        }, "native-del").start();
    }

    private static String jsonStr(String s) {
        String v = s == null ? "" : s;
        StringBuilder sb = new StringBuilder(v.length() + 2);
        sb.append('"');
        for (int i = 0; i < v.length(); i++) {
            char c = v.charAt(i);
            if (c == '"') sb.append("\\\"");
            else if (c == '\\') sb.append("\\\\");
            else if (c == '\n') sb.append("\\n");
            else if (c == '\r') sb.append("\\r");
            else sb.append(c);
        }
        sb.append('"');
        return sb.toString();
    }

    private LinearLayout.LayoutParams mt(int top) {
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = top;
        return lp;
    }
}
