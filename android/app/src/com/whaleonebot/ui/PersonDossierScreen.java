package com.whaleonebot.ui;

import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONObject;

import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * [layer: shell-android] 「群友人物档案」专页（全端统一，不依赖 identityPilot）：
 * <ul>
 *   <li>目录页：按平台（全部 / QQ / bilibili / 抖音）、排序（亲密度 / 发言 / 印象 / 最近活跃）与关键词搜索全部群友；</li>
 *   <li>档案详情：头部档案卡（备注、别名、共同群、融合亲密度进度条、最新近况）+ 4 分页（画像与印象 / 事件与长期记忆 / 交流记录 / 亲密度与里程碑）；</li>
 *   <li>全量人工干预：改备注、改/清 6 维画像、恢复旧画像、改近况、增/改/删/锁定印象、补记与撤销亲密度事件、一键 AI 刷新。</li>
 * </ul>
 */
final class PersonDossierScreen extends Screen {

    private static final String[] PLATFORMS = new String[]{"all", "qq", "bilibili", "douyin"};
    private static final String[] PLATFORM_LABELS = new String[]{"全部", "QQ", "bilibili", "抖音"};
    private static final String[] SORTS = new String[]{"score", "messages", "impressions", "lastTs"};
    private static final String[] SORT_LABELS = new String[]{"亲密度", "发言数", "印象数", "最近活跃"};

    private FrameLayout host;
    private ScrollView scrollView;
    private int scrollY;

    private int platformIdx = 0;
    private int sortIdx = 0;
    private String searchQuery = "";
    private Object directoryTree;
    private boolean loadingDir;
    private String dirError;

    private String openActorId;
    private Object dossierTree;
    private boolean loadingDossier;
    private String dossierError;
    private int detailTab = 0; // 0=画像与印象, 1=事件与长期, 2=交流记录, 3=亲密度与里程碑

    private String msgChatFilter = "";
    private Object messagesTree;
    private boolean loadingMessages;

    PersonDossierScreen(AppShell shell, String initialPlatform, String initialActorId) {
        super(shell);
        if (initialPlatform != null) {
            for (int i = 0; i < PLATFORMS.length; i++) {
                if (PLATFORMS[i].equalsIgnoreCase(initialPlatform.trim())) {
                    platformIdx = i;
                    break;
                }
            }
        }
        if (initialActorId != null && !initialActorId.trim().isEmpty()) {
            openActorId = initialActorId.trim();
        }
    }

