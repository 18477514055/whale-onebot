package com.whaleonebot.ui;

import android.text.InputType;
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
 * 「按群设置」：独立单群详情子页架构（告别弹窗遮挡），支持：
 * <ul>
 *   <li>非 Hook 一键刷新全部群名（Web CGI 优先）+ 本地群名缓存 + 手动修改群备注；</li>
 *   <li>逐群精调回复概率（0~100）、被 @ 冷却、戳一戳冷却，不重写对话模式；</li>
 *   <li>逐群独立人设覆盖（{@code personaPerChat["group:<id>"]}）与记忆隔离开关；</li>
 *   <li>保存后严格保持当前滚动位置不回顶。</li>
 * </ul>
 */
final class PerGroupScreen extends Screen {

    private final BotConfigHost cfg;
    private final BotConfigScreen.SaveSession saves;
    private Map<String, Object> initial;
    private boolean leaving;

    private Object data;
    private boolean loaded;
    private String loadError;
    private boolean refreshingNames = false;

    /** 当前点进编辑的群号；null = 群列表页，非空 = 独立单群设置子页。 */
    private String selectedGroupId = null;

    /** 全部群全局默认配置草稿（回复概率、@ 冷却、戳一戳冷却）。 */
    private int globalRandomPercent = 5;
    private int globalMentionCooldown = 60;
    private int globalPokeCooldown = 60;

    /** 群号 → 是否独立覆盖全局（false = 跟随全局默认，true = 本群使用独立参数）。 */
    private final LinkedHashMap<String, Boolean> overrideDraft = new LinkedHashMap<String, Boolean>();
    /** 群号 → 概率（0~100）。 */
    private final LinkedHashMap<String, Integer> probDraft = new LinkedHashMap<String, Integer>();
    /** 群号 → 被 @ 冷却（秒；null = 跟随全局，0 = 不限制）。 */
    private final LinkedHashMap<String, Integer> mentionCdDraft = new LinkedHashMap<String, Integer>();
    /** 群号 → 戳一戳冷却（秒；null = 跟随全局，0 = 不限制）。 */
    private final LinkedHashMap<String, Integer> pokeCdDraft = new LinkedHashMap<String, Integer>();
    /** 群号 → 独立人设模板 id / 名称（空串 = 跟随全局人设）。 */
    private final LinkedHashMap<String, String> personaDraft = new LinkedHashMap<String, String>();
    /** 群号 → 独立记忆隔离标志（true = 仅使用本群记忆，false = 默认全局/共享）。 */
    private final LinkedHashMap<String, Boolean> isolatedMemDraft = new LinkedHashMap<String, Boolean>();

    private ScrollView pageScroll;
    private int savedListScrollY = 0;
    private int savedDetailScrollY = 0;
    private LinearLayout body;
    private FrameLayout bottomBar;

    private EditText globalProbInput;
    private EditText globalMentionInput;
    private EditText globalPokeInput;
    private EditText detailProbInput;
    private EditText detailMentionInput;
    private EditText detailPokeInput;

    PerGroupScreen(AppShell shell, BotConfigHost host) {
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

        pageScroll = new ScrollView(activity);
        pageScroll.setFillViewport(true);
        pageScroll.setVerticalScrollBarEnabled(false);
        pageScroll.addView(col, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        page.addView(pageScroll, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));

        body = Ui.column(activity);
        col.addView(body, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 底部固定保存栏（保存后严格保持当前滚动位置，绝不跳回顶部）
        bottomBar = Ui.card(activity, t);
        LinearLayout row = Ui.row(activity);
        row.setPadding(dp(Theme.S3), dp(Theme.S2), dp(Theme.S2), dp(Theme.S2));
        TextView discard = Ui.button(activity, t, "重新载入", false);
        discard.setOnClickListener(v -> {
            if (hasUnsavedChanges()) saves.confirmDiscard(this::reload);
            else reload();
        });
        TextView saveBtn = Ui.button(activity, t, "保存配置", true);
        saveBtn.setOnClickListener(v -> {
            if (selectedGroupId != null) {
                if (!applyDetailInputs(selectedGroupId)) return;
            } else {
                if (!applyGlobalInputs()) return;
            }
            save();
        });
        row.addView(discard, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f));
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
        slp.leftMargin = dp(Theme.S1);
        row.addView(saveBtn, slp);
        bottomBar.addView(row, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        FrameLayout.LayoutParams barLp = new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT);
        barLp.gravity = Gravity.BOTTOM;
        barLp.leftMargin = dp(Theme.S4);
        barLp.rightMargin = dp(Theme.S4);
        barLp.bottomMargin = dp(Theme.S3);
        page.addView(bottomBar, barLp);

        ensureLoaded();
        render();
    }

