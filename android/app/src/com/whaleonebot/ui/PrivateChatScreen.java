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

    PrivateChatScreen(AppShell shell, BotConfigHost host) {
        super(shell);
        this.cfg = host;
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
            loaded = false;
            ensureLoaded();
            render();
            host().toast("已恢复已保存的私聊设置");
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
            data = BotConfigJson.parse(raw);
            Object pc = BotConfigJson.get(data, "privateChat");
            enabled = BotConfigJson.get(pc, "enabled") == null || ModelsScreen.U.truthy(BotConfigJson.get(pc, "enabled"));
            replyCooldownSec = intOf(BotConfigJson.get(pc, "replyCooldownSec"), 0, 0, 3600);
            proactiveEnabled = ModelsScreen.U.truthy(BotConfigJson.get(pc, "proactiveEnabled"));
            allowImage = BotConfigJson.get(pc, "allowImage") == null || ModelsScreen.U.truthy(BotConfigJson.get(pc, "allowImage"));
            allowVoice = BotConfigJson.get(pc, "allowVoice") == null || ModelsScreen.U.truthy(BotConfigJson.get(pc, "allowVoice"));
            maxMessagesPerRun = intOf(BotConfigJson.get(pc, "maxMessagesPerRun"), 3, 1, 10);
            personaId = ModelsScreen.U.s(BotConfigJson.get(pc, "personaId")).trim();
        } catch (Throwable ex) {
            loadError = "读取配置失败：" + ex.getMessage();
        }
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
        c1.addView(switchRow("允许私聊主动关怀", "开启后机器人会偶尔向熟络好友主动发私信问候", proactiveEnabled,
                on -> proactiveEnabled = on));

        List<Object> allowPriv = BotConfigJson.asArray(BotConfigJson.get(data, "allow.private"));
        int allowCount = allowPriv == null ? 0 : allowPriv.size();
        c1.addView(Ui.divider(activity, t));
        LinearLayout wlRow = Ui.row(activity);
        wlRow.setPadding(0, dp(Theme.S2), 0, dp(Theme.S1));
        LinearLayout wlInfo = Ui.column(activity);
        wlInfo.addView(Ui.strong(activity, "私聊白名单", Theme.T_BODY, t.textPrimary));
        wlInfo.addView(Ui.text(activity,
                allowCount > 0 ? ("当前允许 " + allowCount + " 位好友私聊（支持一键拉取全部好友）")
                        : "当前未填私聊白名单 · 点击前往挑选好友",
                Theme.T_CAP, t.textSecondary));
        wlRow.addView(wlInfo, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        TextView wlBtn = Ui.button(activity, t, "选好友", false);
        wlBtn.setOnClickListener(v -> shell.pushBotConfigGroup(shell.currentBotId(), "白名单"));
        wlRow.addView(wlBtn, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        c1.addView(wlRow, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 区块 2：回复节奏与多模态
        TextView s2 = Ui.strong(activity, "回复节奏与多模态", Theme.T_CAP, t.textSecondary);
        LinearLayout.LayoutParams s2lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        s2lp.topMargin = dp(Theme.S3);
        s2lp.bottomMargin = dp(Theme.S1);
        body.addView(s2, s2lp);

        LinearLayout c2 = Ui.addCard(body, activity, t, 0);
        c2.addView(Ui.strong(activity, "私聊回复冷却（秒）", Theme.T_BODY, t.textPrimary));
        c2.addView(Ui.text(activity, "0 = 不限制，对方每发一句都立即响应；设 10~60 可防刷屏连发",
                Theme.T_CAP, t.textSecondary));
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
        c2.addView(Ui.text(activity, "默认 3 条，限制私聊一次回复拆成多少个气泡（1~10）",
                Theme.T_CAP, t.textSecondary));
        maxMsgsInput = new EditText(activity);
        maxMsgsInput.setInputType(InputType.TYPE_CLASS_NUMBER);
        maxMsgsInput.setSingleLine(true);
        maxMsgsInput.setText(String.valueOf(maxMessagesPerRun));
        Ui.styleInput(maxMsgsInput, activity, t);
        LinearLayout.LayoutParams milp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        milp.topMargin = dp(Theme.S1);
        c2.addView(maxMsgsInput, milp);

        c2.addView(Ui.divider(activity, t));
        c2.addView(switchRow("私聊允许发送图片/表情包", "关闭后私聊仅发文字", allowImage, on -> allowImage = on));
        c2.addView(Ui.divider(activity, t));
        c2.addView(switchRow("私聊允许发送语音", "需已配置语音合成 TTS", allowVoice, on -> allowVoice = on));

        // 区块 3：私聊专属人设
        TextView s3 = Ui.strong(activity, "私聊专属人设", Theme.T_CAP, t.textSecondary);
        LinearLayout.LayoutParams s3lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        s3lp.topMargin = dp(Theme.S3);
        s3lp.bottomMargin = dp(Theme.S1);
        body.addView(s3, s3lp);

        LinearLayout c3 = Ui.addCard(body, activity, t, 0);
        LinearLayout pRow = Ui.row(activity);
        LinearLayout pInfo = Ui.column(activity);
        pInfo.addView(Ui.strong(activity, "当前私聊人设", Theme.T_BODY, t.textPrimary));
        pInfo.addView(Ui.text(activity,
                personaId.isEmpty() ? "跟随全局默认人设" : ("独立人设：" + personaId),
                Theme.T_CAP, t.textSecondary));
        pRow.addView(pInfo, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        TextView pickBtn = Ui.button(activity, t, "选择人设", false);
        pickBtn.setOnClickListener(v -> showPersonaPicker());
        pRow.addView(pickBtn, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        c3.addView(pRow, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        body.addView(new View(activity), Ui.llp(MATCH_PARENT, dp(Theme.TOUCH + Theme.S4 + 24)));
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
                    render();
                })
                .setNegativeButton("取消", null)
                .show();
    }

    @SuppressWarnings("unchecked")
    private void save() {
        try {
            if (cooldownInput != null) {
                replyCooldownSec = intOf(cooldownInput.getText().toString().trim(), 0, 0, 3600);
            }
            if (maxMsgsInput != null) {
                maxMessagesPerRun = intOf(maxMsgsInput.getText().toString().trim(), 3, 1, 10);
            }
            Object base = (data instanceof Map) ? BotConfigJson.deepCopy(data) : new LinkedHashMap<String, Object>();
            if (!(base instanceof Map)) base = new LinkedHashMap<String, Object>();
            Map<String, Object> pc = new LinkedHashMap<String, Object>();
            pc.put("enabled", enabled);
            pc.put("replyCooldownSec", replyCooldownSec);
            pc.put("proactiveEnabled", proactiveEnabled);
            pc.put("allowVoice", allowVoice);
            pc.put("allowImage", allowImage);
            pc.put("maxMessagesPerRun", maxMessagesPerRun);
            pc.put("personaId", personaId);
            ((Map<String, Object>) base).put("privateChat", pc);
            if (cfg != null && cfg.saveConfigJson(BotConfigJson.write(base))) {
                data = base;
                host().toast("私聊设置已保存");
                render();
            } else {
                host().toast("保存失败，请重试");
            }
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
