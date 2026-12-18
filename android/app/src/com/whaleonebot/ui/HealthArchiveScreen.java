package com.whaleonebot.ui;

import android.text.Editable;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.View;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import com.whaleonebot.HealthBundle;
import com.whaleonebot.HealthEventWriter;
import com.whaleonebot.remote.RemoteControlManager;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * [layer: shell-android] 独立全屏专页：**全栈故障、下线档案与错误码观测台**（v1.2.26）。
 *
 * <p>完整承接 Q1–Q16 拍板需求：
 * <ul>
 *   <li>支持本机与远程 P2P 一致体验（远程走 {@code health.archive/annotate/exportBundle/clearTraffic}）；</li>
 *   <li>4 大页签：概览与统计 / 事故档案 / 在线台账 / 错误码观测台；</li>
 *   <li>跨天时间范围切换（今天 / 近 3 天 / 近 7 天 / 全部历史）；</li>
 *   <li>分域筛选（全部 / QQ 登录 / 静默发送 / 进程容器 / B站抖音 / AI 核心 / 测试观测）+ 关键词搜索；</li>
 *   <li>双语事故卡片下钻（底层事件链 + 前后 5 分钟跨层上下文 + 证据三档 + 建议动作）+ 4 档一键人工标注与备注；</li>
 *   <li>升级版双轨整机诊断包按 24h / 3 天 / 7 天导出，以及仅清高频流量轨的手动清理按钮（高价值事故永不删）。</li>
 * </ul>
 */
final class HealthArchiveScreen extends Screen {

    private static final int TAB_OVERVIEW = 0;
    private static final int TAB_INCIDENTS = 1;
    private static final int TAB_SEGMENTS = 2;
    private static final int TAB_CODES = 3;

    private static final String[] TAB_LABELS = {"概览统计", "事故档案", "在线台账", "错误码观测"};
    private static final int[] RANGE_VALUES = {1, 3, 7, 0};
    private static final String[] RANGE_LABELS = {"今天", "近 3 天", "近 7 天", "全部"};

    private static final String[] DOMAIN_VALUES = {"all", "qq_auth", "qq_chat", "process", "platform", "agent", "observe"};
    private static final String[] DOMAIN_LABELS = {"全部", "QQ登录", "静默发送", "进程容器", "B站抖音", "AI核心", "测试观测"};

    private LinearLayout content;
    private int activeTab = TAB_OVERVIEW;
    private int rangeDays = 7;
    private String domainFilter = "all";
    private String searchQuery = "";
    private String expandedIncidentKey = "";
    private boolean loading = false;
    private String loadError = "";
    private HealthArchiveEngine.Report report;
    private JSONObject localRiskProfile;
    private JSONObject localConsistency;
    private JSONObject localEgress;
    private JSONObject localForensics;
    private List<JSONObject> localMonitorEvents = new ArrayList<>();