    @Override
    boolean handleBack() {
        if (selectedGroupId != null) {
            if (!applyDetailInputs(selectedGroupId)) return true;
            selectedGroupId = null;
            savedDetailScrollY = 0;
            render();
            return true;
        }
        if (!leaving && hasUnsavedChanges()) {
            saves.confirmDiscard(() -> { leaving = true; shell.handleBack(); });
            return true;
        }
        return false;
    }

    // ------------------------------------------------------------------ 数据

    private void reload() {
        loaded = false;
        ensureLoaded();
        if (loadError != null && initial != null) {
            host().toast(loadError + "，草稿保留");
            loadError = null;
            return;
        }
        render();
        if (loadError == null) host().toast("已恢复为已保存配置");
    }

    private void ensureLoaded() {
        if (loaded) return;
        loaded = true;
        loadError = null;
        try {
            String json = cfg == null ? null : cfg.loadConfigJson();
            if (json == null || json.trim().isEmpty()) {
                loadError = "读不到 config.json";
                return;
            }
            loadForm(BotConfigJson.parse(json));
        } catch (Throwable ex) {
            loadError = "读取配置失败：" + ex.getMessage();
        }
    }

    private void loadForm(Object doc) {
            if (!BotConfigJson.isObject(doc)) throw new IllegalArgumentException("配置不是对象");
            data = doc;
            List<Object> list = BotConfigJson.asArray(BotConfigJson.get(data, "allow.groups"));
            Map<String, Object> ps = BotConfigJson.asObject(BotConfigJson.get(data, "store.groupSliderPos"));
            Map<String, Object> mcd = BotConfigJson.asObject(BotConfigJson.get(data, "conversation.groupMentionCooldownSec"));
            Map<String, Object> pcd = BotConfigJson.asObject(BotConfigJson.get(data, "conversation.groupPokeCooldownSec"));
            Map<String, Object> ppc = BotConfigJson.asObject(BotConfigJson.get(data, "personaPerChat"));
            Map<String, Object> mpc = BotConfigJson.asObject(BotConfigJson.get(data, "memoryPerChat"));
            Object gd = BotConfigJson.get(data, "groupDefaults");
            int fallback = intOf(BotConfigJson.displayValue(data, "groupDefaults.randomPercent"),
                    intOf(BotConfigJson.get(data, "store.contextSliderPos"),
                            intOf(BotConfigJson.get(data, "store.randomPercent"), 5)));
            globalRandomPercent = fallback;
            Integer gMcd = optCooldown(BotConfigJson.get(gd, "mentionCooldownSec"));
            if (gMcd == null) gMcd = optCooldown(BotConfigJson.get(data, "conversation.mentionCooldownSec"));
            globalMentionCooldown = gMcd == null ? 60 : gMcd;
            Integer gPcd = optCooldown(BotConfigJson.get(gd, "pokeCooldownSec"));
            if (gPcd == null) gPcd = optCooldown(BotConfigJson.get(data, "conversation.pokeCooldownSec"));
            globalPokeCooldown = gPcd == null ? 60 : gPcd;

            overrideDraft.clear();
            probDraft.clear();
            mentionCdDraft.clear();
            pokeCdDraft.clear();
            personaDraft.clear();
            isolatedMemDraft.clear();

            for (int i = 0; list != null && i < list.size(); i++) {
                String id = list.get(i) == null ? "" : String.valueOf(list.get(i)).trim();
                if (id.isEmpty()) continue;
                boolean hasCustomProb = ps != null && ps.get(id) != null;
                Integer mcdVal = mcd != null ? optCooldown(mcd.get(id)) : null;
                Integer pcdVal = pcd != null ? optCooldown(pcd.get(id)) : null;
                overrideDraft.put(id, hasCustomProb || mcdVal != null || pcdVal != null);
                probDraft.put(id, hasCustomProb ? intOf(ps.get(id), fallback) : fallback);
                mentionCdDraft.put(id, mcdVal);
                pokeCdDraft.put(id, pcdVal);

                String pTpl = "";
                if (ppc != null) {
                    Map<String, Object> gp = BotConfigJson.asObject(ppc.get("group:" + id));
                    if (gp != null) {
                        pTpl = str(gp.get("templateId")).trim();
                        if (pTpl.isEmpty()) pTpl = str(gp.get("botName")).trim();
                    }
                }
                personaDraft.put(id, pTpl);

                boolean iso = false;
                if (mpc != null) {
                    Map<String, Object> gm = BotConfigJson.asObject(mpc.get("group:" + id));
                    if (gm != null && Boolean.TRUE.equals(gm.get("isolated"))) iso = true;
                }
                isolatedMemDraft.put(id, iso);
            }
            initial = form();
            if (!probDraft.containsKey(selectedGroupId)) selectedGroupId = null;
    }

