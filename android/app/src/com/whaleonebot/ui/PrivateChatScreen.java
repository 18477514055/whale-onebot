package com.whaleonebot.ui;

import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * [layer: shell-android] 「私聊设置」专属页：补齐与「按群设置」对称的私聊高频微调能力。
 *
 * <p>读写 {@code config.json} 下的 {@code privateChat.*} 字段，并支持一键跳转私聊白名单好友选择器。
 */
final class PrivateChatScreen extends Screen {

    private final BotConfigHost cfg;
    private final BotConfigScreen.SaveSession saves;
    private Map<String, Object> initial;
    private boolean leaving;

    private Object data;
    private boolean loaded;
    private String loadError;

    private boolean enabled = true;
    private int replyCooldownSec = 0;
    private boolean proactiveEnabled = false;
    private boolean allowImage = true;
    private boolean allowVoice = true;
    private int maxMessagesPerRun = 3;
    private String personaId = "";

    private LinearLayout body;
    private EditText cooldownInput;
    private EditText maxMsgsInput;
    private TextView personaLabel;
    private TextView whitelistLabel;
    private boolean visitingWhitelist;

    PrivateChatScreen(AppShell shell, BotConfigHost host) {
        super(shell);
        this.cfg = host;
        this.saves = new BotConfigScreen.SaveSession(this, host);
    }

    @Override
    void build() {
        root.removeAllViews();
        FrameLayout page = new FrameLayout(activity);
        root.addView(page, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));

        LinearLayout col = Ui.column(activity);
        col.setPadding(dp(Theme.S4), dp(Theme.S3 + 4), dp(Theme.S4), dp(Theme.S4));

        ScrollView scroll = new ScrollView(activity);
        scroll.setFillViewport(true);
        scroll.setVerticalScrollBarEnabled(false);
        scroll.addView(col, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        page.addView(scroll, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));

        body = Ui.column(activity);
        col.addView(body, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        FrameLayout bottomBar = Ui.card(activity, t);
        LinearLayout barRow = Ui.row(activity);
        barRow.setPadding(dp(Theme.S3), dp(Theme.S2), dp(Theme.S2), dp(Theme.S2));
        TextView reloadBtn = Ui.button(activity, t, "重新载入", false);
        reloadBtn.setOnClickListener(v -> {
            if (hasUnsavedChanges()) saves.confirmDiscard(this::reload);
            else reload();
        });
        TextView saveBtn = Ui.button(activity, t, "保存私聊设置", true);
        saveBtn.setOnClickListener(v -> save());
        barRow.addView(reloadBtn, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f));
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
        slp.leftMargin = dp(Theme.S1);
        barRow.addView(saveBtn, slp);
        bottomBar.addView(barRow, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        FrameLayout.LayoutParams barLp = new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT);
        barLp.gravity = Gravity.BOTTOM;
        barLp.leftMargin = dp(Theme.S4);
        barLp.rightMargin = dp(Theme.S4);
        barLp.bottomMargin = dp(Theme.S3);
        page.addView(bottomBar, barLp);