    HealthArchiveScreen(AppShell shell) {
        super(shell);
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

    private void reload() {
        if (loading) return;
        loading = true;
        loadError = "";
        render();
        final int days = rangeDays;
        final boolean remote = RemoteBridge.isRemote();
        new Thread(() -> {
            HealthArchiveEngine.Report loaded = null;
            String err = "";
            try {
                if (remote) {
                    RemoteControlManager rm = RemoteBridge.mgr();
                    if (rm == null) {
                        err = "未连接到远端宿主机";
                    } else {
                        JSONObject res = rm.callActiveRpc("health.archive",
                                new JSONObject().put("rangeDays", days), 15000);
                        if (res != null && res.optBoolean("ok", false)) {
                            loaded = HealthArchiveEngine.fromCompactJson(res.optString("archiveJson", ""));
                        } else {
                            err = "远端未返回档案数据（请确认宿主机已升级至 v1.2.26）";
                        }
                    }
                } else {
                    File healthDir = HealthEventWriter.healthDir(activity.getFilesDir());
                    loaded = HealthArchiveEngine.loadFromDir(healthDir, days, System.currentTimeMillis());
                    loadLocalMode1Telemetry();
                }
            } catch (Throwable ex) {
                err = "读取故障档案失败：" + ex.getMessage();
            }
            final HealthArchiveEngine.Report finalRep = loaded;
            final String finalErr = err;
            activity.runOnUiThread(() -> {
                loading = false;
                report = finalRep;
                loadError = finalErr;
                render();
            });
        }, "whale-health-archive-load").start();
    }

    private void render() {
        if (content == null) return;
        content.removeAllViews();

        // 顶部返回栏（复用父类统一 header 规范） + 刷新条
        content.addView(header("故障、下线档案与错误码观测台" + (RemoteBridge.isRemote() ? "（远程）" : "")),
                Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        LinearLayout top = Ui.row(activity);
        top.addView(Ui.text(activity,
                RemoteBridge.isRemote() ? "当前模式：远程 P2P 同步查看与标注" : "当前模式：本机双轨直读（高价值事故永不自动删除）",
                Theme.T_CAP, t.textSecondary), new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        TextView refBtn = Ui.button(activity, t, loading ? "刷新中" : "刷新", false);
        Ui.enabled(refBtn, !loading);
        refBtn.setOnClickListener(v -> reload());
        top.addView(refBtn, Ui.llp(WRAP_CONTENT, dp(Theme.TOUCH)));
        content.addView(top, mt(dp(Theme.S1)));

        // 测试观测声明横幅（Q2/Q7 拍板）
        LinearLayout banner = Ui.addCard(content, activity, t, Theme.S2);
        banner.addView(Ui.strong(activity, "测试功能 · 错误码样本观测与人工校准", Theme.T_BODY, t.textPrimary));
        banner.addView(Ui.text(activity,
                "未定案错误码（如 -10004/-10003）仅作客观采集并自动追踪后续 5 分钟伴随现象，绝不擅自改动在线状态或强行归因。"
                        + "你可在事故卡片上手工标注校准，待样本充分后再正式固化映射。",
                Theme.T_CAP, t.textSecondary), mt(dp(4)));

        // 时间范围切换条
        LinearLayout rangeRow = Ui.row(activity);
        for (int i = 0; i < RANGE_VALUES.length; i++) {
            final int rv = RANGE_VALUES[i];
            TextView b = Ui.button(activity, t, RANGE_LABELS[i], rv == rangeDays);
            b.setOnClickListener(v -> {
                if (rangeDays != rv) {
                    rangeDays = rv;
                    reload();
                }
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
            if (i > 0) lp.leftMargin = dp(6);
            rangeRow.addView(b, lp);
        }
        content.addView(rangeRow, mt(dp(Theme.S2)));

        // 4 大页签条
        LinearLayout tabRow = Ui.row(activity);
        for (int i = 0; i < TAB_LABELS.length; i++) {
            final int idx = i;
            TextView tb = Ui.button(activity, t, TAB_LABELS[i], activeTab == idx);
            tb.setOnClickListener(v -> {
                if (activeTab != idx) {
                    activeTab = idx;
                    render();
                }
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
            if (i > 0) lp.leftMargin = dp(6);
            tabRow.addView(tb, lp);
        }
        content.addView(tabRow, mt(dp(Theme.S2)));

        if (loadError != null && !loadError.isEmpty()) {
            LinearLayout errCard = Ui.addCard(content, activity, t, Theme.S3);
            errCard.addView(Ui.strong(activity, "读取失败", Theme.T_BODY, t.textPrimary));
            errCard.addView(Ui.text(activity, loadError, Theme.T_CAP, t.textSecondary), mt(dp(4)));
            return;
        }
        if (report == null) {
            LinearLayout waitCard = Ui.addCard(content, activity, t, Theme.S3);
            waitCard.addView(Ui.text(activity, loading ? "正在加载双轨健康档案…" : "暂无档案数据。", Theme.T_CAP, t.textSecondary));
            return;
        }

        if (activeTab == TAB_OVERVIEW) renderOverviewTab();
        else if (activeTab == TAB_INCIDENTS) renderIncidentsTab();
        else if (activeTab == TAB_SEGMENTS) renderSegmentsTab();
        else renderCodeStatsTab();
    }

    // ================================================================ Tab 0：概览与统计（Q8）

    private void renderOverviewTab() {
        HealthArchiveEngine.Summary s = report.summary;

        // 0. 第一模式人话监测观测台（跨会话风险档案 · 上报字段自洽 · 公网出口 IP · 最近人话事件）
        if (!RemoteBridge.isRemote()) {
            renderMode1TelemetryCard();
        }

        LinearLayout c1 = Ui.addCard(content, activity, t, Theme.S3);
        c1.addView(Ui.strong(activity, "1. 下线与报错总览", Theme.T_BODY, t.textPrimary));
        kv(c1, "今日统计", "下线 " + s.todayOffline + " · 报错 " + s.todayErrors + "（致命 " + s.todayFatal + " · 测试观测 " + s.todayObserved + "）");
        kv(c1, "近 7 天统计", "下线 " + s.weekOffline + " · 报错 " + s.weekErrors);
        kv(c1, "当前窗口累计", "聚合事故 " + s.totalIncidents + " 起 · 确认下线 " + s.totalOffline + " · 疑似静默下线 " + s.totalSuspectedOffline + " · 已标注 " + s.totalAnnotated);

        LinearLayout c2 = Ui.addCard(content, activity, t, Theme.S3);
        c2.addView(Ui.strong(activity, "2. 单次在线时长台账（双口径）", Theme.T_BODY, t.textPrimary));
        kv(c2, "当前有效在线", s.currentOnlineMs > 0 ? HealthArchiveEngine.fmtDuration(s.currentOnlineMs) : "暂无活跃在线段");
        kv(c2, "单次中位时长", HealthArchiveEngine.fmtDuration(s.medianOnlineMs));
        kv(c2, "历史最长记录", HealthArchiveEngine.fmtDuration(s.maxOnlineMs));
        kv(c2, "已记录在线段", report.segments.size() + " 段（切到「在线台账」看每段详情）");

        LinearLayout c3 = Ui.addCard(content, activity, t, Theme.S3);
        c3.addView(Ui.strong(activity, "3. 故障源头（5 大域）与归属三分类", Theme.T_BODY, t.textPrimary));
        kv(c3, "按平台/模块",
                "QQ登录 " + mapInt(s.byDomain, HealthArchiveEngine.DOMAIN_QQ_AUTH)
                        + " · 静默发送 " + mapInt(s.byDomain, HealthArchiveEngine.DOMAIN_QQ_CHAT)
                        + " · 进程容器 " + mapInt(s.byDomain, HealthArchiveEngine.DOMAIN_PROCESS)
                        + " · B站抖音 " + mapInt(s.byDomain, HealthArchiveEngine.DOMAIN_PLATFORM)
                        + " · AI核心 " + mapInt(s.byDomain, HealthArchiveEngine.DOMAIN_AGENT));
        kv(c3, "按归属三分类",
                "外部平台/网络 " + mapInt(s.byAttribution, HealthArchiveEngine.ATTR_EXTERNAL)
                        + " · 自家程序/保活 " + mapInt(s.byAttribution, HealthArchiveEngine.ATTR_INTERNAL)
                        + " · 人工操作 " + mapInt(s.byAttribution, HealthArchiveEngine.ATTR_MANUAL)
                        + " · 待定观测 " + mapInt(s.byAttribution, HealthArchiveEngine.ATTR_UNKNOWN));
        kv(c3, "静默四象限",
                "有来有回 " + s.silenceNoneCount
                        + " · 有入站零出站 " + s.silentNoReplyCount
                        + " · 疑似入站停滞 " + s.inboundStallCount
                        + " · 安静空闲 " + s.quietIdleCount);

        // 双轨存储与导出操作卡（Q11 + Q13）
        LinearLayout c4 = Ui.addCard(content, activity, t, Theme.S3);
        c4.addView(Ui.strong(activity, "4. 双轨整机诊断包与高频轨维护", Theme.T_BODY, t.textPrimary));
        c4.addView(Ui.text(activity,
                "高价值事故文件 " + s.sourceFileCount + " 个（永不自动删除） · 高频 1 分钟流量轨 "
                        + s.trafficFileCount + " 个（共 " + (s.trafficTotalBytes / 1024L) + " KB）。",
                Theme.T_CAP, t.textSecondary), mt(dp(4)));

        LinearLayout expRow = Ui.row(activity);
        TextView exp1 = Ui.button(activity, t, "导出 24h 诊断包", true);
        exp1.setOnClickListener(v -> exportBundle(1));
        TextView exp3 = Ui.button(activity, t, "导出 3 天", false);
        exp3.setOnClickListener(v -> exportBundle(3));
        TextView exp7 = Ui.button(activity, t, "导出 7 天", false);
        exp7.setOnClickListener(v -> exportBundle(7));
        expRow.addView(exp1, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1.3f));
        LinearLayout.LayoutParams lp2 = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
        lp2.leftMargin = dp(6);
        expRow.addView(exp3, lp2);
        LinearLayout.LayoutParams lp3 = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
        lp3.leftMargin = dp(6);
        expRow.addView(exp7, lp3);
        c4.addView(expRow, mt(dp(Theme.S2)));

        TextView clearTrafficBtn = Ui.button(activity, t, "手动清理高频流量轨（不动高价值事故档案）", false);
        clearTrafficBtn.setOnClickListener(v -> PromptSheet.confirm(
                activity, t,
                "清理高频流量轨？",
                "仅删除 traffic-*.jsonl（每分钟收发计数汇总），所有下线/报错/测试观测/人工标注记录均原样永久保留。",
                "确认清理", false,
                this::clearTrafficNow));
        c4.addView(clearTrafficBtn, mt(dp(Theme.S1)));
    }

    private void loadLocalMode1Telemetry() {
        File qqStateDir = new File(activity.getFilesDir(), "rootfs/opt/whale/qq-state");
        localRiskProfile = readJsonFileSafe(new File(qqStateDir, "risk-profile.json"));
        localConsistency = readJsonFileSafe(new File(qqStateDir, "consistency.json"));
        localEgress = readJsonFileSafe(new File(qqStateDir, "egress.json"));
        localForensics = readJsonFileSafe(new File(qqStateDir, "forensics-latest.json"));
        List<JSONObject> evs = new ArrayList<>();
        File evFile = new File(qqStateDir, "monitor-events.jsonl");
        if (evFile.isFile()) {
            try (java.io.BufferedReader br = new java.io.BufferedReader(
                    new java.io.InputStreamReader(new java.io.FileInputStream(evFile), StandardCharsets.UTF_8))) {
                String line;
                List<JSONObject> all = new ArrayList<>();
                while ((line = br.readLine()) != null) {
                    line = line.trim();
                    if (line.isEmpty()) continue;
                    try { all.add(new JSONObject(line)); } catch (Throwable ignored) {}
                }
                int from = Math.max(0, all.size() - 12);
                for (int i = all.size() - 1; i >= from; i--) {
                    evs.add(all.get(i));
                }
            } catch (Throwable ignored) {}
        }
        localMonitorEvents = evs;
    }

    private static JSONObject readJsonFileSafe(File f) {
        if (f == null || !f.isFile()) return null;
        try {
            byte[] buf = new byte[(int) Math.min(f.length(), 256 * 1024L)];
            try (java.io.FileInputStream in = new java.io.FileInputStream(f)) {
                int n = in.read(buf);
                if (n <= 0) return null;
                return new JSONObject(new String(buf, 0, n, StandardCharsets.UTF_8));
            }
        } catch (Throwable ignored) {
            return null;
        }
    }

    private void renderMode1TelemetryCard() {
        LinearLayout c0 = Ui.addCard(content, activity, t, Theme.S3);
        c0.addView(Ui.strong(activity, "0. 第一模式体检与人话事件流（不干扰正常使用）", Theme.T_BODY, t.textPrimary));

        // 账号风险档案
        if (localRiskProfile != null) {
            org.json.JSONArray kicks = localRiskProfile.optJSONArray("kicks");
            long now = System.currentTimeMillis();
            int k72 = 0, k30 = 0;
            int totalK = kicks == null ? 0 : kicks.length();
            for (int i = 0; i < totalK; i++) {
                JSONObject k = kicks.optJSONObject(i);
                long at = k == null ? 0L : k.optLong("at", 0L);
                if (now - at <= 72L * 3600_000L) k72++;
                if (now - at <= 30L * 24L * 3600_000L) k30++;
            }
            double hrs = Math.round((localRiskProfile.optLong("totalOnlineMs", 0L) / 3600_000.0) * 10.0) / 10.0;
            kv(c0, "跨会话风险档案", "72h 被踢 " + k72 + " 次 · 30天 " + k30 + " 次 · 累计在线 " + hrs + "h");
        } else {
            kv(c0, "跨会话风险档案", "暂无踢号记录（平稳运行中）");
        }

        // 上报字段自洽体检
        if (localConsistency != null) {
            boolean ok = localConsistency.optBoolean("ok", true);
            int total = localConsistency.optInt("totalChecks", 0);
            int bad = localConsistency.optInt("mismatchCount", 0);
            if (ok) {
                kv(c0, "上报字段自洽", "通过（" + total + "/" + total + " 项一致）");
            } else {
                StringBuilder sb = new StringBuilder("发现 " + bad + " 项不一致：");
                org.json.JSONArray mm = localConsistency.optJSONArray("mismatches");
                if (mm != null) {
                    for (int i = 0; i < mm.length(); i++) {
                        JSONObject m = mm.optJSONObject(i);
                        if (m != null) {
                            if (i > 0) sb.append("；");
                            sb.append(m.optString("name", "")).append("(").append(m.optString("actual", "")).append(")");
                        }
                    }
                }
                kv(c0, "上报字段自洽", sb.toString());
            }
        } else {
            kv(c0, "上报字段自洽", "待下次启动 QQ 协议端后生成");
        }

        // 出口 IP 监控
        if (localEgress != null && !localEgress.optString("currentIp", "").isEmpty()) {
            String curIp = localEgress.optString("currentIp", "");
            String loginIp = localEgress.optString("loginIp", "");
            boolean changed = !loginIp.isEmpty() && !loginIp.equals(curIp);
            boolean viaProxy = localEgress.optBoolean("proxyConfigured", false);
            kv(c0, "公网出口 IP", curIp + (changed ? "（登录时：" + loginIp + "，已变化）" : "（与登录一致）") + (viaProxy ? " · 已挂代理" : " · 直连"));
        } else {
            kv(c0, "公网出口 IP", "待首次在线观测");
        }

        // 行为与报错长期体检（60m 接口频次 / 原生拒绝码 / FD 与掉线前 5m 回放）
        if (localForensics != null) {
            StringBuilder fb = new StringBuilder();
            org.json.JSONArray topActs = localForensics.optJSONArray("topActions60m");
            org.json.JSONArray topRejs = localForensics.optJSONArray("topRejects60m");
            fb.append("5m闪断 ").append(localForensics.optInt("msfFlaps5m", 0)).append(" 次");
            if (localForensics.has("fdCount") && !localForensics.isNull("fdCount")) {
                fb.append(" · FD=").append(localForensics.optInt("fdCount", 0))
                        .append("(memfd=").append(localForensics.optInt("memfdCount", 0)).append(")");
            }
            if (topActs != null && topActs.length() > 0) {
                fb.append("\n60m高频接口：");
                for (int i = 0; i < Math.min(5, topActs.length()); i++) {
                    JSONObject a = topActs.optJSONObject(i);
                    if (a == null) continue;
                    if (i > 0) fb.append(" · ");
                    fb.append(a.optString("action", "")).append("×").append(a.optInt("count", 0));
                }
            }
            if (topRejs != null && topRejs.length() > 0) {
                fb.append("\n60m原生拒绝：");
                for (int i = 0; i < Math.min(5, topRejs.length()); i++) {
                    JSONObject r = topRejs.optJSONObject(i);
                    if (r == null) continue;
                    if (i > 0) fb.append(" · ");
                    fb.append(r.optString("key", "")).append("×").append(r.optInt("count", 0));
                }
            }
            kv(c0, "协议行为体检", fb.toString());
        } else {
            kv(c0, "协议行为体检", "运行满 5 分钟或发生掉线后自动生成行为回放");
        }

        // 最近人话事件流
        if (localMonitorEvents != null && !localMonitorEvents.isEmpty()) {
            c0.addView(Ui.strong(activity, "最近人话记录（下线 / 报错 / 风控 / 网络）", Theme.T_CAP, t.textPrimary), mt(dp(8)));
            SimpleDateFormat fmt = new SimpleDateFormat("MM-dd HH:mm", Locale.CHINA);
            for (JSONObject ev : localMonitorEvents) {
                String ts = fmt.format(new Date(ev.optLong("at", System.currentTimeMillis())));
                String title = ev.optString("title", ev.optString("code", "事件"));
                String explain = ev.optString("explain", "");
                String advice = ev.optString("advice", "");
                StringBuilder body = new StringBuilder("[").append(ts).append("] ").append(title);
                if (!explain.isEmpty()) body.append("\n原因：").append(explain);
                if (!advice.isEmpty()) body.append("\n建议：").append(advice);
                c0.addView(Ui.text(activity, body.toString(), Theme.T_CAP, t.textSecondary), mt(dp(6)));
            }
        }
    }

    // ================================================================ Tab 1：事故档案（Q4/Q5/Q16）

    private void renderIncidentsTab() {
        LinearLayout filterCard = Ui.addCard(content, activity, t, Theme.S2);
        filterCard.addView(Ui.strong(activity, "按域筛选与搜索", Theme.T_BODY, t.textPrimary));

        // 分两行展示 7 个域筛选按钮
        LinearLayout r1 = Ui.row(activity);
        for (int i = 0; i < 4; i++) {
            final String dv = DOMAIN_VALUES[i];
            TextView b = Ui.button(activity, t, DOMAIN_LABELS[i], dv.equals(domainFilter));
            b.setOnClickListener(v -> { domainFilter = dv; render(); });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(36), 1f);
            if (i > 0) lp.leftMargin = dp(4);
            r1.addView(b, lp);
        }
        filterCard.addView(r1, mt(dp(Theme.S1)));

        LinearLayout r2 = Ui.row(activity);
        for (int i = 4; i < DOMAIN_VALUES.length; i++) {
            final String dv = DOMAIN_VALUES[i];
            TextView b = Ui.button(activity, t, DOMAIN_LABELS[i], dv.equals(domainFilter));
            b.setOnClickListener(v -> { domainFilter = dv; render(); });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(36), 1f);
            if (i > 4) lp.leftMargin = dp(4);
            r2.addView(b, lp);
        }
        filterCard.addView(r2, mt(dp(4)));

        final EditText qBox = new EditText(activity);
        qBox.setSingleLine(true);
        qBox.setHint("搜索错误码（如 -10004 / 1504 / LLM）或关键字");
        qBox.setText(searchQuery);
        Ui.styleInput(qBox, activity, t);
        qBox.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                searchQuery = s == null ? "" : s.toString().trim();
            }
        });
        LinearLayout searchRow = Ui.row(activity);
        searchRow.addView(qBox, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        TextView goBtn = Ui.button(activity, t, "筛选", true);
        goBtn.setOnClickListener(v -> render());
        LinearLayout.LayoutParams glp = Ui.llp(WRAP_CONTENT, dp(Theme.TOUCH));
        glp.leftMargin = dp(6);
        searchRow.addView(goBtn, glp);
        filterCard.addView(searchRow, mt(dp(Theme.S1)));

        List<HealthArchiveEngine.Incident> filtered = filterIncidents();
        LinearLayout listCard = Ui.addCard(content, activity, t, Theme.S2);
        listCard.addView(Ui.strong(activity, "聚合事故档案（命中 " + filtered.size() + " 起）", Theme.T_BODY, t.textPrimary));
        if (filtered.isEmpty()) {
            listCard.addView(Ui.text(activity, "当前筛选条件下没有事故记录。", Theme.T_CAP, t.textTertiary), mt(dp(Theme.S2)));
            return;
        }
        int limit = Math.min(filtered.size(), 60);
        for (int i = 0; i < limit; i++) {
            listCard.addView(Ui.divider(activity, t));
            addIncidentItem(listCard, filtered.get(i));
        }
    }

    private List<HealthArchiveEngine.Incident> filterIncidents() {
        List<HealthArchiveEngine.Incident> out = new ArrayList<>();
        String q = searchQuery == null ? "" : searchQuery.toLowerCase(Locale.US);
        for (HealthArchiveEngine.Incident it : report.incidents) {
            if ("observe".equals(domainFilter)) {
                if (!it.experimental) continue;
            } else if (!"all".equals(domainFilter) && !domainFilter.equals(it.domain)) {
                continue;
            }
            if (!q.isEmpty()) {
                String hay = (it.titleZh + " " + it.rawCodeKey + " " + it.code + " "
                        + it.summaryDetail + " " + it.followupSummary + " "
                        + (it.annotation == null ? "" : it.annotation.note)).toLowerCase(Locale.US);
                if (!hay.contains(q)) continue;
            }
            out.add(it);
        }
        return out;
    }

    private void addIncidentItem(LinearLayout parent, final HealthArchiveEngine.Incident it) {
        final boolean open = it.incidentKey.equals(expandedIncidentKey);
        LinearLayout box = Ui.column(activity);
        box.setPadding(0, dp(8), 0, dp(8));
        box.setClickable(true);
        box.setOnClickListener(v -> {
            expandedIncidentKey = open ? "" : it.incidentKey;
            render();
        });

        LinearLayout head = Ui.row(activity);
        String prefix = (open ? "▾ " : "▸ ") + it.titleZh;
        head.addView(Ui.strong(activity, prefix, Theme.T_BODY, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        String badge = HealthArchiveEngine.severityLabelZh(it.severity) + " · " + HealthArchiveEngine.domainLabel(it.domain);
        boolean warnTone = HealthArchiveEngine.SEV_FATAL.equals(it.severity) || HealthArchiveEngine.SEV_OBSERVE.equals(it.severity);
        TextView pill = Ui.pill(activity, t, badge, warnTone ? Ui.TONE_WARN : Ui.TONE_NEUTRAL);
        head.addView(pill, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        box.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 双语技术行：标准英文码 × 次数 + 时间窗 + 证据三档 + 归属分类
        String timeSpan = it.count > 1 && it.lastAt > it.firstAt
                ? (HealthArchiveEngine.fmtTime(it.firstAt) + " ~ " + HealthArchiveEngine.fmtTime(it.lastAt))
                : HealthArchiveEngine.fmtTime(it.lastAt);
        String techLine = it.rawCodeKey + " ×" + it.count
                + " · " + timeSpan
                + " · 证据：" + evidenceZh(it.evidence)
                + " · " + HealthArchiveEngine.attributionLabelZh(it.attribution);
        box.addView(Ui.text(activity, techLine, Theme.T_CAP, t.textSecondary), mt(dp(4)));

        if (!it.summaryDetail.isEmpty()) {
            box.addView(Ui.text(activity, it.summaryDetail, Theme.T_CAP, t.textPrimary), mt(dp(3)));
        }
        if (!it.followupSummary.isEmpty()) {
            box.addView(Ui.text(activity, it.followupSummary, Theme.T_CAP,
                    it.suspectedSilentOffline ? (t.dark ? 0xFFFF8A80 : 0xFFC62828) : t.textSecondary), mt(dp(3)));
        }
        if (it.annotation != null) {
            String annStr = "★ 已人工标注：" + HealthArchiveEngine.annotationLabelZh(it.annotation.label)
                    + (it.annotation.note.isEmpty() ? "" : (" —— 「" + it.annotation.note + "」"))
                    + "（" + ("remote".equals(it.annotation.by) ? "远程" : "本机") + " · "
                    + HealthArchiveEngine.fmtTime(it.annotation.at) + "）";
            box.addView(Ui.text(activity, annStr, Theme.T_CAP, t.accent), mt(dp(4)));
        }

        if (open) {
            // 建议动作 + 证据出处
            if (!it.adviceZh.isEmpty()) {
                box.addView(Ui.text(activity, "建议处理：" + it.adviceZh, Theme.T_CAP, t.textSecondary), mt(dp(6)));
            }
            if (!it.evidenceRef.isEmpty()) {
                box.addView(Ui.text(activity, "推断出处：" + it.evidenceRef, Theme.T_CAP, t.textTertiary), mt(dp(2)));
            }
            if (!it.unknown.isEmpty()) {
                box.addView(Ui.text(activity, "不知道：" + it.unknown, Theme.T_CAP, t.textTertiary), mt(dp(2)));
            }

            // 4 档一键人工标注校准区（Q16）
            box.addView(Ui.strong(activity, "人工校准标注（自动反哺错误码观测榜）", Theme.T_CAP, t.textPrimary), mt(dp(8)));
            LinearLayout aRow1 = Ui.row(activity);
            TextView b1 = Ui.button(activity, t, "确系真下线", it.annotation != null && HealthArchiveEngine.LABEL_TRUE_OFFLINE.equals(it.annotation.label));
            b1.setOnClickListener(v -> promptAnnotate(it, HealthArchiveEngine.LABEL_TRUE_OFFLINE, "确系真下线"));
            TextView b2 = Ui.button(activity, t, "静默不说话", it.annotation != null && HealthArchiveEngine.LABEL_SILENT_NO_REPLY.equals(it.annotation.label));
            b2.setOnClickListener(v -> promptAnnotate(it, HealthArchiveEngine.LABEL_SILENT_NO_REPLY, "静默不说话"));
            aRow1.addView(b1, new LinearLayout.LayoutParams(0, dp(38), 1f));
            LinearLayout.LayoutParams a2lp = new LinearLayout.LayoutParams(0, dp(38), 1f);
            a2lp.leftMargin = dp(6);
            aRow1.addView(b2, a2lp);
            box.addView(aRow1, mt(dp(4)));

            LinearLayout aRow2 = Ui.row(activity);
            TextView b3 = Ui.button(activity, t, "虚惊/偶发波动", it.annotation != null && HealthArchiveEngine.LABEL_FALSE_ALARM.equals(it.annotation.label));
            b3.setOnClickListener(v -> promptAnnotate(it, HealthArchiveEngine.LABEL_FALSE_ALARM, "虚惊/偶发波动"));
            TextView b4 = Ui.button(activity, t, "人工操作", it.annotation != null && HealthArchiveEngine.LABEL_MANUAL_OP.equals(it.annotation.label));
            b4.setOnClickListener(v -> promptAnnotate(it, HealthArchiveEngine.LABEL_MANUAL_OP, "人工操作"));
            aRow2.addView(b3, new LinearLayout.LayoutParams(0, dp(38), 1f));
            LinearLayout.LayoutParams a4lp = new LinearLayout.LayoutParams(0, dp(38), 1f);
            a4lp.leftMargin = dp(6);
            aRow2.addView(b4, a4lp);
            box.addView(aRow2, mt(dp(4)));

            // 底层事件链 + 前后 5 分钟跨层上下文
            box.addView(Ui.strong(activity, "底层事件链（共 " + it.rawEvents.size() + " 条样本）", Theme.T_CAP, t.textPrimary), mt(dp(8)));
            for (int k = 0; k < Math.min(it.rawEvents.size(), 12); k++) {
                HealthArchiveEngine.RawEvent re = it.rawEvents.get(k);
                String line = HealthArchiveEngine.fmtTime(re.tsWall) + "  " + re.code
                        + (re.phase.isEmpty() ? "" : (" [" + re.phase + "]"))
                        + (re.msfStatus.isEmpty() ? "" : (" msf=" + re.msfStatus))
                        + (re.detail.isEmpty() ? "" : (" · " + re.detail));
                box.addView(Ui.text(activity, line, Theme.T_CAP, t.textSecondary), mt(dp(2)));
            }
            if (!report.allEvents.isEmpty()) {
                long from = it.firstAt - 5L * 60_000L;
                long to = it.lastAt + 5L * 60_000L;
                List<HealthArchiveEngine.RawEvent> around = new ArrayList<>();
                for (HealthArchiveEngine.RawEvent o : report.allEvents) {
                    if (o.tsWall >= from && o.tsWall <= to) around.add(o);
                }
                if (!around.isEmpty()) {
                    box.addView(Ui.strong(activity, "前后 5 分钟跨层上下文（" + around.size() + " 条）", Theme.T_CAP, t.textPrimary), mt(dp(8)));
                    int startIdx = Math.max(0, around.size() - 15);
                    for (int k = startIdx; k < around.size(); k++) {
                        HealthArchiveEngine.RawEvent o = around.get(k);
                        box.addView(Ui.text(activity,
                                HealthArchiveEngine.fmtTime(o.tsWall) + "  " + o.code + " · " + evidenceZh(o.evidence),
                                Theme.T_CAP, t.textTertiary), mt(dp(2)));
                    }
                }
            }
        }
        parent.addView(box, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
    }

    // ================================================================ Tab 2：在线台账（Q14 双口径）

    private void renderSegmentsTab() {
        LinearLayout card = Ui.addCard(content, activity, t, Theme.S2);
        card.addView(Ui.strong(activity, "单次在线时长台账（双口径并列记账）", Theme.T_BODY, t.textPrimary));
        card.addView(Ui.text(activity,
                "主轴按登录/真实离线切段；若期间出现测试观测疑似静默下线或你人工确认真下线，会在该段标红列出估算有效在线时长，绝不篡改内核 phase。",
                Theme.T_CAP, t.textSecondary), mt(dp(4)));
        if (report.segments.isEmpty()) {
            card.addView(Ui.text(activity, "当前时间窗口内暂无在线会话段记录。", Theme.T_CAP, t.textTertiary), mt(dp(Theme.S2)));
            return;
        }
        int limit = Math.min(report.segments.size(), 40);
        for (int i = 0; i < limit; i++) {
            HealthArchiveEngine.OnlineSegment sg = report.segments.get(i);
            card.addView(Ui.divider(activity, t));
            LinearLayout col = Ui.column(activity);
            col.setPadding(0, dp(6), 0, dp(6));
            String head = (sg.active ? "[当前在线] " : "[已结束] ")
                    + HealthArchiveEngine.fmtTime(sg.startAt)
                    + (sg.active ? " ~ 至今" : (" ~ " + HealthArchiveEngine.fmtTime(sg.endAt)));
            col.addView(Ui.strong(activity, head, Theme.T_CAP, t.textPrimary));
            col.addView(Ui.text(activity,
                    "主轴时长：" + HealthArchiveEngine.fmtDuration(sg.mainDurationMs)
                            + (sg.endReason.isEmpty() ? "" : (" · 结束原因：" + sg.endReason)),
                    Theme.T_CAP, t.textSecondary), mt(dp(2)));
            if (sg.hasSuspectedOffline) {
                col.addView(Ui.text(activity,
                        "⚠ 双口径提示：" + sg.suspectedLabel
                                + "（发生于 " + HealthArchiveEngine.fmtTime(sg.suspectedAt)
                                + " · 估算有效在线 " + HealthArchiveEngine.fmtDuration(sg.effectiveDurationMs) + "）",
                        Theme.T_CAP, t.dark ? 0xFFFF8A80 : 0xFFC62828), mt(dp(3)));
            }
            card.addView(col, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        }
    }

    // ================================================================ Tab 3：错误码观测台（Q7/Q16）

    private void renderCodeStatsTab() {
        LinearLayout card = Ui.addCard(content, activity, t, Theme.S2);
        card.addView(Ui.strong(activity, "错误码观测与人工校准榜（测试功能）", Theme.T_BODY, t.textPrimary));
        card.addView(Ui.text(activity,
                "客观汇总每个错误码的出现频次、5 分钟伴随疑似掉线比及你手工校准的真实下线/虚惊比例，样本充足后即可正式固化对应原因。",
                Theme.T_CAP, t.textSecondary), mt(dp(4)));
        if (report.codeStats.isEmpty()) {
            card.addView(Ui.text(activity, "当前窗口内暂无错误码样本。", Theme.T_CAP, t.textTertiary), mt(dp(Theme.S2)));
            return;
        }
        for (int i = 0; i < Math.min(report.codeStats.size(), 40); i++) {
            HealthArchiveEngine.CodeStat cs = report.codeStats.get(i);
            card.addView(Ui.divider(activity, t));
            LinearLayout col = Ui.column(activity);
            col.setPadding(0, dp(6), 0, dp(6));
            LinearLayout r = Ui.row(activity);
            r.addView(Ui.strong(activity, cs.codeKey + (cs.experimental ? " [测试观测]" : ""), Theme.T_BODY, t.textPrimary),
                    new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
            r.addView(Ui.pill(activity, t, "×" + cs.totalHits + " · " + HealthArchiveEngine.domainLabel(cs.domain),
                    cs.experimental ? Ui.TONE_WARN : Ui.TONE_NEUTRAL), Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
            col.addView(r, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
            col.addView(Ui.text(activity, cs.titleZh + " · 共 " + cs.incidentCount + " 起事故 · 最近 " + HealthArchiveEngine.fmtTime(cs.lastAt),
                    Theme.T_CAP, t.textSecondary), mt(dp(3)));
            StringBuilder cal = new StringBuilder();
            if (cs.followupChecked > 0) {
                cal.append("5m 伴随疑似掉线：").append(cs.followupSuspectedOffline).append('/').append(cs.followupChecked).append("   ");
            }
            int ann = cs.markedTrueOffline + cs.markedSilent + cs.markedFalseAlarm + cs.markedManual;
            if (ann > 0) {
                int rate = Math.round(cs.markedTrueOffline * 100f / ann);
                cal.append("人工校准：真下线 ").append(cs.markedTrueOffline)
                        .append("（").append(rate).append("%）· 静默 ").append(cs.markedSilent)
                        .append(" · 虚惊 ").append(cs.markedFalseAlarm)
                        .append(" · 人工 ").append(cs.markedManual);
            } else {
                cal.append("人工校准：暂无（可在「事故档案」点击标注）");
            }
            col.addView(Ui.text(activity, cal.toString(), Theme.T_CAP, t.accent), mt(dp(3)));
            card.addView(col, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        }
    }

    // ================================================================ 交互动作（标注 / 导出 / 清理）

    private void promptAnnotate(final HealthArchiveEngine.Incident it, final String label, final String labelZh) {
        String existingNote = it.annotation == null ? "" : it.annotation.note;
        ModelsScreen.W.textDialog(activity, t,
                "标注为「" + labelZh + "」",
                "可选填写一句现场备注（例如：手机 QQ 此时离线 / 刚切了 WiFi），留空直接保存。",
                existingNote, InputType.TYPE_CLASS_TEXT, false, null,
                note -> submitAnnotation(it.incidentKey, it.code, label, note == null ? "" : note.trim(), labelZh));
    }

    private void submitAnnotation(final String incidentKey, final String code, final String label,
                                  final String note, final String labelZh) {
        final boolean remote = RemoteBridge.isRemote();
        new Thread(() -> {
            boolean ok = false;
            try {
                if (remote) {
                    RemoteControlManager rm = RemoteBridge.mgr();
                    if (rm != null) {
                        JSONObject res = rm.callActiveRpc("health.annotate",
                                new JSONObject()
                                        .put("incidentKey", incidentKey)
                                        .put("code", code)
                                        .put("label", label)
                                        .put("note", note), 10000);
                        ok = res != null && res.optBoolean("ok", false);
                    }
                } else {
                    File dir = HealthEventWriter.healthDir(activity.getFilesDir());
                    ok = HealthArchiveEngine.appendAnnotation(dir, incidentKey, code, label, note, "local", System.currentTimeMillis());
                }
            } catch (Throwable ignored) { }
            final boolean finalOk = ok;
            activity.runOnUiThread(() -> {
                host().toast(finalOk ? ("已标注为「" + labelZh + "」并同步错误码观测榜") : "标注保存失败");
                if (finalOk) reload();
            });
        }, "whale-health-annotate").start();
    }

    private void exportBundle(final int days) {
        host().toast("正在生成最近 " + days + " 天双轨整机诊断包…");
        final boolean remote = RemoteBridge.isRemote();
        final File files = activity.getFilesDir();
        new Thread(() -> {
            File out = null;
            String err = "";
            try {
                if (remote) {
                    RemoteControlManager rm = RemoteBridge.mgr();
                    if (rm == null) {
                        err = "未连接远端宿主机";
                    } else {
                        JSONObject res = rm.callActiveRpc("health.exportBundle",
                                new JSONObject().put("rangeDays", days), 20000);
                        if (res != null && res.optBoolean("ok", false)) {
                            String txt = res.optString("bundleText", "");
                            File dir = HealthBundle.exportDir(activity, files);
                            if (dir.isDirectory() || dir.mkdirs()) {
                                String stamp = new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new Date());
                                out = new File(dir, "remote-health-bundle-" + days + "d-" + stamp + ".txt");
                                try (FileOutputStream fos = new FileOutputStream(out, false)) {
                                    fos.write(txt.getBytes(StandardCharsets.UTF_8));
                                }
                            }
                        } else {
                            err = "远端导出失败";
                        }
                    }
                } else {
                    out = HealthBundle.export(activity, files, days);
                }
            } catch (Throwable ex) {
                err = String.valueOf(ex.getMessage());
            }
            final File finalOut = out;
            final String finalErr = err;
            activity.runOnUiThread(() -> {
                if (finalOut == null) {
                    host().toast("导出失败：" + (finalErr.isEmpty() ? "诊断目录不可写" : finalErr));
                } else {
                    host().toast(HealthBundle.describe(finalOut) + " · 路径 " + finalOut.getAbsolutePath());
                }
            });
        }, "whale-archive-export").start();
    }

    private void clearTrafficNow() {
        final boolean remote = RemoteBridge.isRemote();
        new Thread(() -> {
            int removed = -1;
            try {
                if (remote) {
                    RemoteControlManager rm = RemoteBridge.mgr();
                    if (rm != null) {
                        JSONObject res = rm.callActiveRpc("health.clearTraffic", new JSONObject(), 10000);
                        if (res != null && res.optBoolean("ok", false)) removed = res.optInt("removed", 0);
                    }
                } else {
                    removed = HealthArchiveEngine.clearTrafficFiles(HealthEventWriter.healthDir(activity.getFilesDir()));
                }
            } catch (Throwable ignored) { }
            final int n = removed;
            activity.runOnUiThread(() -> {
                host().toast(n >= 0 ? ("已清理 " + n + " 个高频流量轨文件（高价值事故档案完好无损）") : "清理失败");
                reload();
            });
        }, "whale-clear-traffic").start();
    }

    // ================================================================ 工具

    private void kv(LinearLayout parent, String k, String v) {
        LinearLayout row = Ui.row(activity);
        row.setPadding(0, dp(3), 0, dp(3));
        row.addView(Ui.text(activity, k, Theme.T_CAP, t.textSecondary), Ui.llp(dp(100), WRAP_CONTENT));
        row.addView(Ui.text(activity, v, Theme.T_CAP, t.textPrimary), new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        parent.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
    }

    private static int mapInt(java.util.Map<String, Integer> m, String k) {
        if (m == null) return 0;
        Integer v = m.get(k);
        return v == null ? 0 : v;
    }

    private static String evidenceZh(String ev) {
        if ("observed".equals(ev)) return "实测";
        if ("inferred".equals(ev)) return "推断";
        if ("unknown".equals(ev)) return "不知道";
        return "实测";
    }

    private LinearLayout.LayoutParams mt(int top) {
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = top;
        return lp;
    }
}
