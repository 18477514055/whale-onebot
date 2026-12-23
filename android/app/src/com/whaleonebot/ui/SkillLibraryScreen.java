package com.whaleonebot.ui;

import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/** 设备扩展库的技能页。只管理纯文本资源，与运行中的机器人、控制台及其授权完全分开。 */
final class SkillLibraryScreen extends Screen {
    private static final String KIND = "skills";
    private boolean pending;

    SkillLibraryScreen(AppShell shell) { super(shell); }

    static boolean local() { return !RemoteBridge.isRemote() && !BotRegistry.isRemoteMode(); }
    private boolean current() { return root.isAttachedToWindow() && local(); }

    @Override void build() {
        root.removeAllViews();
        ScrollView scroll = new ScrollView(activity);
        scroll.setFillViewport(true);
        scroll.setVerticalScrollBarEnabled(false);
        root.addView(scroll, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));
        LinearLayout content = Ui.column(activity);
        int pad = dp(Theme.S4);
        content.setPadding(pad, pad, pad, pad);
        scroll.addView(content, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        content.addView(header("技能中心"));
        if (!local()) { note(content, "请切回本机管理设备扩展库。"); return; }
        LinearLayout top = Ui.addCard(content, activity, t, Theme.S3);
        note(top, "保存到本机扩展库后，各机器人可分别选用。更新或删除库中的文本不会改变已安装副本和工具授权。");
        button(top, "从内置市场添加", true, this::catalog);
        button(top, "从文件、ZIP 或目录导入", false, () -> PromptSheet.choose(activity, t, "导入本机技能",
                new String[]{"文件或 ZIP", "技能目录"}, i -> NativeManageScreen.pickSkillDocument(this, null, null, i == 1), null, null));
        button(top, "粘贴 Markdown 或 JSON", false, () -> PromptSheet.showInput(activity, "粘贴技能", "只保存纯文本。请勿包含密钥、登录信息或私人内容。",
                "SKILL.md 或导出的 JSON 包", "", true, "检查内容", this::importSkillText));
        note(content, "正在读取本机技能…");
        new Thread(() -> {
            try {
                List<JSONObject> rows = ExtensionLibrary.list(activity, KIND);
                activity.runOnUiThread(() -> {
                    if (!local()) return;
                    content.removeViewAt(content.getChildCount() - 1);
                    LinearLayout list = Ui.addCard(content, activity, t, Theme.S3);
                    list.addView(Ui.strong(activity, "已配置技能（" + rows.size() + "）", Theme.T_CARD, t.textPrimary));
                    if (rows.isEmpty()) note(list, "还没有技能。先从内置市场选一项，或导入自己的说明。");
                    for (JSONObject row : rows) {
                        button(list, row.optString("name") + " · " + row.optString("id"), false, () -> inspect(row));
                        if (!row.optString("description").isEmpty()) note(list, row.optString("description"));
                    }
                });
            } catch (Exception e) {
                activity.runOnUiThread(() -> { content.removeViewAt(content.getChildCount() - 1); button(content, "读取失败，重新加载", false, this::build); });
            }
        }, "skill-library-list").start();
    }

    private void note(LinearLayout parent, String label) {
        parent.addView(Ui.text(activity, label, Theme.T_BODY, t.textSecondary), gap());
    }
    private LinearLayout.LayoutParams gap() {
        LinearLayout.LayoutParams p = Ui.llp(MATCH_PARENT, WRAP_CONTENT); p.topMargin = dp(Theme.S2); return p;
    }
    private void button(LinearLayout parent, String label, boolean primary, Runnable onClick) {
        TextView button = Ui.button(activity, t, label, primary);
        button.setOnClickListener(v -> { if (current() && !pending) onClick.run(); });
        parent.addView(button, gap());
    }

    private interface Job { Runnable run() throws Exception; }
    private void work(Job job, String error) {
        if (!current() || pending) return;
        pending = true;
        host().toast("正在处理本机技能…");
        new Thread(() -> {
            Runnable result;
            try { if (!local()) throw new IOException(); result = job.run(); }
            catch (Exception e) { result = () -> host().toast(error); }
            final Runnable done = result;
            activity.runOnUiThread(() -> { pending = false; if (current()) done.run(); });
        }, "skill-library").start();
    }

    private void catalog() {
        work(() -> {
            JSONArray entries = ExtensionLibrary.catalog(activity, KIND).getJSONArray("skills");
            if (entries.length() == 0 || entries.length() > 200) throw new IOException();
            List<String> labels = new ArrayList<>();
            List<JSONObject> items = new ArrayList<>();
            for (int i = 0; i < entries.length(); i++) {
                JSONObject entry = entries.getJSONObject(i);
                labels.add(entry.getString("name") + " · " + entry.getString("id"));
                items.add(entry);
            }
            return () -> PromptSheet.choose(activity, t, "内置技能市场", labels.toArray(new String[0]), i -> {
                JSONObject entry = items.get(i);
                prepare(() -> SkillLibraryEntry.catalog(entry, name -> activity.getAssets().open("extension-catalog/packs/" + name)), "内置市场");
            }, null, null);
        }, "内置目录不可用，请检查安装资源");
    }