    // ------------------------------------------------------------------ 渲染

    private void render() {
        if (body == null) return;
        if (pageScroll != null) {
            if (globalProbInput != null) savedListScrollY = pageScroll.getScrollY();
            else if (selectedGroupId != null) savedDetailScrollY = pageScroll.getScrollY();
        }
        globalProbInput = null;
        globalMentionInput = null;
        globalPokeInput = null;
        detailProbInput = null;
        detailMentionInput = null;
        detailPokeInput = null;
        body.removeAllViews();

        if (selectedGroupId != null) {
            renderGroupDetail(selectedGroupId);
        } else {
            renderGroupList();
        }

        View spacer = new View(activity);
        body.addView(spacer, Ui.llp(MATCH_PARENT, dp(Theme.TOUCH + Theme.S4 + 16)));

        final int targetY = selectedGroupId == null ? savedListScrollY : savedDetailScrollY;
        if (pageScroll != null) {
            pageScroll.post(() -> { if (pageScroll != null) pageScroll.scrollTo(0, targetY); });
        }
    }

    private void renderGroupList() {
        body.addView(header("全部群全局默认与按群设置"), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        if (loadError != null) {
            body.addView(Ui.text(activity, loadError, Theme.T_BODY, t.textPrimary), marginTop(Theme.S2));
            return;
        }

        // 顶部卡 1：全部群全局默认（一键配置全部群的回复概率与冷却）
        FrameLayout globalCard = Ui.card(activity, t);
        LinearLayout gBox = Ui.column(activity);
        gBox.setPadding(dp(Theme.S3), dp(Theme.S3), dp(Theme.S3), dp(Theme.S3));
        gBox.addView(Ui.strong(activity, "全部群全局默认", Theme.T_CARD, t.textPrimary), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        gBox.addView(Ui.text(activity, "所有选择「跟随全局」的群统一生效此处数值；也可点进某个群单独覆盖。",
                Theme.T_CAP, t.textSecondary), marginTop(4));

        gBox.addView(Ui.text(activity, "全局随机回复概率 %（0 = 仅 @ 与关键词）", Theme.T_CAP, t.textSecondary), marginTop(Theme.S2));
        String notice = BotConfigJson.aliasNotice(data, "groupDefaults.randomPercent");
        if (!notice.isEmpty()) gBox.addView(Ui.text(activity, notice, Theme.T_CAP, t.textPrimary), marginTop(Theme.S1));
        if (Boolean.TRUE.equals(BotConfigJson.get(data, "store.unifiedTier")))
            gBox.addView(Ui.text(activity, "当前启用统一概率。单群概率只保存、不生效；需在主动发言分组关闭统一概率。", Theme.T_CAP, t.textPrimary), marginTop(Theme.S1));
        globalProbInput = numBox(String.valueOf(globalRandomPercent), "0~100");
        gBox.addView(globalProbInput, marginTop(Theme.S1));

        LinearLayout cdRow = Ui.row(activity);
        LinearLayout mCol = Ui.column(activity);
        mCol.addView(Ui.text(activity, "全局 @ 冷却（秒）", Theme.T_CAP, t.textSecondary));
        globalMentionInput = numBox(String.valueOf(globalMentionCooldown), "60");
        mCol.addView(globalMentionInput, marginTop(4));
        cdRow.addView(mCol, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));

        LinearLayout pCol = Ui.column(activity);
        pCol.addView(Ui.text(activity, "全局戳一戳冷却（秒）", Theme.T_CAP, t.textSecondary));
        globalPokeInput = numBox(String.valueOf(globalPokeCooldown), "60");
        pCol.addView(globalPokeInput, marginTop(4));
        LinearLayout.LayoutParams pclp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
        pclp.leftMargin = dp(Theme.S2);
        cdRow.addView(pCol, pclp);
        gBox.addView(cdRow, marginTop(Theme.S2));

        LinearLayout actRow = Ui.row(activity);
        TextView applyAllBtn = Ui.button(activity, t, "名单内群跟随全局", false);
        applyAllBtn.setOnClickListener(v -> {
            if (!applyGlobalInputs()) return;
            for (String gid : probDraft.keySet()) {
                overrideDraft.put(gid, Boolean.FALSE);
                probDraft.put(gid, globalRandomPercent);
                mentionCdDraft.put(gid, null);
                pokeCdDraft.put(gid, null);
            }
            host().toast("名单内群已设为跟随全局，点底部「保存配置」生效");
            render();
        });
        TextView refreshBtn = Ui.button(activity, t,
                refreshingNames ? "刷新群名中…" : "刷新全部群名", false);
        Ui.enabled(refreshBtn, !refreshingNames);
        refreshBtn.setOnClickListener(v -> {
            if (!applyGlobalInputs()) return;
            refreshingNames = true;
            render();
            WhitelistPicker.refreshAllGroupNames(activity, count -> {
                refreshingNames = false;
                host().toast(count > 0 ? ("已刷新 " + count + " 个群名") : "已完成同步（未拉取到的群可点进手动设备注）");
                if (selectedGroupId == null && applyGlobalInputs()) render();
            });
        });
        actRow.addView(applyAllBtn, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
        rlp.leftMargin = dp(Theme.S2);
        actRow.addView(refreshBtn, rlp);
        gBox.addView(actRow, marginTop(Theme.S2));

        globalCard.addView(gBox, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        body.addView(globalCard, marginTop(Theme.S2));

        if (probDraft.isEmpty()) {
            body.addView(Ui.text(activity, "群白名单为空，请先到「白名单与黑名单」挑选允许的群。",
                    Theme.T_BODY, t.textSecondary), marginTop(Theme.S3));
            return;
        }

        TextView subTitle = Ui.strong(activity, "白名单各群（" + probDraft.size() + " 个）", Theme.T_CAP, t.textSecondary);
        body.addView(subTitle, marginTop(Theme.S3));

        NameDirectory.init(activity);
        for (String id : probDraft.keySet()) {
            body.addView(groupCard(id), marginTop(Theme.S2));
        }
    }

    private View groupCard(final String id) {
        FrameLayout card = Ui.card(activity, t);
        LinearLayout row = Ui.row(activity);
        row.setPadding(dp(Theme.S3), dp(Theme.S2 + 2), dp(Theme.S2 + 2), dp(Theme.S2 + 2));
        card.addView(row, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        LinearLayout box = Ui.column(activity);
        box.addView(Ui.strong(activity, NameDirectory.formatGroup(id), Theme.T_BODY, t.textPrimary),
                Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        boolean customMode = Boolean.TRUE.equals(overrideDraft.get(id));
        Integer p = customMode ? probDraft.get(id) : globalRandomPercent;
        Integer mcd = customMode ? mentionCdDraft.get(id) : null;
        Integer pcd = customMode ? pokeCdDraft.get(id) : null;
        String pTpl = personaDraft.get(id);
        boolean iso = Boolean.TRUE.equals(isolatedMemDraft.get(id));

        StringBuilder meta = new StringBuilder();
        meta.append(customMode ? "独立设置 · " : "跟随全局 · ");
        meta.append("概率 ").append(p == null ? globalRandomPercent : p).append("%");
        if (mcd != null) meta.append(" · @冷却 ").append(mcd == 0 ? "关" : (mcd + "s"));
        if (pcd != null) meta.append(" · 戳冷却 ").append(pcd == 0 ? "关" : (pcd + "s"));
        if (pTpl != null && !pTpl.isEmpty()) meta.append(" · 人设 ").append(pTpl);
        if (iso) meta.append(" · 独立记忆");
        box.addView(Ui.text(activity, meta.toString(), Theme.T_CAP, t.textSecondary), marginTop(Theme.S1));
        row.addView(box, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));

        row.addView(new IconView(activity, IconView.CHEV_R, t.textTertiary), Ui.llp(dp(20), dp(20)));

        card.setClickable(true);
        card.setFocusable(true);
        Ui.press(card, 0.985f);
        card.setOnClickListener(v -> {
            if (!applyGlobalInputs()) return;
            if (pageScroll != null) savedListScrollY = pageScroll.getScrollY();
            selectedGroupId = id;
            savedDetailScrollY = 0;
            render();
        });
        return card;
    }

    // ------------------------------------------------------------------ 独立单群设置子页

    private void renderGroupDetail(final String id) {
        String name = WhitelistPicker.cachedGroupName(activity, id);
        String title = name.isEmpty() ? ("群 " + id) : name;
        body.addView(header(title), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 卡 1：群身份与本地备注
        FrameLayout idCard = Ui.card(activity, t);
        LinearLayout idBox = Ui.column(activity);
        idBox.setPadding(dp(Theme.S3), dp(Theme.S3), dp(Theme.S3), dp(Theme.S3));
        idBox.addView(Ui.strong(activity, "群号：" + id, Theme.T_BODY, t.textPrimary), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        idBox.addView(Ui.text(activity, name.isEmpty() ? "当前无缓存群名（可手动设备注或回列表刷新）" : ("展示名称：" + name),
                Theme.T_CAP, t.textSecondary), marginTop(4));
        TextView remarkBtn = Ui.button(activity, t, "修改本群备注名", false);
        remarkBtn.setOnClickListener(v -> ModelsScreen.W.textDialog(activity, t, "修改群备注（群 " + id + "）",
                "仅保存于本机，优先于拉取群名展示；留空则恢复默认", name, InputType.TYPE_CLASS_TEXT, false, null,
                val -> {
                    if (!applyDetailInputs(id)) return;
                    WhitelistPicker.saveGroupRemark(activity, id, val);
                    host().toast("已更新群备注");
                    render();
                }));
        idBox.addView(remarkBtn, marginTop(Theme.S2));
        idCard.addView(idBox, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        body.addView(idCard, marginTop(Theme.S2));

        // 卡 2：回复概率与冷却（支持选择「跟随全局」或「本群独立覆盖」）
        FrameLayout freqCard = Ui.card(activity, t);
        LinearLayout freqBox = Ui.column(activity);
        freqBox.setPadding(dp(Theme.S3), dp(Theme.S3), dp(Theme.S3), dp(Theme.S3));
        freqBox.addView(Ui.strong(activity, "回复概率与冷却", Theme.T_CARD, t.textPrimary), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        final boolean customMode = Boolean.TRUE.equals(overrideDraft.get(id));
        freqBox.addView(DashKit.facets(activity, t,
                new String[]{"跟随全局默认", "本群独立覆盖"},
                customMode ? 1 : 0,
                idx -> {
                    if ((idx == 1) == customMode) return;
                    overrideDraft.put(id, idx == 1);
                    if (idx == 1) probDraft.put(id, globalRandomPercent);
                    if (idx == 0) {
                        probDraft.put(id, globalRandomPercent);
                        mentionCdDraft.put(id, null);
                        pokeCdDraft.put(id, null);
                    }
                    render();
                }), marginTop(Theme.S2));

        if (!customMode) {
            freqBox.addView(Ui.text(activity,
                    "当前本群跟随「全部群全局默认」：回复概率 " + globalRandomPercent
                            + "% · @冷却 " + (globalMentionCooldown == 0 ? "不限" : (globalMentionCooldown + "s"))
                            + " · 戳冷却 " + (globalPokeCooldown == 0 ? "不限" : (globalPokeCooldown + "s"))
                            + "。修改全局默认后本群自动同步。",
                    Theme.T_CAP, t.textSecondary), marginTop(Theme.S2));
        } else {
            freqBox.addView(Ui.text(activity, "本群独立回复概率 %（0 = 仅响应 @ 与关键词，100 = 每条都回）", Theme.T_CAP, t.textSecondary), marginTop(Theme.S2));
            detailProbInput = numBox(String.valueOf(probDraft.get(id) == null ? globalRandomPercent : probDraft.get(id)), "0~100");
            freqBox.addView(detailProbInput, marginTop(Theme.S1));

            freqBox.addView(Ui.text(activity, "被 @ 最小回复间隔（秒，留空=跟随全局，0=不限制）", Theme.T_CAP, t.textSecondary), marginTop(Theme.S2));
            Integer curMcd = mentionCdDraft.get(id);
            detailMentionInput = numBox(curMcd == null ? "" : String.valueOf(curMcd), "留空跟随全局");
            freqBox.addView(detailMentionInput, marginTop(Theme.S1));

            freqBox.addView(Ui.text(activity, "戳一戳最小回复间隔（秒，留空=跟随全局，0=不限制）", Theme.T_CAP, t.textSecondary), marginTop(Theme.S2));
            Integer curPcd = pokeCdDraft.get(id);
            detailPokeInput = numBox(curPcd == null ? "" : String.valueOf(curPcd), "留空跟随全局");
            freqBox.addView(detailPokeInput, marginTop(Theme.S1));
        }

        freqCard.addView(freqBox, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        body.addView(freqCard, marginTop(Theme.S2));

        // 卡 3：本群专属人设与记忆范围
        FrameLayout extCard = Ui.card(activity, t);
        LinearLayout extBox = Ui.column(activity);
        extBox.setPadding(dp(Theme.S3), dp(Theme.S3), dp(Theme.S3), dp(Theme.S3));
        extBox.addView(Ui.strong(activity, "专属人设与记忆范围", Theme.T_CARD, t.textPrimary), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        final String curPersona = personaDraft.get(id) == null ? "" : personaDraft.get(id);
        extBox.addView(Ui.text(activity, "当前人设：" + (curPersona.isEmpty() ? "跟随全局默认人设" : curPersona),
                Theme.T_CAP, t.textSecondary), marginTop(Theme.S1));
        TextView pickPersonaBtn = Ui.button(activity, t, "选择本群专属人设", false);
        pickPersonaBtn.setOnClickListener(v -> {
            if (applyDetailInputs(id)) choosePersonaForGroup(id);
        });
        extBox.addView(pickPersonaBtn, marginTop(Theme.S2));

        final boolean iso = Boolean.TRUE.equals(isolatedMemDraft.get(id));
        extBox.addView(ModelsScreen.W.switchRow(activity, t, "本群记忆独立隔离",
                "开启后本群仅召回本群历史，不与其他群交叉联想", iso, now -> {
                    applyDetailInputs(id);
                    isolatedMemDraft.put(id, now);
                }), marginTop(Theme.S2));
        extCard.addView(extBox, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        body.addView(extCard, marginTop(Theme.S2));
    }

    private EditText numBox(String val, String hint) {
        EditText et = new EditText(activity);
        et.setText(val);
        et.setHint(hint);
        et.setSingleLine(true);
        et.setInputType(InputType.TYPE_CLASS_NUMBER);
        Ui.styleInput(et, activity, t);
        return et;
    }

    private boolean applyGlobalInputs() {
        if (globalProbInput != null) {
            try {
                int p = Integer.parseInt(globalProbInput.getText().toString().trim());
                if (p < 0 || p > 100) { host().toast("全局回复概率要在 0~100 之间"); return false; }
                globalRandomPercent = p;
            } catch (NumberFormatException e) {
                host().toast("全局回复概率需填写整数");
                return false;
            }
        }
        if (globalMentionInput != null) {
            try {
                int n = Integer.parseInt(globalMentionInput.getText().toString().trim());
                if (n < 0 || n > 3600) { host().toast("全局 @ 冷却需在 0~3600 秒之间"); return false; }
                globalMentionCooldown = n;
            } catch (NumberFormatException e) {
                host().toast("全局 @ 冷却需为整数");
                return false;
            }
        }
        if (globalPokeInput != null) {
            try {
                int n = Integer.parseInt(globalPokeInput.getText().toString().trim());
                if (n < 0 || n > 3600) { host().toast("全局戳一戳冷却需在 0~3600 秒之间"); return false; }
                globalPokeCooldown = n;
            } catch (NumberFormatException e) {
                host().toast("全局戳一戳冷却需为整数");
                return false;
            }
        }
        return true;
    }

    private boolean applyDetailInputs(String id) {
        if (detailProbInput != null) {
            String raw = detailProbInput.getText().toString().trim();
            try {
                int p = Integer.parseInt(raw);
                if (p < 0 || p > 100) { host().toast("回复概率要在 0~100 之间"); return false; }
                probDraft.put(id, p);
            } catch (NumberFormatException e) {
                host().toast("回复概率需填写整数");
                return false;
            }
        }
        if (detailMentionInput != null) {
            String raw = detailMentionInput.getText().toString().trim();
            if (raw.isEmpty()) mentionCdDraft.put(id, null);
            else {
                try {
                    int n = Integer.parseInt(raw);
                    if (n < 0 || n > 3600) { host().toast("被 @ 冷却需在 0~3600 秒之间"); return false; }
                    mentionCdDraft.put(id, n);
                } catch (NumberFormatException e) { host().toast("被 @ 冷却需为整数或留空"); return false; }
            }
        }
        if (detailPokeInput != null) {
            String raw = detailPokeInput.getText().toString().trim();
            if (raw.isEmpty()) pokeCdDraft.put(id, null);
            else {
                try {
                    int n = Integer.parseInt(raw);
                    if (n < 0 || n > 3600) { host().toast("戳一戳冷却需在 0~3600 秒之间"); return false; }
                    pokeCdDraft.put(id, n);
                } catch (NumberFormatException e) { host().toast("戳一戳冷却需为整数或留空"); return false; }
            }
        }
        return true;
    }

    private void choosePersonaForGroup(final String id) {
        List<String> labels = new ArrayList<String>();
        List<String> values = new ArrayList<String>();
        labels.add("跟随全局默认人设");
        values.add("");

        List<Object> customs = BotConfigJson.asArray(BotConfigJson.get(data, "customPersonas"));
        if (customs != null) {
            for (Object o : customs) {
                Map<String, Object> m = BotConfigJson.asObject(o);
                if (m == null) continue;
                String n = str(m.get("name")).trim();
                if (!n.isEmpty()) {
                    labels.add("自定义：" + n);
                    values.add(n);
                }
            }
        }
        for (String[] role : PersonaEditScreen.BUILTIN_ROLES) {
            labels.add("内置：" + role[1]);
            values.add(role[0]);
        }
        ModelsScreen.W.chooseDialog(activity, t, "选择本群专属人设",
                "仅对群 " + id + " 生效",
                labels.toArray(new String[0]), values.toArray(new String[0]),
                personaDraft.get(id) == null ? "" : personaDraft.get(id),
                picked -> {
                    personaDraft.put(id, picked);
                    render();
                });
    }

    // ------------------------------------------------------------------ 保存

    // 记录界面初值而非原始 JSON，防止把回退值、舍入值或跟随状态实体化。
    private Map<String, Object> form() {
        Map<String, Object> values = new LinkedHashMap<>();
        values.put("groupDefaults.randomPercent", globalRandomPercent);
        values.put("groupDefaults.mentionCooldownSec", globalMentionCooldown);
        values.put("groupDefaults.pokeCooldownSec", globalPokeCooldown);
        for (String id : probDraft.keySet()) {
            boolean custom = Boolean.TRUE.equals(overrideDraft.get(id));
            values.put("store.groupSliderPos/" + id, custom ? probDraft.get(id) : null);
            values.put("conversation.groupMentionCooldownSec/" + id, custom ? mentionCdDraft.get(id) : null);
            values.put("conversation.groupPokeCooldownSec/" + id, custom ? pokeCdDraft.get(id) : null);
            values.put("personaPerChat/group:" + id, personaDraft.get(id));
            values.put("memoryPerChat/group:" + id, isolatedMemDraft.get(id));
        }
        return values;
    }

    private boolean changed(EditText box, Integer value) {
        return box != null && !box.getText().toString().equals(value == null ? "" : value.toString());
    }

    @Override boolean hasUnsavedChanges() {
        return initial != null && (!initial.equals(form()) || changed(globalProbInput, globalRandomPercent)
                || changed(globalMentionInput, globalMentionCooldown) || changed(globalPokeInput, globalPokeCooldown)
                || changed(detailProbInput, probDraft.get(selectedGroupId))
                || changed(detailMentionInput, mentionCdDraft.get(selectedGroupId))
                || changed(detailPokeInput, pokeCdDraft.get(selectedGroupId)));
    }

    private void save() {
        if (initial == null || loadError != null) { host().toast("请先重新载入配置"); return; }
        try {
            Map<String, Object> values = form();
            if (values.equals(initial)) { host().toast("没有需要保存的改动"); return; }
            Object out = BotConfigJson.deepCopy(data);
            for (String path : values.keySet()) {
                Object value = values.get(path);
                if (java.util.Objects.equals(value, initial.get(path))) continue;
                if (path.startsWith("groupDefaults.")) {
                    BotConfigJson.setEdited(out, path, value);
                    continue;
                }
                // 群标识按映射的字面键处理，不能当成 JSON 路径的一部分。
                int separator = path.indexOf('/');
                String parent = path.substring(0, separator), key = path.substring(separator + 1);
                if (parent.equals("personaPerChat") || parent.equals("memoryPerChat")) {
                    Map<String, Object> entries = BotConfigJson.asObject(BotConfigJson.get(out, parent));
                    Object old = entries == null ? null : entries.get(key);
                    if (old != null && !BotConfigJson.isObject(old)) throw new IllegalArgumentException("旧群配置结构异常，未写入");
                    Map<String, Object> entry = old == null ? new LinkedHashMap<>() : BotConfigJson.asObject(old);
                    if (parent.equals("personaPerChat")) {
                        String template = (String) value;
                        entry.remove("templateId");
                        entry.remove("roleText");
                        entry.remove("botName");
                        if (!template.isEmpty()) {
                            entry.put("templateId", template);
                            String text = findPersonaText(template);
                            if (!text.isEmpty()) entry.put("roleText", text);
                        }
                    } else if (Boolean.TRUE.equals(value)) entry.put("isolated", true);
                    else entry.remove("isolated");
                    value = entry.isEmpty() ? null : entry;
                }
                if (value == null) removeKey(out, parent, key);
                else setObjectKey(out, parent, key, value);
            }
            saves.save(data, out, result -> {
                loadForm(result);
                host().toast("已保存按群配置");
                render();
            });
        } catch (Throwable ex) {
            host().toast("保存失败：" + ex.getMessage());
        }
    }

    private String findPersonaText(String idOrName) {
        List<Object> customs = BotConfigJson.asArray(BotConfigJson.get(data, "customPersonas"));
        if (customs != null) {
            for (Object o : customs) {
                Map<String, Object> m = BotConfigJson.asObject(o);
                if (m != null && idOrName.equals(str(m.get("name")).trim())) {
                    String tx = str(m.get("text")).trim();
                    return tx.isEmpty() ? str(m.get("roleText")).trim() : tx;
                }
            }
        }
        return PersonaEditScreen.readBuiltinRoleMarkdown(activity, idOrName);
    }

    private static void setObjectKey(Object root, String parentPath, String key, Object value) {
        Map<String, Object> m = BotConfigJson.asObject(BotConfigJson.get(root, parentPath));
        if (m == null) {
            if (BotConfigJson.has(root, parentPath)) throw new IllegalArgumentException("旧配置不是映射：" + parentPath);
            m = new LinkedHashMap<String, Object>();
            BotConfigJson.setEdited(root, parentPath, m);
        }
        m.put(key, value);
    }

    private static void removeKey(Object root, String parentPath, String key) {
        Map<String, Object> m = BotConfigJson.asObject(BotConfigJson.get(root, parentPath));
        if (m != null) m.remove(key);
    }

    private static String str(Object v) { return v instanceof String ? (String) v : ""; }

    private static int intOf(Object v, int fallback) {
        double d = BotConfigJson.numOf(v);
        if (Double.isNaN(d)) return fallback;
        int n = (int) Math.round(d);
        return Math.max(0, Math.min(n, 100));
    }

    private static Integer optCooldown(Object v) {
        if (v == null) return null;
        double d = BotConfigJson.numOf(v);
        if (Double.isNaN(d)) return null;
        int n = (int) Math.round(d);
        return Math.max(0, Math.min(n, 3600));
    }

    private LinearLayout.LayoutParams marginTop(int token) {
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = dp(token);
        return lp;
    }
}
