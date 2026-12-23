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
import com.whaleonebot.EvidenceBundle;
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

    private static final String[] TAB_LABELS = {"概览", "事件", "登录", "错误码"};
    private static final int[] RANGE_VALUES = {1, 3, 7, 0};
    private static final String[] RANGE_LABELS = {"近 24h", "近 3 天", "近 7 天", "全部"};

    private static final String[] DOMAIN_VALUES = {"attention", "all", "ends", "qq_auth", "qq_chat", "process", "platform", "agent", "observe", "system"};
    private static final String[] DOMAIN_LABELS = {"异常与提醒", "全部记录", "下线记录", "QQ 登录与连接", "收发与媒体", "进程与容器", "B 站与抖音", "AI 核心", "测试观测", "系统与网络"};

    private LinearLayout content;
    private int activeTab = TAB_OVERVIEW;
    private int rangeDays = 7;
    private int incidentPage, segmentPage, codePage;
    private String domainFilter = "attention";
    private ScrollView scroll;
    private boolean telemetryOpen, exportOpen;
    private HealthArchiveEngine.OnlineSegment opened;
    private int requestId;
    private List<String> signals;
    private String peer;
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
    private FlowWindowSelector recentFlow;
    private boolean exportingEvidence;

    HealthArchiveScreen(AppShell shell) {
        this(shell,false);
    }

    HealthArchiveScreen(AppShell shell,boolean login) {
        super(shell);
        if(login) activeTab=TAB_SEGMENTS;
    }

    private static String device() {
        RemoteControlManager rm=RemoteBridge.mgr();
        return RemoteBridge.isRemote() ? "remote:"+(rm==null?"":rm.activePeerId()) : "local";
    }

    @Override void refresh() {
        super.refresh();
        if(content!=null && !loading && !device().equals(peer)) reload();
    }

    @Override
    void build() {
        root.removeAllViews();
        scroll = new ScrollView(activity);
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
        peer=device();
        final String requestedPeer=peer;
        requestId++; opened=null; signals=null; report=null; expandedIncidentKey="";
        loadError = "";
        render();
        final int days = rangeDays;
        final boolean remote = RemoteBridge.isRemote();
        new Thread(() -> {
            HealthArchiveEngine.Report loaded = null;
            FlowWindowSelector flow = null;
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
                    flow = FlowWindowSelector.read(healthDir, System.currentTimeMillis());
                }
            } catch (Throwable ex) {
                err = "读取故障档案失败：" + ex.getMessage();
            }
            final HealthArchiveEngine.Report finalRep = loaded;
            final FlowWindowSelector finalFlow = flow;
            final String finalErr = err;
            activity.runOnUiThread(() -> {
                loading = false;
                if(activity.isFinishing() || activity.isDestroyed())return;
                if(!requestedPeer.equals(device())) {reload();return;}
                report = finalRep;
                recentFlow = finalFlow;
                loadError = finalErr;
                render();
            });
        }, "whale-health-archive-load").start();
    }

    private void render() {
        if (content == null) return;
        content.removeAllViews();

        // 顶部返回栏（复用父类统一 header 规范） + 刷新条
        content.addView(header("故障档案" + (RemoteBridge.isRemote() ? "（远程）" : "")),
                Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        LinearLayout top = Ui.row(activity);
        int rangeIndex=0;
        for(int i=0;i<RANGE_VALUES.length;i++) if(rangeDays==RANGE_VALUES[i])rangeIndex=i;
        TextView range=Ui.button(activity,t,"范围："+RANGE_LABELS[rangeIndex],false);
        Ui.enabled(range,!loading);
        range.setOnClickListener(v-> PromptSheet.choose(activity,t,"查看时间范围",RANGE_LABELS,index->{
            if(loading || rangeDays==RANGE_VALUES[index])return;
            rangeDays=RANGE_VALUES[index];incidentPage=segmentPage=codePage=0;reload();
        },null,null));
        top.addView(range,new LinearLayout.LayoutParams(0,WRAP_CONTENT,1f));
        TextView refBtn = Ui.button(activity, t, loading ? "刷新中" : "刷新", false);
        Ui.enabled(refBtn, !loading);
        refBtn.setOnClickListener(v -> reload());
        LinearLayout.LayoutParams refLp=Ui.llp(WRAP_CONTENT,WRAP_CONTENT);refLp.leftMargin=dp(Theme.S2);
        top.addView(refBtn,refLp);
        content.addView(top, mt(dp(Theme.S1)));

        content.addView(MonitorViews.choices(activity,t,TAB_LABELS,activeTab,index->{
            if(activeTab!=index){activeTab=index;render();scroll.scrollTo(0,0);}
        }),mt(dp(Theme.S2)));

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

        if(report.summary.partial) MonitorViews.line(content,t,"档案有缺口或远端仅返回部分记录，未见记录不等于正常。",true);
        if (activeTab == TAB_OVERVIEW) renderOverviewTab();
        else if (activeTab == TAB_INCIDENTS) renderIncidentsTab();
        else if (activeTab == TAB_SEGMENTS) renderSegmentsTab();
        else renderCodeStatsTab();
    }

    // ================================================================ Tab 0：概览与统计（Q8）

    private void renderOverviewTab() {
        HealthArchiveEngine.Summary s = report.summary;

        LinearLayout c1 = Ui.addCard(content, activity, t, Theme.S3);
        MonitorViews.latest(c1,t,report);
        c1.addView(Ui.divider(activity,t));
        MonitorViews.line(c1,t,"按范围内的登录起点统计",false);
        MonitorViews.line(c1,t,MonitorViews.breakdown(report),true);
        TextView ends=Ui.button(activity,t,"只看下线记录",false);
        ends.setOnClickListener(v->{activeTab=TAB_INCIDENTS;domainFilter="ends";searchQuery="";incidentPage=0;render();scroll.scrollTo(0,0);});
        c1.addView(ends,mt(dp(Theme.S2)));
        if (!RemoteBridge.isRemote()) {
            TextView local=Ui.button(activity,t,telemetryOpen?"收起本机观测":"群聊负载、网络与动作快照",false);
            local.setOnClickListener(v->{telemetryOpen=!telemetryOpen;render();});
            content.addView(local,mt(dp(Theme.S2)));
            if(telemetryOpen)renderMode1TelemetryCard();
        }
        TextView tools=Ui.button(activity,t,exportOpen?"收起导出与清理":"导出与清理",false);
        tools.setOnClickListener(v->{exportOpen=!exportOpen;render();});
        content.addView(tools,mt(dp(Theme.S2)));
        if(exportOpen)renderExport(s);
        c1=Ui.addCard(content,activity,t,Theme.S3);
        c1.addView(Ui.strong(activity, "按事件时间统计", Theme.T_BODY, t.textPrimary));
        kv(c1, "今日统计", "下线 " + s.todayOffline + " · 报错 " + s.todayErrors + "（致命 " + s.todayFatal + " · 测试观测 " + s.todayObserved + "）");
        kv(c1, rangeDays > 0 && rangeDays < 7 ? "所选近 " + rangeDays + " 天" : "近 7 天统计", "下线 " + s.weekOffline + " · 报错事件 " + s.weekErrors);
        kv(c1, "当前范围", "事件 " + s.totalEvents + " 条 · 聚合记录 " + s.totalIncidents + " 组 · 下线记录 " + s.totalOffline + " · 已标注 " + s.totalAnnotated);
        if (!report.unmatchedAnnotations.isEmpty()) kv(c1, "未关联人证", report.unmatchedAnnotations.size() + " 条 · 缺少唯一对应的事件");
        if (s.partial && s.unreadableRecords>0) kv(c1, "记录不完整", "无法读取 " + s.unreadableRecords + " 项 · 缺失时段不计作正常");

        LinearLayout c2 = Ui.addCard(content, activity, t, Theme.S3);
        c2.addView(Ui.strong(activity, "登录与业务观测时长", Theme.T_BODY, t.textPrimary));
        kv(c2, "未闭合段跨度", s.currentOnlineMs > 0 ? HealthArchiveEngine.fmtDuration(s.currentOnlineMs) + " · 连续性待核" : "暂无可核对记录");
        kv(c2, "闭合段中位", s.medianOnlineMs > 0 ? HealthArchiveEngine.fmtDuration(s.medianOnlineMs) : "暂无");
        kv(c2, "闭合段最长", s.maxOnlineMs > 0 ? HealthArchiveEngine.fmtDuration(s.maxOnlineMs) : "暂无");
        kv(c2, "已记录段数", report.segments.size() + " 段（切到「登录」看详情）");

        LinearLayout c3 = Ui.addCard(content, activity, t, Theme.S3);
        c3.addView(Ui.strong(activity, "事件来源与本地记录", Theme.T_BODY, t.textPrimary));
        kv(c3, "按平台/模块",
                "QQ登录 " + mapInt(s.byDomain, HealthArchiveEngine.DOMAIN_QQ_AUTH)
                        + " · 静默发送 " + mapInt(s.byDomain, HealthArchiveEngine.DOMAIN_QQ_CHAT)
                        + " · 进程容器 " + mapInt(s.byDomain, HealthArchiveEngine.DOMAIN_PROCESS)
                        + " · B站抖音 " + mapInt(s.byDomain, HealthArchiveEngine.DOMAIN_PLATFORM)
                        + " · AI核心 " + mapInt(s.byDomain, HealthArchiveEngine.DOMAIN_AGENT));
        kv(c3, "记录归属",
                "外部平台/网络 " + mapInt(s.byAttribution, HealthArchiveEngine.ATTR_EXTERNAL)
                        + " · 自家程序/保活 " + mapInt(s.byAttribution, HealthArchiveEngine.ATTR_INTERNAL)
                        + " · 人工操作 " + mapInt(s.byAttribution, HealthArchiveEngine.ATTR_MANUAL)
                        + " · 待定观测 " + mapInt(s.byAttribution, HealthArchiveEngine.ATTR_UNKNOWN));
        kv(c3, "静默四象限",
                "有来有回 " + s.silenceNoneCount
                        + " · 有入站零出站 " + s.silentNoReplyCount
                        + " · 有出站无入站 " + s.inboundStallCount
                        + " · 安静空闲 " + s.quietIdleCount);

    }

    private void renderExport(HealthArchiveEngine.Summary s) {
        LinearLayout c4 = Ui.addCard(content, activity, t, Theme.S3);
        c4.addView(Ui.strong(activity, "诊断快报与流量记录", Theme.T_BODY, t.textPrimary));
        c4.addView(Ui.text(activity,
                "高价值事故文件 " + s.sourceFileCount + " 个（永不自动删除） · 高频 1 分钟流量轨 "
                        + s.trafficFileCount + " 个（共 " + (s.trafficTotalBytes / 1024L) + " KB）。",
                Theme.T_CAP, t.textSecondary), mt(dp(4)));

        LinearLayout expRow = Ui.row(activity);
        TextView exp1 = Ui.button(activity, t, "快报 24h", true);
        exp1.setOnClickListener(v -> exportBundle(1));
        TextView exp3 = Ui.button(activity, t, "快报 3 天", false);
        exp3.setOnClickListener(v -> exportBundle(3));
        TextView exp7 = Ui.button(activity, t, "快报 7 天", false);
        exp7.setOnClickListener(v -> exportBundle(7));
        expRow.addView(exp1, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1.3f));
        LinearLayout.LayoutParams lp2 = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
        lp2.leftMargin = dp(6);
        expRow.addView(exp3, lp2);
        LinearLayout.LayoutParams lp3 = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
        lp3.leftMargin = dp(6);
        expRow.addView(exp7, lp3);
        c4.addView(expRow, mt(dp(Theme.S2)));
        if (!RemoteBridge.isRemote()) {
            TextView zip = Ui.button(activity, t, "导出本机匿名证据包 · ZIP", true);
            zip.setOnClickListener(v -> chooseEvidenceRange());
            c4.addView(zip, mt(dp(Theme.S1)));
            c4.addView(Ui.text(activity, "快报仅含摘要和部分记录。ZIP 按所选时间与实例导出，缺口见包内清单，不自动上传。单次登录和事故窗口可在对应页签导出。", Theme.T_CAP, t.textSecondary), mt(dp(4)));
        }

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

    private void renderRecentFlow(LinearLayout card) {
        String label = "QQ 群聊负载";
        if (loading) { kv(card, label, "正在核对登录段…"); return; }
        if (recentFlow == null) { kv(card, label, "未读取本机登录段，请刷新"); return; }
        switch (recentFlow.state) {
            case ENDED: kv(card, label, "上次登录观测已结束，不展示历史窗口"); return;
            case NO_SEGMENT: kv(card, label, "暂无当前登录段，无段记录不计入"); return;
            case MISSING_MARKER: kv(card, label, "缺少登录段标记，无法确认历史或无段记录的归属"); return;
            case READ_ERROR: kv(card, label, "登录段标记或负载目录读取失败，请刷新重试"); return;
            case CHANGED: kv(card, label, "读取期间登录段发生变化，请刷新"); return;
            case CURRENT: break;
        }
        kv(card, label, "当前登录段 · " + HealthArchiveEngine.fmtTime(recentFlow.startedAt)
                + " 起，只显示本段最近四窗。此标记不证明仍在线。");
        if (recentFlow.sawHistory || recentFlow.sawUnassigned) {
            kv(card, "未计入", recentFlow.sawHistory
                    ? (recentFlow.sawUnassigned ? "历史登录段、无有效段标记的记录" : "历史登录段")
                    : "无有效段标记的记录");
        }
        if (recentFlow.incomplete) kv(card, "记录不完整", "部分负载文件或记录读取失败，只列可核对窗口，缺失不代表零流量");
        else if (recentFlow.windows.isEmpty()) kv(card, "本段窗口", "尚无本段的 15 分钟汇总记录");
        for (FlowWindowSelector.Window v : recentFlow.windows) {
            kv(card, v.startMs > 0 ? HealthArchiveEngine.fmtTime(v.startMs) : "记录于 " + HealthArchiveEngine.fmtTime(v.at),
                    (v.complete ? "15 分钟" : v.overlap ? "窗口重叠" : "部分窗口或覆盖未核实") + " · 有效群入站 " + v.count("effective")
                    + " 条 / " + v.count("groups") + " 群\n每分钟中位 / P95 / 峰值 "
                    + v.count("p50") + " / " + v.count("p95") + " / " + v.count("peak")
                    + "\n提交 / 协议返回 / 有消息 ID / 回显 " + v.count("submit") + " / " + v.count("protocolReturn")
                    + " / " + v.count("messageId") + " / " + v.count("echo") + "（不证明送达）");
        }
    }

    private void renderMode1TelemetryCard() {
        LinearLayout c0 = Ui.addCard(content, activity, t, Theme.S3);
        c0.addView(Ui.strong(activity, "本机最近快照 · 不随范围切换", Theme.T_BODY, t.textPrimary));
        renderRecentFlow(c0);

        // 账号风险档案
        if (localRiskProfile != null) {
            org.json.JSONArray kicks = localRiskProfile.optJSONArray("kicks");
            long now = System.currentTimeMillis();
            int k72 = 0, k30 = 0;
            int totalK = kicks == null ? 0 : kicks.length();
            for (int i = 0; i < totalK; i++) {
                JSONObject k = kicks.optJSONObject(i);
                long at = k == null ? 0L : k.optLong("at", 0L);
                if (at <= 0 || at > now) continue;
                if (now - at <= 72L * 3600_000L) k72++;
                if (now - at <= 30L * 24L * 3600_000L) k30++;
            }
            double hrs = Math.round((localRiskProfile.optLong("totalOnlineMs", 0L) / 3600_000.0) * 10.0) / 10.0;
            kv(c0, "本地下线记录", "已留存样本：72h " + k72 + " 条 · 30天 " + k30 + " 条 · 本地累计 " + hrs + "h（非连续时长）");
        } else {
            kv(c0, "本地下线记录", "暂无可读记录");
        }

        // 上报字段自洽体检
        if (localConsistency != null) {
            boolean ok = localConsistency.optBoolean("ok", false);
            int total = localConsistency.optInt("totalChecks", 0);
            int bad = localConsistency.optInt("mismatchCount", 0);
            if (total <= 0 || !localConsistency.has("ok")) {
                kv(c0,"上报字段自洽","缺少有效检查结果");
            } else if (ok) {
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
            boolean comparable = localEgress.optBoolean("baselineComparable", false) && !loginIp.isEmpty() && localEgress.optString("lastError", "").isEmpty();
            kv(c0, "公网探针", (!comparable ? "基线不可比" : loginIp.equals(curIp) ? "与基线一致" : "与基线不同") + "（不代表 QQ 路径）");
        } else {
            kv(c0, "公网出口 IP", "待首次在线观测");
        }

        // 行为与报错长期体检（60m 接口频次 / 原生拒绝码 / FD 与掉线前 5m 回放）
        if (localForensics != null) {
            StringBuilder fb = new StringBuilder();
            org.json.JSONArray topActs = localForensics.optJSONArray("topActions60m");
            org.json.JSONArray topRejs = localForensics.optJSONArray("topRejects60m");
            fb.append("快照 ").append(HealthArchiveEngine.fmtTime(localForensics.optLong("capturedAt"))).append(" · 5m 状态码 0/2/断开 ").append(localForensics.optString("msfFlaps5m", "—")).append(" 次");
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
                fb.append("\n60m 异常（r 原生结果，rc 本地码）：");
                for (int i = 0; i < Math.min(5, topRejs.length()); i++) {
                    JSONObject r = topRejs.optJSONObject(i);
                    if (r == null) continue;
                    if (i > 0) fb.append(" · ");
                    fb.append(r.optString("key", "")).append("×").append(r.optInt("count", 0));
                }
            }
            org.json.JSONArray trail=localForensics.optJSONArray("last5mTimeline");
            if(trail!=null) {
                fb.append("\n快照前 5 分钟动作记录 ").append(trail.length()).append(" 条");
                if(localForensics.optBoolean("timelineTruncated") || localForensics.optBoolean("actionsTruncated")) fb.append("（已截断）");
                for(int i=Math.max(0,trail.length()-8);i<trail.length();i++) {
                    JSONObject item=trail.optJSONObject(i);
                    if(item==null || !item.optString("action").matches("[a-z_]{1,48}"))continue;
                    fb.append("\n").append(HealthArchiveEngine.fmtTime(item.optLong("at"))).append("  ").append(item.optString("action"));
                    if(item.opt("retcode") instanceof Number)fb.append(" · rc ").append(item.optInt("retcode"));
                }
            }
            kv(c0, "协议行为体检", fb.toString());
        } else {
            kv(c0, "协议行为体检", "运行满 5 分钟或发生掉线后自动生成行为回放");
        }

        // 最近人话事件流
        if (localMonitorEvents != null && !localMonitorEvents.isEmpty()) {
            c0.addView(Ui.strong(activity, "最近记录（最多 12 条摘要）", Theme.T_CAP, t.textPrimary), mt(dp(8)));
            SimpleDateFormat fmt = new SimpleDateFormat("MM-dd HH:mm", Locale.CHINA);
            for (JSONObject ev : localMonitorEvents) {
                String ts = ev.optLong("at") > 0 ? fmt.format(new Date(ev.optLong("at"))) : "时间未知";
                boolean legacy = ev.optInt("v", 0) != 2;
                String title = legacy ? "历史摘要 · 来源和原因未核实" : ev.optString("title", ev.optString("code", "事件"));
                String advice = legacy ? "" : ev.optString("advice", "");
                StringBuilder body = new StringBuilder("[").append(ts).append("] ").append(title);
                if (!legacy) body.append(" · ").append(evidenceZh(ev.optString("evidence"))).append(" · ").append(ev.optString("source", "未知来源"));
                if (!legacy && !ev.optString("unknown").isEmpty()) body.append("\n").append(ev.optString("unknown"));
                if (!advice.isEmpty()) body.append("\n可核对：").append(advice);
                c0.addView(Ui.text(activity, body.toString(), Theme.T_CAP, t.textSecondary), mt(dp(6)));
            }
        }
    }

    // ================================================================ Tab 1：事故档案（Q4/Q5/Q16）

    private void renderIncidentsTab() {
        LinearLayout filterCard = Ui.addCard(content, activity, t, Theme.S2);
        int selected=java.util.Arrays.asList(DOMAIN_VALUES).indexOf(domainFilter);
        TextView domain=Ui.button(activity,t,"筛选："+DOMAIN_LABELS[selected],false);
        domain.setOnClickListener(v->PromptSheet.choose(activity,t,"选择记录类型",DOMAIN_LABELS,i->{
            domainFilter=DOMAIN_VALUES[i];incidentPage=0;expandedIncidentKey="";render();
        },null,null));
        filterCard.addView(domain,mt(dp(Theme.S1)));
        if("attention".equals(domainFilter))MonitorViews.line(filterCard,t,"普通状态变化和进度已折叠。选「全部记录」可查看。",false);

        final EditText qBox = new EditText(activity);
        qBox.setSingleLine(true);
        qBox.setHint("错误码或关键词");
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
        goBtn.setOnClickListener(v -> { incidentPage = 0; render(); });
        LinearLayout.LayoutParams glp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
        glp.leftMargin = dp(6);
        searchRow.addView(goBtn, glp);
        filterCard.addView(searchRow, mt(dp(Theme.S1)));

        List<HealthArchiveEngine.Incident> filtered = filterIncidents();
        LinearLayout listCard = Ui.addCard(content, activity, t, Theme.S2);
        listCard.addView(Ui.strong(activity, "匹配 " + filtered.size() + " 组记录", Theme.T_BODY, t.textPrimary));
        if (filtered.isEmpty()) {
            listCard.addView(Ui.text(activity, "当前筛选条件下没有事故记录。", Theme.T_CAP, t.textTertiary), mt(dp(Theme.S2)));
            return;
        }
        int first = pageStart(listCard, filtered.size(), 60, incidentPage, TAB_INCIDENTS);
        int limit = Math.min(filtered.size(), first + 60);
        for (int i = first; i < limit; i++) {
            listCard.addView(Ui.divider(activity, t));
            addIncidentItem(listCard, filtered.get(i));
        }
    }

    private List<HealthArchiveEngine.Incident> filterIncidents() {
        List<HealthArchiveEngine.Incident> out = new ArrayList<>();
        String q = searchQuery == null ? "" : searchQuery.toLowerCase(Locale.US);
        for (HealthArchiveEngine.Incident it : report.incidents) {
            if ("attention".equals(domainFilter)) {
                if(!it.isOffline && !it.isError && HealthArchiveEngine.SEV_INFO.equals(it.severity)) continue;
            } else if ("ends".equals(domainFilter)) {
                if(!it.isOffline)continue;
            } else if ("observe".equals(domainFilter)) {
                if (!it.experimental) continue;
            } else if (!"all".equals(domainFilter) && !domainFilter.equals(it.domain)) {
                continue;
            }
            if (!q.isEmpty()) {
                String hay = (it.titleZh + " " + it.rawCodeKey + " " + it.code + " "
                        + it.summaryDetail + " " + it.followupSummary + " "
                        + (it.annotation == null ? "" : it.annotation.note)).toLowerCase(Locale.US);
                boolean found = hay.contains(q);
                for(HealthArchiveEngine.RawEvent e:it.rawEvents)
                    if((e.code+" "+e.sourceCode+" "+e.source).toLowerCase(Locale.US).contains(q))found=true;
                for (HealthArchiveEngine.Annotation a : it.annotations) if (a.note.toLowerCase(Locale.US).contains(q)) found = true;
                if (!found) continue;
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
        box.setFocusable(true);
        box.setMinimumHeight(dp(Theme.TOUCH));
        box.setOnClickListener(v -> {
            expandedIncidentKey = open ? "" : it.incidentKey;
            render();
        });

        LinearLayout head = Ui.column(activity);
        head.addView(Ui.strong(activity, it.titleZh, Theme.T_BODY, t.textPrimary));
        String badge = HealthArchiveEngine.severityLabelZh(it.severity) + " · " + HealthArchiveEngine.domainLabel(it.domain);
        head.addView(Ui.text(activity, badge+(open ? "　收起详情" : "　展开详情"),Theme.T_CAP,t.textSecondary),mt(dp(4)));
        box.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 双语技术行：标准英文码 × 次数 + 时间窗 + 证据三档 + 归属分类
        String timeSpan = it.count > 1 && it.lastAt > it.firstAt
                ? (HealthArchiveEngine.fmtTime(it.firstAt) + " ~ " + HealthArchiveEngine.fmtTime(it.lastAt))
                : HealthArchiveEngine.fmtTime(it.lastAt);
        String techLine = it.rawCodeKey + " · 关联事件 " + it.count + " 条"
                + " · " + timeSpan
                + " · 证据：" + evidenceZh(it.evidence)
                + " · " + HealthArchiveEngine.attributionLabelZh(it.attribution);
        box.addView(Ui.text(activity, techLine, Theme.T_CAP, t.textSecondary), mt(dp(4)));

        if (open && !it.summaryDetail.isEmpty()) {
            box.addView(Ui.text(activity, it.summaryDetail, Theme.T_CAP, t.textPrimary), mt(dp(3)));
        }
        if (open && !it.followupSummary.isEmpty()) {
            box.addView(Ui.text(activity, it.followupSummary, Theme.T_CAP,
                    it.suspectedSilentOffline ? (t.dark ? 0xFFFF8A80 : 0xFFC62828) : t.textSecondary), mt(dp(3)));
        }
        List<HealthArchiveEngine.Annotation> marks = it.annotations;
        if (marks.isEmpty() && it.annotation != null) marks = java.util.Collections.singletonList(it.annotation);
        for (int pos = open ? 0 : Math.max(0,marks.size()-1); pos < marks.size(); pos++) {
            HealthArchiveEngine.Annotation ann = marks.get(pos);
            String annStr = "人工记录：" + HealthArchiveEngine.annotationLabelZh(ann.label)
                    + (ann.note.isEmpty() ? "" : (" —— 「" + ann.note + "」"))
                    + "（" + ("remote".equals(ann.by) ? "远程" : "本机") + " · "
                    + HealthArchiveEngine.fmtTime(ann.at) + "）";
            box.addView(Ui.text(activity, annStr, Theme.T_CAP, t.accent), mt(dp(4)));
        }

        if (open) {
            // 建议动作 + 证据出处
            if (!it.adviceZh.isEmpty()) {
                box.addView(Ui.text(activity, "建议处理：" + it.adviceZh, Theme.T_CAP, t.textSecondary), mt(dp(6)));
            }
            if (!it.evidenceRef.isEmpty()) {
                box.addView(Ui.text(activity, "记录引用：" + it.evidenceRef, Theme.T_CAP, t.textTertiary), mt(dp(2)));
            }
            if (!it.unknown.isEmpty()) {
                box.addView(Ui.text(activity, "不知道：" + it.unknown, Theme.T_CAP, t.textTertiary), mt(dp(2)));
            }

            // 4 档一键人工标注校准区（Q16）
            if (!RemoteBridge.isRemote()) {
                TextView export = Ui.button(activity,t,"导出事故前后各 5 分钟 · ZIP",false);
                export.setOnClickListener(v -> exportEvidence(it.firstAt - 300000L, it.lastAt + 300000L, "", ""));
                box.addView(export,mt(dp(6)));
            }
            box.addView(Ui.strong(activity, "追加人工记录（不改机器证据）", Theme.T_CAP, t.textPrimary), mt(dp(8)));
            TextView b1 = Ui.button(activity, t, "确系真下线", it.annotation != null && HealthArchiveEngine.LABEL_TRUE_OFFLINE.equals(it.annotation.label));
            b1.setOnClickListener(v -> promptAnnotate(it, HealthArchiveEngine.LABEL_TRUE_OFFLINE, "确系真下线"));
            TextView b2 = Ui.button(activity, t, "静默不说话", it.annotation != null && HealthArchiveEngine.LABEL_SILENT_NO_REPLY.equals(it.annotation.label));
            b2.setOnClickListener(v -> promptAnnotate(it, HealthArchiveEngine.LABEL_SILENT_NO_REPLY, "静默不说话"));
            box.addView(Ui.actionPair(activity,b1,b2),mt(dp(Theme.S2)));

            TextView b3 = Ui.button(activity, t, "虚惊/偶发波动", it.annotation != null && HealthArchiveEngine.LABEL_FALSE_ALARM.equals(it.annotation.label));
            b3.setOnClickListener(v -> promptAnnotate(it, HealthArchiveEngine.LABEL_FALSE_ALARM, "虚惊/偶发波动"));
            TextView b4 = Ui.button(activity, t, "人工操作", it.annotation != null && HealthArchiveEngine.LABEL_MANUAL_OP.equals(it.annotation.label));
            b4.setOnClickListener(v -> promptAnnotate(it, HealthArchiveEngine.LABEL_MANUAL_OP, "人工操作"));
            box.addView(Ui.actionPair(activity,b3,b4),mt(dp(Theme.S2)));
            if (HealthArchiveEngine.DOMAIN_QQ_CHAT.equals(it.domain) || HealthArchiveEngine.DOMAIN_AGENT.equals(it.domain)) {
                TextView seen = Ui.button(activity,t,"确认已收到",false);
                TextView unseen = Ui.button(activity,t,"未见送达",false);
                seen.setOnClickListener(v -> promptAnnotate(it,"delivery_observed","确认已收到"));
                unseen.setOnClickListener(v -> promptAnnotate(it,"delivery_not_seen","未见送达"));
                box.addView(Ui.actionPair(activity,seen,unseen),mt(dp(Theme.S2)));
            }

            // 底层事件链 + 前后 5 分钟跨层上下文
            box.addView(Ui.strong(activity, "原始事件（显示 " + Math.min(12,it.rawEvents.size()) + " / " + it.count + "）", Theme.T_CAP, t.textPrimary), mt(dp(8)));
            for (int k = 0; k < Math.min(it.rawEvents.size(), 12); k++) {
                HealthArchiveEngine.RawEvent re = it.rawEvents.get(k);
                String line = HealthArchiveEngine.fmtTime(re.tsWall) + "  " + re.src + " · " + re.code
                        + (re.observedAt>0 && re.observedAt!=re.tsWall ? " · 发生于 "+HealthArchiveEngine.fmtTime(re.observedAt) : "")
                        + (re.source.isEmpty() ? "" : " · " + re.source)
                        + (re.sourceCode.isEmpty() ? "" : " · 来源码 " + re.sourceCode)
                        + (re.legacySummary || "inferred".equals(re.evidence) ? " · 旧记录，非事实结论" : "")
                        + (re.phase.isEmpty() ? "" : (" [" + re.phase + "]"))
                        + (re.msfStatus.isEmpty() ? "" : (" msf=" + re.msfStatus))
                        + (re.detail.isEmpty() || re.legacySummary || !"observed".equals(re.evidence) ? "" : (" · 原记录：" + re.detail));
                box.addView(Ui.text(activity, line, Theme.T_CAP, t.textSecondary), mt(dp(2)));
                if("observed".equals(re.evidence) && re.ruleActual.matches("-?[0-9]{1,15}") && re.threshold>0) {
                    String unit="STORAGE_LOW".equals(re.code)?" MiB":"FD_PRESSURE".equals(re.code)?"%":"WRITER_BACKLOG".equals(re.code)?" 批":
                            re.code.matches("LOOP_DELAY_HIGH|SESSION_SAMPLE_GAP|TICKET_TRAFFIC_PENDING|SSO_TICKET_STORM_OFFLINE")?" ms":"";
                    MonitorViews.line(box,t,"记录值 "+re.ruleActual+unit+" · 阈值 "+re.threshold+unit,false);
                }
            }
            if (!report.allEvents.isEmpty()) {
                long from = it.firstAt - 5L * 60_000L;
                long to = it.lastAt + 5L * 60_000L;
                List<HealthArchiveEngine.RawEvent> around = new ArrayList<>();
                for (HealthArchiveEngine.RawEvent o : report.allEvents) {
                    if (o.tsWall >= from && o.tsWall <= to) around.add(o);
                }
                if (!around.isEmpty()) {
                    box.addView(Ui.strong(activity, "前后 5 分钟记录（仅时间相邻，显示 " + Math.min(15,around.size()) + " / " + around.size() + "）", Theme.T_CAP, t.textPrimary), mt(dp(8)));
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
        card.addView(Ui.strong(activity, "单次登录与业务记录", Theme.T_BODY, t.textPrimary));
        card.addView(Ui.text(activity,
                "从原生登录成功开始。记录跨度不等于连续在线证明；缺测、未闭合和只有历史业务段时需另行核对。",
                Theme.T_CAP, t.textSecondary), mt(dp(4)));
        if (report.segments.isEmpty()) {
            card.addView(Ui.text(activity, "当前时间窗口内暂无在线会话段记录。", Theme.T_CAP, t.textTertiary), mt(dp(Theme.S2)));
            return;
        }
        int first = pageStart(card, report.segments.size(), 40, segmentPage, TAB_SEGMENTS);
        int limit = Math.min(report.segments.size(), first + 40);
        for (int i = first; i < limit; i++) {
            HealthArchiveEngine.OnlineSegment sg = report.segments.get(i);
            card.addView(Ui.divider(activity, t));
            LinearLayout col = Ui.column(activity);
            col.setPadding(0, dp(6), 0, dp(6));
            final boolean expanded=opened==sg;
            MonitorViews.line(col,t,MonitorViews.reason(sg),true);
            MonitorViews.line(col,t,HealthArchiveEngine.fmtTime(sg.startAt)+(sg.endAt>0 ? " 至 "+HealthArchiveEngine.fmtTime(sg.endAt) : ""),false);
            if(sg.quickAt>0) MonitorViews.line(col,t,MonitorViews.quick(sg),false);
            TextView toggle=Ui.button(activity,t,expanded?"收起详情":"查看本段详情",false);
            toggle.setOnClickListener(v->showSegment(expanded?null:sg));
            col.addView(toggle,mt(dp(Theme.S1)));
            card.addView(col,Ui.llp(MATCH_PARENT,WRAP_CONTENT));
            if(!expanded)continue;
            col.addView(Ui.text(activity,
                    "记录跨度：" + HealthArchiveEngine.fmtDuration(sg.mainDurationMs)
                            + (sg.protocolReadyAt > 0 ? " · 协议就绪 " + HealthArchiveEngine.fmtTime(sg.protocolReadyAt) : "")
                            + (sg.businessReadyAt > 0 ? " · 业务段起点 " + HealthArchiveEngine.fmtTime(sg.businessReadyAt) : "")
                            + (sg.endReason.isEmpty() ? "" : (" · " + sg.endReason)),
                    Theme.T_CAP, t.textSecondary), mt(dp(2)));
            if (!sg.loginSegmentId.isEmpty()) {
                MonitorViews.details(col,t,sg);
                boolean stale = sg.active && System.currentTimeMillis() - sg.lastObservedAt > 120000L;
                if (sg.terminalWindowErrors > 0) {
                    col.addView(Ui.text(activity, "终止时或之后另有 " + sg.terminalWindowErrors
                            + " 次 MSF 票据错误，不计作下线先兆。", Theme.T_CAP, t.textSecondary), mt(dp(2)));
                }
                if (sg.firstTicketErrorAt > 0 || sg.ticketPendingSamples > 0) {
                    col.addView(Ui.text(activity, "会话错误待核对"
                            + (sg.firstTicketErrorAt > 0 ? " · 首次 " + HealthArchiveEngine.fmtTime(sg.firstTicketErrorAt) : "")
                            + (sg.ticketPendingSamples > 0 ? " · 待核采样 " + sg.ticketPendingSamples + " 条" : "")
                            + "。本地采样不证明平台在线。", Theme.T_CAP, t.textSecondary), mt(dp(2)));
                }
                col.addView(Ui.text(activity, "本地会话采样 " + sg.sampleCount + " 条 · 间隔异常 " + sg.sampleGaps + " 次"
                        + (stale ? " · 末次记录超过 2 分钟" : "")
                        + (sg.sampleCount == 0 || sg.sampleGaps > 0 || stale ? " · 连续性待核对" : " · 仅表示采样时间覆盖"),
                        Theme.T_CAP,t.textSecondary),mt(dp(2)));
            }
            if (!sg.loginSegmentId.isEmpty()) {
                MonitorViews.line(col,t,"业务与资源 · 本次登录",true);
                if(RemoteBridge.isRemote()) MonitorViews.line(col,t,"远端只提供摘要，分钟记录请在被控机查看。",false);
                else if(signals==null) MonitorViews.line(col,t,"正在读取分钟记录…",false);
                else for(String line:signals) {
                    boolean section=line.startsWith("协议 ") || line.startsWith("核心 ");
                    if(section)col.addView(Ui.divider(activity,t));
                    MonitorViews.line(col,t,line,section);
                }
            }
            if (!RemoteBridge.isRemote() && sg.startAt > 0) {
                TextView exp = Ui.button(activity,t,sg.loginSegmentId.isEmpty() ? "导出已有业务记录时窗 · ZIP" : "导出本次登录记录 · ZIP",false);
                exp.setOnClickListener(v -> exportEvidence(sg.startAt, sg.endAt > 0 ? sg.endAt + 300000L :
                        (sg.active ? System.currentTimeMillis() : sg.lastObservedAt), "", sg.loginSegmentId));
                col.addView(exp,mt(dp(4)));
            }
        }
    }

    private void showSegment(HealthArchiveEngine.OnlineSegment s) {
        final int seq=++requestId;
        opened=s; signals=null;
        render();
        if(s==null || RemoteBridge.isRemote() || s.loginSegmentId.isEmpty())return;
        final File dir=HealthEventWriter.healthDir(activity.getFilesDir());
        final long until=s.endAt>0 ? s.endAt : (s.active ? report.generatedAt : s.lastObservedAt);
        new Thread(()->{
            List<String> lines;
            try {lines=SessionSignals.read(dir,s.loginSegmentId,s.startAt,until);}
            catch(Exception ex){lines=java.util.Collections.singletonList("分钟记录读取失败，请刷新重试。");}
            final List<String> result=lines;
            activity.runOnUiThread(()->{
                if(seq!=requestId || opened!=s || !device().equals(peer) || activity.isFinishing() || activity.isDestroyed()) return;
                signals=result;
                if(activeTab==TAB_SEGMENTS) render();
            });
        },"whale-login-details").start();
    }

    // ================================================================ Tab 3：错误码观测台（Q7/Q16）

    private void renderCodeStatsTab() {
        LinearLayout card = Ui.addCard(content, activity, t, Theme.S2);
        card.addView(Ui.strong(activity, "错误码观测与人工校准榜（测试功能）", Theme.T_BODY, t.textPrimary));
        card.addView(Ui.text(activity,
                "按事件和来源码统计。时间相邻仅表示同时段出现；人工标注独立保留，不自动推出原因。",
                Theme.T_CAP, t.textSecondary), mt(dp(4)));
        if (report.codeStats.isEmpty()) {
            card.addView(Ui.text(activity, "当前窗口内暂无错误码样本。", Theme.T_CAP, t.textTertiary), mt(dp(Theme.S2)));
            return;
        }
        int first = pageStart(card, report.codeStats.size(), 40, codePage, TAB_CODES);
        for (int i = first; i < Math.min(report.codeStats.size(), first + 40); i++) {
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
                cal.append("5m 伴随规则命中：").append(cs.followupSuspectedOffline).append('/').append(cs.followupChecked).append("   ");
            }
            int ann = cs.markedTrueOffline + cs.markedSilent + cs.markedFalseAlarm + cs.markedManual;
            if (ann > 0) {
                int rate = Math.round(cs.markedTrueOffline * 100f / ann);
                cal.append("人工校准：真下线 ").append(cs.markedTrueOffline)
                        .append("（").append(rate).append("%）· 静默 ").append(cs.markedSilent)
                        .append(" · 虚惊 ").append(cs.markedFalseAlarm)
                        .append(" · 人工 ").append(cs.markedManual);
            } else {
                cal.append("人工校准：暂无（可在「事件」中标注）");
            }
            col.addView(Ui.text(activity, cal.toString(), Theme.T_CAP, t.accent), mt(dp(3)));
            card.addView(col, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        }
    }

    // ================================================================ 交互动作（标注 / 导出 / 清理）

    private int pageStart(LinearLayout parent, int total, int size, int page, int tab) {
        if (total <= size) return 0;
        int pages = (total + size - 1) / size;
        final int current = Math.min(page, pages - 1);
        LinearLayout nav = Ui.row(activity);
        for (int step : new int[]{-1,1}) {
            TextView button = Ui.button(activity,t, step < 0 ? "上一页" : "下一页",false);
            int target = current + step;
            Ui.enabled(button,target >= 0 && target < pages);
            button.setOnClickListener(v -> {
                if (tab == TAB_INCIDENTS) incidentPage = target;
                else if (tab == TAB_SEGMENTS) segmentPage = target;
                else codePage = target;
                render();
            });
            nav.addView(button,new LinearLayout.LayoutParams(0,WRAP_CONTENT,1f));
            if (step < 0) nav.addView(Ui.text(activity,"  " + (current + 1) + " / " + pages + "  ",Theme.T_CAP,t.textSecondary));
        }
        parent.addView(nav,mt(dp(4)));
        return current * size;
    }

    private void promptAnnotate(final HealthArchiveEngine.Incident it, final String label, final String labelZh) {
        String existingNote = ""; // 新增人证，不能把上一次的备注复制为新证据。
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

    private void chooseEvidenceRange() {
        PromptSheet.choose(activity,t,"本机匿名证据包 · 默认实例",
                new String[]{"最近 24 小时", "最近 3 天", "最近 7 天", "自定义起止时间和实例", "按单次登录选择", "按事故选择"}, index -> {
            if (index == 4 || index == 5) {
                activeTab = index == 4 ? TAB_SEGMENTS : TAB_INCIDENTS;
                render();
                return;
            }
            long now = System.currentTimeMillis();
            if (index < 3) { exportEvidence(now - RANGE_VALUES[index] * 86400000L, now, "", ""); return; }
            SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.US);
            fmt.setLenient(false);
            String initial = fmt.format(new Date(now - 86400000L)) + " | " + fmt.format(new Date(now));
            ModelsScreen.W.textDialog(activity,t,"起止时间与实例",
                "设备本地时间，含结束分钟。格式：起点 | 终点 | 实例槽 ID。省略第 3 项仅导出默认实例。",
                initial,InputType.TYPE_CLASS_TEXT,false,null, text -> {
                    String[] parts = (text == null ? "" : text).split("\\|", -1);
                    try {
                        if (parts.length < 2 || parts.length > 3) throw new IllegalArgumentException();
                        String slot = parts.length == 3 ? parts[2].trim() : "";
                        if (!slot.matches("[A-Za-z0-9_-]{0,64}")) throw new IllegalArgumentException();
                        Date start = fmt.parse(parts[0].trim()), end = fmt.parse(parts[1].trim());
                        if (start == null || end == null || !fmt.format(start).equals(parts[0].trim()) || !fmt.format(end).equals(parts[1].trim())) throw new IllegalArgumentException();
                        exportEvidence(start.getTime(),end.getTime()+59999L,slot,"");
                    } catch (Exception ex) { host().toast("请检查时间格式与实例槽 ID"); }
                });
        },null,null);
    }

    private void exportEvidence(long from, long to, String slot, String loginSegmentId) {
        if (RemoteBridge.isRemote() || exportingEvidence) { host().toast("仅支持本机，一次导出一份"); return; }
        final long until = Math.min(to,System.currentTimeMillis());
        if (from <= 0 || from > until) { host().toast("没有有效的时间范围"); return; }
        exportingEvidence = true;
        final File files = activity.getFilesDir();
        host().toast("正在本机生成匿名 ZIP，不自动上传");
        new Thread(() -> {
            File result = null;
            try { result = EvidenceBundle.export(activity,files,from,until,slot,loginSegmentId); }
            catch (RuntimeException ignored) { }
            final File out = result;
            activity.runOnUiThread(() -> {
                exportingEvidence = false;
                if (activity.isFinishing() || activity.isDestroyed()) return;
                if (out == null || !out.isFile()) { host().toast("导出失败，请核对实例和可用存储空间"); return; }
                PromptSheet.confirm(activity,t,"匿名证据包已保存",out.getAbsolutePath() + "\n请先查看包内覆盖与缺口清单，确认后再分享。",
                        "知道了",false,() -> {});
            });
        },"whale-evidence-export").start();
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
        return "未知";
    }

    private LinearLayout.LayoutParams mt(int top) {
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = top;
        return lp;
    }
}