    void importSkillText(String text) { prepare(() -> SkillLibraryEntry.fromText(text), "本地文本"); }
    void previewFiles(Map<String, Object> files) { prepare(() -> SkillLibraryEntry.validate(files), "本机文件"); }
    private interface Source { SkillLibraryEntry read() throws Exception; }
    private void prepare(Source source, String label) {
        work(() -> {
            SkillLibraryEntry item = source.read();
            String digest = "";
            for (JSONObject row : ExtensionLibrary.list(activity, KIND)) {
                if (item.id.equals(row.optString("id"))) digest = row.getString("digest");
            }
            final String previous = digest;
            return () -> show(item, label + (previous.isEmpty() ? " · 新增" : " · 替换同名库条目"), previous.isEmpty() ? "确认入库" : "确认替换", () -> work(() -> {
                ExtensionLibrary.put(activity, KIND, item.id, item.name, item.description, item.payload(), previous);
                return () -> { host().toast("已保存到本机技能库，未给机器人安装或授权"); build(); };
            }, "保存失败，库可能已变化。请重新读取后再试"));
        }, "未入库：请检查文件摘要、清单、大小及敏感内容，仅支持纯文本技能");
    }

    private void inspect(JSONObject row) {
        work(() -> {
            SkillLibraryEntry entry = SkillLibraryEntry.selected(row);
            return () -> show(entry, "本机扩展库", "从库中删除", () -> PromptSheet.confirm(activity, t,
                    "从本机库删除「" + entry.name + "」？", "不会卸载任何机器人已安装的副本。", "确认删除", true, () -> work(() -> {
                        ExtensionLibrary.remove(activity, KIND, entry.id, row.getString("digest"));
                        return () -> { host().toast("已从本机库删除"); build(); };
                    }, "删除失败，库可能已变化，请重新读取")));
        }, "该条目的格式或内容校验未通过");
    }

    private void show(SkillLibraryEntry item, String source, String label, Runnable action) {
        ScrollView scroll = new ScrollView(activity);
        TextView text = Ui.text(activity, source + "\n" + item.name + " · " + item.id + "\nSHA-256：" + item.fingerprint
                + "\n\n" + item.files.getOrDefault("skill.json", "单文件技能") + "\n\n" + item.files.get("SKILL.md"), Theme.T_BODY, t.textPrimary);
        text.setTextIsSelectable(true); scroll.addView(text);
        PromptSheet.custom(activity, t, "技能预览", scroll, label, (d, v) -> { d.dismiss(); if (current()) action.run(); },
                null, null, "取消", null, true, true, null, null);
    }
}

/** 不依赖 Activity、当前账号和服务端。保存、从库挑选都重验，行元数据不能代替正文。 */
final class SkillLibraryEntry {
    final Map<String, Object> files;
    final String id, name, description, fingerprint;
    private static final String ID = "(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|constructor)$)[a-z0-9][a-z0-9-]{1,63}";
    private static final Pattern SENSITIVE = Pattern.compile("(?i)(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{12,}|github_pat_\\w+|AKIA[A-Z0-9]{16})|\\bbearer\\s+[\\w.~-]{6}|https?://[^/\\s]+@|(?:authorization|cookies?|sessdata|bili_jct|passw(?:or)?d|secret|api[_-]?keys?|tokens?|private[_-]?key|密钥|密码)[\"']?\\s*[:=：]\\s*\\S)");
    private static void check(boolean ok) throws IOException { if (!ok) throw new IOException("技能内容校验失败"); }
    private static String sha(byte[] data) throws Exception {
        StringBuilder hex = new StringBuilder();
        for (byte b : java.security.MessageDigest.getInstance("SHA-256").digest(data)) hex.append(Integer.toHexString((b & 255) | 256).substring(1));
        return hex.toString();
    }
    private static String value(Map<String, Object> meta, String key, String fallback) throws IOException {
        if (!meta.containsKey(key)) return fallback;
        Object v = meta.get(key); check(v instanceof String); return ((String)v).trim();
    }
    private SkillLibraryEntry(Map<String, Object> checked) throws Exception {
        files = checked;
        String md = (String)files.get("SKILL.md"), json = (String)files.get("skill.json");
        check(!SENSITIVE.matcher(md).find());
        Map<String, Object> meta = new LinkedHashMap<>();
        if (json != null) {
            check(!SENSITIVE.matcher(json).find());
            meta = BotConfigJson.asObject(BotConfigJson.parse(json));
            check(meta != null && !SENSITIVE.matcher(meta.toString()).find() && !Boolean.TRUE.equals(meta.get("quarantined")));
            check("SKILL.md".equals(value(meta, "instructions", "SKILL.md")));
            check(value(meta, "version", "1.0.0").matches("\\d+\\.\\d+\\.\\d+(?:[-+][0-9A-Za-z.-]+)?"));
            for (String key : new String[]{"allowedTools", "triggers"}) if (meta.containsKey(key)) {
                List<Object> list = BotConfigJson.asArray(meta.get(key));
                check(list != null && list.size() <= (key.equals("allowedTools") ? 40 : 30));
                for (Object v : list) check(v instanceof String && (!key.equals("allowedTools") || ((String)v).matches("[a-zA-Z0-9_]{1,64}")));
            }
        } else {
            Matcher header = Pattern.compile("^---\\r?\\n([\\s\\S]*?)\\r?\\n---(?:\\r?\\n|$)").matcher(md);
            if (header.find()) {
                Matcher lines = Pattern.compile("(?m)^(id|name|description):[ \\t]*(.*)$").matcher(header.group(1));
                while (lines.find()) meta.put(lines.group(1), lines.group(2).trim().replaceAll("^['\"]|['\"]$", ""));
            }
        }
        String label = value(meta, "name", "");
        id = value(meta, "id", label.matches(ID) ? label : "md-" + sha(md.getBytes(StandardCharsets.UTF_8)).substring(0,16));
        check(id.matches(ID));
        Matcher heading = Pattern.compile("(?m)^#[ \\t]+(.+)$").matcher(md);
        name = !label.isEmpty() ? label : heading.find() ? heading.group(1).trim() : id;
        description = value(meta, "description", "");
        check(!name.isEmpty() && name.length() <= 60 && description.length() <= 200 && (json == null || !label.isEmpty()));
        fingerprint = sha(((json == null ? "" : json) + "\0" + md).getBytes(StandardCharsets.UTF_8));
    }

