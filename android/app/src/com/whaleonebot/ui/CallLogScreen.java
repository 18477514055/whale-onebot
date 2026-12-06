package com.whaleonebot.ui;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.graphics.Typeface;
import android.view.Gravity;
import android.view.View;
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
 * [layer: shell-android] 深度「调用记录与思考追踪」看板页：
 * <ul>
 *   <li>支持按平台筛选（全部 / QQ / bilibili / 抖音），展示运行中实时活动条；</li>
 *   <li>点进单条调用即时拉取 {@code GET /api/sessions/<id>} 完整留档（不再只看列表摘要）；</li>
 *   <li>5 组深度检视 Tab：概览与逐轮 Token / 完整输入与工具 / 思考过程 / 工具与发信流 / 原始 JSON（支持一键复制）。</li>
 * </ul>
 */
final class CallLogScreen extends Screen {

    private static final int PAGE = 20;
    private static final String[] PLATFORMS = new String[]{"", "qq", "bilibili", "douyin"};
    private static final String[] PLATFORM_LABELS = new String[]{"全部", "QQ", "bilibili", "抖音"};

    private FrameLayout host;
    private ScrollView scrollView;
    private int scrollY;

    private int platformIdx = 0;
    private int offset;
    private int nextOffset;
    private boolean hasMore;
    private Object listTree;

    private Map<String, Object> openSummary;
    private Object fullSessionTree;
    private String fullSessionRaw;
    private boolean loadingDetail;
    private int detailTab = 0; // 0=概览与Token, 1=完整输入, 2=思考过程, 3=工具与发信, 4=原始JSON

    private String error;
    private boolean loading;
    private long lastFetchAt;

    CallLogScreen(AppShell shell) {
        this(shell, null);
    }

    CallLogScreen(AppShell shell, String initialPlatform) {
        super(shell);
        if (initialPlatform != null) {
            for (int i = 0; i < PLATFORMS.length; i++) {
                if (PLATFORMS[i].equalsIgnoreCase(initialPlatform.trim())) {
                    platformIdx = i;
                    break;
                }
            }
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
        loadPage(0);
    }

    @Override
    void onAttach() {
        if (listTree == null && !loading) loadPage(offset);
    }

    @Override
    boolean handleBack() {
        if (openSummary != null) {
            openSummary = null;
            fullSessionTree = null;
            fullSessionRaw = null;
            detailTab = 0;
            scrollY = 0;
            render();
            return true;
        }
        return false;
    }

    @Override
    void refresh() {
        if (openSummary != null || loading) return;
        if (System.currentTimeMillis() - lastFetchAt < 8000) return;
        loadPage(offset);
    }

    // ---------------------------------------------------------------- 取数

    private void loadPage(final int from) {
        if (loading) return;
        loading = true;
        error = null;
        lastFetchAt = System.currentTimeMillis();
        render();
        final String plat = PLATFORMS[platformIdx];
        final String path = "api/sessions?limit=" + PAGE + "&offset=" + from
                + (plat.isEmpty() ? "" : ("&platform=" + plat));
        new Thread(() -> {
            final Object tree = DashApi.json(activity, path, 15000);
            activity.runOnUiThread(() -> {
                loading = false;
                if (tree == null) {
                    error = "读不到调用记录（请确认运行端在线）";
                } else {
                    listTree = tree;
                    offset = (int) DashApi.num(tree, "offset");
                    nextOffset = (int) DashApi.num(tree, "nextOffset");
                    hasMore = ModelsScreen.U.truthy(BotConfigJson.get(tree, "hasMore"));
                }
                render();
            });
        }, "dm-calls").start();
    }

    private void openSessionDetail(final Map<String, Object> summary) {
        openSummary = summary;
        fullSessionTree = null;
        fullSessionRaw = null;
        detailTab = 0;
        scrollY = 0;
        final String id = DashApi.str(summary, "id");
        if (id.isEmpty()) {
            render();
            return;
        }
        loadingDetail = true;
        render();
        new Thread(() -> {
            final String raw = DashApi.text(activity, "api/sessions/" + id, 18000);
            Object parsed = null;
            if (raw != null && !raw.trim().isEmpty()) {
                try { parsed = BotConfigJson.parse(raw); } catch (Throwable ignored) {}
            }
            final Object finalParsed = parsed;
            activity.runOnUiThread(() -> {
                loadingDetail = false;
                fullSessionRaw = raw;
                fullSessionTree = finalParsed;
                render();
            });
        }, "dm-call-detail").start();
    }

    // ---------------------------------------------------------------- 渲染

    private void render() {
        if (host == null) return;
        int keep = scrollView == null ? scrollY : scrollView.getScrollY();
        scrollY = keep;
        host.removeAllViews();
        ScrollView v = openSummary == null ? listPage() : detailPage();
        scrollView = v;
        host.addView(v, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));
        if (keep > 0) {
            v.post(() -> {
                if (scrollView != null) scrollView.scrollTo(0, keep);
            });
        }
    }