    @Override
    void build() {
        root.removeAllViews();
        host = new FrameLayout(activity);
        host.setClipChildren(false);
        host.setClipToPadding(false);
        root.addView(host, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));
        render();
        if (openActorId != null && !openActorId.isEmpty()) {
            loadDossier(openActorId);
        } else {
            loadDirectory();
        }
    }

    @Override
    boolean handleBack() {
        if (openActorId != null && directoryTree != null) {
            openActorId = null;
            dossierTree = null;
            messagesTree = null;
            detailTab = 0;
            scrollY = 0;
            render();
            return true;
        }
        return false;
    }

    // ---------------------------------------------------------------- 取数

    private void loadDirectory() {
        loadingDir = true;
        dirError = null;
        render();
        final String plat = PLATFORMS[platformIdx];
        final String sort = SORTS[sortIdx];
        final String qEnc = urlEncode(searchQuery);
        final String path = "api/local/people/directory?platform=" + plat + "&sort=" + sort
                + "&limit=150" + (qEnc.isEmpty() ? "" : ("&q=" + qEnc));
        new Thread(() -> {
            final Object tree = DashApi.json(activity, path, 20000);
            activity.runOnUiThread(() -> {
                loadingDir = false;
                if (tree == null) dirError = "读不到群友档案目录（请确认运行端已启动）";
                else directoryTree = tree;
                render();
            });
        }, "dm-dossier-dir").start();
    }

    private void loadDossier(final String actorId) {
        if (actorId == null || actorId.trim().isEmpty()) return;
        openActorId = actorId.trim();
        loadingDossier = true;
        dossierError = null;
        render();
        final String enc = urlEncode(openActorId);
        new Thread(() -> {
            final Object tree = DashApi.json(activity, "api/local/people/" + enc + "/dossier", 20000);
            activity.runOnUiThread(() -> {
                loadingDossier = false;
                if (tree == null) dossierError = "读不到该群友的人物档案";
                else dossierTree = tree;
                render();
            });
        }, "dm-dossier-get").start();
    }

    private void loadMessages(final String actorId, final String chatKey) {
        if (actorId == null || actorId.isEmpty()) return;
        loadingMessages = true;
        render();
        final String enc = urlEncode(actorId);
        final String path = "api/local/people/" + enc + "/messages?limit=35"
                + (chatKey != null && !chatKey.isEmpty() ? ("&chatKey=" + urlEncode(chatKey)) : "");
        new Thread(() -> {
            final Object tree = DashApi.json(activity, path, 15000);
            activity.runOnUiThread(() -> {
                loadingMessages = false;
                messagesTree = tree;
                render();
            });
        }, "dm-dossier-msgs").start();
    }

    // ---------------------------------------------------------------- 渲染

    private void render() {
        if (host == null) return;
        int keep = scrollView == null ? scrollY : scrollView.getScrollY();
        scrollY = keep;
        host.removeAllViews();
        ScrollView v = (openActorId == null) ? directoryPage() : detailPage();
        scrollView = v;
        host.addView(v, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));
        if (keep > 0) {
            v.post(() -> { if (scrollView != null) scrollView.scrollTo(0, keep); });
        }
    }

    private ScrollView directoryPage() {
        LinearLayout col = Ui.column(activity);
        col.addView(header("群友人物档案"), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 搜索栏
        DashKit.Card searchCard = DashKit.card(activity, t, "查找群友", null);
        LinearLayout bar = Ui.row(activity);
        final EditText qInput = new EditText(activity);
        qInput.setSingleLine(true);
        qInput.setHint("搜昵称、备注、QQ 号或近况…");
        qInput.setText(searchQuery);
        Ui.styleInput(qInput, activity, t);
        bar.addView(qInput, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        TextView go = Ui.button(activity, t, "搜索", true);
        go.setOnClickListener(v -> {
            searchQuery = qInput.getText() == null ? "" : qInput.getText().toString().trim();
            loadDirectory();
        });
        LinearLayout.LayoutParams glp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
        glp.leftMargin = dp(Theme.S1);
        bar.addView(go, glp);
        searchCard.body.addView(bar, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        col.addView(searchCard.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        // 平台切换
        col.addView(DashKit.facets(activity, t, PLATFORM_LABELS, platformIdx, idx -> {
            if (idx == platformIdx) return;
            platformIdx = idx;
            scrollY = 0;
            loadDirectory();
        }), DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        // 排序切换
        col.addView(DashKit.facets(activity, t, SORT_LABELS, sortIdx, idx -> {
            if (idx == sortIdx) return;
            sortIdx = idx;
            scrollY = 0;
            loadDirectory();
        }), DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S1)));

        List<Map<String, Object>> rows = DashApi.objects(BotConfigJson.get(directoryTree, "rows"));
        long total = (long) DashApi.num(directoryTree, "total");
        TextView sub = Ui.text(activity,
                loadingDir ? "正在汇总亲密度、画像与印象…"
                        : (dirError != null ? dirError : ("共 " + total + " 位群友 · 点击查看完整人物档案与人工纠偏")),
                Theme.T_CAP, t.textSecondary);
        col.addView(sub, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        DashKit.Card listCard = DashKit.card(activity, t, "人物目录", rows.size() + " 人");
        if (rows.isEmpty()) {
            DashKit.kv(activity, t, listCard.body, "状态", dirError == null ? "暂无人物记录" : dirError);
        }
        for (int i = 0; i < rows.size(); i++) {
            if (i > 0) DashKit.divider(activity, t, listCard.body);
            final Map<String, Object> r = rows.get(i);
            final String aid = DashApi.str(r, "actorId");
            String note = DashApi.str(r, "note");
            String dname = DashApi.str(r, "displayName");
            String title = !note.isEmpty() ? (note + (dname.isEmpty() || dname.equals(note) ? "" : ("（" + dname + "）")))
                    : (!dname.isEmpty() ? dname : aid);
            double score = DashApi.num(r, "score");
            String tier = DashApi.str(r, "tier");
            long imps = (long) DashApi.num(r, "impressionCount");
            long msgs = (long) DashApi.num(r, "messageCount");
            boolean hasProf = ModelsScreen.U.truthy(BotConfigJson.get(r, "hasProfile"));
            String stLine = DashApi.str(r, "latestStatus");
            String subText = aid + " · " + tier + " " + String.format(java.util.Locale.US, "%.1f", score)
                    + " · " + imps + "条印象 · " + msgs + "句"
                    + (hasProf ? " · 含6维画像" : "")
                    + (stLine.isEmpty() ? "" : ("\n近况：" + DashKit.cut(stLine, 34)));
            DashKit.row(activity, t, listCard.body, title, subText, "档案", true, v -> {
                scrollY = 0;
                detailTab = 0;
                msgChatFilter = "";
                messagesTree = null;
                loadDossier(aid);
            });
        }
        col.addView(listCard.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        col.setPadding(dp(Theme.S4), dp(Theme.S3 + 4), dp(Theme.S4), dp(Theme.S4));
        return DashKit.scroll(activity, col);
    }

    private ScrollView detailPage() {
        LinearLayout col = Ui.column(activity);
        Map<String, Object> hdr = BotConfigJson.asObject(BotConfigJson.get(dossierTree, "header"));
        String title = hdr != null && !DashApi.str(hdr, "displayName").isEmpty()
                ? DashApi.str(hdr, "displayName") : openActorId;
        col.addView(header(title), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        LinearLayout topAct = Ui.row(activity);
        if (directoryTree != null) {
            TextView back = Ui.button(activity, t, "← 返回目录", false);
            back.setOnClickListener(v -> handleBack());
            topAct.addView(back, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        }
        TextView aiBtn = Ui.button(activity, t, "一键 AI 刷新画像", true);
        aiBtn.setOnClickListener(v -> triggerAiRefresh());
        LinearLayout.LayoutParams alp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
        if (directoryTree != null) alp.leftMargin = dp(Theme.S2);
        topAct.addView(aiBtn, alp);
        col.addView(topAct, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        if (loadingDossier && dossierTree == null) {
            DashKit.Card ld = DashKit.card(activity, t, "读取档案中…", null);
            DashKit.kv(activity, t, ld.body, "状态", "正在汇总该群友的全部画像、印象与亲密度…");
            col.addView(ld.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
            col.setPadding(dp(Theme.S4), dp(Theme.S3 + 4), dp(Theme.S4), dp(Theme.S4));
            return DashKit.scroll(activity, col);
        }
        if (dossierError != null && dossierTree == null) {
            DashKit.Card er = DashKit.card(activity, t, "加载失败", null);
            DashKit.kv(activity, t, er.body, "原因", dossierError);
            col.addView(er.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
            col.setPadding(dp(Theme.S4), dp(Theme.S3 + 4), dp(Theme.S4), dp(Theme.S4));
            return DashKit.scroll(activity, col);
        }

        // 模块 1：头部档案卡（备注、别名、共同群、融合亲密度、最新近况）
        renderHeaderCard(col, hdr);

        // 4 个档案详情分页
        col.addView(DashKit.facets(activity, t,
                new String[]{"画像与印象", "事件与长期", "交流记录", "亲密与里程"},
                detailTab,
                idx -> {
                    if (idx == detailTab) return;
                    detailTab = idx;
                    scrollY = 0;
                    if (idx == 2 && messagesTree == null && !loadingMessages) {
                        loadMessages(openActorId, msgChatFilter);
                    } else {
                        render();
                    }
                }), DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        if (detailTab == 0) renderPortraitAndImpressionsTab(col);
        else if (detailTab == 1) renderEpisodesAndLivingTab(col);
        else if (detailTab == 2) renderMessagesTab(col, hdr);
        else renderIntimacyAndTimelineTab(col);

        col.setPadding(dp(Theme.S4), dp(Theme.S3 + 4), dp(Theme.S4), dp(Theme.S4));
        return DashKit.scroll(activity, col);
    }

    private void renderHeaderCard(LinearLayout col, Map<String, Object> hdr) {
        if (hdr == null) return;
        Map<String, Object> inti = BotConfigJson.asObject(BotConfigJson.get(dossierTree, "intimacy"));
        double score = inti == null ? 0 : DashApi.num(inti, "score");
        double base = inti == null ? 0 : DashApi.num(inti, "baseScore");
        double delta = inti == null ? 0 : DashApi.num(inti, "eventDelta");
        String relState = inti == null ? "陌生" : DashApi.str(inti, "relationshipState");

        DashKit.Card card = DashKit.card(activity, t,
                DashApi.str(hdr, "platformLabel") + " · " + DashApi.str(hdr, "actorId"),
                relState);
        String note = DashApi.str(hdr, "note");
        DashKit.row(activity, t, card.body,
                "专属备注：" + (note.isEmpty() ? "未设置" : note),
                "备注优先于群名片进提示词（点击修改或清空）",
                "修改", true, v -> askEditNote(note));

        DashKit.divider(activity, t, card.body);
        Map<String, Object> stObj = BotConfigJson.asObject(BotConfigJson.get(hdr, "status"));
        String curStatus = stObj == null ? "" : DashApi.str(stObj, "line");
        DashKit.row(activity, t, card.body,
                "最新近况：" + (curStatus.isEmpty() ? "暂无记录" : curStatus),
                stObj != null && !DashApi.str(stObj, "ago").isEmpty() ? ("更新于 " + DashApi.str(stObj, "ago") + " · 点此纠偏") : "点此手动补充或清空近况",
                "编辑", true, v -> askEditStatus(curStatus));

        DashKit.divider(activity, t, card.body);
        DashKit.kv(activity, t, card.body, "融合亲密度",
                String.format(java.util.Locale.US, "%.1f 分（统计 %.1f %s%.1f）",
                        score, base, delta >= 0 ? "+" : "", delta));
        DashKit.kv(activity, t, card.body, "相识与互动",
                (long) DashApi.num(hdr, "daysKnown") + " 天 · "
                        + (long) DashApi.num(hdr, "messageCount") + " 句 · 活跃 "
                        + (long) DashApi.num(hdr, "activeDays") + " 天 · @"
                        + (long) DashApi.num(hdr, "mentions") + " 次");

        List<Map<String, Object>> aliases = DashApi.objects(BotConfigJson.get(hdr, "aliases"));
        if (!aliases.isEmpty()) {
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < Math.min(aliases.size(), 6); i++) {
                if (i > 0) sb.append("、");
                sb.append(DashApi.str(aliases.get(i), "name"));
            }
            DashKit.kv(activity, t, card.body, "曾用名 / 群名片", sb.toString());
        }
        List<Map<String, Object>> groups = DashApi.objects(BotConfigJson.get(hdr, "sharedGroups"));
        if (!groups.isEmpty()) {
            StringBuilder gsb = new StringBuilder();
            for (int i = 0; i < Math.min(groups.size(), 5); i++) {
                if (i > 0) gsb.append(" · ");
                gsb.append(DashKit.chatLabel(DashApi.str(groups.get(i), "chatKey")));
            }
            DashKit.kv(activity, t, card.body, "共同会话（" + groups.size() + "）", gsb.toString());
        }
        col.addView(card.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
    }

    private void renderPortraitAndImpressionsTab(LinearLayout col) {
        // 6 维立体画像
        Object profWrap = BotConfigJson.get(dossierTree, "profile");
        Map<String, Object> profData = BotConfigJson.asObject(BotConfigJson.get(profWrap, "data"));
        Map<String, Object> dims = BotConfigJson.asObject(BotConfigJson.get(profData, "dimensions"));
        List<Map<String, Object>> meta = DashApi.objects(BotConfigJson.get(profWrap, "dimensionsMeta"));

        DashKit.Card pc = DashKit.card(activity, t, "6 维立体人物画像", "点任意维度可编辑/清空");
        for (int i = 0; i < meta.size(); i++) {
            if (i > 0) DashKit.divider(activity, t, pc.body);
            final String key = DashApi.str(meta.get(i), "key");
            final String label = DashApi.str(meta.get(i), "label");
            final String val = dims == null ? "" : DashApi.str(dims, key);
            DashKit.row(activity, t, pc.body, label,
                    val.isEmpty() ? "（暂无内容，点击补充）" : val,
                    "编辑", true, v -> askEditProfileDim(key, label, val));
        }
        col.addView(pc.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        // 被替换的旧画像历史（一键恢复）
        List<Map<String, Object>> hist = DashApi.objects(BotConfigJson.get(profWrap, "history"));
        if (!hist.isEmpty()) {
            DashKit.Card hc = DashKit.card(activity, t, "画像演变历史（可一键恢复）", hist.size() + " 条");
            for (int i = 0; i < Math.min(hist.size(), 10); i++) {
                if (i > 0) DashKit.divider(activity, t, hc.body);
                Map<String, Object> h = hist.get(i);
                final long hid = (long) DashApi.num(h, "id");
                String dl = DashApi.str(h, "dimensionLabel");
                String oldV = DashApi.str(h, "oldValue");
                DashKit.row(activity, t, hc.body, dl + "（旧值）", oldV, "恢复", true,
                        v -> restoreProfileHistory(hid));
            }
            col.addView(hc.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
        }

        // 全部印象（支持新增 / 编辑 / 切换人工锁定保护 / 删除）
        List<Map<String, Object>> imps = DashApi.objects(BotConfigJson.get(dossierTree, "impressions"));
        DashKit.Card ic = DashKit.card(activity, t, "人物印象", imps.size() + " 条");
        TextView addImp = Ui.button(activity, t, "+ 新增永久保护的人工印象", true);
        addImp.setOnClickListener(v -> askAddImpression());
        ic.body.addView(addImp, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        if (imps.isEmpty()) {
            DashKit.kv(activity, t, ic.body, "状态", "暂无印象，点上方按钮手动补充或触发 AI 刷新");
        }
        for (int i = 0; i < imps.size(); i++) {
            DashKit.divider(activity, t, ic.body);
            final Map<String, Object> imp = imps.get(i);
            final String content = DashApi.str(imp, "content");
            final boolean isManual = ModelsScreen.U.truthy(BotConfigJson.get(imp, "manual"))
                    || "manual".equals(DashApi.str(imp, "origin"));
            long at = (long) DashApi.num(imp, "lastObservedAt");
            String tag = isManual ? "🔒 人工锁定（永久保护）" : "自动记住/整理";
            DashKit.row(activity, t, ic.body, content,
                    tag + (at > 0 ? (" · " + DashApi.when(at)) : ""),
                    "操作", true, v -> showImpressionActions(content, isManual));
        }
        col.addView(ic.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
    }

    private void renderEpisodesAndLivingTab(LinearLayout col) {
        List<Map<String, Object>> eps = DashApi.objects(BotConfigJson.get(dossierTree, "episodes"));
        DashKit.Card ec = DashKit.card(activity, t, "相关事件记忆", eps.size() + " 条");
        if (eps.isEmpty()) {
            DashKit.kv(activity, t, ec.body, "状态", "暂无与该群友关联的事件记忆");
        } else {
            for (int i = 0; i < eps.size(); i++) {
                if (i > 0) DashKit.divider(activity, t, ec.body);
                Map<String, Object> e = eps.get(i);
                String sum = DashApi.str(e, "summary");
                if (sum.isEmpty()) sum = DashApi.str(e, "what");
                long at = (long) DashApi.num(e, "occurredAt");
                if (at <= 0) at = (long) DashApi.num(e, "occurred_at");
                String ck = DashApi.str(e, "chatKey");
                if (ck.isEmpty()) ck = DashApi.str(e, "chat_key");
                DashKit.row(activity, t, ec.body, sum,
                        (at > 0 ? DashApi.when(at) : "") + (ck.isEmpty() ? "" : (" · " + DashKit.chatLabel(ck))),
                        null, false, null);
            }
        }
        col.addView(ec.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        List<Map<String, Object>> lm = DashApi.objects(BotConfigJson.get(dossierTree, "livingMemories"));
        DashKit.Card lc = DashKit.card(activity, t, "长期语义记忆卡片", lm.size() + " 条");
        if (lm.isEmpty()) {
            DashKit.kv(activity, t, lc.body, "状态", "暂无关联的长期语义记忆卡片");
        } else {
            for (int i = 0; i < lm.size(); i++) {
                if (i > 0) DashKit.divider(activity, t, lc.body);
                Map<String, Object> m = lm.get(i);
                DashKit.row(activity, t, lc.body,
                        "[" + DashApi.str(m, "type") + "] " + DashApi.str(m, "summary"),
                        DashKit.chatLabel(DashApi.str(m, "scopeKey")),
                        null, false, null);
            }
        }
        col.addView(lc.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
    }

    private void renderMessagesTab(LinearLayout col, Map<String, Object> hdr) {
        // 按群 / 跨群切换
        List<Map<String, Object>> groups = DashApi.objects(BotConfigJson.get(hdr, "sharedGroups"));
        if (!groups.isEmpty()) {
            List<String> keys = new ArrayList<String>();
            List<String> labels = new ArrayList<String>();
            keys.add("");
            labels.add("跨群全部");
            for (int i = 0; i < Math.min(groups.size(), 4); i++) {
                String ck = DashApi.str(groups.get(i), "chatKey");
                keys.add(ck);
                labels.add(DashKit.cut(DashKit.chatLabel(ck), 8));
            }
            int sel = Math.max(0, keys.indexOf(msgChatFilter));
            col.addView(DashKit.facets(activity, t, labels.toArray(new String[0]), sel, idx -> {
                msgChatFilter = keys.get(idx);
                loadMessages(openActorId, msgChatFilter);
            }), DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
        }

        List<Map<String, Object>> msgs = DashApi.objects(BotConfigJson.get(messagesTree, "messages"));
        DashKit.Card mc = DashKit.card(activity, t, "历史交流记录", loadingMessages ? "读取中…" : (msgs.size() + " 条"));
        if (msgs.isEmpty()) {
            DashKit.kv(activity, t, mc.body, "状态", loadingMessages ? "正在拉取聊天记录…" : "暂无匹配的聊天记录");
        } else {
            for (int i = 0; i < msgs.size(); i++) {
                if (i > 0) DashKit.divider(activity, t, mc.body);
                Map<String, Object> m = msgs.get(i);
                String text = DashApi.str(m, "text");
                long ts = (long) DashApi.num(m, "ts");
                String ck = DashApi.str(m, "chatKey");
                StringBuilder bodySb = new StringBuilder();
                bodySb.append(text.isEmpty() ? "[非文本消息]" : text);
                List<Map<String, Object>> replies = DashApi.objects(BotConfigJson.get(m, "botReplies"));
                for (Map<String, Object> r : replies) {
                    bodySb.append("\n↳ 机器人回复：").append(DashKit.cut(DashApi.str(r, "text"), 180));
                }
                DashKit.row(activity, t, mc.body, bodySb.toString(),
                        DashApi.when(ts) + " · " + DashKit.chatLabel(ck), null, false, null);
            }
        }
        col.addView(mc.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
    }

    private void renderIntimacyAndTimelineTab(LinearLayout col) {
        Map<String, Object> inti = BotConfigJson.asObject(BotConfigJson.get(dossierTree, "intimacy"));
        List<Map<String, Object>> events = DashApi.objects(BotConfigJson.get(inti, "events"));

        DashKit.Card ec = DashKit.card(activity, t, "亲密度事件流水", events.size() + " 条");
        TextView addEv = Ui.button(activity, t, "+ 手动补记一条亲密度事件", true);
        addEv.setOnClickListener(v -> askAddIntimacyEvent());
        ec.body.addView(addEv, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        if (events.isEmpty()) {
            DashKit.kv(activity, t, ec.body, "状态", "暂无亲密度事件（点击上方按钮可人工补记）");
        } else {
            for (int i = 0; i < events.size(); i++) {
                DashKit.divider(activity, t, ec.body);
                Map<String, Object> ev = events.get(i);
                final long eid = (long) DashApi.num(ev, "id");
                double w = DashApi.num(ev, "weight");
                String lbl = DashApi.str(ev, "label");
                String note = DashApi.str(ev, "note");
                long ts = (long) DashApi.num(ev, "ts");
                DashKit.row(activity, t, ec.body,
                        lbl + "（" + (w > 0 ? "+" : "") + w + "）",
                        (note.isEmpty() ? "" : (note + " · ")) + DashApi.when(ts),
                        "撤销", true, v -> confirmDeleteIntimacyEvent(eid, lbl));
            }
        }
        col.addView(ec.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        // 相处里程碑
        Object tl = BotConfigJson.get(dossierTree, "timeline");
        List<Map<String, Object>> miles = DashApi.objects(BotConfigJson.get(tl, "milestones"));
        if (!miles.isEmpty()) {
            DashKit.Card mc = DashKit.card(activity, t, "相处里程碑", miles.size() + " 项");
            for (int i = 0; i < miles.size(); i++) {
                if (i > 0) DashKit.divider(activity, t, mc.body);
                Map<String, Object> m = miles.get(i);
                DashKit.kv(activity, t, mc.body, DashApi.str(m, "label"), DashApi.str(m, "detail"));
            }
            col.addView(mc.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
        }
    }

    // ---------------------------------------------------------------- 写操作（人工纠偏）

    private void askEditNote(String current) {
        ModelsScreen.W.textDialog(activity, t, "修改专属备注",
                "留空则清除备注，恢复按群名片/昵称展示", current, InputType.TYPE_CLASS_TEXT, false, null,
                val -> sendJsonAction("PUT", "/api/local/people/" + urlEncode(openActorId) + "/note",
                        jsonOf("note", val == null ? "" : val.trim()), "备注已更新"));
    }

    private void askEditStatus(String current) {
        ModelsScreen.W.textDialog(activity, t, "编辑最新近况",
                "例如：最近在准备考试、刚换了新工作；留空则清空近况", current, InputType.TYPE_CLASS_TEXT, false, null,
                val -> sendJsonAction("PUT", "/api/local/people/" + urlEncode(openActorId) + "/status",
                        jsonOf("status", val == null ? "" : val.trim()), "近况已更新"));
    }

    private void askEditProfileDim(final String key, String label, String current) {
        ModelsScreen.W.textDialog(activity, t, "编辑画像 · " + label,
                "可直接修正，留空保存将清空该维度（旧值会自动归档到历史可恢复）", current,
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE, true, null,
                val -> {
                    try {
                        JSONObject dims = new JSONObject().put(key, val == null ? "" : val.trim());
                        JSONObject body = new JSONObject().put("dimensions", dims);
                        sendJsonAction("PUT", "/api/local/people/" + urlEncode(openActorId) + "/profile",
                                body.toString(), "已更新「" + label + "」");
                    } catch (Throwable ignored) {}
                });
    }

    private void restoreProfileHistory(long historyId) {
        sendJsonAction("POST", "/api/local/people/" + urlEncode(openActorId) + "/profile/restore",
                jsonOf("historyId", historyId), "已恢复该条历史画像");
    }

    private void askAddImpression() {
        ModelsScreen.W.textDialog(activity, t, "新增人工印象",
                "写一条关于 TA 的准确印象（默认人工锁定保护，不会被自动整理删掉）", "",
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE, true, null,
                val -> {
                    String s = val == null ? "" : val.trim();
                    if (s.isEmpty()) return;
                    try {
                        JSONObject body = new JSONObject().put("content", s).put("manual", true);
                        sendJsonAction("POST", "/api/local/people/" + urlEncode(openActorId) + "/impressions",
                                body.toString(), "已添加永久保护印象");
                    } catch (Throwable ignored) {}
                });
    }

    private void showImpressionActions(final String content, final boolean isManual) {
        String[] items = new String[] {
                "编辑印象正文",
                isManual ? "解除锁定（允许后续 AI 自动整理合并）" : "设为人工锁定（永久保护不被 AI 删除）",
                "删除这条印象"
        };
        new android.app.AlertDialog.Builder(activity)
                .setTitle("操作印象")
                .setItems(items, (d, idx) -> {
                    if (idx == 0) {
                        ModelsScreen.W.textDialog(activity, t, "编辑印象正文", "修改后自动开启人工锁定保护",
                                content, InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE, true, null,
                                next -> {
                                    String ns = next == null ? "" : next.trim();
                                    if (ns.isEmpty()) return;
                                    try {
                                        JSONObject body = new JSONObject()
                                                .put("oldContent", content)
                                                .put("newContent", ns)
                                                .put("manual", true);
                                        sendJsonAction("PUT", "/api/local/people/" + urlEncode(openActorId) + "/impressions",
                                                body.toString(), "印象已修改并锁定");
                                    } catch (Throwable ignored) {}
                                });
                    } else if (idx == 1) {
                        try {
                            JSONObject body = new JSONObject()
                                    .put("oldContent", content)
                                    .put("manual", !isManual);
                            sendJsonAction("PUT", "/api/local/people/" + urlEncode(openActorId) + "/impressions",
                                    body.toString(), !isManual ? "已设为人工锁定保护" : "已解除人工锁定");
                        } catch (Throwable ignored) {}
                    } else {
                        new android.app.AlertDialog.Builder(activity)
                                .setTitle("删除印象")
                                .setMessage("确认永久删除这条印象吗？\n\n" + content)
                                .setNegativeButton("取消", null)
                                .setPositiveButton("确认删除", (dd, ww) -> {
                                    try {
                                        JSONObject body = new JSONObject().put("confirm", true).put("content", content);
                                        sendJsonAction("DELETE", "/api/local/people/" + urlEncode(openActorId) + "/impressions",
                                                body.toString(), "已删除该印象");
                                    } catch (Throwable ignored) {}
                                })
                                .show();
                    }
                })
                .setNegativeButton("取消", null)
                .show();
    }

    private void askAddIntimacyEvent() {
        final String[] kinds = new String[]{"help", "care", "humor", "praise", "deep_talk", "defend", "apologize", "insult", "troll", "spam"};
        final String[] labels = new String[]{
                "帮忙/解决问题 (+3.0)", "关心 (+2.5)", "玩梗/玩笑 (+1.5)", "夸奖感谢 (+1.5)",
                "深入谈心 (+2.8)", "维护机器人 (+4.0)", "道歉和好 (+2.0)",
                "辱骂攻击 (-4.0)", "恶意挑事 (-2.5)", "刷屏灌水 (-1.5)"
        };
        new android.app.AlertDialog.Builder(activity)
                .setTitle("选择亲密度事件类型")
                .setItems(labels, (d, idx) -> {
                    final String kind = kinds[idx];
                    ModelsScreen.W.textDialog(activity, t, "事件备注（可选）", "简短写一句发生了什么", "",
                            InputType.TYPE_CLASS_TEXT, false, null, note -> {
                                try {
                                    JSONObject body = new JSONObject()
                                            .put("kind", kind)
                                            .put("note", note == null ? "" : note.trim())
                                            .put("noDedupe", true);
                                    sendJsonAction("POST", "/api/local/people/" + urlEncode(openActorId) + "/intimacy-event",
                                            body.toString(), "已补记亲密度事件");
                                } catch (Throwable ignored) {}
                            });
                })
                .setNegativeButton("取消", null)
                .show();
    }

    private void confirmDeleteIntimacyEvent(final long eventId, String label) {
        new android.app.AlertDialog.Builder(activity)
                .setTitle("撤销亲密度事件")
                .setMessage("确认撤销「" + label + "」这条记录吗？融合亲密度会立即重新计算。")
                .setNegativeButton("取消", null)
                .setPositiveButton("确认撤销", (d, w) ->
                        sendJsonAction("DELETE", "/api/local/people/" + urlEncode(openActorId) + "/intimacy-event/" + eventId,
                                "{}", "已撤销该亲密度事件"))
                .show();
    }

    private void triggerAiRefresh() {
        sendJsonAction("POST", "/api/local/people/" + urlEncode(openActorId) + "/refresh-ai",
                "{}", "已提交后台 AI 刷新画像与印象（稍候自动更新）");
    }

    private void sendJsonAction(final String method, final String path, final String body, final String okMsg) {
        new Thread(() -> {
            final DashApi.Resp resp = DashApi.request(activity, method, path, body, 15000);
            activity.runOnUiThread(() -> {
                if (resp != null && resp.ok()) {
                    host().toast(okMsg);
                    loadDossier(openActorId);
                } else {
                    host().toast("操作失败：" + (resp == null ? "连不上运行端" : resp.reason()));
                }
            });
        }, "dm-dossier-act").start();
    }

    private static String jsonOf(String k, Object v) {
        try { return new JSONObject().put(k, v).toString(); }
        catch (Throwable ignored) { return "{}"; }
    }

    private static String urlEncode(String s) {
        if (s == null || s.isEmpty()) return "";
        try { return URLEncoder.encode(s, "UTF-8"); }
        catch (Throwable ignored) { return s; }
    }
}