    static SkillLibraryEntry validate(Map<String, Object> files) throws Exception {
        check(files != null && files.size() <= 2);
        SkillArchive archive = new SkillArchive();
        for (Map.Entry<String, Object> file : files.entrySet()) {
            check(file.getValue() instanceof String);
            String data = (String)file.getValue();
            check(data.length() <= SkillArchive.limit(file.getKey()) && StandardCharsets.UTF_8.newEncoder().canEncode(data));
            archive.add(file.getKey(), data.getBytes(StandardCharsets.UTF_8));
        }
        return new SkillLibraryEntry(archive.finish());
    }
    static SkillLibraryEntry fromText(String raw) throws Exception {
        check(raw != null && raw.length() <= 512 * 1024);
        String text = raw.trim();
        if (!text.startsWith("{")) {
            Map<String, Object> files = new LinkedHashMap<>(); files.put("SKILL.md", text); return validate(files);
        }
        // 导出包最多两层，仅字符串叶子。先限制嵌套，避免对不可信 JSON 做无界递归解析。
        int depth = 0, start = 0; boolean quoted = false;
        java.util.Set<String> keys = new java.util.HashSet<>();
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (quoted && c == '\\') i++;
            else if (c == '"') {
                if (!quoted) start = i + 1;
                else {
                    int next = i + 1;
                    while (next < text.length() && Character.isWhitespace(text.charAt(next))) next++;
                    if (next < text.length() && text.charAt(next) == ':') {
                        String key = text.substring(start, i);
                        check((key.equals("files") || key.equals("skill.json") || key.equals("SKILL.md")) && keys.add(key));
                    }
                }
                quoted = !quoted;
            }
            else if (!quoted && c == '{') check(++depth <= 2);
            else if (!quoted && c == '}') check(--depth >= 0);
            else if (!quoted) check(c != '[' && c != ']');
        }
        Map<String, Object> parsed = BotConfigJson.asObject(BotConfigJson.parse(text));
        check(parsed != null);
        if (parsed.containsKey("files")) { check(parsed.size() == 1); parsed = BotConfigJson.asObject(parsed.get("files")); }
        return validate(parsed);
    }
    interface Assets { InputStream open(String path) throws IOException; }
    static SkillLibraryEntry catalog(JSONObject item, Assets source) throws Exception {
        String id = item.getString("id"); check(id.matches(ID));
        JSONObject refs = item.getJSONObject("files"); check(refs.length() == 2);
        SkillArchive archive = new SkillArchive();
        for (String name : new String[]{"skill.json", "SKILL.md"}) {
            JSONObject ref = refs.getJSONObject(name);
            check(("./packs/" + id + "/" + name).equals(ref.getString("path")));
            try (InputStream in = source.open(id + "/" + name)) {
                byte[] bytes = SkillArchive.bounded(in, SkillArchive.limit(name));
                check(bytes.length == ref.getInt("bytes") && sha(bytes).equals(ref.getString("sha256")));
                archive.add(name, bytes);
            }
        }
        SkillLibraryEntry entry = new SkillLibraryEntry(archive.finish()); check(entry.id.equals(id)); return entry;
    }
    JSONObject payload() throws Exception { return new JSONObject().put("files", new JSONObject(files)); }
    static SkillLibraryEntry selected(JSONObject row) throws Exception {
        JSONObject payload = row.getJSONObject("payload"); check(payload.length() == 1);
        JSONObject stored = payload.getJSONObject("files"); check(stored.length() <= 2);
        Map<String, Object> files = new LinkedHashMap<>();
        java.util.Iterator<String> keys = stored.keys();
        while (keys.hasNext()) { String key = keys.next(); files.put(key, stored.get(key)); }
        SkillLibraryEntry entry = validate(files); check(entry.id.equals(row.getString("id"))); return entry;
    }
}