    private ScrollView listPage() {
        LinearLayout col = Ui.column(activity);
        col.addView(header("调用与思考追踪"), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 顶部平台切换条
        col.addView(DashKit.facets(activity, t, PLATFORM_LABELS, platformIdx, idx -> {
            if (idx == platformIdx) return;
            platformIdx = idx;
            offset = 0;
            listTree = null;
            scrollY = 0;
            loadPage(0);
        }), DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        List<Map<String, Object>> list = DashApi.objects(BotConfigJson.get(listTree, "sessions"));

        // 实时活动状态横幅（检测是否有运行中/等待中的会话）
        for (Map<String, Object> s : list) {
            String st = DashApi.str(s, "status");
            if ("running".equals(st) || "waiting".equals(st)) {
                String act = DashApi.str(s, "activity");
                DashKit.Card live = DashKit.card(activity, t, "实时活动中", st);
                DashKit.kv(activity, t, live.body, "会话", DashKit.chatLabel(DashApi.str(s, "chatKey")));
                DashKit.kv(activity, t, live.body, "当前动作", act.isEmpty() ? "正在思考与处理…" : act);
                col.addView(live.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
                break;
            }
        }

        TextView sub = Ui.text(activity,
                loading ? "读取中…" : (listTree == null ? (error == null ? "—" : error)
                        : "第 " + (offset / PAGE + 1) + " 页 · 本页 " + list.size() + " 条 · 点进看思考过程 / 上下文 / JSON"),
                Theme.T_CAP, t.textSecondary);
        sub.setLineSpacing(dp(3), 1f);
        col.addView(sub, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        DashKit.Card c = DashKit.card(activity, t, PLATFORM_LABELS[platformIdx] + "调用记录", null);
        if (list.isEmpty()) {
            DashKit.kv(activity, t, c.body, "状态", error == null ? "暂无调用记录" : error);
        }
        for (int i = 0; i < list.size(); i++) {
            if (i > 0) DashKit.divider(activity, t, c.body);
            final Map<String, Object> s = list.get(i);
            String status = DashApi.str(s, "status");
            String plat = DashApi.str(s, "platform");
            long rounds = (long) DashApi.num(s, "rounds");
            long dur = (long) DashApi.num(s, "durationMs");
            String model = DashApi.str(s, "model");
            String trigger = DashApi.str(s, "trigger");
            long started = (long) DashApi.num(s, "startedAt");
            Object usage = BotConfigJson.get(s, "usage");
            long totalTok = (long) DashApi.num(usage, "totalTokens");

            String title = "[" + (plat.isEmpty() ? "qq" : plat) + "] " + statusLabel(status)
                    + " · " + DashKit.chatLabel(DashApi.str(s, "chatKey"));
            String meta = DashApi.when(started) + " · " + rounds + "轮"
                    + (dur > 0 ? (" · " + fmtDur(dur)) : "")
                    + (totalTok > 0 ? (" · " + DashKit.km(totalTok) + " tok") : "")
                    + (model.length() > 0 ? (" · " + DashKit.cut(model, 18)) : "");
            DashKit.row(activity, t, c.body, title,
                    trigger.isEmpty() ? meta : (DashKit.cut(trigger, 48) + "\n" + meta),
                    "详情", true, v -> openSessionDetail(s));
        }
        col.addView(c.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        LinearLayout pager = DashKit.pager(activity, t,
                String.valueOf(offset / PAGE + 1), offset > 0, hasMore,
                v -> loadPage(Math.max(0, offset - PAGE)),
                v -> loadPage(nextOffset));
        col.addView(pager, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        col.setPadding(dp(Theme.S4), dp(Theme.S3 + 4), dp(Theme.S4), dp(Theme.S4));
        return DashKit.scroll(activity, col);
    }

    private ScrollView detailPage() {
        LinearLayout col = Ui.column(activity);
        col.addView(header("深度调用检视"), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        LinearLayout topBar = Ui.row(activity);
        TextView back = Ui.button(activity, t, "← 返回列表", false);
        back.setOnClickListener(v -> handleBack());
        topBar.addView(back, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));

        TextView copyBtn = Ui.button(activity, t, "复制原始 JSON", false);
        copyBtn.setOnClickListener(v -> copyRawJson());
        LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
        clp.leftMargin = dp(Theme.S2);
        topBar.addView(copyBtn, clp);
        col.addView(topBar, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        // 5 组深度检视 Tab
        col.addView(DashKit.facets(activity, t,
                new String[]{"概览", "输入", "思考", "工具", "JSON"},
                detailTab,
                idx -> {
                    if (idx == detailTab) return;
                    detailTab = idx;
                    scrollY = 0;
                    render();
                }), DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        if (loadingDetail) {
            DashKit.Card wait = DashKit.card(activity, t, "加载完整留档中…", null);
            DashKit.kv(activity, t, wait.body, "状态", "正在拉取完整输入、思考过程与逐轮记录…");
            col.addView(wait.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
        }

        // 合并完整留档与摘要（完整留档优先）
        Map<String, Object> s = BotConfigJson.asObject(fullSessionTree);
        if (s == null) s = openSummary != null ? openSummary : new LinkedHashMap<String, Object>();

        if (detailTab == 0) renderOverviewTab(col, s);
        else if (detailTab == 1) renderInputTab(col, s);
        else if (detailTab == 2) renderThinkingTab(col, s);
        else if (detailTab == 3) renderToolsAndSentTab(col, s);
        else renderJsonTab(col, s);

        col.setPadding(dp(Theme.S4), dp(Theme.S3 + 4), dp(Theme.S4), dp(Theme.S4));
        return DashKit.scroll(activity, col);
    }

    private void renderOverviewTab(LinearLayout col, Map<String, Object> s) {
        long started = (long) DashApi.num(s, "startedAt");
        long ended = (long) DashApi.num(s, "endedAt");
        long dur = (long) DashApi.num(s, "durationMs");
        if (dur <= 0 && ended > started && started > 0) dur = ended - started;

        DashKit.Card head = DashKit.card(activity, t, "调用概览", statusLabel(DashApi.str(s, "status")));
        DashKit.kv(activity, t, head.body, "平台", DashApi.str(s, "platform").isEmpty() ? "qq" : DashApi.str(s, "platform"));
        DashKit.kv(activity, t, head.body, "会话", DashKit.chatLabel(DashApi.str(s, "chatKey")));
        DashKit.kv(activity, t, head.body, "模型", DashApi.str(s, "model")
                + (DashApi.str(s, "vendor").length() > 0 ? (" · " + DashApi.str(s, "vendor")) : ""));
        DashKit.kv(activity, t, head.body, "耗时", dur > 0 ? fmtDur(dur) : "—");
        DashKit.kv(activity, t, head.body, "时间", DashApi.when(started) + (ended > 0 ? (" → " + DashApi.when(ended)) : ""));
        DashKit.kv(activity, t, head.body, "人设", DashApi.str(s, "persona"));
        DashKit.kv(activity, t, head.body, "触发类型", DashApi.str(s, "triggerKind"));
        DashKit.kv(activity, t, head.body, "触发原因", DashKit.cut(DashApi.str(s, "triggerReason"), 50));
        DashKit.kv(activity, t, head.body, "轮次 / 字数", (long) DashApi.num(s, "rounds") + " 轮 · "
                + DashKit.km(DashApi.num(s, "promptChars")) + " 字");
        String errStr = DashApi.str(s, "error");
        if (!errStr.isEmpty()) DashKit.kv(activity, t, head.body, "错误", errStr);
        col.addView(head.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        // 汇总 Token 用量
        DashKit.Card use = DashKit.card(activity, t, "Token 用量汇总", null);
        Map<String, Object> usage = BotConfigJson.asObject(BotConfigJson.get(s, "usage"));
        if (usage != null) {
            long pTok = (long) DashApi.num(usage, "promptTokens");
            long cTok = (long) DashApi.num(usage, "completionTokens");
            long tTok = (long) DashApi.num(usage, "totalTokens");
            long cache = (long) DashApi.num(usage, "cachedTokens");
            DashKit.kv(activity, t, use.body, "总 Token", DashKit.km(tTok));
            DashKit.kv(activity, t, use.body, "输入 / 输出", DashKit.km(pTok) + " / " + DashKit.km(cTok));
            if (pTok > 0) {
                double rate = Math.min(100.0, (cache * 100.0) / pTok);
                DashKit.kv(activity, t, use.body, "缓存命中", DashKit.km(cache) + String.format(java.util.Locale.US, " (%.1f%%)", rate));
            }
        } else {
            DashKit.kv(activity, t, use.body, "用量", "暂无记录");
        }
        col.addView(use.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        // 修复 callUsage：后端是数组 [{round, model, durationMs, promptTokens, completionTokens, cachedTokens, ...}]
        List<Map<String, Object>> calls = DashApi.objects(BotConfigJson.get(s, "callUsage"));
        if (!calls.isEmpty()) {
            DashKit.Card tbl = DashKit.card(activity, t, "逐轮 Token 与耗时表", calls.size() + " 次调用");
            for (int i = 0; i < calls.size(); i++) {
                if (i > 0) DashKit.divider(activity, t, tbl.body);
                Map<String, Object> cu = calls.get(i);
                long round = (long) DashApi.num(cu, "round");
                long cDur = (long) DashApi.num(cu, "durationMs");
                long pt = (long) DashApi.num(cu, "promptTokens");
                long ct = (long) DashApi.num(cu, "completionTokens");
                long cached = (long) DashApi.num(cu, "cachedTokens");
                String m = DashApi.str(cu, "model");
                String line = "第 " + (round > 0 ? round : (i + 1)) + " 轮"
                        + (m.isEmpty() ? "" : (" · " + DashKit.cut(m, 20)));
                String val = "入 " + DashKit.km(pt) + " / 出 " + DashKit.km(ct)
                        + (cached > 0 ? (" · 缓存 " + DashKit.km(cached)) : "")
                        + (cDur > 0 ? (" · " + fmtDur(cDur)) : "");
                DashKit.kv(activity, t, tbl.body, line, val);
            }
            col.addView(tbl.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
        }

        // 触发原话
        String trigger = DashApi.str(s, "triggerText");
        if (trigger.isEmpty()) trigger = DashApi.str(s, "triggerSummary");
        if (trigger.isEmpty()) trigger = DashApi.str(s, "trigger");
        DashKit.Card trg = DashKit.card(activity, t, "触发消息", null);
        DashKit.block(activity, t, trg.body, trigger.isEmpty() ? "—" : trigger);
        col.addView(trg.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
    }

    private void renderInputTab(LinearLayout col, Map<String, Object> s) {
        String sys = DashApi.str(s, "systemPrompt");
        String user = DashApi.str(s, "userPrompt");
        List<Map<String, Object>> tools = DashApi.objects(BotConfigJson.get(s, "inputTools"));
        List<Map<String, Object>> injected = DashApi.objects(BotConfigJson.get(s, "injectedMessages"));

        if (!tools.isEmpty()) {
            StringBuilder names = new StringBuilder();
            for (int i = 0; i < tools.size(); i++) {
                Map<String, Object> fn = BotConfigJson.asObject(BotConfigJson.get(tools.get(i), "function"));
                String n = fn != null ? DashApi.str(fn, "name") : DashApi.str(tools.get(i), "name");
                if (!n.isEmpty()) {
                    if (names.length() > 0) names.append(" · ");
                    names.append(n);
                }
            }
            DashKit.Card tc = DashKit.card(activity, t, "可用工具声明", tools.size() + " 个");
            DashKit.block(activity, t, tc.body, names.length() == 0 ? "—" : names.toString());
            col.addView(tc.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
        }

        if (!injected.isEmpty()) {
            DashKit.Card ic = DashKit.card(activity, t, "注入上下文消息", injected.size() + " 条");
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < Math.min(injected.size(), 40); i++) {
                Map<String, Object> m = injected.get(i);
                if (i > 0) sb.append("\n");
                sb.append("[").append(DashApi.str(m, "role")).append("] ")
                        .append(DashKit.cut(extractContentText(m.get("content")), 240));
            }
            DashKit.block(activity, t, ic.body, sb.toString());
            col.addView(ic.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
        }

        DashKit.Card sc = DashKit.card(activity, t, "System Prompt", sys.length() + " 字");
        DashKit.block(activity, t, sc.body, sys.isEmpty() ? "（无系统提示词或留档未记录）" : clipLarge(sys, 12000));
        col.addView(sc.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        DashKit.Card uc = DashKit.card(activity, t, "User Prompt / 本轮上下文", user.length() + " 字");
        DashKit.block(activity, t, uc.body, user.isEmpty() ? "（空）" : clipLarge(user, 12000));
        col.addView(uc.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
    }

    private void renderThinkingTab(LinearLayout col, Map<String, Object> s) {
        List<Map<String, Object>> msgs = DashApi.objects(BotConfigJson.get(s, "messages"));
        int found = 0;
        for (int i = 0; i < msgs.size(); i++) {
            Map<String, Object> m = msgs.get(i);
            if (!"assistant".equals(DashApi.str(m, "role"))) continue;
            String reasoning = DashApi.str(m, "reasoning_content");
            if (reasoning.isEmpty()) reasoning = DashApi.str(m, "reasoning");
            String content = extractContentText(m.get("content"));
            if (reasoning.isEmpty() && content.isEmpty()) continue;
            found++;
            DashKit.Card mc = DashKit.card(activity, t, "模型回复 #" + found,
                    reasoning.isEmpty() ? "无思考链" : ("思考 " + reasoning.length() + " 字"));
            if (!reasoning.isEmpty()) {
                mc.body.addView(Ui.strong(activity, "思考过程（reasoning_content）", Theme.T_CAP, t.accent),
                        Ui.llp(MATCH_PARENT, WRAP_CONTENT));
                DashKit.block(activity, t, mc.body, clipLarge(reasoning, 10000));
            }
            if (!content.isEmpty()) {
                if (!reasoning.isEmpty()) DashKit.divider(activity, t, mc.body);
                mc.body.addView(Ui.strong(activity, "模型输出正文", Theme.T_CAP, t.textSecondary),
                        Ui.llp(MATCH_PARENT, WRAP_CONTENT));
                DashKit.block(activity, t, mc.body, clipLarge(content, 6000));
            }
            col.addView(mc.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
        }
        if (found == 0) {
            DashKit.Card empty = DashKit.card(activity, t, "思考过程", null);
            DashKit.kv(activity, t, empty.body, "状态", "本次调用没有思考链或正文输出（可能未开启思考或提前中止）");
            col.addView(empty.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
        }
    }

    private void renderToolsAndSentTab(LinearLayout col, Map<String, Object> s) {
        List<Map<String, Object>> sent = DashApi.objects(BotConfigJson.get(s, "sent"));
        DashKit.Card sc = DashKit.card(activity, t, "实际发出消息", sent.size() + " 条");
        if (sent.isEmpty()) {
            DashKit.kv(activity, t, sc.body, "状态", "本次调用未发出可见消息");
        } else {
            for (int i = 0; i < sent.size(); i++) {
                if (i > 0) DashKit.divider(activity, t, sc.body);
                Map<String, Object> item = sent.get(i);
                String text = DashApi.str(item, "text");
                if (text.isEmpty()) text = DashKit.textOf(item);
                DashKit.block(activity, t, sc.body, (i + 1) + ". " + text);
            }
        }
        col.addView(sc.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        // 工具调用与返回流
        List<Map<String, Object>> msgs = DashApi.objects(BotConfigJson.get(s, "messages"));
        List<String> toolEvents = new ArrayList<String>();
        for (Map<String, Object> m : msgs) {
            String role = DashApi.str(m, "role");
            List<Map<String, Object>> tcs = DashApi.objects(BotConfigJson.get(m, "tool_calls"));
            for (Map<String, Object> tc : tcs) {
                Map<String, Object> fn = BotConfigJson.asObject(BotConfigJson.get(tc, "function"));
                String name = fn != null ? DashApi.str(fn, "name") : DashApi.str(tc, "name");
                String args = fn != null ? DashApi.str(fn, "arguments") : "";
                toolEvents.add("▶ 调用工具：" + name + "\n参数：" + DashKit.cut(args, 500));
            }
            if ("tool".equals(role)) {
                String name = DashApi.str(m, "name");
                String body = extractContentText(m.get("content"));
                toolEvents.add("◀ 工具返回" + (name.isEmpty() ? "" : ("（" + name + "）")) + "：\n" + DashKit.cut(body, 600));
            }
        }

        DashKit.Card tcCard = DashKit.card(activity, t, "工具调用流水", toolEvents.size() + " 步");
        if (toolEvents.isEmpty()) {
            DashKit.kv(activity, t, tcCard.body, "状态", "本次调用未触发工具");
        } else {
            for (int i = 0; i < toolEvents.size(); i++) {
                if (i > 0) DashKit.divider(activity, t, tcCard.body);
                DashKit.block(activity, t, tcCard.body, toolEvents.get(i));
            }
        }
        col.addView(tcCard.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
    }

    private void renderJsonTab(LinearLayout col, Map<String, Object> s) {
        String raw = fullSessionRaw;
        if (raw == null || raw.trim().isEmpty()) {
            raw = BotConfigJson.write(s);
        }
        String pretty = raw;
        try {
            pretty = new org.json.JSONObject(raw).toString(2);
        } catch (Throwable ignored) {}

        DashKit.Card jc = DashKit.card(activity, t, "原始完整 JSON", pretty.length() + " 字符");
        TextView mono = Ui.text(activity, clipLarge(pretty, 20000), Theme.T_CAP - 1, t.textPrimary);
        mono.setTypeface(Typeface.MONOSPACE);
        mono.setTextIsSelectable(true);
        mono.setLineSpacing(dp(2), 1f);
        jc.body.addView(mono, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        col.addView(jc.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
    }

    private void copyRawJson() {
        String raw = fullSessionRaw;
        if (raw == null || raw.trim().isEmpty()) {
            raw = BotConfigJson.write(fullSessionTree != null ? fullSessionTree : openSummary);
        }
        ClipboardManager cm = (ClipboardManager) activity.getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm != null && raw != null) {
            cm.setPrimaryClip(ClipData.newPlainText("whale-session-json", raw));
            host().toast("已复制完整原始 JSON 到剪贴板");
        }
    }

    private static String extractContentText(Object content) {
        if (content == null) return "";
        if (content instanceof String) return (String) content;
        if (content instanceof List) {
            StringBuilder sb = new StringBuilder();
            for (Object item : (List<?>) content) {
                Map<String, Object> m = BotConfigJson.asObject(item);
                if (m != null) {
                    String ty = DashApi.str(m, "type");
                    if ("text".equals(ty)) sb.append(DashApi.str(m, "text"));
                    else if ("image_url".equals(ty)) sb.append("[图片]");
                    else sb.append("[").append(ty).append("]");
                } else {
                    sb.append(String.valueOf(item));
                }
            }
            return sb.toString();
        }
        return DashKit.textOf(content);
    }

    private static String clipLarge(String s, int max) {
        if (s == null) return "";
        return s.length() <= max ? s : (s.substring(0, max) + "\n…（过长已截断，点上方「复制原始 JSON」获取全文）");
    }

    private static String statusLabel(String st) {
        if ("done".equals(st)) return "已完成";
        if ("noreply".equals(st)) return "未回复";
        if ("running".equals(st)) return "运行中";
        if ("waiting".equals(st)) return "等待中";
        if ("error".equals(st)) return "出错";
        if ("aborted".equals(st)) return "已中止";
        return st == null || st.isEmpty() ? "—" : st;
    }

    private static String fmtDur(long ms) {
        if (ms < 1000) return ms + "ms";
        return String.format(java.util.Locale.US, "%.1fs", ms / 1000.0);
    }
}