        ensureLoaded();
        render();
    }

    private void reload() {
        loaded = false;
        ensureLoaded();
        if (loadError != null && initial != null) {
            host().toast(loadError + "，草稿保留");
            loadError = null;
            return;
        }
        render();
        if (loadError == null) host().toast("已恢复已保存的私聊设置");
    }

    private void ensureLoaded() {
        if (loaded) return;
        loaded = true;
        loadError = null;
        try {
            String raw = cfg == null ? null : cfg.loadConfigJson();
            if (raw == null || raw.trim().isEmpty()) {
                loadError = "读不到 config.json";
                return;
            }
            loadForm(BotConfigJson.parse(raw));
        } catch (Throwable ex) {
            loadError = "读取配置失败：" + ex.getMessage();
        }
    }

    private void loadForm(Object doc) {
        Object pc = BotConfigJson.get(doc, "privateChat");
        if (!BotConfigJson.isObject(doc) || (pc != BotConfigJson.MISSING && !BotConfigJson.isObject(pc)))
            throw new IllegalArgumentException("私聊配置不是对象");
        data = doc;
        enabled = !BotConfigJson.has(pc, "enabled") || ModelsScreen.U.truthy(BotConfigJson.get(pc, "enabled"));
        replyCooldownSec = intOf(BotConfigJson.displayValue(doc, "privateChat.replyCooldownSec"), 0, 0, 3600);
        proactiveEnabled = ModelsScreen.U.truthy(BotConfigJson.get(pc, "proactiveEnabled"));
        allowImage = !BotConfigJson.has(pc, "allowImage") || ModelsScreen.U.truthy(BotConfigJson.get(pc, "allowImage"));
        allowVoice = !BotConfigJson.has(pc, "allowVoice") || ModelsScreen.U.truthy(BotConfigJson.get(pc, "allowVoice"));
        maxMessagesPerRun = intOf(BotConfigJson.displayValue(doc, "privateChat.maxMessagesPerRun"), 3, 1, 10);
        personaId = ModelsScreen.U.s(BotConfigJson.get(pc, "personaId")).trim();
        initial = form();
    }

    private void render() {
        if (body == null) return;
        body.removeAllViews();
        body.addView(header("私聊设置"), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        if (loadError != null) {
            LinearLayout errCard = Ui.addCard(body, activity, t, Theme.S3);
            errCard.addView(Ui.text(activity, loadError, Theme.T_BODY, t.textSecondary));
            return;
        }

        // 区块 1：总开关与白名单状态
        LinearLayout c1 = Ui.addCard(body, activity, t, Theme.S3);
        c1.addView(switchRow("启用私聊回复", "关闭后机器人将忽略所有好友/临时私聊消息（不触发唤醒）", enabled,
                on -> enabled = on));
        c1.addView(Ui.divider(activity, t));
        c1.addView(switchRow("允许私聊主动关怀（兼容项）", "可保存，未确认当前核心使用此开关", proactiveEnabled,
                on -> proactiveEnabled = on));

        c1.addView(Ui.divider(activity, t));
        LinearLayout wlRow = Ui.row(activity);
        wlRow.setPadding(0, dp(Theme.S2), 0, dp(Theme.S1));
        LinearLayout wlInfo = Ui.column(activity);
        wlInfo.addView(Ui.strong(activity, "私聊白名单", Theme.T_BODY, t.textPrimary));
        whitelistLabel = Ui.text(activity, whitelistSummary(data), Theme.T_CAP, t.textSecondary);
        wlInfo.addView(whitelistLabel);
        wlRow.addView(wlInfo, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        TextView wlBtn = Ui.button(activity, t, "选好友", false);
        wlBtn.setOnClickListener(v -> {
            visitingWhitelist = true;
            shell.pushBotConfigGroup(shell.currentBotId(), "白名单");
        });
        wlRow.addView(wlBtn, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        c1.addView(wlRow, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 区块 2：回复节奏与多模态
        TextView s2 = Ui.strong(activity, "回复节奏与多模态（兼容项）", Theme.T_CAP, t.textSecondary);
        LinearLayout.LayoutParams s2lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        s2lp.topMargin = dp(Theme.S3);
        s2lp.bottomMargin = dp(Theme.S1);
        body.addView(s2, s2lp);

        LinearLayout c2 = Ui.addCard(body, activity, t, 0);
        c2.addView(Ui.strong(activity, "私聊回复冷却（秒）", Theme.T_BODY, t.textPrimary));
        c2.addView(Ui.text(activity, "0～3600 秒。以下设置保留供兼容使用，未确认当前核心执行私聊冷却、拆分或媒体限制。",
                Theme.T_CAP, t.textSecondary));
        showAliasNotice(c2, "privateChat.replyCooldownSec");
        cooldownInput = new EditText(activity);
        cooldownInput.setInputType(InputType.TYPE_CLASS_NUMBER);
        cooldownInput.setSingleLine(true);
        cooldownInput.setText(String.valueOf(replyCooldownSec));
        Ui.styleInput(cooldownInput, activity, t);
        LinearLayout.LayoutParams cilp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        cilp.topMargin = dp(Theme.S1);
        c2.addView(cooldownInput, cilp);

        c2.addView(Ui.divider(activity, t));
        c2.addView(Ui.strong(activity, "单轮最多连发条数", Theme.T_BODY, t.textPrimary));
        c2.addView(Ui.text(activity, "每轮气泡数（1～10）",
                Theme.T_CAP, t.textSecondary));
        showAliasNotice(c2, "privateChat.maxMessagesPerRun");
        maxMsgsInput = new EditText(activity);
        maxMsgsInput.setInputType(InputType.TYPE_CLASS_NUMBER);
        maxMsgsInput.setSingleLine(true);
        maxMsgsInput.setText(String.valueOf(maxMessagesPerRun));
        Ui.styleInput(maxMsgsInput, activity, t);
        LinearLayout.LayoutParams milp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        milp.topMargin = dp(Theme.S1);
        c2.addView(maxMsgsInput, milp);

        c2.addView(Ui.divider(activity, t));
        c2.addView(switchRow("私聊允许发送图片/表情包", "兼容项，不代替工具权限", allowImage, on -> allowImage = on));
        c2.addView(Ui.divider(activity, t));
        c2.addView(switchRow("私聊允许发送语音", "需已配置语音合成 TTS", allowVoice, on -> allowVoice = on));

        // 区块 3：私聊专属人设
        TextView s3 = Ui.strong(activity, "私聊专属人设（兼容项，未确认核心使用）", Theme.T_CAP, t.textSecondary);
        LinearLayout.LayoutParams s3lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        s3lp.topMargin = dp(Theme.S3);
        s3lp.bottomMargin = dp(Theme.S1);
        body.addView(s3, s3lp);

        LinearLayout c3 = Ui.addCard(body, activity, t, 0);
        LinearLayout pRow = Ui.row(activity);
        LinearLayout pInfo = Ui.column(activity);
        pInfo.addView(Ui.strong(activity, "当前私聊人设", Theme.T_BODY, t.textPrimary));
        personaLabel = Ui.text(activity, personaText(), Theme.T_CAP, t.textSecondary);
        pInfo.addView(personaLabel);
        pRow.addView(pInfo, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        TextView pickBtn = Ui.button(activity, t, "选择人设", false);
        pickBtn.setOnClickListener(v -> showPersonaPicker());
        pRow.addView(pickBtn, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        c3.addView(pRow, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        body.addView(new View(activity), Ui.llp(MATCH_PARENT, dp(Theme.TOUCH + Theme.S4 + 24)));
    }

    private String whitelistSummary(Object doc) {
        List<Object> items = BotConfigJson.asArray(BotConfigJson.get(doc, "allow.private"));
        return items == null || items.isEmpty() ? "名单为空，实际范围取决于放行设置" : "名单已登记 " + items.size() + " 位好友";
    }

    @Override void onAttach() {
        super.onAttach();
        if (!visitingWhitelist) return;
        visitingWhitelist = false;
        // 有草稿时不能重置基线，否则无法发现专页在同一字段上的冲突。
        try {
            Object latest = BotConfigJson.parse(cfg.loadConfigJson());
            if (!BotConfigJson.isObject(latest)) throw new IllegalArgumentException();
            if (hasUnsavedChanges()) whitelistLabel.setText(whitelistSummary(latest));
            else { loadForm(latest); render(); }
        } catch (Exception ex) { whitelistLabel.setText("未能刷新名单，请重新载入"); }
    }

    private View switchRow(String title, String sub, boolean checked, java.util.function.Consumer<Boolean> onChange) {
        LinearLayout row = Ui.row(activity);
        row.setPadding(0, dp(Theme.S1), 0, dp(Theme.S1));
        LinearLayout info = Ui.column(activity);
        info.addView(Ui.strong(activity, title, Theme.T_BODY, t.textPrimary));
        info.addView(Ui.text(activity, sub, Theme.T_CAP, t.textSecondary));
        row.addView(info, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        Switch sw = new Switch(activity);
        sw.setChecked(checked);
        sw.setOnCheckedChangeListener((btn, isChecked) -> onChange.accept(isChecked));
        row.addView(sw, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        return row;
    }

    private void showAliasNotice(LinearLayout box, String path) {
        String notice = BotConfigJson.aliasNotice(data, path);
        if (!notice.isEmpty()) box.addView(Ui.text(activity, notice, Theme.T_CAP, t.textPrimary));
    }

    private String personaText() {
        return personaId.isEmpty() ? "跟随全局默认人设" : ("独立人设：" + personaId);
    }

    private void showPersonaPicker() {
        List<String> labels = new ArrayList<String>();
        List<String> ids = new ArrayList<String>();
        labels.add("跟随全局默认人设");
        ids.add("");
        List<Object> custom = BotConfigJson.asArray(BotConfigJson.get(data, "customPersonas"));
        if (custom != null) {
            for (int i = 0; i < custom.size(); i++) {
                Map<String, Object> m = BotConfigJson.asObject(custom.get(i));
                if (m == null) continue;
                String id = ModelsScreen.U.s(m.get("id")).trim();
                String name = ModelsScreen.U.s(m.get("name")).trim();
                if (!id.isEmpty()) {
                    labels.add(name.isEmpty() ? id : name);
                    ids.add(id);
                }
            }
        }
        String[] arr = labels.toArray(new String[0]);
        new android.app.AlertDialog.Builder(activity)
                .setTitle("选择私聊专属人设")
                .setItems(arr, (d, idx) -> {
                    personaId = ids.get(idx);
                    personaLabel.setText(personaText());
                })
                .setNegativeButton("取消", null)
                .show();
    }

    private Map<String, Object> form() {
        Map<String, Object> values = new LinkedHashMap<>();
        values.put("enabled", enabled);
        values.put("replyCooldownSec", replyCooldownSec);
        values.put("proactiveEnabled", proactiveEnabled);
        values.put("allowVoice", allowVoice);
        values.put("allowImage", allowImage);
        values.put("maxMessagesPerRun", maxMessagesPerRun);
        values.put("personaId", personaId);
        return values;
    }

    @Override boolean hasUnsavedChanges() {
        return initial != null && (!initial.equals(form())
                || !String.valueOf(replyCooldownSec).equals(cooldownInput.getText().toString())
                || !String.valueOf(maxMessagesPerRun).equals(maxMsgsInput.getText().toString()));
    }

    @Override boolean handleBack() {
        if (leaving || !hasUnsavedChanges()) return false;
        saves.confirmDiscard(() -> { leaving = true; shell.handleBack(); });
        return true;
    }

    private void save() {
        if (initial == null || loadError != null) { host().toast("请先重新载入配置"); return; }
        try {
            int cooldown = Integer.parseInt(cooldownInput.getText().toString().trim());
            int bubbles = Integer.parseInt(maxMsgsInput.getText().toString().trim());
            if (cooldown < 0 || cooldown > 3600 || bubbles < 1 || bubbles > 10) throw new NumberFormatException();
            replyCooldownSec = cooldown;
            maxMessagesPerRun = bubbles;
            Map<String, Object> values = form();
            if (values.equals(initial)) { host().toast("没有需要保存的改动"); return; }
            Object draft = BotConfigJson.deepCopy(data);
            for (String key : values.keySet()) if (!values.get(key).equals(initial.get(key)))
                BotConfigJson.setEdited(draft, "privateChat." + key, values.get(key));
            saves.save(data, draft, result -> {
                loadForm(result);
                host().toast("私聊设置已保存");
                render();
            });
        } catch (NumberFormatException ex) {
            host().toast("请填写整数：冷却 0～3600 秒，气泡数 1～10");
        } catch (Throwable ex) {
            host().toast("保存出错：" + ex.getMessage());
        }
    }

    private static int intOf(Object raw, int def, int min, int max) {
        if (raw == null) return def;
        try {
            int v = (int) Math.round(Double.parseDouble(String.valueOf(raw).trim()));
            return Math.max(min, Math.min(max, v));
        } catch (Throwable ignored) {
            return def;
        }
    }
}
